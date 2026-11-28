import * as THREE from 'three';
import { CONFIG } from '../config.js';

export const GROUP = {
  // (membership << 16) | filter
  WORLD: (0x0001 << 16) | 0xffff,
  CHARACTER: (0x0004 << 16) | 0x0001,
  // Limbs collide with the world AND with each other; adjacent pairs are
  // excluded per-joint via setContactsEnabled(false), so only non-neighbouring
  // parts interact -- that is what stops an arm sinking through the chest.
  RAGDOLL: (0x0002 << 16) | 0x0003,
};

/**
 * Physics-driven ragdoll built from the animated skeleton.
 *
 * Bodies are created from whatever pose the character is in at the moment of
 * death, so the doll inherits the animation's silhouette and the character's
 * velocity instead of snapping to a T-pose.
 *
 * Frame convention: every rigid body is created with the *same* orientation
 * (the character's yaw) and the capsule is rotated inside the body to line up
 * with its bone. Rapier's revolute joints take a single hinge axis shared by
 * both bodies, so giving the bodies a common frame is what makes elbows and
 * knees hinge on a sane axis -- and it puts each joint's zero angle exactly at
 * the captured pose, which is why the limits below are relative to that pose.
 */

/**
 * bone, tip bone (defines length + direction), capsule radius, share of body mass,
 * and `stiff` -- a per-joint multiplier on the muscle gains.
 *
 * The stiffness spread is what stops the doll reading as a puppet. Rapier's
 * spherical joints carry no cone limit, so nothing but muscle tone prevents a
 * head folding into its own chest or a thigh hinging up through the pelvis. The
 * neck and spine resist hard, the shoulders barely at all -- roughly how a real
 * body behaves when it goes slack.
 */
const PARTS = [
  { key: 'hips',       bone: 'pelvis',     tip: 'spine_02', radius: 0.125, mass: 0.145, stiff: 1.6 },
  { key: 'chest',      bone: 'spine_02',   tip: 'neck_01',  radius: 0.145, mass: 0.290, stiff: 2.2 },
  { key: 'head',       bone: 'Head',       tip: null,       radius: 0.105, mass: 0.075, length: 0.20, dirFrom: 'neck_01', stiff: 3.4 },
  { key: 'upperarm_l', bone: 'upperarm_l', tip: 'lowerarm_l', radius: 0.052, mass: 0.028, stiff: 0.9 },
  { key: 'lowerarm_l', bone: 'lowerarm_l', tip: 'hand_l',     radius: 0.045, mass: 0.020, stiff: 0.7 },
  { key: 'upperarm_r', bone: 'upperarm_r', tip: 'lowerarm_r', radius: 0.052, mass: 0.028, stiff: 0.9 },
  { key: 'lowerarm_r', bone: 'lowerarm_r', tip: 'hand_r',     radius: 0.045, mass: 0.020, stiff: 0.7 },
  { key: 'thigh_l',    bone: 'thigh_l',    tip: 'calf_l',     radius: 0.082, mass: 0.100, stiff: 1.5 },
  { key: 'calf_l',     bone: 'calf_l',     tip: 'foot_l',     radius: 0.065, mass: 0.046, stiff: 1.0 },
  { key: 'foot_l',     bone: 'foot_l',     tip: 'ball_l',     radius: 0.045, mass: 0.014, stiff: 0.6 },
  { key: 'thigh_r',    bone: 'thigh_r',    tip: 'calf_r',     radius: 0.082, mass: 0.100, stiff: 1.5 },
  { key: 'calf_r',     bone: 'calf_r',     tip: 'foot_r',     radius: 0.065, mass: 0.046, stiff: 1.0 },
  { key: 'foot_r',     bone: 'foot_r',     tip: 'ball_r',     radius: 0.045, mass: 0.014, stiff: 0.6 },
];

