/**
 * The watch room's "On a call" sound, through the Web Audio API: one switch for when a call on the same
 * computer turns the film down (FaceTime on a Mac ducks every other app by about 26 dB on the device the
 * call uses, for the whole call). Per device in localStorage and never sent to the partner: only play,
 * pause and seek are shared.
 *
 *   <video> -> MediaElementSource -> voice squeeze (bypassed when off) -> gain -> lookahead limiter -> out
 *
 * On: the squeeze (threshold −24, ratio 4) evens out the film, +18 dB lifts it, and the limiter holds every
 * peak at −1 dBFS. Measured on a real film (stereo AAC, −16.6 LUFS): dialogue +11.3 dB, explosions still
 * 2.8 dB above it, no clipping. `video.volume` (the player's own slider and mute) still sets 0–100%.
 * A routed element is heard only through the graph, so it is routed only into a context that is already
 * running (made or woken in a tap) with the limiter loaded. Until then, and with the switch off, the film
 * plays as before.
 */

import { LIMITER_CEILING, LIMITER_LOOKAHEAD_S, LIMITER_NAME, LIMITER_RELEASE_S, LIMITER_SOURCE } from "./room-limiter";

/** The lift while on a call: +18 dB. */
export const CALL_GAIN = 10 ** (18 / 20);
/** If the browser can't run the worklet limiter: a compressor stands in, so stay well under it (+9 dB). */
export const FALLBACK_GAIN = 10 ** (9 / 20);
/** How quickly a change of gain settles (s): quick, without zipper noise. */
const GAIN_SMOOTHING_S = 0.05;
/** A film first routed with the switch already on (saved from an earlier night) fades up, never jumps (s). */
const FADE_IN_S = 1.5;
const STORAGE_KEY = "room-call";
/** The two controls this switch replaced (Louder and Clear voices): either one on turns it on, once. */
const OLD_KEY = "room-sound";

type CompressorSettings = { threshold: number; knee: number; ratio: number; attack: number; release: number };
export const SQUEEZE: CompressorSettings = { threshold: -24, knee: 30, ratio: 4, attack: 0.003, release: 0.25 };
/** The squeeze when off: ratio 1 changes nothing, and no rewiring means no click. */
export const SQUEEZE_OFF: CompressorSettings = { threshold: 0, knee: 0, ratio: 1, attack: 0.003, release: 0.25 };
/** Only when the worklet can't load. Not a true limiter: hence the smaller lift. */
const FALLBACK_LIMITER: CompressorSettings = { threshold: -6, knee: 0, ratio: 20, attack: 0.001, release: 0.1 };

export type SoundSettings = { call: boolean };
export const DEFAULT_SOUND: SoundSettings = { call: false };

export function cleanSound(raw: unknown): SoundSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_SOUND;
  return { call: (raw as Record<string, unknown>).call === true };
}

/** Today's sound: nothing for the graph to do. */
export function isPlain(s: SoundSettings): boolean {
  return !s.call;
}

export function loadSound(): SoundSettings {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) return cleanSound(JSON.parse(saved));
    const old = localStorage.getItem(OLD_KEY);
    if (old) {
      localStorage.removeItem(OLD_KEY);
      const o = JSON.parse(old) as { boost?: unknown; night?: unknown } | null;
      const was = { call: !!o && ((typeof o.boost === "number" && o.boost > 1) || o.night === true) };
      saveSound(was);
      return was;
    }
  } catch {
    // Unreadable: start plain.
  }
  return DEFAULT_SOUND;
}

export function saveSound(s: SoundSettings): void {
  try {
    if (isPlain(s)) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    // Private mode or full storage: the setting lasts until the page closes.
  }
}

type Graph = { squeeze: DynamicsCompressorNode; gain: GainNode; worklet: boolean };
type LimiterState = "loading" | "ready" | "refused";

function set(node: DynamicsCompressorNode, s: CompressorSettings, at: number) {
  node.threshold.setValueAtTime(s.threshold, at);
  node.knee.setValueAtTime(s.knee, at);
  node.ratio.setValueAtTime(s.ratio, at);
  node.attack.setValueAtTime(s.attack, at);
  node.release.setValueAtTime(s.release, at);
}

/** One per room: one AudioContext, and one graph per <video> element (a source can be made only once). */
export class RoomSound {
  private ctx: AudioContext | null = null;
  private limiter: Promise<void> | null = null;
  private limiterState: LimiterState = "loading";
  private graphs = new WeakMap<HTMLMediaElement, Graph>();
  private settings: SoundSettings = DEFAULT_SOUND;
  private closing: ReturnType<typeof setTimeout> | undefined;

