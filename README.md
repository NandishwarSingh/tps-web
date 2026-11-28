# tps-web: Unreal-style root-motion third-person controller, in the browser

Three.js + Rapier, driven by the **Quaternius Universal Animation Library**
(`UAL1_Standard.glb`, 45 clips, CC0). It rebuilds the pieces you'd wire up in
Unreal: a blend space, root motion, an animation state machine with crossfades,
a capsule character movement component, and a physics ragdoll: as plain modules.

```bash
npm install
npm run dev      # http://localhost:5173
npm run build
```

## Controls

| | |
|---|---|
| `W A S D` | move (camera-relative) |
| `Shift` / `Alt` | sprint / walk |
| `Ctrl` or `C` | crouch (hold) |
| `Space` | jump |
| `LMB` | sword attack (root motion) |
| `Q` | dodge roll (root motion) |
| `F` | **physical hit reaction** (procedural, powered ragdoll) |
| `H` | canned hit-reaction clip, for comparison |
| `R` | ragdoll: press again once settled to get up |
| `G` | ragdoll instantly, skipping the death clip |
| mouse / wheel | look / zoom · `Esc` releases the pointer |

## How the parts map to Unreal

### Blend space (`src/anim/BlendSpace.js`)

Samples sit on a rectangular grid in a 1D or 2D parameter space; sampling
bilinearly interpolates the four bracketing samples and writes the weights
through `setEffectiveWeight`. Two things make it look right rather than merely
work:

**Phase synchronisation.** Every sample shares one normalised phase that advances
by `dt / (weighted mean of clip durations)`, and each action's `time` is driven
from it (`action.paused = true`, so three.js leaves the time alone and just
evaluates the pose there). Without this, walk and jog run at independent rates
and the blended pose shows two sets of legs fighting. This is Unreal's sync group.

**Sync markers.** Each sample also carries the normalised time of its left-foot
ground contact, measured off the clip (`Walk_Loop` 0.075, `Jog_Fwd_Loop` 0.025,
`Sprint_Loop` 0.029). The shared phase is offset by that per clip, so a walk/jog
blend puts both left-foot plants on the same instant rather than 5% of a cycle
apart.

**Authored speeds are measured, not guessed.** Feeding the blend space a wrong
speed per clip is what causes foot sliding, so the numbers in `src/config.js`
came from running forward kinematics over the skeleton and measuring how fast the
planted foot travels backwards, cross-checked against stride ÷ cadence:

| clip | stance estimate | stride estimate | used |
|---|---|---|---|
| `Walk_Loop` | 0.98 m/s | 1.02 m/s | **1.00** |
| `Jog_Fwd_Loop` | 5.95 m/s | 3.11 m/s | **3.10** |
| `Sprint_Loop` | 8.93 m/s | 4.00 m/s | **4.40** |
| `Crouch_Fwd_Loop` | 0.69 m/s | 0.78 m/s | **0.75** |

The walk *movement* speed is pinned to `Walk_Loop`'s authored 1.0 m/s. Setting it
anywhere else makes "walk" a walk/jog blend, which reads as a slowed-down run
rather than a walk.

Walk has long ground contact so both estimators agree. The run clips only touch
down for ~55 of 360 sampled frames, which makes the stance estimator unreliable
there (it implies a 2.8 m stride), so the stride estimate wins. All four are
plain config values: tune them by eye against the live HUD.

### Root motion (`src/anim/RootMotion.js`)

The library ships `_RM` variants (`Roll_RM`, `Sword_Attack_RM`, `ClimbUp_1m_RM`, …)
with displacement baked onto the root bone. At load, each clip's root translation
curve is captured as an interpolant and the curve *in the clip* is flattened to
its t=0 value, so the pose stops drifting away from the capsule. Per frame the
delta between the previous and current clip time is rotated into world space and
handed to the movement code instead of to the mesh.

The curve is flattened rather than deleted on purpose: three.js leaves a binding
at its last written value if no action drives it, so removing the track would
strand the root bone wherever the previous clip left it.

In-place loops (root delta < 2 cm) are detected and left completely alone.

### State machine (`src/anim/AnimGraph.js`)

Nodes are either a blend space or a clip. During a transition both the outgoing
and incoming node are updated with complementary smoothstepped weights, so a
blend space can crossfade into a one-shot and back without popping. Root motion is
blended by the same weight, which is what stops a dodge roll snapping forward on
frame one.

### Foot IK (`src/anim/FootIK.js`)

Analytic two-bone IK per leg. The knee is bent to the exact distance the target
needs (law of cosines), then the whole leg is swung so the ankle lands on the
target: bend first, aim second, so the solve is exact in one pass with no
iteration and no drift. Measured residual on a planted foot: **5.9e-10 m**.

Each foot raycasts for its own ground and is pinned at `ground + ankle height`,
with the foot rolled onto the surface normal. Stance feet are pinned and swing
feet are left to the animation, faded by how close the animated foot already is
to the floor, so the swing leg is never dragged along the ground.

The pelvis is lowered by the deepest drop either foot needs, but measured
against the character's *base plane*, not against the animated foot. Measuring
against the foot means a raised swing foot reads as "ground is far below" on
every single stride and hauls the pelvis down on flat ground. The pelvis only
ever moves down, never up.

### Movement (`src/char/Character.js`)

