const bar = (v, dim = false) =>
  `<span class="bar${dim ? ' dim' : ''}"><i style="width:${Math.max(0, Math.min(1, v)) * 100}%"></i></span>`;
const row = (k, v, accent = false) =>
  `<div class="row"><span class="k">${k}</span><span class="v${accent ? ' accent' : ''}">${v}</span></div>`;

export function renderHud(el, s) {
  const w = s.blend.weights
    .map((x) => `<div class="sample"><span class="n">${x.name}</span><span class="w">${x.w.toFixed(3)}</span></div>${bar(x.w)}`)
    .join('');

  el.innerHTML = `
    <h4>Character</h4>
    ${row('state', s.state, true)}
    ${row('mode', s.mode)}
    ${row('speed', `${s.speed.toFixed(2)} m/s`)}
    ${bar(s.speed / 5.0)}
    ${row('grounded', s.grounded ? 'yes' : 'no')}
    ${row('crouched', s.crouching ? 'yes' : 'no')}

    <h4>Blend space &mdash; ${s.blend.name}</h4>
    ${row('axis (speed)', s.blend.input.toFixed(2))}
    ${row('play rate', `${s.blend.playRate.toFixed(3)}x`)}
    ${w || '<div class="sample"><span class="n">(muted)</span></div>'}

    <h4>Root motion</h4>
    ${row('this frame', `${s.rootMotion.length() > 1e-6 ? s.rootMotion.length().toFixed(4) : '0'} m`, s.rootMotion.length() > 1e-6)}
    ${row('local dz', s.rootMotion.z.toFixed(4))}

    <h4>Foot IK</h4>
    ${row('weight', s.ikWeight.toFixed(2))}
    ${bar(s.ikWeight, true)}
    ${row('pelvis drop', `${s.pelvisOffset.toFixed(3)} m`)}

    <h4>Ragdoll</h4>
    ${row('sim mode', s.ragdollMode, s.ragdollMode !== '-')}
    ${row('physics blend', s.physicsWeight.toFixed(2), s.physicsWeight > 0.01)}
    ${bar(s.physicsWeight)}
    ${row('reacting', s.reacting ? 'yes' : 'no', s.reacting)}
    ${row('last hit part', s.lastHit)}
    ${row('active', s.ragdollActive ? 'yes' : 'no', s.ragdollActive)}
    ${row('flavour', s.ragdollFlavour)}
    ${s.ragdollActive ? row('avg speed', `${s.ragdollSpeed.toFixed(2)} m/s`) : ''}
    ${s.ragdollActive ? row('settled', s.ragdollSettled ? 'yes — press R' : 'no') : ''}

    <hr/>
    ${row('fps', s.fps.toFixed(0))}
    ${row('bodies', s.bodies)}
  `;
}
