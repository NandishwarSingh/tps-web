import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import RAPIER from '@dimforge/rapier3d-compat';

import { CONFIG } from './config.js';
import { Input } from './input/Input.js';
import { ThirdPersonCamera } from './camera/ThirdPersonCamera.js';
import { Character, MODE } from './char/Character.js';
import { buildLevel, syncDynamics } from './world/Level.js';
import { renderHud } from './ui/hud.js';

const canvas = document.getElementById('viewport');
const hudEl = document.getElementById('hud');
const loadingEl = document.getElementById('loading');
const loadingNote = document.getElementById('ld-note');
const ctpEl = document.getElementById('click-to-play');

async function boot() {
  loadingNote.textContent = 'physics engine';
  await RAPIER.init();

  // ---- renderer / scene ------------------------------------------------
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1a1d24);
  scene.fog = new THREE.Fog(0x1a1d24, 40, 95);

  const hemi = new THREE.HemisphereLight(0x9fb4d8, 0x39404d, 1.35);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff2dd, 2.1);
  sun.position.set(14, 22, 10);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 70;
  const S = 26;
  Object.assign(sun.shadow.camera, { left: -S, right: S, top: S, bottom: -S });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0012;
  sun.shadow.normalBias = 0.02;
  scene.add(sun);
  // Soft fill from the opposite side so surfaces facing away from the sun keep
  // some shape instead of crushing to black.
  const fill = new THREE.DirectionalLight(0x8fa8cc, 0.45);
  fill.position.set(-12, 9, -14);
  scene.add(fill);
  const grid = new THREE.GridHelper(120, 60, 0x2f3540, 0x262b33);
  grid.position.y = 0.004;   // lift off the ground plane to avoid z-fighting
  scene.add(grid);

  const camera = new THREE.PerspectiveCamera(CONFIG.camera.fov, innerWidth / innerHeight, 0.1, 400);

  // ---- physics world ---------------------------------------------------
  const world = new RAPIER.World({ x: 0, y: CONFIG.physics.gravity, z: 0 });
  const level = buildLevel(RAPIER, world, scene);

  // ---- character -------------------------------------------------------
  loadingNote.textContent = 'universal animation library';
  const gltf = await new GLTFLoader().loadAsync(CONFIG.model.url);
  const character = new Character({ RAPIER, world, scene, gltf });
  character.body.setTranslation({ x: 0, y: 0.95, z: 4 }, true);
  character.position.set(0, 0.95, 4);

  const input = new Input(canvas);
  const cam = new ThirdPersonCamera(camera, world, RAPIER);
  cam.yaw = Math.PI;   // start looking at the character's front

  const hitImpulse = new THREE.Vector3();
  const events = [];
  character.onEvent = (e) => { events.push(e); if (events.length > 4) events.shift(); };

  const ctpNote = ctpEl.querySelector('span');
  const ctpDefault = ctpNote.innerHTML;
  input.onLockChange = (locked) => {
    ctpEl.hidden = locked;
    if (!locked) ctpNote.innerHTML = ctpDefault;
  };
  // Never leave the overlay sitting there with no explanation: if the browser
  // refuses the lock, say so. WASD still works meanwhile -- only mouse-look needs it.
  input.onLockFailed = () => {
    ctpNote.innerHTML = 'Browser would not capture the mouse &mdash; click again.<br/>'
      + 'WASD, Space and the action keys work without it.';
  };
  loadingEl.hidden = true;
  hudEl.hidden = false;
  ctpEl.hidden = false;

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  // ---- loop ------------------------------------------------------------
  // `last` is seeded from the first rAF timestamp rather than performance.now():
  // the two can disagree across the boot await, and a negative dt applies gravity
  // in reverse -- which launched the character into the air on frame one. The
  // clamp also covers the huge dt you get back from a backgrounded tab.
  let last = -1;
  let fps = 60, hudAcc = 0;

  function frame(now) {
    requestAnimationFrame(frame);
    if (last < 0) { last = now; return; }
    const raw = (now - last) / 1000;
    last = now;
    const dt = Math.min(Math.max(raw, 1 / 1000), 1 / 30);
    fps += ((1 / Math.max(raw, 1e-4)) - fps) * 0.08;

    cam.handleInput(input, dt);

    // --- action keys ---
    if (input.mousePressed(0)) character.startAttack();
    if (input.pressed('KeyQ')) character.startRoll();
    if (input.pressed('KeyF')) {
      // Procedural physical reaction: a shove from a random direction.
      const a = Math.random() * Math.PI * 2;
      hitImpulse.set(Math.cos(a), 0.35 + Math.random() * 0.5, Math.sin(a))
        .normalize().multiplyScalar(220 + Math.random() * 260);
      character.hitReaction(hitImpulse);
    }
    if (input.pressed('KeyH')) character.playHitReaction();   // canned clip, for comparison
    if (input.pressed('KeyR')) {
      if (character.mode === MODE.RAGDOLL) character.recover();
      else character.goRagdoll();
    }
    if (input.pressed('KeyG')) character.goRagdoll({ playDeathClip: false });

    character.update(dt, input, cam.yaw);

    world.timestep = dt;
    world.step();

    character.postPhysics();
    syncDynamics(level.dynamics);

    // Auto-recover once the doll has stopped moving.
    if (character.mode === MODE.RAGDOLL && character.ragdoll?.settled) {
      if (input.moveAxis().x !== 0 || input.moveAxis().y !== 0 || input.pressed('Space')) character.recover();
    }

    const focus = character.mode === MODE.RAGDOLL && character.ragdoll
      ? character.ragdoll.hipsPosition(new THREE.Vector3())
      : character.root.position;
    const ragdolling = character.mode === MODE.RAGDOLL;
    cam.update(
      dt, focus,
      THREE.MathUtils.clamp(character.speed / CONFIG.locomotion.sprintSpeed, 0, 1),
      character.collider,
      ragdolling ? 0.9 : null,      // lower focus for a body on the floor, but high
      // enough that the spring arm does not sweep into the ground and pull in
    );

    hudAcc += dt;
    if (hudAcc > 0.1) {
      hudAcc = 0;
      renderHud(hudEl, {
        state: character.graph.activeName + (character.graph.transitioning ? ' →' : ''),
        mode: character.mode,
        speed: character.speed,
        grounded: character.grounded,
        crouching: character.crouching,
        blend: character.blendDebug,
        rootMotion: character.lastRootMotion,
        ragdollActive: character.mode === MODE.RAGDOLL,
        ragdollFlavour: character.ragdollFlavour,
        physicsWeight: character.ragdoll ? character.ragdoll.physicsWeight : 0,
        ragdollMode: character.ragdoll ? character.ragdoll.mode : '-',
        reacting: !!character.reaction,
        lastHit: character.lastHit,
        ikWeight: character.footIK.weight,
        pelvisOffset: character.footIK.pelvisOffset,
        ragdollSpeed: character.ragdoll ? character.ragdoll.averageSpeed() : 0,
        ragdollSettled: character.ragdoll ? character.ragdoll.settled : false,
        fps,
        bodies: world.bodies.len(),
      });
    }

    renderer.render(scene, camera);
    input.endFrame();
  }
  requestAnimationFrame(frame);

  // expose for debugging from the console
  Object.assign(globalThis, { THREE, RAPIER, world, scene, character, cam, input, CONFIG });
}

boot().catch((err) => {
  console.error(err);
  loadingEl.innerHTML = `<div class="ld-inner"><span class="ld-title">Failed to start</span><span class="ld-note">${err.message}</span></div>`;
});
