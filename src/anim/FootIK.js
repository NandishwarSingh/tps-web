import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { GROUP } from '../char/Ragdoll.js';

const _A = new THREE.Vector3(), _B = new THREE.Vector3(), _C = new THREE.Vector3();
const _T = new THREE.Vector3(), _u = new THREE.Vector3(), _w = new THREE.Vector3();
const _axis = new THREE.Vector3(), _q = new THREE.Quaternion(), _pq = new THREE.Quaternion();
const _n = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const worldPos = (bone, out) => out.setFromMatrixPosition(bone.matrixWorld);

/** Rotate a bone by `q` expressed in world space, writing back its local quaternion. */
function rotateBoneWorld(bone, q) {
  bone.parent.getWorldQuaternion(_pq);
  // newLocal = parentWorld^-1 * q * parentWorld * local
  const local = bone.quaternion;
  const world = _pq.clone().multiply(local);
  const target = q.clone().multiply(world);
  bone.quaternion.copy(_pq.invert().multiply(target));
  bone.updateMatrixWorld(true);
}

/**
 * Analytic two-bone IK: bend the knee to the distance the target needs, then
 * swing the whole leg so the ankle lands on the target.
 *
 * Bending first and aiming second means the solve is exact in one pass -- no
 * iteration, no drift.
 */
function solveTwoBone(root, mid, end, target, poleAxis) {
  worldPos(root, _A); worldPos(mid, _B); worldPos(end, _C);
  const l1 = _A.distanceTo(_B);
  const l2 = _B.distanceTo(_C);
  if (l1 < 1e-5 || l2 < 1e-5) return;

  _T.copy(target);
  _u.copy(_T).sub(_A);
  let d = _u.length();
  const dMax = l1 + l2 - 1e-4;
  const dMin = Math.abs(l1 - l2) + 1e-4;
  if (d < 1e-5) return;
  if (d > dMax || d < dMin) {
    d = clamp(d, dMin, dMax);
    _T.copy(_A).addScaledVector(_u.normalize(), d);
  }

  // --- 1. knee angle ---------------------------------------------------
  // Interior angle at the knee, between (hip - knee) and (ankle - knee).
  const curB = _u.copy(_A).sub(_B).angleTo(_w.copy(_C).sub(_B));
  const wantB = Math.acos(clamp((l1 * l1 + l2 * l2 - d * d) / (2 * l1 * l2), -1, 1));

  _axis.crossVectors(_u.copy(_B).sub(_A), _w.copy(_C).sub(_B));
  if (_axis.lengthSq() < 1e-9) _axis.copy(poleAxis);      // dead-straight leg
  _axis.normalize();

  // Rotating the shin about this axis by +phi closes the knee, so the delta is
  // (current - wanted), not the other way round.
  rotateBoneWorld(mid, _q.setFromAxisAngle(_axis, curB - wantB));

  // --- 2. aim the leg at the target ------------------------------------
  worldPos(end, _C);
  _u.copy(_C).sub(_A);
  _w.copy(_T).sub(_A);
  if (_u.lengthSq() < 1e-10 || _w.lengthSq() < 1e-10) return;
  rotateBoneWorld(root, _q.setFromUnitVectors(_u.normalize(), _w.normalize()));
}

/**
 * Grounded foot IK.
 *
 * Per foot: raycast for the ground, plant the ankle at ground + ankle height,
 * and roll the foot onto the surface normal. The pelvis is lowered by the
 * deepest drop either foot needs, so a leg never has to over-extend to reach a
 * step below it -- the pelvis only ever moves down, never up, which is what
 * keeps the character from bobbing on flat ground.
 *
 * Stance feet are pinned and swing feet are left to the animation, blended by
 * how close the animated foot already is to the ground.
 */
export class FootIK {
  constructor({ RAPIER, world, bones, characterRoot }) {
    this.RAPIER = RAPIER;
    this.world = world;
    this.root = characterRoot;
    this.enabled = true;
    this.weight = 0;

    this.legs = ['l', 'r'].map((side) => ({
      side,
      thigh: bones.get(`thigh_${side}`),
      calf: bones.get(`calf_${side}`),
      foot: bones.get(`foot_${side}`),
      toe: bones.get(`ball_${side}`),
      alpha: 0,
      groundY: 0,
      normal: new THREE.Vector3(0, 1, 0),
      hit: false,
    }));
    this.pelvis = bones.get('pelvis');
    this.pelvisOffset = 0;

    // Ankle height above the sole, taken from the bind pose.
    this.root.updateMatrixWorld(true);
    worldPos(this.legs[0].foot, _A);
    this.ankleHeight = Math.max(0.02, _A.y - this.root.position.y);
    this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  }