  /** The context's state: null before the first tap that needed it. */
  get state(): AudioContextState | null {
    return this.ctx?.state ?? null;
  }

  private listeners = new Set<(state: AudioContextState) => void>();

  /** Hear the context's new state (the browser can suspend it, e.g. when a call takes the sound). */
  listen(fn: (state: AudioContextState) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Inside a tap or key press only: make the context, or wake it. Resolves whether it is running. */
  async wake(): Promise<boolean> {
    if (!this.ctx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return false;
      try {
        this.ctx = new Ctor();
      } catch {
        return false;
      }
      const ctx = this.ctx;
      ctx.addEventListener("statechange", () => {
        for (const fn of this.listeners) fn(ctx.state);
      });
      this.limiterState = "loading";
      this.limiter = loadLimiter(ctx).then((ok) => {
        if (this.ctx === ctx) this.limiterState = ok ? "ready" : "refused";
      });
    }
    const ctx = this.ctx;
    // Resume first, while the tap still counts; the module loads alongside.
    if (ctx.state !== "running") await ctx.resume().catch(() => {});
    await this.limiter;
    return this.ctx === ctx && ctx.state === "running";
  }

  isRouted(el: HTMLMediaElement | null): boolean {
    return !!el && this.graphs.has(el);
  }

  /** Route the element through the graph, once, and only into a running context with its limiter settled. */
  attach(el: HTMLMediaElement | null): boolean {
    if (!el) return false;
    if (this.graphs.has(el)) return true;
    const ctx = this.ctx;
    if (!ctx || ctx.state !== "running" || this.limiterState === "loading") return false;
    try {
      const worklet = this.limiterState === "ready";
      let limiter: AudioNode;
      if (worklet) {
        limiter = new AudioWorkletNode(ctx, LIMITER_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          // 5.1 films fold down to stereo here, as the speakers would.
          channelCount: 2,
          channelCountMode: "explicit",
          channelInterpretation: "speakers",
          processorOptions: { ceiling: LIMITER_CEILING, lookahead: LIMITER_LOOKAHEAD_S, release: LIMITER_RELEASE_S, sampleRate: ctx.sampleRate },
        });
      } else {
        const fallback = ctx.createDynamicsCompressor();
        set(fallback, FALLBACK_LIMITER, ctx.currentTime);
        limiter = fallback;
      }
      const source = ctx.createMediaElementSource(el);
      const squeeze = ctx.createDynamicsCompressor();
      const gain = ctx.createGain();
      source.connect(squeeze).connect(gain).connect(limiter).connect(ctx.destination);
      const graph = { squeeze, gain, worklet };
      this.graphs.set(el, graph);
      this.tune(graph, true);
      return true;
    } catch {
      // Already routed elsewhere, or the browser refuses: it keeps playing as it was.
      return false;
    }
  }

  /** New settings for every routed element (only the current one exists in practice). */
  apply(s: SoundSettings, el: HTMLMediaElement | null): void {
    this.settings = s;
    const graph = el ? this.graphs.get(el) : undefined;
    if (graph) this.tune(graph, false);
  }

  private tune(graph: Graph, now: boolean) {
    const ctx = this.ctx;
    if (!ctx) return;
    const at = ctx.currentTime;
    const on = this.settings.call;
    set(graph.squeeze, on ? SQUEEZE : SQUEEZE_OFF, at);
    const gain = on ? (graph.worklet ? CALL_GAIN : FALLBACK_GAIN) : 1;
    if (now) {
      graph.gain.gain.setValueAtTime(1, at);
      if (gain !== 1) graph.gain.gain.linearRampToValueAtTime(gain, at + FADE_IN_S);
    } else {
      graph.gain.gain.cancelScheduledValues(at);
      graph.gain.gain.setTargetAtTime(gain, at, GAIN_SMOOTHING_S);
    }
  }

  /** Close when the room goes; a remount straight after (React Strict Mode) keeps it. */
  release(): void {
    clearTimeout(this.closing);
    this.closing = setTimeout(() => {
      void this.ctx?.close().catch(() => {});
      this.ctx = null;
      this.limiter = null;
      this.limiterState = "loading";
    }, 0);
  }

  keep(): void {
    clearTimeout(this.closing);
  }
}

/** Load the limiter into this context. False when the browser has no AudioWorklet or refuses the module. */
async function loadLimiter(ctx: AudioContext): Promise<boolean> {
  if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined") return false;
  const url = URL.createObjectURL(new Blob([LIMITER_SOURCE], { type: "text/javascript" }));
  try {
    await ctx.audioWorklet.addModule(url);
    return true;
  } catch {
    return false;
  } finally {
    URL.revokeObjectURL(url);
  }
}
