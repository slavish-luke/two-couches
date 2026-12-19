/**
 * The watch room's limiter, run as an AudioWorklet: a true peak limiter with lookahead, which a
 * DynamicsCompressorNode is not (as a "limiter" at ratio 20 it let peaks through at +3.4 dBFS on a real
 * film with the call boost on, so loud scenes clipped).
 *
 * Per sample: the gain that would hold this sample under the ceiling, held as a moving minimum over the
 * lookahead, released slowly (instant attack), then box-smoothed over the lookahead; the sound is delayed
 * by the lookahead, so the gain is already down when a peak arrives. Every channel gets the same gain.
 * Plain JavaScript in a string: the worklet loads from a Blob URL, so it never passes through the build or
 * the service worker. `registerProcessor` is the only global it needs (tests shim it).
 */

export const LIMITER_NAME = "room-limiter";
/** The ceiling: −1 dBFS, linear. */
export const LIMITER_CEILING = 10 ** (-1 / 20);
export const LIMITER_LOOKAHEAD_S = 0.005;
export const LIMITER_RELEASE_S = 0.15;

export const LIMITER_SOURCE = `
class RoomLimiter extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    const rate = o.sampleRate || sampleRate;
    this.ceiling = o.ceiling || ${LIMITER_CEILING};
    this.n = Math.max(1, Math.round((o.lookahead || ${LIMITER_LOOKAHEAD_S}) * rate));
    this.release = 1 - Math.exp(-1 / ((o.release || ${LIMITER_RELEASE_S}) * rate));
    const n = this.n;
    // Moving minimum of the last n wanted gains: a deque of indices into a ring of n.
    this.want = new Float64Array(n);
    this.dq = new Int32Array(n);
    this.head = 0;
    this.size = 0;
    // Box average of the last n released gains.
    this.box = new Float64Array(n).fill(1);
    this.sum = n;
    this.g = 1;
    this.i = 0;
    // The sound, delayed by n - 1 samples, per channel (made when the channel count is known).
    this.delay = [];
    this.at = 0;
    this.sinceSum = 0;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const frames = output[0].length;
    const channels = output.length;
    const n = this.n;
    const d = n - 1;
    while (this.delay.length < channels) this.delay.push(new Float32Array(Math.max(1, d)));
    for (let f = 0; f < frames; f++) {
      let peak = 0;
      for (let c = 0; c < channels; c++) {
        const ch = input && input[c];
        const x = ch ? ch[f] : 0;
        const a = x < 0 ? -x : x;
        if (a > peak) peak = a;
      }
      const want = peak > this.ceiling ? this.ceiling / peak : 1;
      const slot = this.i % n;
      this.want[slot] = want;
      // Drop indices that left the window, then larger gains that can no longer be the minimum.
      while (this.size > 0 && this.dq[this.head] <= this.i - n) { this.head = (this.head + 1) % n; this.size--; }
      while (this.size > 0) {
        const last = this.dq[(this.head + this.size - 1) % n];
        if (this.want[last % n] >= want) this.size--; else break;
      }
      this.dq[(this.head + this.size) % n] = this.i;
      this.size++;
      const held = this.want[this.dq[this.head] % n];
      // Instant attack, slow release: never above the held gain.
      this.g = held < this.g ? held : this.g + (held - this.g) * this.release;
      this.sum += this.g - this.box[slot];
      this.box[slot] = this.g;
      // Re-add now and then so rounding can't creep.
      if (++this.sinceSum >= 65536) { this.sinceSum = 0; let s = 0; for (let k = 0; k < n; k++) s += this.box[k]; this.sum = s; }
      const gain = Math.min(1, this.sum / n);
      for (let c = 0; c < channels; c++) {
        const ch = input && input[c];
        const x = ch ? ch[f] : 0;
        let y = x;
        if (d > 0) { const line = this.delay[c]; y = line[this.at]; line[this.at] = x; }
        output[c][f] = y * gain;
      }
      if (d > 0) this.at = (this.at + 1) % d;
      this.i++;
    }
    return true;
  }
}
registerProcessor(${JSON.stringify(LIMITER_NAME)}, RoomLimiter);
`;
