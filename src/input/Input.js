/** Keyboard + pointer-lock mouse input. */
export class Input {
  constructor(canvas) {
    this.canvas = canvas;
    this.keys = new Set();
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheel = 0;
    this.locked = false;
    this._pressed = new Set();   // edge-triggered, cleared each frame
    this._mousePressed = new Set();
    this.mouseButtons = new Set();

    addEventListener('keydown', (e) => {
      if (e.repeat) return;
      const c = e.code;
      this.keys.add(c);
      this._pressed.add(c);
      if (c === 'Space' || c.startsWith('Arrow')) e.preventDefault();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => { this.keys.clear(); this.mouseButtons.clear(); });

    // Bound to the document rather than the canvas: anything painted over the
    // viewport (the click-to-play card, a future pause menu) would otherwise
    // absorb the click and leave the game unable to start.
    document.addEventListener('mousedown', (e) => {
      if (!this.locked) { this.requestLock(); return; }
      this.mouseButtons.add(e.button);
      this._mousePressed.add(e.button);
    });
    addEventListener('mouseup', (e) => this.mouseButtons.delete(e.button));
    addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      this.mouseDX += e.movementX;
      this.mouseDY += e.movementY;
    });
    addEventListener('wheel', (e) => { if (this.locked) { this.wheel += e.deltaY; e.preventDefault(); } }, { passive: false });
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === canvas;
      this.onLockChange?.(this.locked);
    });
  }

  /**
   * Ask for pointer lock. Browsers rate-limit re-locking for roughly a second
   * after Esc, and the rejected promise is otherwise unhandled noise -- so
   * swallow it and retry once, which covers the common "Esc then click straight
   * back in" case.
   */
  requestLock() {
    if (this.locked || this._lockPending) return;
    this._lockPending = true;
    const done = () => { this._lockPending = false; };
    try {
      const r = this.canvas.requestPointerLock();
      if (r && typeof r.then === 'function') {
        r.then(done, () => { done(); this._onLockFailed(); });
      } else done();
    } catch { done(); this._onLockFailed(); }
  }

  _onLockFailed() {
    this.onLockFailed?.();
    // Browsers rate-limit re-locking for ~1s after Esc; retry once so the common
    // "Esc then click straight back in" case succeeds on its own.
    clearTimeout(this._lockRetry);
    this._lockRetry = setTimeout(() => {
      if (this.locked) return;
      try { this.canvas.requestPointerLock()?.catch?.(() => {}); } catch { /* ignore */ }
    }, 1300);
  }

  down(code) { return this.keys.has(code); }
  pressed(code) { return this._pressed.has(code); }
  mouseDown(btn) { return this.mouseButtons.has(btn); }
  mousePressed(btn) { return this._mousePressed.has(btn); }

  /** Movement intent in camera-relative space: x = right, y = forward. */
  moveAxis() {
    let x = 0, y = 0;
    if (this.down('KeyW') || this.down('ArrowUp')) y += 1;
    if (this.down('KeyS') || this.down('ArrowDown')) y -= 1;
    if (this.down('KeyD') || this.down('ArrowRight')) x += 1;
    if (this.down('KeyA') || this.down('ArrowLeft')) x -= 1;
    const len = Math.hypot(x, y);
    return len > 1 ? { x: x / len, y: y / len } : { x, y };
  }

  endFrame() {
    this._pressed.clear();
    this._mousePressed.clear();
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheel = 0;
  }
}
