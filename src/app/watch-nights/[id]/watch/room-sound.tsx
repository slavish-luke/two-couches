"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { LoudIcon, WarningIcon } from "@/components/icons";
import { getMessages } from "@/lib/i18n";
import type { Language } from "@/lib/places";
import { DEFAULT_SOUND, isPlain, loadSound, RoomSound, saveSound, type SoundSettings } from "@/lib/room-audio";
import type { RoomLog } from "@/lib/room-log";

/**
 * The room's "On a call" switch for this device (see room-audio.ts). `attach()` is for the player's own
 * events (loaded, play): it routes a new <video> once the context runs, and does nothing before that.
 */
export type SoundStatus = "ok" | "tap" | "lost";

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

  /** From the switch, so inside a gesture already. */
  const change = useCallback(
    (next: SoundSettings) => {
      current.current = next;
      setSettings(next);
      saveSound(next);
      sound.apply(next, video.current);
      log.add("sound", { call: next.call });
      void wake();
    },
    [sound, video, wake, log],
  );

  // Switched on but not through the graph yet (no tap since the page loaded): a tap turns it up. Routed
  // but the context stopped (the browser or a call suspended it): the film is silent until a tap.
  const status: SoundStatus = routed && !running ? "lost" : !isPlain(settings) && !routed ? "tap" : "ok";
  return { settings, change, attach, status };
}

export function RoomSoundControls(props: {
  language: string;
  settings: SoundSettings;
  status: SoundStatus;
  onChange: (next: SoundSettings) => void;
}) {
  const text = getMessages(props.language as Language).nights.room.sound;
  const on = props.settings.call;
  const note = props.status === "lost" ? text.lost : props.status === "tap" ? text.tap : on ? text.on : text.off;
  return (
    <div data-room-sound className="flex flex-wrap items-start gap-x-4 gap-y-2">
      <button
        type="button"
        className="chip shrink-0 gap-2"
        aria-pressed={on}
        aria-describedby="room-sound-note"
        onClick={() => props.onChange({ call: !on })}
      >
        <LoudIcon className="size-5" />
        {text.call}
      </button>
      {/* One live region that stays put, so a change of message is read out. */}
      <p
        id="room-sound-note"
        role="status"
        className={`flex min-w-0 flex-1 basis-64 items-start gap-1.5 self-center text-sm ${props.status === "ok" ? "text-muted" : "font-semibold"}`}
      >
        {props.status === "lost" && <WarningIcon className="mt-px size-4 shrink-0" />}
        <span>{note}</span>
      </p>
    </div>
  );
}
