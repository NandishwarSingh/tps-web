/**
 * Central tuning block.
 *
 * The locomotion sample speeds below are not guesses: they were measured off the
 * source clips by running forward kinematics over the skeleton and looking at how
 * fast the planted foot travels backwards (and cross-checked against stride length
 * / cadence). Feeding a blend space the *authored* speed of each clip is what stops
 * the feet from sliding, so these numbers matter.
 *
 *   clip              stance estimate   stride estimate   used
 *   Walk_Loop              0.98 m/s          1.02 m/s     1.00
 *   Jog_Fwd_Loop           5.95 m/s          3.11 m/s     3.10   (stance est. unreliable: 55/360 contact frames)
 *   Sprint_Loop            8.93 m/s          4.00 m/s     4.40
 *   Crouch_Fwd_Loop        0.69 m/s          0.78 m/s     0.75
 */
export const CONFIG = {
  model: {
    url: '/models/UAL1_Standard.glb',
    // The mannequin is authored facing +Z in armature space (verified: Roll_RM
    // drives root.position +Z by 4.99 m over the roll).
    forwardSign: 1,
    height: 1.829,
  },

  locomotion: {
    // Blend space samples: { clip, speed } -- speed is both the blend axis
    // coordinate and the clip's authored ground speed.
    // `phase` is the normalised time of left-foot ground contact, measured off
    // each clip. Feeding it to the sync group lines the clips up on the same gait
    // event, so a walk/jog blend puts both left-foot plants at the same instant.
    standing: [
      { clip: 'Idle_Loop', speed: 0.0, phase: 0.0 },
      { clip: 'Walk_Loop', speed: 1.0, phase: 0.075 },
      { clip: 'Jog_Fwd_Loop', speed: 3.1, phase: 0.025 },
      { clip: 'Sprint_Loop', speed: 4.4, phase: 0.029 },
    ],
    crouched: [
      { clip: 'Crouch_Idle_Loop', speed: 0.0, phase: 0.0 },
      { clip: 'Crouch_Fwd_Loop', speed: 0.75, phase: 0.983 },
    ],
    // Must match Walk_Loop's authored speed, otherwise "walk" is really a
    // walk/jog blend -- which reads as a slowed-down run rather than a walk.
    walkSpeed: 1.0,
    jogSpeed: 3.1,
    sprintSpeed: 4.4,
    crouchSpeed: 0.75,
    accel: 14.0,
    decel: 18.0,
    airControl: 0.35,
    turnRate: 12.0,      // rad/s the mesh yaws toward the movement direction
    // Clamp on animation playback rate warping (1 = clip plays at authored rate).
    warpRange: [0.75, 1.35],
    // Root-motion one-shots (roll, lunge) blend back to locomotion at this point
    // in the clip *if the player is still holding a direction* -- the tail of
    // Roll_RM is a stand-up, and playing it out before resuming reads as a stiff
    // "stand, then run" beat instead of rolling straight back into a sprint.
    rootMotionExitAt: 0.62,
    rootMotionExitFade: 0.26,
  },

  physics: {
    gravity: -22.0,
    capsuleRadius: 0.3,
    capsuleHalfHeight: 0.55,   // cylinder half-height; total = 2*(hh+r) = 1.70
    crouchHalfHeight: 0.25,
    characterOffset: 0.02,
    maxSlopeClimbAngle: 50 * Math.PI / 180,
    minSlopeSlideAngle: 32 * Math.PI / 180,
    autostepHeight: 0.45,
    autostepMinWidth: 0.15,
    snapToGround: 0.35,
    jumpVelocity: 7.2,
    coyoteTime: 0.12,
    jumpBufferTime: 0.15,
    terminalVelocity: -45,
  },

  camera: {
    distance: 4.2,
    minDistance: 1.2,
    height: 1.5,
    shoulder: 0.45,
    fov: 55,
    minPitch: -1.15,
    maxPitch: 0.95,
    sensitivity: 0.0024,
    collisionRadius: 0.22,
    lagPosition: 18.0,
    fovSprintBoost: 8,
  },

  ragdoll: {
    // Linear/angular damping keep the doll from flailing forever.
    linearDamping: 0.10,
    angularDamping: 0.55,

    /**
     * Muscle (PD) gains for the powered ragdoll.
     *
     * A body with no joint stiffness folds like a puppet -- every joint gives
     * way at once and the limbs windmill. Real bodies have muscle tone even when
     * unconscious, so `limp` keeps a small residual stiffness rather than zero.
     * `active` is the strong setting used for physical hit reactions, where the
     * doll is expected to fight back toward the animated pose and recover.
     */
    muscle: {
      active: { kp: 260, kd: 26, linKp: 900, linKd: 70 },
      limp:   { kp: 34,  kd: 7.5, linKp: 0,  linKd: 0 },
      maxTorque: 190,
      maxForce: 900,
    },

    // Physical hit reaction: ramp physics authority in fast, hold, then hand
    // control back to animation.
    reaction: {
      rampIn: 0.06,
      hold: 0.42,
      rampOut: 0.85,
      minImpactSpeed: 1.8,   // m/s of relative approach before a hit registers
      impulseScale: 1.0,
    },
    // Total body mass is distributed across parts by these fractions.
    totalMass: 72,
    impulseMin: 3.5,
    impulseMax: 11.0,
    settleSpeed: 0.35,     // below this avg speed the doll is "asleep"
    settleTime: 0.9,
    getUpBlend: 0.45,      // seconds to blend ragdoll pose -> animation
    minRagdollTime: 1.2,
  },

  footIK: {
    probeUp: 0.60,          // start the ray this far above the character's feet
    probeDown: 0.85,        // and look this far below them
    maxPelvisDrop: 0.42,
    pelvisRate: 9.0,
    blendRate: 8.0,
    // Foot is fully planted below plantRange[0] above the ground and fully free
    // above plantRange[1]; between the two it fades, which keeps the swing leg
    // on the animation instead of dragging it along the floor.
    plantRange: [0.045, 0.24],
    normalWeight: 0.75,
  },

  debug: {
    showColliders: false,
    showRagdollBodies: false,
  },
};
