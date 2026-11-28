import * as THREE from 'three';
import { RootMotionTrack } from './RootMotion.js';

const _tmp = new THREE.Vector3();

/** Base node in the graph. */
class AnimState {
  constructor(name) { this.name = name; this.weight = 0; }
  enter() {}
  exit() {}
  update(/* dt, weight, ctx */) {}
  postUpdate(/* dt, out */) { return null; }
  get finished() { return false; }
  get normalizedTime() { return 0; }
}

/** A node wrapping a BlendSpace. */
export class BlendSpaceState extends AnimState {
  constructor(name, blendSpace, readAxes) {
    super(name);
    this.blendSpace = blendSpace;
    this.readAxes = readAxes ?? ((ctx) => [ctx.speed, 0]);
  }
  enter() { this.blendSpace.phase = 0; }
  exit() { this.blendSpace.mute(); }
  update(dt, weight, ctx) {
    const [x, y] = this.readAxes(ctx);
    this.blendSpace.update(dt, x, y, weight);
  }
}

/** A node playing a single clip, optionally consuming its root motion. */
export class ClipState extends AnimState {
  constructor(name, action, { loop = false, timeScale = 1, rootMotion = null, lockMovement = false } = {}) {
    super(name);
    this.action = action;
    this.loop = loop;
    this.timeScale = timeScale;
    this.rootMotion = rootMotion;
    this.lockMovement = lockMovement;
    this._prevTime = 0;
    this.duration = action.getClip().duration;
  }
  enter() {
    const a = this.action;
    a.reset();
    a.paused = false;
    a.setLoop(this.loop ? THREE.LoopRepeat : THREE.LoopOnce, this.loop ? Infinity : 1);
    a.clampWhenFinished = !this.loop;
    a.setEffectiveTimeScale(this.timeScale);
    a.setEffectiveWeight(0);
    a.enabled = true;
    a.play();
    this._prevTime = 0;
  }
  exit() { this.action.setEffectiveWeight(0); this.action.enabled = false; this.action.stop(); }
  update(dt, weight) {
    this.action.setEffectiveWeight(weight);
    this.action.enabled = weight > 1e-4;
  }
  /** Called after mixer.update, when action.time has advanced. */
  postUpdate(dt, out) {
    const t = this.action.time;
    if (this.rootMotion?.carries) {
      this.rootMotion.delta(this._prevTime, t, out);
      this._prevTime = t;
      return out;
    }
    this._prevTime = t;
    return null;
  }
  get finished() { return !this.loop && this.action.time >= this.duration - 1e-4; }
  get normalizedTime() { return this.duration > 0 ? this.action.time / this.duration : 0; }
}

/**
 * A tiny state machine with crossfades, sitting on top of one AnimationMixer.
 *
 * During a transition both the outgoing and incoming node are updated with
 * complementary weights, so a blend space can cross-fade into a one-shot clip and
 * back without either side popping. Root motion is likewise blended by weight,
 * which is what stops a dodge roll from snapping forward on frame one.
 */
export class AnimGraph {
  constructor(mixer) {
    this.mixer = mixer;
    this.states = new Map();
    this.active = null;
    this.prev = null;
    this.blendT = 1;
    this.blendDur = 0.2;
    this.rootMotionDelta = new THREE.Vector3();
    this.onStateChange = null;
  }

  add(state) { this.states.set(state.name, state); return state; }
  get(name) { return this.states.get(name); }

  play(name, fade = 0.2, { restart = false } = {}) {
    const next = this.states.get(name);
    if (!next) throw new Error(`AnimGraph: unknown state "${name}"`);
    if (this.active === next && !restart) return false;

    if (this.prev && this.prev !== next) this.prev.exit();
    this.prev = this.active;
    this.active = next;
    next.enter();
    this.blendDur = Math.max(1e-4, fade);
    this.blendT = fade <= 1e-4 ? 1 : 0;
    if (this.prev === next) this.prev = null;
    this.onStateChange?.(name);
    return true;
  }

  update(dt, ctx) {
    if (this.blendT < 1) {
      this.blendT = Math.min(1, this.blendT + dt / this.blendDur);
      if (this.blendT >= 1 && this.prev) { this.prev.exit(); this.prev = null; }
    }
    // Smoothstep the blend so transitions ease rather than ramp linearly.
    const t = this.blendT;
    const s = t * t * (3 - 2 * t);
    if (this.prev) this.prev.update(dt, 1 - s, ctx);
    if (this.active) this.active.update(dt, this.prev ? s : 1, ctx);
    this._blendWeight = this.prev ? s : 1;
  }

  /** Run after mixer.update(dt); returns the frame's blended root-motion delta. */
  postUpdate(dt) {
    this.rootMotionDelta.set(0, 0, 0);
    const w = this._blendWeight ?? 1;
    if (this.prev) {
      const d = this.prev.postUpdate(dt, _tmp);
      if (d) this.rootMotionDelta.addScaledVector(d, 1 - w);
    }
    if (this.active) {
      const d = this.active.postUpdate(dt, _tmp);
      if (d) this.rootMotionDelta.addScaledVector(d, this.prev ? w : 1);
    }
    return this.rootMotionDelta;
  }

  get activeName() { return this.active?.name ?? '-'; }
  get transitioning() { return this.blendT < 1; }
}

export { AnimState, RootMotionTrack };