// parent, child, type, anchor bone, [limits] (radians, relative to the captured pose)
const JOINTS = [
  ['hips', 'chest', 'spherical', 'spine_02'],
  ['chest', 'head', 'spherical', 'Head'],
  ['chest', 'upperarm_l', 'spherical', 'upperarm_l'],
  ['chest', 'upperarm_r', 'spherical', 'upperarm_r'],
  ['upperarm_l', 'lowerarm_l', 'revolute', 'lowerarm_l', [-2.35, 0.30]],
  ['upperarm_r', 'lowerarm_r', 'revolute', 'lowerarm_r', [-2.35, 0.30]],
  ['hips', 'thigh_l', 'spherical', 'thigh_l'],
  ['hips', 'thigh_r', 'spherical', 'thigh_r'],
  ['thigh_l', 'calf_l', 'revolute', 'calf_l', [-0.30, 2.35]],
  ['thigh_r', 'calf_r', 'revolute', 'calf_r', [-0.30, 2.35]],
  ['calf_l', 'foot_l', 'revolute', 'foot_l', [-0.7, 0.7]],
  ['calf_r', 'foot_r', 'revolute', 'foot_r', [-0.7, 0.7]],
];

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _scale = new THREE.Vector3();
const _q2 = new THREE.Quaternion();
const _pv = new THREE.Vector3();
const _pq = new THREE.Quaternion();
const _tq = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

export class Ragdoll {
  /**
   * @param {Object} RAPIER
   * @param {Object} world
   * @param {THREE.Object3D} model  root of the skinned character
   * @param {Map<string,THREE.Bone>} bones
   */
  constructor(RAPIER, world, model, bones, scene) {
    this.RAPIER = RAPIER;
    this.world = world;
    this.model = model;
    this.bones = bones;
    this.scene = scene;
    this.active = false;
    this.parts = new Map();
    this.joints = [];
    this.order = [];
    this.debugGroup = null;
    this._settleTimer = 0;
    this.elapsed = 0;
    this.flavour = null;
    this.mode = 'limp';          // 'limp' | 'active'
    this.physicsWeight = 1;      // how much of the simulated pose is rendered

    const totalShare = PARTS.reduce((a, p) => a + p.mass, 0);
    this._massScale = CONFIG.ragdoll.totalMass / totalShare;

    for (const p of PARTS) {
      if (!bones.has(p.bone)) throw new Error(`Ragdoll: skeleton has no bone "${p.bone}"`);
    }
  }

  /** World-space position of a bone's origin. */
  _bonePos(name, out) {
    return out.setFromMatrixPosition(this.bones.get(name).matrixWorld);
  }

  /**
   * Build bodies + joints from the current pose.
   * @param {THREE.Quaternion} frameQuat  orientation shared by every body
   * @param {THREE.Vector3} inheritVel
   */
  build(frameQuat, inheritVel = new THREE.Vector3(), mode = 'limp') {
    this.mode = mode;
    this.physicsWeight = mode === 'limp' ? 1 : 0;
    const { RAPIER, world } = this;
    this.model.updateMatrixWorld(true);
    this.frameQuat = frameQuat.clone();
    const frameInv = frameQuat.clone().invert();

    for (const spec of PARTS) {
      const bone = this.bones.get(spec.bone);
      const start = this._bonePos(spec.bone, new THREE.Vector3());

      // Direction + length of the capsule.
      let dir = new THREE.Vector3();
      let length;
      if (spec.tip && this.bones.has(spec.tip)) {
        this._bonePos(spec.tip, _v);
        dir.copy(_v).sub(start);
        length = dir.length();
        dir.normalize();
      } else {
        // Leaf bone (head): extend along the direction it came from.
        this._bonePos(spec.dirFrom, _v);
        dir.copy(start).sub(_v).normalize();
        length = spec.length;
      }
      if (length < 1e-4 || !Number.isFinite(length)) { dir.set(0, 1, 0); length = 0.12; }

      const half = Math.max(0.02, length * 0.5 - spec.radius * 0.5);
      const centre = start.clone().addScaledVector(dir, length * 0.5);

      const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(centre.x, centre.y, centre.z)
        .setRotation({ x: frameQuat.x, y: frameQuat.y, z: frameQuat.z, w: frameQuat.w })
        .setLinvel(inheritVel.x, inheritVel.y, inheritVel.z)
        .setLinearDamping(CONFIG.ragdoll.linearDamping)
        .setAngularDamping(CONFIG.ragdoll.angularDamping)
        .setCanSleep(true);
      const body = world.createRigidBody(bodyDesc);

      // Capsule sits along the bone; the body frame stays aligned with the character.
      const capQuat = new THREE.Quaternion().setFromUnitVectors(UP, dir);
      const localQuat = frameInv.clone().multiply(capQuat);
      const colDesc = RAPIER.ColliderDesc.capsule(half, spec.radius)
        .setRotation({ x: localQuat.x, y: localQuat.y, z: localQuat.z, w: localQuat.w })
        .setMass(spec.mass * this._massScale)
        .setFriction(0.75)
        .setRestitution(0.02)
        .setCollisionGroups(GROUP.RAGDOLL);
      const collider = world.createCollider(colDesc, body);

      // boneWorld = bodyWorld * boneOffset  (used to drive the skeleton back)
      _m.compose(centre, frameQuat, _scale.set(1, 1, 1));
      _m2.copy(_m).invert().multiply(bone.matrixWorld);

      this.parts.set(spec.key, {
        spec, bone, body, collider,
        boneOffset: _m2.clone(),
        boneOffsetInv: _m2.clone().invert(),
        targetMatrix: new THREE.Matrix4(),
        targetPos: new THREE.Vector3(),
        targetQuat: new THREE.Quaternion(),
        half, radius: spec.radius,
      });
    }

    // Joints. Anchors are the joint position expressed in each body's local frame,
    // which (because every body shares the character's rotation) is just the world
    // offset rotated by the inverse frame quaternion.
    const anchorFor = (part, worldPos) => {
      _v2.copy(worldPos).sub(_v.copy(part.body.translation()));
      _v2.applyQuaternion(frameInv);
      return { x: _v2.x, y: _v2.y, z: _v2.z };
    };

    for (const [aKey, bKey, type, anchorBone, limits] of JOINTS) {
      const A = this.parts.get(aKey), B = this.parts.get(bKey);
      if (!A || !B) continue;
      const worldAnchor = this._bonePos(anchorBone, new THREE.Vector3());
      const a1 = anchorFor(A, worldAnchor);
      const a2 = anchorFor(B, worldAnchor);

      let params;
      if (type === 'revolute') {
        // Hinge about the body frame's X axis. Because both bodies share a frame,
        // this single axis is valid for each of them.
        params = RAPIER.JointData.revolute(a1, a2, { x: 1, y: 0, z: 0 });
      } else {
        params = RAPIER.JointData.spherical(a1, a2);
      }
      B.parentKey = aKey;
      const joint = this.world.createImpulseJoint(params, A.body, B.body, true);
      joint.setContactsEnabled(false);
      if (type === 'revolute' && limits && typeof joint.setLimits === 'function') {
        joint.setLimits(limits[0], limits[1]);
      }
      this.joints.push(joint);
    }

    // Drive bones parents-first.
    this.order = [...this.parts.values()].sort((a, b) => depthOf(a.bone) - depthOf(b.bone));
    this.active = true;
    this.elapsed = 0;
    this._settleTimer = 0;
    if (CONFIG.debug.showRagdollBodies) this._buildDebug();
  }