Rapier's `KinematicCharacterController` with autostep (0.45 m), snap-to-ground,
a 50° slope limit, and impulses applied to dynamic bodies so crates get shoved.
Coyote time and jump buffering are in there. Root motion is folded into the same
desired-translation vector as ordinary velocity, so it still collides properly:
a roll into a wall stops at the wall.

### Ragdoll (`src/char/Ragdoll.js`)

13 capsules mapped onto the UE-style skeleton (`pelvis`, `spine_02`, `Head`,
upper/lower arms, thighs, calves, feet), built **from the pose the character is
in at the moment of death** and inheriting its velocity, so the doll keeps the
animation's silhouette instead of snapping to a T-pose.

Every rigid body is created with the *same* orientation (the character's yaw) and
the capsule is rotated inside the body to line up with its bone. That is
deliberate: Rapier's revolute joints take a single hinge axis shared by both
bodies, so a common frame is what makes elbows and knees hinge sanely, and it
puts each joint's zero angle exactly at the captured pose, which is why the limits
are expressed relative to it. Shoulders/hips/neck are spherical; elbows and knees
are limited revolute hinges.

**Muscles (powered ragdoll).** Every joint runs a PD controller. Rapier's
spherical joints carry no cone limit, so nothing but muscle tone stops a head
folding into its own chest: with zero stiffness the doll collapses like a
puppet, every joint giving way at once. Gains are scaled by part mass and by a
per-joint stiffness multiplier: the neck and spine resist hard (3.4x, 2.2x), the
shoulders barely at all (0.9x), roughly how a real body behaves when it goes
slack. Limp mode keeps residual tone rather than dropping to zero. Limbs also
collide with each other (adjacent pairs excluded per-joint), so an arm can't sink
through the torso.

The two modes drive toward different targets, which matters:

- **`active`** aims at the absolute pose the animation wants, so the doll fights
  back toward the animation and recovers.
- **`limp`** aims each limb at its *parent's* current orientation. Every body is
  built sharing one frame, so "aligned with my parent" is the rest pose. Using
  the animated pose here would have the corpse trying to stand up.

**Physical hit reactions (`F`, or any hard impact).** A powered ragdoll is spawned
from the *current* animated pose, shoved, and pulled back by its muscles. Building
from the current pose means simulated and animated agree exactly on frame one, so
ramping physics authority in produces no pop, and tearing it down again doesn't
pop either. Physics blend ramps in over 60 ms, holds, then fades back to
animation over 850 ms, at which point the bodies are destroyed. The character
keeps running under player control the whole time; foot IK hands authority back
in proportion to how much physics is showing. Anything dynamic the capsule hits
above 1.8 m/s relative approach triggers the same path automatically.

Death picks one of six randomised behaviours: `limp`, `blast`, `headshot`,
`spin`, `trip`, `launch`: with randomised impulse direction and magnitude, and
~45% of the time plays a random death/hit clip for a beat first and goes limp
mid-animation. Getting up captures the final ragdoll pose and slerps every bone
back to the animated pose over 0.45 s while the capsule is re-seated by a
downward raycast from the pelvis.

## Verified behaviour

Driven through a real Chromium session (Playwright), zero console errors:

- Root motion travel matches the baked curves: roll **4.81 m** (baked 4.99),
  sword attack **1.50 m** (baked 1.501).
- Blend at 2.0 m/s gives `Walk 0.5238 / Jog 0.4762`, summing to `1.0000`.
- Sync markers: raw normalised times differ by exactly the clips' 0.05 gait
  offset, while **gait phase spread is `0.00e+0`**: both clips plant the left
  foot on the same frame.
- Foot IK: planted-foot residual **5.9e-10 m**; on the staircase each foot finds
  its own step (`0.88 m` / `1.10 m`) and stays pinned while the pelvis drops.
- Rolling out of a sprint resumes `Sprint_Loop` at full 4.4 m/s with no idle
  frame in between.
- `A`/`D` move screen-left / screen-right.
- Physical reaction ramps to full physics in ~150 ms and returns to pure
  animation by ~1.36 s, with the character still under control at 3.1 m/s
  throughout; no NaNs.
- Limp ragdoll peaks at 4.3 m/s average part speed (no solver blow-up with
  self-collision on) and settles to 0.02 m/s.
- Crouch / jump / land / roll / attack / ragdoll / recover all route correctly,
  60 fps, zero console errors.

## Known limits

- **The locomotion blend space is 1D (speed).** UAL1 has no strafe or backward
  locomotion clips, so there is no second axis to build. `BlendSpace` already
  handles a 2D grid: adding strafe clips is a config change, not a code change.
  The character turns to face its movement direction instead of strafing.
- Root motion consumes translation only. The `_RM` clips here are straight-line
  moves; rotational root motion is not extracted.
- Rapier's JS spherical joints expose no cone limits, so shoulder/hip range is
  held by muscle tone rather than a hard constraint. A limb can still be forced
  into an unnatural angle by a large enough impulse.
- Foot IK adjusts pitch/height only: no foot *yaw* alignment, and no hand IK.

## Assets

`public/models/UAL1_Standard.glb`, `UAL2_Standard.glb`: Universal Animation
Library by [Quaternius](https://quaternius.com), **CC0 1.0**. UAL2 is copied in
and unused; it adds 43 more clips (combat combos, climbing, zombie set) on the
same skeleton, so it can be swapped in or merged without retargeting.

## License

GPL-3.0-or-later. See [LICENSE](./LICENSE).
