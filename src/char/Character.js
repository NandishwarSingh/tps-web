import * as THREE from 'three';
import { CONFIG } from '../config.js';
import { BlendSpace } from '../anim/BlendSpace.js';
import { AnimGraph, BlendSpaceState, ClipState } from '../anim/AnimGraph.js';
import { RootMotionTrack } from '../anim/RootMotion.js';
import { Ragdoll, GROUP } from './Ragdoll.js';
import { FootIK } from '../anim/FootIK.js';

export const MODE = {
  NORMAL: 'normal',
  ROOT_MOTION: 'rootMotion',
  RAGDOLL: 'ragdoll',
  RECOVER: 'recover',
};

const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _wish = new THREE.Vector3();
const _wish2 = new THREE.Vector3();
const _v2ch = new THREE.Vector3();
const _vImp = new THREE.Vector3();
const _vHit = new THREE.Vector3();
const _delta = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

export class Character {
  constructor({ RAPIER, world, scene, gltf }) {
    this.RAPIER = RAPIER;
    this.world = world;
    this.scene = scene;

    // ---- visuals -------------------------------------------------------
    this.root = new THREE.Group();          // yawed container; +Z is forward
    this.root.name = 'CharacterRoot';
    scene.add(this.root);

    this.model = gltf.scene;
    this.model.traverse((o) => {
      if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; o.frustumCulled = false; }
    });
    this.root.add(this.model);

    this.bones = new Map();
    this.model.traverse((o) => { if (o.isBone) this.bones.set(o.name, o); });

    // ---- animation -----------------------------------------------------
    this.clips = new Map(gltf.animations.map((c) => [c.name, c]));
    // Root motion must be split off before any AnimationAction is created,
    // because an action snapshots the clip's tracks when it is constructed.
    this.rootMotion = new Map();
    for (const clip of gltf.animations) {
      const rm = new RootMotionTrack(clip, 'root');
      if (rm.carries) this.rootMotion.set(clip.name, rm);
    }

    this.mixer = new THREE.AnimationMixer(this.model);
    this.graph = new AnimGraph(this.mixer);
    this._buildGraph();

    this.footIK = new FootIK({ RAPIER, world, bones: this.bones, characterRoot: this.root });

    // ---- physics -------------------------------------------------------
    const P = CONFIG.physics;
    this.standHalf = P.capsuleHalfHeight;
    this.crouchHalf = P.crouchHalfHeight;
    this.radius = P.capsuleRadius;