  /**
   * Snapshot the pose the animation wants this frame. Must be called after
   * mixer.update() and updateMatrixWorld(), and before world.step() -- these are
   * the targets the muscles pull toward.
   */
  captureTargets() {
    for (const part of this.parts.values()) {
      part.bone.matrixWorld.decompose(part.targetPos, part.targetQuat, _scale);
      // The body sits at the capsule centre, not the bone origin, so offset the
      // target the same way the body was built.
      part.targetMatrix.copy(part.bone.matrixWorld).multiply(part.boneOffsetInv);
      part.targetMatrix.decompose(part.targetPos, part.targetQuat, _scale);
    }
  }

  /**
   * PD ("muscle") control driving each body toward the captured animated pose.
   *
   * Angular error is expressed as a rotation vector so the torque is a plain
   * proportional-derivative term; gains are scaled by part mass so a forearm and
   * a torso respond alike. Torque and force are clamped, which is what keeps the
   * solver stable when the target snaps during a fast animation.
   */
  drive(dt) {
    if (!this.active || dt <= 0) return;
    const M = CONFIG.ragdoll.muscle;
    const active = this.mode === 'active';
    const g = active ? M.active : M.limp;
    if (g.kp <= 0 && g.linKp <= 0) return;

    for (const part of this.parts.values()) {
      const body = part.body;
      const mass = body.mass() || 1;
      const stiff = part.spec.stiff ?? 1;

      // Target orientation differs by mode.
      //   active: the absolute pose the animation wants -- the doll fights back
      //           toward the animation and recovers.
      //   limp:   the parent limb's current orientation. Every body was built
      //           sharing one frame, so "aligned with my parent" IS the rest
      //           pose, and driving toward it models slack muscle tone. Using the
      //           animated pose here would have the corpse trying to stand up.
      if (active) {
        _tq.copy(part.targetQuat);
      } else {
        if (!part.parentKey) continue;
        const pr = this.parts.get(part.parentKey).body.rotation();
        _tq.set(pr.x, pr.y, pr.z, pr.w);
      }

      // --- angular ---
      const r = body.rotation();
      _q.set(r.x, r.y, r.z, r.w);
      _q2.copy(_tq).multiply(_q.invert());     // error = target * current^-1
      rotationVector(_q2, _v);
      const av = body.angvel();
      _v2.set(
        _v.x * g.kp * stiff - av.x * g.kd * stiff,
        _v.y * g.kp * stiff - av.y * g.kd * stiff,
        _v.z * g.kp * stiff - av.z * g.kd * stiff,
      ).multiplyScalar(mass * dt);
      clampLen(_v2, M.maxTorque * stiff * dt);
      body.applyTorqueImpulse({ x: _v2.x, y: _v2.y, z: _v2.z }, true);

      // --- linear (active only: keeps the doll glued to the moving capsule) ---
      if (active && g.linKp > 0) {
        const t = body.translation();
        const lv = body.linvel();
        _v2.set(
          (part.targetPos.x - t.x) * g.linKp - lv.x * g.linKd,
          (part.targetPos.y - t.y) * g.linKp - lv.y * g.linKd,
          (part.targetPos.z - t.z) * g.linKp - lv.z * g.linKd,
        ).multiplyScalar(mass * dt);
        clampLen(_v2, M.maxForce * dt);
        body.applyImpulse({ x: _v2.x, y: _v2.y, z: _v2.z }, true);
      }
    }
  }

