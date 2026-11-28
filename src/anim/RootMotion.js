import * as THREE from 'three';

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

/**
 * Splits a clip's root translation off from its pose.
 *
 * Unreal bakes locomotion displacement onto the root bone and then, at runtime,
 * feeds the per-frame root delta to the movement component instead of to the
 * mesh. We do the same thing here:
 *
 *   - the root translation curve is captured as an interpolant we can sample,
 *   - the curve *in the clip* is flattened to its t=0 value, so the visual pose
 *     no longer drifts away from the capsule.
 *
 * Flattening rather than deleting the track matters: three.js leaves a binding at
 * its last written value if no action drives it, so removing the track outright
 * would leave the root bone stuck wherever the previous clip put it.
 *
 * Clips whose root barely moves (all the in-place loops) are left completely
 * alone -- their small root bob is part of the authored motion.
 */
export class RootMotionTrack {
  constructor(clip, boneName = 'root', threshold = 0.02) {
    this.clipName = clip.name;
    this.duration = clip.duration;
    this.carries = false;
    this._interp = null;
    this.totalDelta = new THREE.Vector3();

    const trackName = `${boneName}.position`;
    const track = clip.tracks.find((t) => t.name === trackName);
    if (!track) return;

    const probe = track.clone().createInterpolant();
    const v0 = probe.evaluate(0);
    _a.set(v0[0], v0[1], v0[2]);
    const v1 = probe.evaluate(clip.duration);
    _b.set(v1[0], v1[1], v1[2]);
    this.totalDelta.copy(_b).sub(_a);

    if (this.totalDelta.length() < threshold) return;   // in-place clip

    this.carries = true;
    this._interp = track.clone().createInterpolant();

    // Flatten the visual track to its first key.
    const values = track.values;
    const stride = 3;
    for (let i = 0; i < values.length; i += stride) {
      values[i] = _a.x; values[i + 1] = _a.y; values[i + 2] = _a.z;
    }
  }

  /** Root displacement between two clip times, in the character's local space. */
  delta(fromTime, toTime, out) {
    out.set(0, 0, 0);
    if (!this.carries) return out;
    const a = this._interp.evaluate(Math.max(0, Math.min(this.duration, fromTime)));
    const ax = a[0], ay = a[1], az = a[2];
    const b = this._interp.evaluate(Math.max(0, Math.min(this.duration, toTime)));
    out.set(b[0] - ax, b[1] - ay, b[2] - az);
    return out;
  }
}