    this.bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, 3, 0);
    this.body = world.createRigidBody(this.bodyDesc);
    this.collider = world.createCollider(
      RAPIER.ColliderDesc.capsule(this.standHalf, this.radius).setCollisionGroups(GROUP.CHARACTER),
      this.body,
    );

    this.controller = world.createCharacterController(P.characterOffset);
    this.controller.enableAutostep(P.autostepHeight, P.autostepMinWidth, true);
    this.controller.enableSnapToGround(P.snapToGround);
    this.controller.setMaxSlopeClimbAngle(P.maxSlopeClimbAngle);
    this.controller.setMinSlopeSlideAngle(P.minSlopeSlideAngle);
    this.controller.setApplyImpulsesToDynamicBodies(true);
    this.controller.setCharacterMass(CONFIG.ragdoll.totalMass);

    // ---- state ---------------------------------------------------------
    this.mode = MODE.NORMAL;
    this.velocity = new THREE.Vector3();
    this.position = new THREE.Vector3(0, 3, 0);
    this.yaw = 0;
    this.grounded = false;
    this.crouching = false;
    this.speed = 0;
    this.airTime = 0;
    this._coyote = 0;
    this._jumpBuffer = 0;
    this._landPending = false;
    this.ragdoll = null;
    this._recoverT = 0;
    this._capturedPose = null;
    this.lastRootMotion = new THREE.Vector3();
    this._wishDir = new THREE.Vector3();
    this._hasWish = false;
    this._targetSpeed = 0;
    this.ragdollFlavour = '-';
    this.reaction = null;      // active physical-reaction envelope
    this.lastHit = '-';
    this.onEvent = null;
  }

  _action(name) {
    const clip = this.clips.get(name);
    if (!clip) throw new Error(`Character: clip "${name}" not present in the library`);
    return this.mixer.clipAction(clip);
  }

  _buildGraph() {
    const L = CONFIG.locomotion;

    const mkSamples = (list) => list.map((s) => ({
      action: this._action(s.clip), x: s.speed, y: 0, authored: s.speed,
      phaseOffset: s.phase ?? 0,
    }));

    this.standBS = new BlendSpace(this.mixer, {
      name: 'Locomotion', samples: mkSamples(L.standing), warpRange: L.warpRange,
    });
    this.crouchBS = new BlendSpace(this.mixer, {
      name: 'Crouch', samples: mkSamples(L.crouched), warpRange: L.warpRange,
    });

    const g = this.graph;
    g.add(new BlendSpaceState('locomotion', this.standBS, (ctx) => [ctx.speed, 0]));
    g.add(new BlendSpaceState('crouch', this.crouchBS, (ctx) => [ctx.speed, 0]));

    const rm = (n) => this.rootMotion.get(n) ?? null;
    g.add(new ClipState('jumpStart', this._action('Jump_Start')));
    g.add(new ClipState('jumpLoop', this._action('Jump_Loop'), { loop: true }));
    g.add(new ClipState('jumpLand', this._action('Jump_Land')));
    g.add(new ClipState('roll', this._action('Roll_RM'), { rootMotion: rm('Roll_RM'), lockMovement: true }));
    g.add(new ClipState('attack', this._action('Sword_Attack_RM'), { rootMotion: rm('Sword_Attack_RM'), lockMovement: true }));
    g.add(new ClipState('hitChest', this._action('Hit_Chest')));
    g.add(new ClipState('hitHead', this._action('Hit_Head')));
    g.add(new ClipState('death', this._action('Death01')));

    g.play('locomotion', 0);
  }

  // ---------------------------------------------------------------- input
  /** Movement intent, computed every frame -- root-motion states need it too. */
  _computeIntent(input, camYaw) {
    const L = CONFIG.locomotion;
    const axis = input.moveAxis();
    _fwd.set(Math.sin(camYaw), 0, Math.cos(camYaw));
    // right = forward x up. With the camera looking along +_fwd this already
    // points to screen-right; negating it swapped A and D.
    _right.crossVectors(_fwd, UP).normalize();
    _wish.set(0, 0, 0).addScaledVector(_fwd, axis.y).addScaledVector(_right, axis.x);
    const wishLen = _wish.length();
    if (wishLen > 1e-4) _wish.divideScalar(wishLen);

    let target = 0;
    if (wishLen > 1e-4) {
      if (this.crouching) target = L.crouchSpeed;
      else if (input.down('ShiftLeft') || input.down('ShiftRight')) target = L.sprintSpeed;
      else if (input.down('AltLeft')) target = L.walkSpeed;
      else target = L.jogSpeed;
    }

    this._targetSpeed = target;
    // Keep the vector alive and flag intent separately -- nulling _wishDir would
    // destroy the instance the next frame copies into.
    this._hasWish = wishLen > 1e-4;
    if (this._hasWish) this._wishDir.copy(_wish);
    return this._hasWish ? this._wishDir : null;
  }

  _integrateVelocity(dt) {
    const L = CONFIG.locomotion;
    const target = this._targetSpeed;
    const horiz = _v.set(this.velocity.x, 0, this.velocity.z);
    const desired = _wish2.set(0, 0, 0);
    if (this._hasWish) desired.copy(this._wishDir).multiplyScalar(target);
    const rate = (target > horiz.length() ? L.accel : L.decel) * (this.grounded ? 1 : L.airControl);
    horiz.lerp(desired, 1 - Math.exp(-rate * dt));
    this.velocity.x = horiz.x;
    this.velocity.z = horiz.z;
  }

  _faceMoveDirection(wishDir, dt) {
    if (!wishDir) return;
    const targetYaw = Math.atan2(wishDir.x, wishDir.z);
    let d = targetYaw - this.yaw;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    this.yaw += d * (1 - Math.exp(-CONFIG.locomotion.turnRate * dt));
  }

  // ---------------------------------------------------------------- actions
  canAct() { return this.mode === MODE.NORMAL && this.grounded; }

  startRoll() {
    if (!this.canAct()) return false;
    this.mode = MODE.ROOT_MOTION;
    // Roll where the player is pointing, not where the mesh happens to face.
    if (this._hasWish) this.yaw = Math.atan2(this._wishDir.x, this._wishDir.z);
    this.graph.play('roll', 0.08, { restart: true });
    this.onEvent?.('roll');
    return true;
  }

  startAttack() {
    if (!this.canAct()) return false;
    this.mode = MODE.ROOT_MOTION;
    this.graph.play('attack', 0.1, { restart: true });
    this.velocity.x = 0; this.velocity.z = 0;
    this.onEvent?.('attack');
    return true;
  }

  playHitReaction() {
    if (this.mode !== MODE.NORMAL || !this.grounded) return false;
    this.mode = MODE.ROOT_MOTION;
    this.graph.play(Math.random() < 0.5 ? 'hitChest' : 'hitHead', 0.08, { restart: true });
    this.onEvent?.('hit');
    return true;
  }

  /** Kill the character and hand the skeleton to the physics engine. */
  goRagdoll({ playDeathClip = Math.random() < 0.45 } = {}) {
    if (this.mode === MODE.RAGDOLL) return false;

    if (playDeathClip) {
      // Let a death/hit clip play for a beat first, then go limp mid-animation --
      // the doll then inherits that pose instead of falling from a neutral stance.
      this.graph.play(Math.random() < 0.5 ? 'death' : (Math.random() < 0.5 ? 'hitChest' : 'hitHead'), 0.06, { restart: true });
      this.mixer.update(0);
      this._pendingRagdoll = 0.10 + Math.random() * 0.28;
      this.mode = MODE.ROOT_MOTION;
      this._deathQueued = true;
      return true;
    }
    this._enterRagdoll();
    return true;
  }

  _enterRagdoll() {
    this.model.updateMatrixWorld(true);
    _q.setFromAxisAngle(UP, this.yaw);
    if (this.ragdoll) { this.ragdoll.destroy(); this.ragdoll = null; this.reaction = null; }
    this.ragdoll = new Ragdoll(this.RAPIER, this.world, this.model, this.bones, this.scene);
    _v.copy(this.velocity).clampLength(0, 9);
    this.ragdoll.build(_q, _v, 'limp');
    _fwd.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    this.ragdollFlavour = this.ragdoll.applyRandomImpulse(_fwd);
    this.collider.setEnabled(false);
    this.mode = MODE.RAGDOLL;
    this._deathQueued = false;
    this._pendingRagdoll = 0;
    this.onEvent?.(`ragdoll:${this.ragdollFlavour}`);
  }

  /**
   * Physical hit reaction: spawn a powered ragdoll from the *current* animated
   * pose, shove it, and let the muscles drag it back to the animation.
   *
   * Building from the current pose means the simulated and animated poses agree
   * exactly on frame one, so ramping physics authority in produces no pop -- and
   * tearing it down again at the end is equally seamless.
   *
   * @param {THREE.Vector3} impulse   world-space impulse
   * @param {THREE.Vector3} [point]   world-space contact point
   */
  hitReaction(impulse, point = null) {
    if (this.mode === MODE.RAGDOLL) {           // already dead: just shove it
      this.ragdoll?.applyHit(point ?? this.root.position, impulse);
      return false;
    }
    if (!this.ragdoll) {
      this.model.updateMatrixWorld(true);
      _q.setFromAxisAngle(UP, this.yaw);
      this.ragdoll = new Ragdoll(this.RAPIER, this.world, this.model, this.bones, this.scene);
      _v.copy(this.velocity).clampLength(0, 9);
      this.ragdoll.build(_q, _v, 'active');
    }
    this.ragdoll.mode = 'active';
    _v2ch.copy(point ?? this.root.position);
    if (!point) _v2ch.y += 1.2;
    this.lastHit = this.ragdoll.applyHit(_v2ch, impulse) ?? '-';
    this.reaction = { t: 0 };
    this.onEvent?.('hitReaction');
    return true;
  }

  /** Drive the reaction envelope: ramp physics in, hold, blend back to animation. */
  _updateReaction(dt) {
    if (!this.reaction || !this.ragdoll || this.mode === MODE.RAGDOLL) return;
    const R = CONFIG.ragdoll.reaction;
    this.reaction.t += dt;
    const t = this.reaction.t;
    let w;
    if (t < R.rampIn) w = t / R.rampIn;
    else if (t < R.rampIn + R.hold) w = 1;
    else {
      const k = (t - R.rampIn - R.hold) / R.rampOut;
      w = 1 - k * k * (3 - 2 * k);
      if (k >= 1) {
        this.ragdoll.destroy();
        this.ragdoll = null;
        this.reaction = null;
        return;
      }
    }
    this.ragdoll.physicsWeight = THREE.MathUtils.clamp(w, 0, 1);
  }

  /**
   * Anything dynamic that the capsule touched hard enough this frame becomes a
   * physical reaction -- this is what makes bumping a crate knock the character
   * about instead of sliding past it.
   */
  _detectImpacts() {
    if (this.mode === MODE.RAGDOLL) return;
    const R = CONFIG.ragdoll.reaction;
    const n = this.controller.numComputedCollisions();
    for (let i = 0; i < n; i++) {
      const col = this.controller.computedCollision(i);
      if (!col?.collider) continue;
      const body = col.collider.parent();
      if (!body || body.bodyType() !== this.RAPIER.RigidBodyType.Dynamic) continue;

      const lv = body.linvel();
      _vImp.set(lv.x - this.velocity.x, lv.y - this.velocity.y, lv.z - this.velocity.z);
      const approach = _vImp.length();
      if (approach < R.minImpactSpeed) continue;

      const mass = body.mass() || 1;
      _vImp.multiplyScalar(Math.min(mass, 40) * R.impulseScale * 0.5);
      // witness1 is already the world-space contact point on the other collider.
      const wp = col.witness1;
      if (wp) _vHit.set(wp.x, wp.y, wp.z);
      else _vHit.set(this.position.x, this.position.y, this.position.z);
      this.hitReaction(_vImp, _vHit);
      break;
    }
  }

  /** Blend the physics pose back into animation and stand the capsule up. */
  recover() {
    if (this.mode !== MODE.RAGDOLL || !this.ragdoll) return false;
    this.ragdoll.hipsPosition(_v);
    this._capturedPose = [];
    this.model.traverse((o) => {
      if (o.isBone) this._capturedPose.push({ bone: o, p: o.position.clone(), q: o.quaternion.clone() });
    });
    this.ragdoll.destroy();
    this.ragdoll = null;

    // Drop the capsule onto the ground beneath the pelvis.
    const from = { x: _v.x, y: _v.y + 1.2, z: _v.z };
    const ray = new this.RAPIER.Ray(from, { x: 0, y: -1, z: 0 });
    const hit = this.world.castRay(ray, 6.0, true, undefined, GROUP.CHARACTER);
    const groundY = hit ? from.y - hit.timeOfImpact : _v.y;
    this.position.set(_v.x, groundY + this.radius + this.standHalf + 0.03, _v.z);
    this.body.setTranslation({ x: this.position.x, y: this.position.y, z: this.position.z }, true);
    this.collider.setEnabled(true);
    this.velocity.set(0, 0, 0);
    this.mode = MODE.RECOVER;
    this._recoverT = 0;
    this.graph.play('locomotion', 0.001, { restart: true });
    this.onEvent?.('recover');
    return true;
  }

  // ---------------------------------------------------------------- frame
  update(dt, input, camYaw) {
    this._lastDt = dt;
    if (this.mode === MODE.RAGDOLL) {
      this.ragdoll.update(dt);
      this.speed = 0;
      return;
    }

    // --- intent ---------------------------------------------------------
    const rootMotionState = this.mode === MODE.ROOT_MOTION;
    let wishDir = null;

    // Intent is computed even mid-roll: the exit transition needs to know whether
    // the player is still asking to move, and in which direction.
    wishDir = this._computeIntent(input, camYaw);

    if (!rootMotionState) {
      const wantCrouch = input.down('ControlLeft') || input.down('ControlRight') || input.down('KeyC');
      this._setCrouch(wantCrouch);
      this._integrateVelocity(dt);
      this._faceMoveDirection(wishDir, dt);
    } else {
      // Root-motion clips drive translation; bleed off any residual velocity.
      this.velocity.x *= Math.exp(-8 * dt);
      this.velocity.z *= Math.exp(-8 * dt);
    }

    // --- jump -----------------------------------------------------------
    const P = CONFIG.physics;
    this._coyote = this.grounded ? P.coyoteTime : Math.max(0, this._coyote - dt);
    if (input.pressed('Space')) this._jumpBuffer = P.jumpBufferTime;
    else this._jumpBuffer = Math.max(0, this._jumpBuffer - dt);

    if (!rootMotionState && this._jumpBuffer > 0 && this._coyote > 0 && this.mode === MODE.NORMAL) {
      this.velocity.y = P.jumpVelocity;
      this._jumpBuffer = 0;
      this._coyote = 0;
      this.grounded = false;
      this.graph.play('jumpStart', 0.06, { restart: true });
      this._landPending = true;
      this.onEvent?.('jump');
    }

    // --- gravity --------------------------------------------------------
    this.velocity.y = Math.max(P.terminalVelocity, this.velocity.y + P.gravity * dt);

    // --- animation ------------------------------------------------------
    this._updateAnimation(dt);

    // --- movement -------------------------------------------------------
    _delta.set(this.velocity.x * dt, this.velocity.y * dt, this.velocity.z * dt);

    // Fold in root motion (already expressed in the character's local frame).
    const rmDelta = this.graph.rootMotionDelta;
    this.lastRootMotion.copy(rmDelta);
    if (rmDelta.lengthSq() > 0) {
      _v.copy(rmDelta).multiplyScalar(CONFIG.model.forwardSign);
      _q.setFromAxisAngle(UP, this.yaw);
      _v.applyQuaternion(_q);
      _delta.x += _v.x;
      _delta.z += _v.z;
      if (_v.y > 0) _delta.y += _v.y;      // upward root motion (climbs) only
    }

    this.controller.computeColliderMovement(this.collider, _delta, undefined, GROUP.CHARACTER);
    const mv = this.controller.computedMovement();
    const wasGrounded = this.grounded;
    this.grounded = this.controller.computedGrounded();

    const t = this.body.translation();
    this.position.set(t.x + mv.x, t.y + mv.y, t.z + mv.z);
    this.body.setNextKinematicTranslation({ x: this.position.x, y: this.position.y, z: this.position.z });

    // Kill vertical velocity when we hit something above/below.
    if (this.grounded && this.velocity.y < 0) this.velocity.y = 0;
    else if (!this.grounded && this.velocity.y > 0 && Math.abs(mv.y) < Math.abs(_delta.y) * 0.4) this.velocity.y = 0;

    const airTimeOnLanding = this.airTime;
    this.airTime = this.grounded ? 0 : this.airTime + dt;
    if (!wasGrounded && this.grounded && this._landPending) {
      this._landPending = false;
      // Only a real fall earns a landing animation. Without this, a step down or
      // the settle on spawn briefly leaves the ground and fires Jump_Land.
      if (this.mode === MODE.NORMAL && airTimeOnLanding > 0.18) {
        this.graph.play('jumpLand', 0.08, { restart: true });
        this.onEvent?.('land');
      }
    }

    this.speed = Math.hypot(this.velocity.x, this.velocity.z);

    this._detectImpacts();

    // Powered ragdoll bookkeeping. The root transform is pushed first so the
    // captured targets are in the same world space the body will simulate in.
    if (this.ragdoll && this.mode !== MODE.RAGDOLL) {
      const feetY = this.position.y - (this.radius + (this.crouching ? this.crouchHalf : this.standHalf));
      this.root.position.set(this.position.x, feetY, this.position.z);
      this.root.rotation.y = this.yaw;
      this.model.updateMatrixWorld(true);
      this.ragdoll.captureTargets();
    }
    this.ragdoll?.drive(dt);
    this._updateReaction(dt);
  }

  _updateAnimation(dt) {
    const ctx = { speed: this.speed, grounded: this.grounded, crouching: this.crouching };
    const g = this.graph;

    // Queued death: play the reaction for a beat, then hand over to physics.
    if (this._deathQueued) {
      this._pendingRagdoll -= dt;
      g.update(dt, ctx);
      this.mixer.update(dt);
      g.postUpdate(dt);
      if (this._pendingRagdoll <= 0) this._enterRagdoll();
      return;
    }

    const name = g.activeName;
    if (this.mode === MODE.ROOT_MOTION) {
      const st = g.active;
      const L = CONFIG.locomotion;
      const canCancel = this._hasWish && st.normalizedTime > L.rootMotionExitAt;
      if (st.finished || canCancel) {
        this.mode = MODE.NORMAL;
        if (canCancel && !st.finished) {
          // Hand locomotion the speed the player is asking for, so the blend
          // space lands on jog/sprint immediately instead of ramping from zero.
          this.yaw = Math.atan2(this._wishDir.x, this._wishDir.z);
          this.velocity.x = this._wishDir.x * this._targetSpeed;
          this.velocity.z = this._wishDir.z * this._targetSpeed;
          this.speed = this._targetSpeed;
        }
        g.play(this.crouching ? 'crouch' : 'locomotion',
               canCancel && !st.finished ? L.rootMotionExitFade : 0.18);
      }
    } else if (this.mode === MODE.RECOVER) {
      this._recoverT += dt;
      if (this._recoverT >= CONFIG.ragdoll.getUpBlend) {
        this.mode = MODE.NORMAL;
        this._capturedPose = null;
      }
      g.play(this.crouching ? 'crouch' : 'locomotion', 0.15);
    } else {
      // Normal locomotion / air routing.
      if (!this.grounded && this.airTime > 0.12) {
        if (name === 'jumpStart') {
          if (g.active.normalizedTime > 0.55) g.play('jumpLoop', 0.12);
        } else if (name !== 'jumpLoop') {
          g.play('jumpLoop', 0.15);
          this._landPending = true;
        }
      } else if (name === 'jumpLand') {
        if (g.active.normalizedTime > 0.45 || this.speed > 1.0) g.play(this.crouching ? 'crouch' : 'locomotion', 0.16);
      } else if (name === 'jumpStart' || name === 'jumpLoop') {
        if (this.grounded) g.play('jumpLand', 0.08, { restart: true });
      } else {
        g.play(this.crouching ? 'crouch' : 'locomotion', 0.2);
      }
    }

    g.update(dt, ctx);
    this.mixer.update(dt);
    g.postUpdate(dt);

    if (this.mode === MODE.RECOVER && this._capturedPose) {
      const t = THREE.MathUtils.clamp(this._recoverT / CONFIG.ragdoll.getUpBlend, 0, 1);
      const s = t * t * (3 - 2 * t);
      for (const e of this._capturedPose) {
        _q2.copy(e.bone.quaternion);          // animated
        e.bone.quaternion.copy(e.q).slerp(_q2, s);
        _v.copy(e.bone.position);
        e.bone.position.copy(e.p).lerp(_v, s);
      }
    }
  }

  _setCrouch(want) {
    if (want === this.crouching) return;
    if (!want && !this._hasHeadroom()) return;      // blocked by ceiling
    this.crouching = want;
    this.collider.setHalfHeight(want ? this.crouchHalf : this.standHalf);

    // The capsule is centred on the body, so resizing it would lift or drop the
    // feet by the half-height delta -- which reads as a fall and fires the landing
    // animation. Shift the body by the same amount to keep the feet planted.
    const delta = this.standHalf - this.crouchHalf;
    this.position.y += want ? -delta : delta;
    this.body.setTranslation({ x: this.position.x, y: this.position.y, z: this.position.z }, true);
  }

  _hasHeadroom() {
    const shape = new this.RAPIER.Capsule(this.standHalf, this.radius * 0.95);
    const delta = (this.standHalf - this.crouchHalf);
    const pos = { x: this.position.x, y: this.position.y + delta, z: this.position.z };
    const hit = this.world.intersectionWithShape(
      pos, { x: 0, y: 0, z: 0, w: 1 }, shape, undefined, GROUP.CHARACTER, this.collider,
    );
    return !hit;
  }

  /** Called after world.step(). */
  postPhysics() {
    if (this.mode === MODE.RAGDOLL) {
      this.ragdoll.syncBones();
      return;
    }
    const t = this.body.translation();
    this.position.set(t.x, t.y, t.z);
    const feetY = this.position.y - (this.radius + (this.crouching ? this.crouchHalf : this.standHalf));
    this.root.position.set(this.position.x, feetY, this.position.z);
    this.root.rotation.y = this.yaw;

    // Foot IK runs last: the animated pose is written, the capsule has settled,
    // and the root transform is final, so the ground probes are against the
    // position actually being rendered this frame.
    // A physical reaction takes the legs away from the animation, so hand IK
    // authority back in proportion to how much physics is showing.
    const physW = this.ragdoll ? this.ragdoll.physicsWeight : 0;
    const ikTarget = (this.grounded && this.mode !== MODE.RAGDOLL && this.mode !== MODE.RECOVER)
      ? 1 - THREE.MathUtils.clamp(physW, 0, 1) : 0;
    this.footIK.update(this._lastDt || 1 / 60, ikTarget);

    if (this.ragdoll && this.mode !== MODE.RAGDOLL) this.ragdoll.syncBones();
  }

  get blendDebug() {
    const bs = this.crouching ? this.crouchBS : this.standBS;
    return { name: bs.name, input: bs.inputX, playRate: bs.playRate, weights: bs.debugWeights() };
  }
}