  /** Apply an impulse at a world point, to whichever part is nearest. */
  applyHit(worldPoint, impulse) {
    let best = null, bestD = Infinity;
    for (const part of this.parts.values()) {
      const t = part.body.translation();
      const d = (t.x - worldPoint.x) ** 2 + (t.y - worldPoint.y) ** 2 + (t.z - worldPoint.z) ** 2;
      if (d < bestD) { bestD = d; best = part; }
    }
    if (!best) return null;
    best.body.applyImpulse({ x: impulse.x, y: impulse.y, z: impulse.z }, true);
    return best.spec.key;
  }

  /** One of a handful of randomised death behaviours. */
  applyRandomImpulse(forward, rng = Math.random) {
    const R = CONFIG.ragdoll;
    const flavours = ['limp', 'blast', 'headshot', 'spin', 'trip', 'launch'];
    const flavour = flavours[Math.floor(rng() * flavours.length)];
    this.flavour = flavour;
    const mag = R.impulseMin + rng() * (R.impulseMax - R.impulseMin);
    const scale = CONFIG.ragdoll.totalMass * 0.5;
    const rand = () => (rng() - 0.5) * 2;

    const push = (key, dir, m) => {
      const p = this.parts.get(key);
      if (!p) return;
      p.body.applyImpulse({ x: dir.x * m, y: dir.y * m, z: dir.z * m }, true);
    };
    const torque = (key, t) => {
      const p = this.parts.get(key);
      if (!p) return;
      p.body.applyTorqueImpulse({ x: t.x, y: t.y, z: t.z }, true);
    };

    switch (flavour) {
      case 'limp':
        break;
      case 'blast':
        _v.copy(forward).multiplyScalar(-1).add(_v2.set(rand() * 0.5, 0.45, rand() * 0.5)).normalize();
        push('chest', _v, mag * scale * 0.9);
        break;
      case 'headshot':
        _v.copy(forward).multiplyScalar(-1).add(_v2.set(rand() * 0.3, 0.2, rand() * 0.3)).normalize();
        push('head', _v, mag * scale * 0.35);
        torque('head', _v2.set(rand(), rand(), rand()).multiplyScalar(mag * 0.6));
        break;
      case 'spin':
        torque('hips', _v2.set(rand() * 0.4, 1, rand() * 0.4).multiplyScalar(mag * 2.2));
        push('chest', _v.set(rand(), 0.3, rand()).normalize(), mag * scale * 0.3);
        break;
      case 'trip': {
        const leg = rng() < 0.5 ? 'calf_l' : 'calf_r';
        _v.copy(forward).multiplyScalar(-1).normalize();
        push(leg, _v, mag * scale * 0.5);
        push('chest', _v2.copy(forward).setY(0.1).normalize(), mag * scale * 0.35);
        break;
      }
      case 'launch':
        _v.copy(forward).setY(1.35).normalize();
        push('hips', _v, mag * scale * 1.1);
        torque('hips', _v2.set(rand(), rand(), rand()).multiplyScalar(mag * 0.9));
        break;
    }
    return flavour;
  }

