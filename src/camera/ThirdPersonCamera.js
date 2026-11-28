import * as THREE from 'three';
import { CONFIG } from '../config.js';

const _target = new THREE.Vector3();
const _desired = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

/**
 * Spring-arm third person camera. The arm is raycast against the physics world
 * each frame so the camera pulls in instead of clipping through geometry -- the
 * same behaviour as Unreal's USpringArmComponent with "Do Collision Test".
 */
export class ThirdPersonCamera {
  constructor(camera, world, RAPIER) {
    this.camera = camera;
    this.world = world;
    this.RAPIER = RAPIER;
    this.yaw = 0;
    this.pitch = -0.15;
    this.distance = CONFIG.camera.distance;
    this.targetDistance = CONFIG.camera.distance;
    this.currentPos = new THREE.Vector3();
    this._initialised = false;
    this._shape = new RAPIER.Ball(CONFIG.camera.collisionRadius);
  }

  handleInput(input, dt) {
    const c = CONFIG.camera;
    if (input.locked) {
      this.yaw -= input.mouseDX * c.sensitivity;
      this.pitch -= input.mouseDY * c.sensitivity;
      this.pitch = Math.max(c.minPitch, Math.min(c.maxPitch, this.pitch));
    }
    if (input.wheel) {
      this.targetDistance = Math.max(c.minDistance, Math.min(9, this.targetDistance + input.wheel * 0.003));
    }
  }

  /** Camera-relative basis flattened onto the ground plane, for movement intent. */
  groundBasis(outForward, outRight) {
    outForward.set(Math.sin(this.yaw), 0, Math.cos(this.yaw)).normalize();
    outRight.crossVectors(outForward, _up).normalize().negate();
    return outForward;
  }

  update(dt, focusPos, speed01, colliderToIgnore, focusHeight = null) {
    const c = CONFIG.camera;
    _target.copy(focusPos);
    _target.y += focusHeight ?? c.height;

    // Orbit offset from yaw/pitch.
    const cp = Math.cos(this.pitch);
    _dir.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp).normalize();
    _right.crossVectors(_dir, _up).normalize();
    _target.addScaledVector(_right, c.shoulder);

    // Sweep the arm so the camera never ends up inside geometry.
    let dist = this.targetDistance;
    const hit = this.world.castShape(
      _target, { x: 0, y: 0, z: 0, w: 1 }, { x: -_dir.x, y: -_dir.y, z: -_dir.z },
      this._shape, 0, this.targetDistance, true,
      undefined, undefined, colliderToIgnore ?? undefined,
    );
    if (hit) dist = Math.max(c.minDistance, hit.time_of_impact - 0.05);

    // Pull in instantly (avoid clipping), ease back out.
    this.distance = dist < this.distance ? dist : THREE.MathUtils.damp(this.distance, dist, 4, dt);

    _desired.copy(_target).addScaledVector(_dir, -this.distance);
    if (!this._initialised) { this.currentPos.copy(_desired); this._initialised = true; }
    else {
      const k = 1 - Math.exp(-c.lagPosition * dt);
      this.currentPos.lerp(_desired, k);
    }

    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(_target);

    const targetFov = c.fov + c.fovSprintBoost * speed01;
    this.camera.fov += (targetFov - this.camera.fov) * (1 - Math.exp(-6 * dt));
    this.camera.updateProjectionMatrix();
  }
}
