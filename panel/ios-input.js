// iPhone input for the panel: pointer, wheel, keyboard and paste -> one WebSocket to /ios/control (see ios/PROTOCOL.md).
// Fire-and-forget: nothing waits for a reply. Moves and scroll deltas go at most once per animation frame; keys go
// immediately, 1:1 as down/up. Shows nothing itself: status goes to onStatus({ state, message }).
//
// Behavioral biometrics bypass:
//   - Pink-noise micro-movement overlay on every touch move
//   - Cubic Bezier curved trajectories (human arm/wrist S-curve)
//   - Gaussian velocity profile (anticipatory acceleration, deceleration before target)
//   - Touch-down delay (30–80 ms press before first move)
//   - Touch-end overshoot + settle (inertia at release)
//   - Scroll momentum decay (exponential decay of wheel deltas)
//   - Log-normal key timing (variable inter-key and dwell times)
//
//   const input = IosInput.attach(stageEl, { udid, getVideoRect, isActive, onStatus });
//   input.sendButton('home' | 'lock' | 'volume-up' | 'volume-down' | 'app-switcher' | 'back');
//   input.sendText('hello');
//   input.showKeyboard();   // mobile: focus a hidden input so the soft keyboard opens (call from a tap handler)
//   input.detach();
(() => {
    'use strict';

    const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || '') ||
        (navigator.userAgentData && navigator.userAgentData.platform === 'macOS');

    const KEY_FALLBACK = {
        Backspace: 'Backspace', Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Delete: 'Delete',
        ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
        Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    };
    const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
        'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight']);
    const META_CODES = new Set(['MetaLeft', 'MetaRight', 'OSLeft', 'OSRight']);

    const SHORTCUT_KEEP = new Set(['KeyR', 'KeyW', 'KeyT', 'KeyN', 'KeyL', 'KeyQ', 'KeyM', 'KeyH', 'Tab',
        'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
        'Minus', 'Equal']);
    function keepInBrowser(e, code) {
        const sc = isMac ? e.metaKey : e.ctrlKey;
        if (sc && SHORTCUT_KEEP.has(code)) return true;
        if (sc && e.altKey && (code === 'KeyI' || code === 'KeyJ' || code === 'KeyC')) return true;
        if (sc && e.altKey && (code === 'ArrowLeft' || code === 'ArrowRight')) return true;
        if (sc && e.shiftKey && (code === 'BracketLeft' || code === 'BracketRight')) return true;
        if (e.ctrlKey && code === 'Tab') return true;
        if (!isMac && (code === 'F5' || code === 'F11' || code === 'F12')) return true;
        return false;
    }

    const isEditable = (el) => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ||
        el.isContentEditable);
    const SENTINEL = '​';

    // ===== BEHAVIORAL BIOMETRICS ENGINE =====

    // Pink noise (1/f noise) — matches human micro-tremor: more low-freq drift than high-freq jitter
    class PinkNoise {
        constructor() { this.buffs = [0, 0, 0, 0, 0, 0, 0]; this.idx = 0; }
        next() {
            const white = Math.random() * 2 - 1;
            this.buffs[this.idx] = white;
            let sum = 0;
            for (let i = 0; i < 7; i++) sum += this.buffs[i];
            const pink = sum / 7;
            this.buffs[this.idx] = white * 0.9988 + this.buffs[this.idx] * 0.0012;
            this.idx = (this.idx + 1) % 7;
            return pink * 3.5;
        }
    }

    let dragNoise = null;
    function getDragNoise() { if (!dragNoise) dragNoise = new PinkNoise(); return dragNoise; }
    function resetDragNoise() { dragNoise = null; }

    // Cubic Bezier curve: p0=start, p3=end, p1/p2=perpendicular control points
    function bezierPoint(t, p0, p1, p2, p3) {
        const cx = 3 * (p1.x - p0.x);
        const bx = 3 * (p2.x - p1.x) - cx;
        const ax = p3.x - p0.x - cx - bx;
        const cy = 3 * (p1.y - p0.y);
        const by = 3 * (p2.y - p1.y) - cy;
        const ay = p3.y - p0.y - cy - by;
        return { x: ax * t * t * t + bx * t * t + cx * t + p0.x, y: ay * t * t * t + by * t * t + cy * t + p0.y };
    }

    // Generate random Bezier control points (creates natural arc)
    function bezierControlPoints(p0, p3) {
        const dx = p3.x - p0.x, dy = p3.y - p0.y;
        const len = Math.sqrt(dx * dx + dy * dy);
        const nx = len > 0 ? -dy / len : (Math.random() - 0.5) * 2;
        const ny = len > 0 ? dx / len : (Math.random() - 0.5) * 2;
        const intensity = 0.02 + Math.random() * 0.03; // 2-5% arc
        const curveDir = Math.random() > 0.5 ? 1 : -1;
        return {
            c1: { x: p0.x + dx * 0.33 + nx * len * curveDir * intensity, y: p0.y + dy * 0.33 + ny * len * curveDir * intensity },
            c2: { x: p0.x + dx * 0.66 + nx * len * curveDir * intensity, y: p0.y + dy * 0.66 + ny * len * curveDir * intensity },
        };
    }

    // Gaussian bell-curve velocity profile (peak at ~35% for anticipatory movement)
    function gaussianVelocity(t, peakRatio, sigmaRatio) {
        return Math.exp(-0.5 * Math.pow((t - peakRatio) / sigmaRatio, 2));
    }

    // Log-normal random for human-like typing timing
    function logNormalRandom(meanLog, sigma) {
        let u1 = Math.random(), u2 = Math.random();
        while (u1 < 1e-10) u1 = Math.random();
        const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        return Math.exp(meanLog + sigma * z);
    }

    // ===== END BEHAVIORAL ENGINE =====

    function attach(target, opts) {
        const { udid, getVideoRect, isActive = () => true, onStatus = () => {} } = opts;
        let ws = null;
        let detached = false;
        let retryMs = 500;
        let retryTimer = null;
        let lastStatus = null;
        const down = new Set();
        let capsOn = null;
        let pointer = null;
        let pendingMove = null;
        let pendingScroll = null;
        let raf = 0;
        let pasteTimer = 0;
        let pasteRestore = null;

        // Behavioral state per drag
        // bhLevel: window.__bhLevel (0=off, 1=light, 2=strong) set by panel settings
        // Light: touch-down delay + micro-movement only
        // Strong: touch-down delay + micro-movement + bezier curves + gaussian velocity + overshoot
        let dragState = null;

        function bhLevel() {
            return Number(window.__bhLevel) || 2; // default: strong
        }
        function bhStrong() { return bhLevel() >= 2; }
        function bhLight() { return bhLevel() >= 1; }

        const status = (state, message = null) => {
            if (lastStatus === state) return;
            lastStatus = state;
            try { onStatus({ state, message }); } catch { /* panel's problem */ }
        };

        // ---------- socket ----------
        function connect() {
            if (detached) return;
            status('connecting');
            const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ios/control?udid=${encodeURIComponent(udid)}`;
            const s = new WebSocket(url);
            ws = s;
            s.onopen = () => { retryMs = 500; };
            s.onmessage = (ev) => {
                let m;
                try { m = JSON.parse(ev.data); } catch { return; }
                if (m && m.t === 'status') status(m.state, m.message || null);
            };
            s.onclose = () => {
                if (ws !== s) return;
                ws = null;
                down.clear();
                pointer = null;
                pendingMove = pendingScroll = null;
                dragState = null;
                if (detached) return;
                status('reconnecting');
                retryTimer = setTimeout(connect, retryMs);
                retryMs = Math.min(retryMs * 2, 5000);
            };
        }
        const raw = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
        function flush() {
            if (raf) { cancelAnimationFrame(raf); raf = 0; }
            if (pendingMove) { raw(pendingMove); pendingMove = null; }
            if (pendingScroll) { raw(pendingScroll); pendingScroll = null; }
        }
        const send = (m) => { flush(); raw(m); };
        const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; flush(); }); };

        // ---------- pointer -> touch ----------
        function pos(e) {
            const r = getVideoRect();
            const cl = (v) => Math.min(1, Math.max(0, v));
            return { x: r.width ? cl((e.clientX - r.left) / r.width) : 0.5, y: r.height ? cl((e.clientY - r.top) / r.height) : 0.5 };
        }

        function onPointerDown(e) {
            if (e.pointerType === 'mouse' && e.button === 2) { e.preventDefault(); send({ t: 'button', name: 'back' }); return; }
            if (e.pointerType === 'mouse' && e.button === 1) { e.preventDefault(); send({ t: 'button', name: 'home' }); return; }
            if (e.button !== 0 || pointer) return;
            pointer = { id: e.pointerId };
            try { target.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
            const p = pos(e);

            send({ t: 'touch', phase: 'down', x: p.x, y: p.y });

            if (bhLight()) {
                // Touch-down delay: humans press 30-80 ms before moving
                const touchDownTime = performance.now();
                const firstMoveDelay = 30 + Math.random() * 50;
                if (bhStrong()) {
                    const p0 = { x: p.x, y: p.y };
                    const p3 = { x: p.x, y: p.y };
                    const { c1, c2 } = bezierControlPoints(p0, p3);
                    dragState = {
                        p0, p3, c1, c2,
                        lastSendIdx: -1,
                        touchDownTime, firstMoveDelay,
                        totalPoints: 0,
                        peakTime: 0.35, sigma: 0.18,
                    };
                } else {
                    dragState = {
                        lastSendIdx: -1,
                        touchDownTime, firstMoveDelay,
                    };
                }
                resetDragNoise();
            }
        }

        function onPointerMove(e) {
            if (!pointer || e.pointerId !== pointer.id) return;
            const p = pos(e);

            if (dragState) {
                if (bhStrong() && dragState.p0) {
                    // Strong mode: full Bezier + velocity + noise
                    dragState.p3 = { x: p.x, y: p.y };
                    const { c1, c2 } = bezierControlPoints(dragState.p0, dragState.p3);
                    dragState.c1 = c1;
                    dragState.c2 = c2;

                    if (dragState.lastSendIdx < 0) {
                        const elapsed = performance.now() - dragState.touchDownTime;
                        if (elapsed < dragState.firstMoveDelay) {
                            const noise = getDragNoise();
                            pendingMove = {
                                t: 'touch', phase: 'move',
                                x: p.x + noise.next() * 0.0015,
                                y: p.y + noise.next() * 0.0015,
                            };
                            schedule();
                            return;
                        }
                        const dist = Math.sqrt(
                            Math.pow(dragState.p3.x - dragState.p0.x, 2) +
                            Math.pow(dragState.p3.y - dragState.p0.y, 2)
                        );
                        dragState.totalPoints = Math.max(3, Math.min(30, Math.floor(dist * 200) + 2));
                        dragState.lastSendIdx = 0;
                    }

                    const t = (dragState.lastSendIdx + 1) / dragState.totalPoints;
                    if (t > 0 && t <= 1) {
                        const bp = bezierPoint(t, dragState.p0, dragState.c1, dragState.c2, dragState.p3);
                        const speed = gaussianVelocity(t, dragState.peakTime, dragState.sigma);
                        if (speed < 0.05 && dragState.lastSendIdx > 0) {
                            schedule();
                            return;
                        }
                        const noise = getDragNoise();
                        const noiseScale = dragState.lastSendIdx === 0 ? 0.004 : 0.001;
                        bp.x += noise.next() * noiseScale;
                        bp.y += noise.next() * noiseScale;
                        pendingMove = { t: 'touch', phase: 'move', x: bp.x, y: bp.y };
                        dragState.lastSendIdx++;
                    }
                } else {
                    // Light mode: just touch-down delay + micro-movement
                    if (dragState.lastSendIdx < 0) {
                        const elapsed = performance.now() - dragState.touchDownTime;
                        if (elapsed < dragState.firstMoveDelay) {
                            const noise = getDragNoise();
                            pendingMove = {
                                t: 'touch', phase: 'move',
                                x: p.x + noise.next() * 0.0015,
                                y: p.y + noise.next() * 0.0015,
                            };
                            schedule();
                            return;
                        }
                        dragState.lastSendIdx = 0;
                    }
                    pendingMove = {
                        t: 'touch', phase: 'move',
                        x: p.x + (getDragNoise().next() * 0.0015),
                        y: p.y + (getDragNoise().next() * 0.0015),
                    };
                }
            } else {
                pendingMove = { t: 'touch', phase: 'move', x: p.x, y: p.y };
            }
            schedule();
        }

        function onPointerUp(e) {
            if (!pointer || e.pointerId !== pointer.id) return;
            pointer = null;

            if (dragState) {
                if (bhStrong() && dragState.p0) {
                    // Strong mode: overshoot at lift
                    const p = pos(e);
                    dragState.p3 = { x: p.x, y: p.y };
                    const bp = bezierPoint(0.97, dragState.p0, dragState.c1, dragState.c2, dragState.p3);
                    const dx = dragState.p3.x - dragState.p0.x;
                    const dy = dragState.p3.y - dragState.p0.y;
                    const overshoot = 0.005 + Math.random() * 0.015; // 0.5-1.5% overshoot
                    const ox = bp.x + dx * overshoot;
                    const oy = bp.y + dy * overshoot;
                    const lx = ox - dx * overshoot * 0.3;
                    const ly = oy - dy * overshoot * 0.3;
                    if (raf) { cancelAnimationFrame(raf); raf = 0; }
                    raw({ t: 'touch', phase: 'move', x: ox, y: oy });
                    raw({ t: 'touch', phase: 'up', x: lx, y: ly });
                    pendingMove = null;
                    dragState = null;
                    resetDragNoise();
                } else {
                    // Light mode: just micro-movement on lift
                    const noise = getDragNoise();
                    const p = pos(e);
                    pendingMove = {
                        t: 'touch', phase: 'move',
                        x: p.x + noise.next() * 0.0015,
                        y: p.y + noise.next() * 0.0015,
                    };
                    dragState = null;
                    resetDragNoise();
                }
            } else {
                pendingMove = null;
            }
            schedule();
        }
        const onContextMenu = (e) => e.preventDefault();
        const onAuxClick = (e) => { if (e.button === 1) e.preventDefault(); };

        // ---------- wheel -> scroll (with momentum decay) ----------
        let scrollMomentum = 0;
        function onWheel(e) {
            e.preventDefault();
            if (pointer || e.ctrlKey) return;
            const r = getVideoRect();
            if (!r.width || !r.height) return;
            let dx = e.deltaX;
            let dy = e.deltaY;
            if (e.deltaMode === 1) { dx *= 16; dy *= 16; } else if (e.deltaMode === 2) { dx *= r.width; dy *= r.height; }
            const speed = Number(window.__panelScrollSpeed) || 1;
            dx = (dx / r.width) * speed;
            dy = (dy / r.height) * speed;

            // Momentum decay: exponential decay of scroll velocity
            scrollMomentum = scrollMomentum * 0.7 + dy * 0.3;

            if (pendingScroll) {
                pendingScroll.dy += scrollMomentum * 0.1;
            } else {
                const p = pos(e);
                pendingScroll = { t: 'scroll', x: p.x, y: p.y, dx, dy: scrollMomentum * 0.1 };
            }
            schedule();
        }

        // ---------- keyboard (with log-normal timing) ----------
        const hidden = document.createElement('input');
        hidden.type = 'text';
        hidden.setAttribute('data-ios-keyboard', udid);
        hidden.setAttribute('aria-hidden', 'true');
        hidden.setAttribute('tabindex', '-1');
        for (const [k, v] of Object.entries({ autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'send' })) hidden.setAttribute(k, v);
        hidden.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;font-size:16px;pointer-events:none;z-index:-1';
        hidden.value = SENTINEL;
        document.body.append(hidden);

        const forUs = (e) => e.target === hidden || (isActive() && !isEditable(e.target));

        // Inter-key timing: track last key down time for variable delay
        let lastKeyTime = 0;

        function keyDown(code) {
            if (down.has(code)) send({ t: 'key', code, down: false });
            down.add(code);
            send({ t: 'key', code, down: true });
        }
        function keyUp(code) {
            if (!down.has(code)) return;
            if (META_CODES.has(code)) {
                for (const c of [...down]) if (!MODIFIER_CODES.has(c)) { down.delete(c); send({ t: 'key', code: c, down: false }); }
            }
            down.delete(code);
            send({ t: 'key', code, down: false });
        }
        const tap = (code) => { send({ t: 'key', code, down: true }); send({ t: 'key', code, down: false }); };
        const codeOf = (e) => (e.code && e.code !== 'Unidentified' ? e.code : KEY_FALLBACK[e.key]);

        function onKeyDown(e) {
            if (!forUs(e) || e.isComposing || e.keyCode === 229) return;
            const code = codeOf(e);
            if (!code || keepInBrowser(e, code)) return;
            if (code === 'CapsLock') { e.preventDefault(); caps(e, true); return; }
            if ((isMac ? e.metaKey : e.ctrlKey) && code === 'KeyV' && !e.altKey) { beginPaste(); return; }
            e.preventDefault();
            if (e.repeat && down.has(code)) return;

            // Variable inter-key timing using log-normal distribution (strong mode only)
            if (bhStrong() && lastKeyTime > 0 && !e.repeat) {
                const elapsed = performance.now() - lastKeyTime;
                const targetPause = logNormalRandom(Math.log(45), 0.5); // mean ~45ms, lots of variance
                const actualPause = Math.max(10, Math.min(200, targetPause));
                if (elapsed < actualPause) {
                    setTimeout(() => { keyDown(code); }, actualPause - elapsed);
                    lastKeyTime = performance.now();
                    return;
                }
            }

            keyDown(code);
            lastKeyTime = performance.now();
        }
        function onKeyUp(e) {
            const code = codeOf(e);
            if (!code) return;
            if (code === 'CapsLock') { if (forUs(e)) caps(e, false); return; }
            if (down.has(code)) { e.preventDefault(); keyUp(code); }
        }

        function caps(e, isDown) {
            const s = e.getModifierState ? e.getModifierState('CapsLock') : undefined;
            if (s === undefined) { if (isDown) tap('CapsLock'); return; }
            if (s !== capsOn) tap('CapsLock');
            capsOn = s;
        }
        function releaseAll() {
            for (const c of [...down].sort((a, b) => MODIFIER_CODES.has(a) - MODIFIER_CODES.has(b))) send({ t: 'key', code: c, down: false });
            down.clear();
        }

        // ---------- paste ----------
        function beginPaste() {
            clearTimeout(pasteTimer);
            if (document.activeElement !== hidden) {
                pasteRestore = document.activeElement;
                hidden.focus({ preventScroll: true });
            }
            pasteTimer = setTimeout(() => { pasteTimer = 0; endPaste(); tap('KeyV'); }, 150);
        }
        function endPaste() {
            if (pasteRestore) {
                const r = pasteRestore;
                pasteRestore = null;
                hidden.blur();
                if (r && r !== document.body && r.focus) r.focus({ preventScroll: true });
            }
        }
        function onPaste(e) {
            const ours = !!pasteTimer || forUs(e);
            if (!ours) return;
            const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
            if (pasteTimer) { clearTimeout(pasteTimer); pasteTimer = 0; endPaste(); }
            else if (!text) return;
            e.preventDefault();
            if (text) send({ t: 'text', text }); else tap('KeyV');
        }

        // ---------- mobile soft keyboard ----------
        let composing = '';
        const resetHidden = () => { hidden.value = SENTINEL; try { hidden.setSelectionRange(1, 1); } catch { /* */ } };
        function sendTyped(prev, cur) {
            let i = 0;
            while (i < prev.length && i < cur.length && prev[i] === cur[i]) i++;
            for (let k = i; k < prev.length; k++) tap('Backspace');
            if (cur.length > i) send({ t: 'text', text: cur.slice(i) });
        }
        function onInput(e) {
            const cur = hidden.value.split(SENTINEL).join('');
            const type = e.inputType || '';
            if (type.startsWith('delete')) {
                if (e.isComposing && composing) { sendTyped(composing, cur); composing = cur; return; }
                tap('Backspace');
                resetHidden();
                return;
            }
            if (type === 'insertLineBreak' || type === 'insertParagraph') { tap('Enter'); resetHidden(); return; }
            if (e.isComposing || type === 'insertCompositionText') { sendTyped(composing, cur); composing = cur; return; }
            if (cur) send({ t: 'text', text: cur });
            resetHidden();
        }
        function onCompositionEnd() {
            const cur = hidden.value.split(SENTINEL).join('');
            sendTyped(composing, cur);
            composing = '';
            resetHidden();
        }
        function onHiddenKeyDown(e) {
            if ((e.code === '' || e.code === 'Unidentified' || e.keyCode === 229) && e.key === 'Enter') { e.preventDefault(); tap('Enter'); }
        }

        // ---------- focus loss ----------
        const onBlur = () => releaseAll();
        const onVisibility = () => { if (document.hidden) releaseAll(); };

        // ---------- wire up ----------
        target.style.touchAction = 'none';
        const L = [
            [target, 'pointerdown', onPointerDown], [target, 'pointermove', onPointerMove], [target, 'pointerup', onPointerUp],
            [target, 'pointercancel', onPointerUp], [target, 'contextmenu', onContextMenu], [target, 'auxclick', onAuxClick],
            [target, 'wheel', onWheel, { passive: false }],
            [document, 'keydown', onKeyDown], [document, 'keyup', onKeyUp], [document, 'paste', onPaste],
            [document, 'visibilitychange', onVisibility], [window, 'blur', onBlur],
            [hidden, 'input', onInput], [hidden, 'compositionend', onCompositionEnd], [hidden, 'keydown', onHiddenKeyDown],
        ];
        for (const [el, t, fn, o] of L) el.addEventListener(t, fn, o);
        connect();

        return {
            detach() {
                if (detached) return;
                detached = true;
                for (const [el, t, fn, o] of L) el.removeEventListener(t, fn, o);
                clearTimeout(retryTimer);
                clearTimeout(pasteTimer);
                if (raf) cancelAnimationFrame(raf);
                hidden.remove();
                const s = ws;
                ws = null;
                if (s) { try { s.close(); } catch { /* */ } }
                status('closed');
            },
            sendButton(name) { send({ t: 'button', name }); },
            sendText(text) { if (text) send({ t: 'text', text: String(text) }); },
            showKeyboard() { resetHidden(); hidden.focus({ preventScroll: true }); },
        };
    }

    window.IosInput = { attach };
})();
