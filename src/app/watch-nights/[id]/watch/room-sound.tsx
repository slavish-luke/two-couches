"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { getMessages } from "@/lib/i18n";
import type { Language } from "@/lib/places";
import {
  BOOST_MAX,
  BOOST_MIN,
  BOOST_STEP,
  cleanBoost,
  DEFAULT_SOUND,
  isPlain,
  loadSound,
  RoomSound,
  saveSound,
  type SoundSettings,
} from "@/lib/room-audio";
import { r, type RoomLog } from "@/lib/room-log";

/**
 * The room's boost and night mode for this device (see room-audio.ts). `attach()` is for the player's own
 * events (loaded, play): it routes a new <video> once the context runs, and does nothing before that.
 */
export function useRoomSound(video: RefObject<HTMLVideoElement | null>, log: RoomLog) {
  const [sound] = useState(() => new RoomSound());
  // The controls show only once a file is open, never in the server's HTML, so reading storage here is safe.
  const [settings, setSettings] = useState<SoundSettings>(() => (typeof window === "undefined" ? DEFAULT_SOUND : loadSound()));
  const [routed, setRouted] = useState(false);
  const [running, setRunning] = useState(false);
  const current = useRef(settings);
  useEffect(() => {
    current.current = settings;
  }, [settings]);

  const attach = useCallback(() => {
    const el = video.current;
    const ok = sound.attach(el);
    if (ok) sound.apply(current.current, el);
    setRouted(ok);
    setRunning(sound.state === "running");
    return ok;
  }, [sound, video]);

  /** Inside a tap: start or wake the context if anything needs it, then route the player. */
  const wake = useCallback(async () => {
    const needed = !isPlain(current.current) || sound.isRouted(video.current);
    if (!needed || (sound.state === "running" && sound.isRouted(video.current))) return;
    const ok = await sound.wake();
    log.add("sound-wake", { running: ok, state: sound.state });
    if (ok) attach();
    else setRunning(false);
  }, [sound, video, attach, log]);

  useEffect(() => {
    sound.keep();
    const unlisten = sound.listen((state) => {
      setRunning(state === "running");
      log.add("sound-state", { state });
    });
    // Any tap or key in the page counts, the player's own controls included.
    const onGesture = () => void wake();
    document.addEventListener("pointerdown", onGesture, true);
    document.addEventListener("keydown", onGesture, true);
    return () => {
      document.removeEventListener("pointerdown", onGesture, true);
      document.removeEventListener("keydown", onGesture, true);
      unlisten();
      sound.release();
    };
  }, [sound, wake, log]);

  /** From the controls, so inside a gesture already. */
  const change = useCallback(
    (next: SoundSettings) => {
      current.current = next;
      setSettings(next);
      saveSound(next);
      sound.apply(next, video.current);
      log.add("sound", { boost: r(next.boost, 1), night: next.night });
      void wake();
    },
    [sound, video, wake, log],
  );

  // Turned up, but the browser hasn't let the sound through the graph yet (no tap since the page loaded,
  // or a call took the sound away): say a tap brings it.
  const needsTap = (!isPlain(settings) && !routed) || (routed && !running);
  return { settings, change, attach, needsTap };
}

export function RoomSoundControls(props: {
  language: string;
  settings: SoundSettings;
  needsTap: boolean;
  onChange: (next: SoundSettings) => void;
}) {
  const text = getMessages(props.language as Language).nights.room.sound;
  const { settings, onChange } = props;
  const percent = Math.round(settings.boost * 100);
  const shown = new Intl.NumberFormat(props.language, { style: "percent" }).format(settings.boost);
  return (
    <div data-room-sound className="grid gap-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-2 font-semibold">
          <span>{text.louder}</span>
          <input
            type="range"
            min={BOOST_MIN * 100}
            max={BOOST_MAX * 100}
            step={BOOST_STEP * 100}
            value={percent}
            aria-valuetext={shown}
            onChange={(e) => onChange({ ...settings, boost: cleanBoost(Number(e.currentTarget.value) / 100) })}
            className="h-10 w-36 accent-accent"
          />
          <output className="w-14 tabular-nums">{shown}</output>
        </label>
        <button type="button" className="chip" aria-pressed={settings.night} onClick={() => onChange({ ...settings, night: !settings.night })}>
          {text.night}
        </button>
        {!isPlain(settings) && (
          <button type="button" onClick={() => onChange(DEFAULT_SOUND)} className="tap-area text-sm font-bold underline underline-offset-4">
            {text.reset}
          </button>
        )}
      </div>
      {props.needsTap ? (
        <p role="status" className="text-sm font-semibold">
          {text.tap}
        </p>
      ) : (
        <p className="text-sm text-muted">{text.note}</p>
      )}
    </div>
  );
}
