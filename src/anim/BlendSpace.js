import * as THREE from 'three';

/**
 * A grid blend space, modelled on Unreal's UBlendSpace.
 *
 * Samples sit on a rectangular grid in a 1D or 2D parameter space. Sampling
 * bilinearly interpolates the weights of the (up to) four bracketing samples,
 * every sample's AnimationAction plays continuously, and the weights are pushed
 * into the mixer via setEffectiveWeight.
 *
 * Two details are what make it look right rather than merely work:
 *
 *  1. Phase synchronisation. All samples share one normalised phase [0,1) that
 *     advances by dt / (weighted mean of clip durations). Each action's `time`
 *     is then driven directly from that phase. Without this, walk and jog run at
 *     independent rates and the blended pose shows two sets of legs fighting.
 *     This is Unreal's sync-group behaviour.
 *
 *  2. Play-rate warping. When the requested speed sits outside the sample range
 *     the phase advance is scaled so the feet still track the ground.
 */
export class BlendSpace {
  /**
   * @param {THREE.AnimationMixer} mixer
   * @param {Object} opts
   * @param {string} opts.name
   * @param {Array<{action: THREE.AnimationAction, x: number, y?: number, authored?: number}>} opts.samples
   * @param {[number,number]} [opts.warpRange]
   */
  constructor(mixer, { name, samples, warpRange = [1, 1] }) {
    this.mixer = mixer;
    this.name = name;
    this.warpRange = warpRange;
    this.phase = 0;
    this.weight = 0;          // overall weight of this blend space in the graph
    this.playRate = 1;

    this.samples = samples.map((s) => ({
      action: s.action,
      x: s.x,
      y: s.y ?? 0,
      authored: s.authored ?? s.x,
      phaseOffset: s.phaseOffset ?? 0,
      weight: 0,
    }));

    // Build the grid axes.
    const uniq = (vals) => [...new Set(vals.map((v) => +v.toFixed(5)))].sort((a, b) => a - b);
    this.xs = uniq(this.samples.map((s) => s.x));
    this.ys = uniq(this.samples.map((s) => s.y));
    this.is2D = this.ys.length > 1;

    // grid[yIndex][xIndex] -> sample
    this.grid = this.ys.map((y) =>
      this.xs.map((x) => this.samples.find((s) => Math.abs(s.x - x) < 1e-4 && Math.abs(s.y - y) < 1e-4) ?? null),
    );
    for (let j = 0; j < this.ys.length; j++) {
      for (let i = 0; i < this.xs.length; i++) {
        if (!this.grid[j][i]) {
          throw new Error(`BlendSpace "${name}": no sample at grid cell (x=${this.xs[i]}, y=${this.ys[j]}). ` +
            `A grid blend space needs a sample at every intersection.`);
        }
      }
    }

    for (const s of this.samples) {
      s.action.reset();
      s.action.setLoop(THREE.LoopRepeat, Infinity);
      s.action.clampWhenFinished = false;
      s.action.enabled = true;
      s.action.setEffectiveWeight(0);
      s.action.play();
      // We drive `time` ourselves from the shared phase.
      s.action.paused = true;
    }
  }

  /** Bracketing index + fraction for value `v` within sorted `axis`. */
  static _bracket(axis, v) {
    if (axis.length === 1) return { i0: 0, i1: 0, t: 0 };
    if (v <= axis[0]) return { i0: 0, i1: 0, t: 0 };
    if (v >= axis[axis.length - 1]) return { i0: axis.length - 1, i1: axis.length - 1, t: 0 };
    let i = 0;
    while (i < axis.length - 2 && v > axis[i + 1]) i++;
    const span = axis[i + 1] - axis[i];
    return { i0: i, i1: i + 1, t: span > 1e-6 ? (v - axis[i]) / span : 0 };
  }

  /**
   * @param {number} dt
   * @param {number} x   position on the X axis (for locomotion: ground speed in m/s)
   * @param {number} [y]
   * @param {number} [overallWeight] 0..1 weight of the whole blend space
   */
  update(dt, x, y = 0, overallWeight = 1) {
    this.weight = overallWeight;
    this.inputX = x;
    this.inputY = y;

    const bx = BlendSpace._bracket(this.xs, x);
    const by = BlendSpace._bracket(this.ys, y);

    for (const s of this.samples) s.weight = 0;

    const put = (j, i, w) => { if (w > 0) this.grid[j][i].weight += w; };
    const wx0 = 1 - bx.t, wx1 = bx.t;
    const wy0 = 1 - by.t, wy1 = by.t;
    put(by.i0, bx.i0, wx0 * wy0);
    if (bx.i1 !== bx.i0) put(by.i0, bx.i1, wx1 * wy0);
    if (by.i1 !== by.i0) {
      put(by.i1, bx.i0, wx0 * wy1);
      if (bx.i1 !== bx.i0) put(by.i1, bx.i1, wx1 * wy1);
    }

    // Weighted mean duration + weighted mean authored speed across active samples.
    let meanDur = 0, meanAuthored = 0, totalW = 0;
    for (const s of this.samples) {
      if (s.weight <= 0) continue;
      meanDur += s.weight * s.action.getClip().duration;
      meanAuthored += s.weight * s.authored;
      totalW += s.weight;
    }
    if (totalW > 1e-6) { meanDur /= totalW; meanAuthored /= totalW; }

    // Play-rate warp: only bites when the request falls outside the sample range,
    // because inside it the bilinear blend reproduces the input exactly.
    let warp = 1;
    if (meanAuthored > 0.05 && x > 0.05) {
      warp = THREE.MathUtils.clamp(x / meanAuthored, this.warpRange[0], this.warpRange[1]);
    }
    this.playRate = warp;

    if (meanDur > 1e-5) {
      this.phase += (dt * warp) / meanDur;
      this.phase -= Math.floor(this.phase);
    }

    for (const s of this.samples) {
      const w = s.weight * overallWeight;
      s.action.setEffectiveWeight(w);
      s.action.enabled = w > 1e-4;
      // Shared phase -> per-clip time, offset so every clip sits on the same
      // gait event at the same phase. This is the sync group + sync markers.
      const ph = (this.phase + s.phaseOffset) % 1;
      s.action.time = (ph < 0 ? ph + 1 : ph) * s.action.getClip().duration;
    }

    this.meanDuration = meanDur;
  }

  /** Zero every sample (used when the graph leaves this node). */
  mute() {
    this.weight = 0;
    for (const s of this.samples) { s.weight = 0; s.action.setEffectiveWeight(0); s.action.enabled = false; }
  }

  debugWeights() {
    return this.samples
      .filter((s) => s.weight > 1e-3)
      .map((s) => ({ name: s.action.getClip().name, w: s.weight }));
  }
}
