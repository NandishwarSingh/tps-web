import * as THREE from 'three';
import { GROUP } from '../char/Ragdoll.js';

/**
 * A small playground: flat ground, slopes of increasing angle (to exercise the
 * controller's slope limit), a staircase (autostep), platforms to fall off, a
 * low tunnel that forces a crouch, and a stack of dynamic crates to shove around
 * and to bury ragdolls in.
 */
export function buildLevel(RAPIER, world, scene) {
  const statics = [];
  const dynamics = [];

  const matGround = new THREE.MeshStandardMaterial({ color: 0x6f7480, roughness: 0.95, metalness: 0.0 });
  const matBlock = new THREE.MeshStandardMaterial({ color: 0x8a8f9c, roughness: 0.8 });
  const matRamp = new THREE.MeshStandardMaterial({ color: 0x7e8798, roughness: 0.85 });
  const matAccent = new THREE.MeshStandardMaterial({ color: 0x3fb6a8, roughness: 0.55 });
  const matCrate = new THREE.MeshStandardMaterial({ color: 0xb08442, roughness: 0.7 });

  function addBox(w, h, d, pos, rotY = 0, rotX = 0, mat = matBlock, dynamic = false, mass = 25) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.copy(pos);
    mesh.rotation.set(rotX, rotY, 0);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);

    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rotX, rotY, 0));
    const desc = dynamic
      ? RAPIER.RigidBodyDesc.dynamic().setTranslation(pos.x, pos.y, pos.z).setRotation(q)
      : RAPIER.RigidBodyDesc.fixed().setTranslation(pos.x, pos.y, pos.z).setRotation(q);
    const body = world.createRigidBody(desc);
    const cd = RAPIER.ColliderDesc.cuboid(w / 2, h / 2, d / 2)
      .setFriction(0.9)
      .setCollisionGroups(GROUP.WORLD);
    if (dynamic) cd.setMass(mass);
    world.createCollider(cd, body);
    (dynamic ? dynamics : statics).push({ mesh, body });
    return { mesh, body };
  }

  // Ground
  addBox(120, 1, 120, new THREE.Vector3(0, -0.5, 0), 0, 0, matGround);

  // Slopes: 15deg (walkable), 30deg (walkable), 55deg (too steep -> slide)
  const slopes = [
    { deg: 15, x: -14 },
    { deg: 30, x: -6 },
    { deg: 55, x: 2 },
  ];
  for (const s of slopes) {
    const rad = THREE.MathUtils.degToRad(s.deg);
    const len = 9;
    addBox(6, 0.5, len, new THREE.Vector3(s.x, Math.sin(rad) * len / 2, -14), 0, -rad, matRamp);
  }

  // Staircase -- exercises autostep (0.22 m risers, under the 0.45 m limit)
  for (let i = 0; i < 10; i++) {
    addBox(4, 0.22, 0.9, new THREE.Vector3(14, 0.11 + i * 0.22, -8 - i * 0.9), 0, 0, matBlock);
  }
  addBox(4, 0.4, 5, new THREE.Vector3(14, 2.2, -19), 0, 0, matAccent);

  // Raised platforms to jump between / fall off
  addBox(5, 0.5, 5, new THREE.Vector3(-6, 1.6, 6), 0, 0, matBlock);
  addBox(4, 0.5, 4, new THREE.Vector3(1.5, 2.6, 10), 0, 0, matBlock);
  addBox(3.5, 0.5, 3.5, new THREE.Vector3(9, 3.6, 6.5), 0, 0, matAccent);

  // Crouch tunnel (1.1 m clearance -- standing capsule is 1.70 m)
  addBox(6, 0.4, 3, new THREE.Vector3(-14, 1.3, 4), 0, 0, matBlock);
  addBox(0.4, 1.1, 3, new THREE.Vector3(-17, 0.55, 4), 0, 0, matBlock);
  addBox(0.4, 1.1, 3, new THREE.Vector3(-11, 0.55, 4), 0, 0, matBlock);

  // Perimeter walls
  const R = 30;
  addBox(2, 6, R * 2, new THREE.Vector3(-R, 3, 0));
  addBox(2, 6, R * 2, new THREE.Vector3(R, 3, 0));
  addBox(R * 2, 6, 2, new THREE.Vector3(0, 3, -R));
  addBox(R * 2, 6, 2, new THREE.Vector3(0, 3, R));

  // Dynamic crates
  for (let i = 0; i < 9; i++) {
    const x = 5 + (i % 3) * 0.95;
    const y = 0.45 + Math.floor(i / 3) * 0.95;
    addBox(0.9, 0.9, 0.9, new THREE.Vector3(x, y, -2), 0, 0, matCrate, true, 18);
  }
  for (let i = 0; i < 4; i++) {
    addBox(0.7, 0.7, 0.7, new THREE.Vector3(-4 + i * 1.4, 0.36, 14), 0, 0, matCrate, true, 9);
  }

  return { statics, dynamics };
}

export function syncDynamics(dynamics) {
  for (const d of dynamics) {
    const t = d.body.translation();
    const r = d.body.rotation();
    d.mesh.position.set(t.x, t.y, t.z);
    d.mesh.quaternion.set(r.x, r.y, r.z, r.w);
  }
}
