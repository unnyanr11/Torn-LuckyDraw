const reduce = matchMedia('(prefers-reduced-motion: reduce)');
const fine = matchMedia('(hover: hover) and (pointer: fine)');
const ease = 'cubic-bezier(.22, 1, .36, 1)';
const animations = new WeakMap();

function play(node, frames, options) {
  animations.get(node)?.cancel();
  if (!reduce.matches) animations.set(node, node.animate(frames, { easing: ease, ...options }));
}

export function enter(nodes) {
  nodes.forEach((node, index) => play(node, [
    { transform: 'translateY(12px)', opacity: 0 },
    { transform: 'translateY(0)', opacity: 1 },
  ], { duration: 360, delay: index * 40, fill: 'backwards' }));
}

export function moveIndicator(indicator, button) {
  const old = indicator.getBoundingClientRect();
  animations.get(indicator)?.cancel();
  indicator.style.width = button.offsetWidth + 'px';
  indicator.style.height = button.offsetHeight + 'px';
  indicator.style.left = button.offsetLeft + 'px';
  indicator.style.top = button.offsetTop + 'px';
  const next = indicator.getBoundingClientRect();
  // FLIP inverts the measured layout delta, then animates back to identity.
  if (old.width && next.width) play(indicator, [
    { transform: `translateX(${old.left - next.left}px) scaleX(${old.width / next.width})`, transformOrigin: 'left center' },
    { transform: 'none', transformOrigin: 'left center' },
  ], { duration: 260 });
}

export function openDialog(dialog, trigger) {
  if (dialog.open) return;
  const from = trigger?.getBoundingClientRect?.();
  dialog.showModal();
  if (!from) return;
  const to = dialog.getBoundingClientRect();
  play(dialog, [
    { transform: `translate3d(${from.left + from.width / 2 - to.left - to.width / 2}px, ${from.top + from.height / 2 - to.top - to.height / 2}px, 0) scale(.92)`, opacity: 0 },
    { transform: 'none', opacity: 1 },
  ], { duration: 320 });
}

export function installMotion() {
  let pointer;
  let frame = 0;
  let previousTime;
  let lit;
  const moving = new Map();
  const radius = 40;
  const step = (position, velocity, target, dt) => {
    // Exact critically damped spring, with damping 2√(400 × .8).
    // Solving the spring analytically keeps it stable through frame drops.
    const omega = Math.sqrt(400 / .8);
    const offset = position - target;
    const speed = velocity + omega * offset;
    const decay = Math.exp(-omega * dt);
    return [target + (offset + speed * dt) * decay, (velocity - omega * speed * dt) * decay];
  };
  function resetButton(button) {
    button.removeAttribute('data-magnetic');
    button.style.removeProperty('--pull-x');
    button.style.removeProperty('--pull-y');
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
  function update(time) {
    frame = 0;
    const dt = previousTime === undefined ? 1 / 60 : Math.min(.05, (time - previousTime) / 1000);
    previousTime = time;
    if (reduce.matches || !fine.matches) {
      lit?.removeAttribute('data-lit');
      lit = null;
      for (const button of moving.keys()) resetButton(button);
      moving.clear();
      previousTime = undefined;
      return;
    }
    const target = pointer && document.elementFromPoint(pointer.x, pointer.y)?.closest('.surface');
    if (lit !== target) {
      lit?.removeAttribute('data-lit');
      lit = target;
      lit?.setAttribute('data-lit', '');
    }
    if (lit && pointer) {
      const box = lit.getBoundingClientRect();
      lit.style.setProperty('--mouse-x', pointer.x - box.left + 'px');
      lit.style.setProperty('--mouse-y', pointer.y - box.top + 'px');
    }
    const root = document.querySelector('dialog[open]') ?? document.querySelector('main');
    for (const button of root.querySelectorAll('button.primary, button.secondary')) {
      if (!pointer || button.disabled || !button.getClientRects().length) continue;
      const box = button.getBoundingClientRect();
      const state = moving.get(button) ?? { x: 0, y: 0, vx: 0, vy: 0 };
      const left = box.left - state.x;
      const top = box.top - state.y;
      const distance = Math.hypot(
        Math.max(left - pointer.x, 0, pointer.x - left - box.width),
        Math.max(top - pointer.y, 0, pointer.y - top - box.height),
      );
      if (distance < radius) {
        const weight = 1 - distance / radius;
        const clamp = value => Math.max(-6, Math.min(6, value));
        state.tx = clamp((pointer.x - left - box.width / 2) * .16) * weight;
        state.ty = clamp((pointer.y - top - box.height / 2) * .20) * weight;
        moving.set(button, state);
      }
    }
    let unsettled = false;
    for (const [button, state] of moving) {
      const tx = state.tx ?? 0;
      const ty = state.ty ?? 0;
      delete state.tx;
      delete state.ty;
      [state.x, state.vx] = step(state.x, state.vx, tx, dt);
      [state.y, state.vy] = step(state.y, state.vy, ty, dt);
      if (!button.isConnected || (!tx && !ty && Math.hypot(state.x, state.y, state.vx, state.vy) < .08)) {
        resetButton(button);
        moving.delete(button);
        continue;
      }
      button.setAttribute('data-magnetic', '');
      button.style.setProperty('--pull-x', state.x + 'px');
      button.style.setProperty('--pull-y', state.y + 'px');
      unsettled ||= Math.hypot(state.x - tx, state.y - ty, state.vx, state.vy) > .035;
    }
    if (unsettled) schedule();
    else previousTime = undefined;
  }

  document.addEventListener('pointermove', event => {
    if (event.pointerType === 'mouse' && !reduce.matches && fine.matches) {
      pointer = { x: event.clientX, y: event.clientY };
      schedule();
    }
  }, { passive: true });

  function clearPointer() { pointer = null; schedule(); }
  document.documentElement.addEventListener('pointerleave', clearPointer);
  window.addEventListener('blur', clearPointer);
  reduce.addEventListener('change', clearPointer);
  fine.addEventListener('change', clearPointer);

  let scrollFrame = 0;
  window.addEventListener('scroll', () => {
    if (reduce.matches || scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      document.getElementById('ambient').style.transform = `translate3d(0, ${-Math.min(scrollY * .06, 50)}px, 0)`;
      if (pointer) schedule();
    });
  }, { passive: true });
}
