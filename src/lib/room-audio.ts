/**
 * The watch room's own sound controls: a boost past 100% and a "clear voices" (night) mode, through the
 * Web Audio API. Per device in localStorage and never sent to the partner: only play, pause and seek are
 * shared. Made for FaceTime on the same Mac, which turns every other app down during a call.
 *
 *   <video> -> MediaElementSource -> night compressor (bypassed when off) -> gain (boost) -> limiter -> out
 *
 * `video.volume` (the player's own slider and mute) still sets 0–100%; the gain only adds the boost.
 * A routed element is heard only through the graph, so it is routed only into a context that is already
 * running (made or woken in a tap). Until then, and with the default settings, the film plays as before.
 */

export const BOOST_MIN = 1;
export const BOOST_MAX = 3;
export const BOOST_STEP = 0.1;
/** Make-up gain while night mode is on (+6 dB), on top of the boost. */
export const NIGHT_MAKEUP = 2;
/** How quickly a change of gain settles (s): quick, without zipper noise. */
const GAIN_SMOOTHING_S = 0.05;
const STORAGE_KEY = "room-sound";

type CompressorSettings = { threshold: number; knee: number; ratio: number; attack: number; release: number };
export const NIGHT: CompressorSettings = { threshold: -24, knee: 30, ratio: 4, attack: 0.003, release: 0.25 };
/** The night compressor when night mode is off: ratio 1 changes nothing, and no rewiring means no click. */
export const NIGHT_OFF: CompressorSettings = { threshold: 0, knee: 0, ratio: 1, attack: 0.003, release: 0.25 };
export const LIMITER: CompressorSettings = { threshold: -2, knee: 0, ratio: 20, attack: 0.001, release: 0.1 };

export type SoundSettings = { boost: number; night: boolean };
export const DEFAULT_SOUND: SoundSettings = { boost: 1, night: false };

/** A boost on the slider's steps, within 1–3. */
export function cleanBoost(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return BOOST_MIN;
  const stepped = Math.round(n / BOOST_STEP) * BOOST_STEP;
  return Math.min(BOOST_MAX, Math.max(BOOST_MIN, Number(stepped.toFixed(1))));
}

export function cleanSound(raw: unknown): SoundSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_SOUND;
  const r = raw as Record<string, unknown>;
  return { boost: cleanBoost(r.boost), night: r.night === true };
}

/** Today's sound: nothing for the graph to do. */
export function isPlain(s: SoundSettings): boolean {
  return s.boost === BOOST_MIN && !s.night;
}

export function gainFor(s: SoundSettings): number {
  return s.boost * (s.night ? NIGHT_MAKEUP : 1);
}

export function loadSound(): SoundSettings {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved ? cleanSound(JSON.parse(saved)) : DEFAULT_SOUND;
  } catch {
    return DEFAULT_SOUND;
  }
}

export function saveSound(s: SoundSettings): void {
  try {
    if (isPlain(s)) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    // Private mode or full storage: the setting lasts until the page closes.
  }
}

type Graph = { night: DynamicsCompressorNode; gain: GainNode };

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
      this.ctx.addEventListener("statechange", () => {
        const state = this.ctx?.state;
        if (state) for (const fn of this.listeners) fn(state);
      });
    }
    if (this.ctx.state !== "running") await this.ctx.resume().catch(() => {});
    return this.ctx.state === "running";
  }

  isRouted(el: HTMLMediaElement | null): boolean {
    return !!el && this.graphs.has(el);
  }

  /** Route the element through the graph, once, and only into a running context. Says whether it's routed. */
  attach(el: HTMLMediaElement | null): boolean {
    if (!el) return false;
    if (this.graphs.has(el)) return true;
    const ctx = this.ctx;
    if (!ctx || ctx.state !== "running") return false;
    try {
      const source = ctx.createMediaElementSource(el);
      const night = ctx.createDynamicsCompressor();
      const gain = ctx.createGain();
      const limiter = ctx.createDynamicsCompressor();
      set(limiter, LIMITER, ctx.currentTime);
      source.connect(night).connect(gain).connect(limiter).connect(ctx.destination);
      const graph = { night, gain };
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
    set(graph.night, this.settings.night ? NIGHT : NIGHT_OFF, at);
    const gain = gainFor(this.settings);
    if (now) graph.gain.gain.setValueAtTime(gain, at);
    else graph.gain.gain.setTargetAtTime(gain, at, GAIN_SMOOTHING_S);
  }

  /** Close when the room goes; a remount straight after (React Strict Mode) keeps it. */
  release(): void {
    clearTimeout(this.closing);
    this.closing = setTimeout(() => {
      void this.ctx?.close().catch(() => {});
      this.ctx = null;
    }, 0);
  }

  keep(): void {
    clearTimeout(this.closing);
  }
}