  /**
   * Copy body transforms onto the skeleton, blended against the animated pose by
   * `physicsWeight`. At 0 the animation is untouched (so a reaction can fade out
   * with no pop); at 1 the skeleton is pure physics.
   */
  syncBones() {
    if (!this.active || this.physicsWeight <= 1e-4) return;
    const wPhys = Math.min(1, this.physicsWeight);
    for (const part of this.order) {
      const t = part.body.translation();
      const r = part.body.rotation();
      _v.set(t.x, t.y, t.z);
      _q.set(r.x, r.y, r.z, r.w);
      _m.compose(_v, _q, _scale.set(1, 1, 1));
      _m.multiply(part.boneOffset);              // -> desired bone world matrix

      const bone = part.bone;
      bone.parent.updateWorldMatrix(true, false);
      _m2.copy(bone.parent.matrixWorld).invert().multiply(_m);

      if (wPhys >= 0.999) {
        _m2.decompose(bone.position, bone.quaternion, bone.scale);
      } else {
        // Blend simulated against animated in the bone's LOCAL space -- the
        // animated local is whatever the mixer just wrote.
        _m2.decompose(_pv, _pq, _scale);
        bone.quaternion.slerp(_pq, wPhys);
        bone.position.lerp(_pv, wPhys);
      }
      bone.updateMatrixWorld(true);
    }
    if (this.debugGroup) this._syncDebug();
  }

  /** Average linear speed, used to decide when the doll has come to rest. */
  averageSpeed() {
    let sum = 0;
    for (const p of this.parts.values()) {
      const v = p.body.linvel();
      sum += Math.hypot(v.x, v.y, v.z);
    }
    return sum / this.parts.size;
  }

  update(dt) {
    if (!this.active) return;
    this.elapsed += dt;
    if (this.averageSpeed() < CONFIG.ragdoll.settleSpeed) this._settleTimer += dt;
    else this._settleTimer = 0;
  }

  get settled() {
    return this.elapsed > CONFIG.ragdoll.minRagdollTime &&
      this._settleTimer > CONFIG.ragdoll.settleTime;
  }

  /** World position of the pelvis -- where the capsule should be put on recovery. */
  hipsPosition(out) {
    const t = this.parts.get('hips').body.translation();
    return out.set(t.x, t.y, t.z);
  }

  destroy() {
    for (const j of this.joints) this.world.removeImpulseJoint(j, true);
    for (const p of this.parts.values()) this.world.removeRigidBody(p.body);
    this.joints.length = 0;
    this.parts.clear();
    this.order.length = 0;
    this.active = false;
    if (this.debugGroup) { this.scene.remove(this.debugGroup); this.debugGroup = null; }
  }

  _buildDebug() {
    this.debugGroup = new THREE.Group();
    const mat = new THREE.MeshBasicMaterial({ color: 0x44ff88, wireframe: true });
    for (const p of this.parts.values()) {
      const geo = new THREE.CapsuleGeometry(p.radius, p.half * 2, 4, 8);
      const mesh = new THREE.Mesh(geo, mat);
      p.debugMesh = mesh;
      this.debugGroup.add(mesh);
    }
    this.scene.add(this.debugGroup);
  }

  _syncDebug() {
    for (const p of this.parts.values()) {
      if (!p.debugMesh) continue;
      const t = p.body.translation(), r = p.body.rotation();
      p.debugMesh.position.set(t.x, t.y, t.z);
      p.debugMesh.quaternion.set(r.x, r.y, r.z, r.w);
      const cr = p.collider.rotation();
      p.debugMesh.quaternion.multiply(_q.set(cr.x, cr.y, cr.z, cr.w).premultiply(
        new THREE.Quaternion(r.x, r.y, r.z, r.w).invert()));
    }
  }
}

/** Quaternion -> rotation vector (axis * angle), taking the shortest arc. */
function rotationVector(q, out) {
  let { x, y, z, w } = q;
  if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
  const s = Math.sqrt(Math.max(0, 1 - w * w));
  if (s < 1e-6) return out.set(x * 2, y * 2, z * 2);
  const angle = 2 * Math.acos(Math.min(1, w));
  const k = angle / s;
  return out.set(x * k, y * k, z * k);
}

function clampLen(v, max) {
  const l = v.length();
  if (l > max && l > 1e-9) v.multiplyScalar(max / l);
  return v;
}

function depthOf(obj) {
  let d = 0;
  for (let o = obj; o; o = o.parent) d++;
  return d;
}