  /** @param {number} target 0..1 -- how much IK authority to apply this frame */
  update(dt, target) {
    const K = CONFIG.footIK;
    this.weight += (target - this.weight) * (1 - Math.exp(-K.blendRate * dt));
    if (!this.enabled || this.weight < 1e-3) {
      this.pelvisOffset *= Math.exp(-K.blendRate * dt);
      this._applyPelvis();
      return;
    }

    this.root.updateMatrixWorld(true);

    // --- probe the ground under each foot --------------------------------
    let deepest = 0;
    for (const leg of this.legs) {
      worldPos(leg.foot, _A);
      const originY = this.root.position.y + K.probeUp;
      this.ray.origin = { x: _A.x, y: originY, z: _A.z };
      this.ray.dir = { x: 0, y: -1, z: 0 };
      const hit = this.world.castRayAndGetNormal(
        this.ray, K.probeUp + K.probeDown, true, undefined, GROUP.CHARACTER,
      );
      leg.hit = !!hit;
      if (hit) {
        leg.groundY = originY - hit.timeOfImpact;
        leg.normal.set(hit.normal.x, hit.normal.y, hit.normal.z);
        if (leg.normal.lengthSq() < 1e-6) leg.normal.set(0, 1, 0);
      } else {
        leg.groundY = this.root.position.y;
        leg.normal.set(0, 1, 0);
      }

      // Plant only while the animated foot is near the floor; leave the swing leg alone.
      const above = _A.y - (leg.groundY + this.ankleHeight);
      leg.alpha = 1 - THREE.MathUtils.smoothstep(above, K.plantRange[0], K.plantRange[1]);
      leg.alpha = clamp(leg.alpha, 0, 1) * this.weight;

      // Pelvis drop is measured against the character's base plane, NOT against
      // the animated foot: a lifted swing foot is "above the ground" every stride
      // and would otherwise haul the pelvis down on perfectly flat ground.
      const groundDelta = leg.groundY - this.root.position.y;
      if (leg.hit && groundDelta < deepest) deepest = groundDelta;
    }

    // --- pelvis: only ever move down -------------------------------------
    const wantOffset = clamp(deepest, -K.maxPelvisDrop, 0);
    this.pelvisOffset += (wantOffset - this.pelvisOffset) * (1 - Math.exp(-K.pelvisRate * dt));
    this._applyPelvis();
    this.root.updateMatrixWorld(true);

    // --- solve each leg ---------------------------------------------------
    for (const leg of this.legs) {
      if (leg.alpha < 1e-3) continue;
      worldPos(leg.foot, _A);
      const targetY = leg.groundY + this.ankleHeight;
      _T.set(_A.x, Math.max(THREE.MathUtils.lerp(_A.y, targetY, leg.alpha), targetY), _A.z);

      // Knee points along the character's forward.
      _axis.set(Math.sin(this.root.rotation.y), 0, Math.cos(this.root.rotation.y)).cross(_up).normalize();
      solveTwoBone(leg.thigh, leg.calf, leg.foot, _T, _axis);

      // Roll the foot onto the surface.
      if (leg.hit && leg.normal.y > 0.3) {
        _n.copy(leg.normal);
        const blend = leg.alpha * K.normalWeight;
        _u.copy(_up).lerp(_n, blend).normalize();
        rotateBoneWorld(leg.foot, _q.setFromUnitVectors(_up, _u));
      }
    }
  }

  /**
   * Offset the pelvis vertically in WORLD space.
   *
   * The pelvis's local axes are not world axes -- the root bone carries the
   * glTF Z-up -> Y-up correction, so the pelvis's local +Z is world up and
   * writing to `.position.y` would shove it sideways. Rotate the world offset
   * into the parent's frame instead. Called exactly once per frame, straight
   * after the mixer has written the animated pelvis position, so it stays
   * additive without accumulating.
   */
  _applyPelvis() {
    if (Math.abs(this.pelvisOffset) < 1e-6) return;
    this.pelvis.parent.getWorldQuaternion(_pq);
    _u.set(0, this.pelvisOffset, 0).applyQuaternion(_pq.invert());
    this.pelvis.position.add(_u);
    this.pelvis.updateMatrixWorld(true);
  }

  /** Let the animation take the pelvis back (used when a ragdoll takes over). */
  reset() {
    this.pelvisOffset = 0;
    this.weight = 0;
  }
}
