// iPhone input for the panel: pointer, wheel, keyboard and paste -> one WebSocket to /ios/control (see ios/PROTOCOL.md).
// Fire-and-forget: nothing waits for a reply. Moves and scroll deltas go at most once per animation frame; keys go
// immediately, 1:1 as down/up. Shows nothing itself: status goes to onStatus({ state, message }).
//
//   const input = IosInput.attach(stageEl, { udid, getVideoRect, isActive, onStatus });
//   input.sendButton('home' | 'lock' | 'volume-up' | 'volume-down' | 'app-switcher' | 'back');
//   input.sendText('blåbær');
//   input.showKeyboard();   // mobile: focus a hidden input so the soft keyboard opens (call from a tap handler)
//   input.detach();
(() => {
    'use strict';

    const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || '') ||
        (navigator.userAgentData && navigator.userAgentData.platform === 'macOS');

    // Mobile browsers often send an empty or 'Unidentified' code: fall back on e.key for keys that have no text.
    const KEY_FALLBACK = {
        Backspace: 'Backspace', Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Delete: 'Delete',
        ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
        Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    };
    const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
        'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight']);
    const META_CODES = new Set(['MetaLeft', 'MetaRight', 'OSLeft', 'OSRight']);

    // Browser shortcuts that stay in the browser (Cmd on Mac, Ctrl elsewhere). Everything else goes to the phone,
    // e.g. Cmd+C/V/A/Z/X (Cmd = Left GUI on the iPhone).
    const SHORTCUT_KEEP = new Set(['KeyR', 'KeyW', 'KeyT', 'KeyN', 'KeyL', 'KeyQ', 'KeyM', 'KeyH', 'Tab',
        'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
        'Minus', 'Equal']);
    function keepInBrowser(e, code) {
        const sc = isMac ? e.metaKey : e.ctrlKey;
        if (sc && SHORTCUT_KEEP.has(code)) return true;                                  // reload, tabs, zoom …
        if (sc && e.altKey && (code === 'KeyI' || code === 'KeyJ' || code === 'KeyC')) return true; // dev tools
        if (sc && e.altKey && (code === 'ArrowLeft' || code === 'ArrowRight')) return true; // switch tab
        if (sc && e.shiftKey && (code === 'BracketLeft' || code === 'BracketRight')) return true; // switch tab
        if (e.ctrlKey && code === 'Tab') return true;                                      // switch tab
        if (!isMac && (code === 'F5' || code === 'F11' || code === 'F12')) return true;
        return false;
    }

    const isEditable = (el) => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ||
        el.isContentEditable);
    const SENTINEL = '​'; // keeps the hidden input non-empty so Backspace always fires an input event

    function attach(target, opts) {
        const { udid, getVideoRect, isActive = () => true, onStatus = () => {} } = opts;
        let ws = null;
        let detached = false;
        let retryMs = 500;
        let retryTimer = null;
        let lastStatus = null;
        const down = new Set();        // key codes we sent down
        let capsOn = null;             // last Caps Lock state we mirrored to the phone (null = unknown)
        let pointer = null;            // { id } of the finger we track
        let pendingMove = null;        // latest move, sent on the next frame
        let pendingScroll = null;      // summed wheel deltas, sent on the next frame
        let raf = 0;
        let pasteTimer = 0;
        let pasteRestore = null;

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
                // The bridge released everything this socket held; start clean.
                down.clear();
                pointer = null;
                pendingMove = pendingScroll = null;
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
        const send = (m) => { flush(); raw(m); }; // keeps order: queued moves/scroll go first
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
        }
        function onPointerMove(e) {
            if (!pointer || e.pointerId !== pointer.id) return;
            const p = pos(e);
            pendingMove = { t: 'touch', phase: 'move', x: p.x, y: p.y };
            schedule();
        }
        function onPointerUp(e) {
            if (!pointer || e.pointerId !== pointer.id) return;
            pointer = null;
            const p = pos(e);
            pendingMove = null;
            send({ t: 'touch', phase: 'up', x: p.x, y: p.y });
        }
        const onContextMenu = (e) => e.preventDefault();
        const onAuxClick = (e) => { if (e.button === 1) e.preventDefault(); }; // no middle-click autoscroll/paste

        // ---------- wheel -> scroll ----------
        function onWheel(e) {
            e.preventDefault();
            if (pointer || e.ctrlKey) return; // finger down, or trackpad pinch
            const r = getVideoRect();
            if (!r.width || !r.height) return;
            let dx = e.deltaX;
            let dy = e.deltaY;
            if (e.deltaMode === 1) { dx *= 16; dy *= 16; } else if (e.deltaMode === 2) { dx *= r.width; dy *= r.height; }
            const speed = Number(window.__panelScrollSpeed) || 1; // the panel's scroll speed setting, as on Android
            dx = (dx / r.width) * speed;
            dy = (dy / r.height) * speed;
            if (pendingScroll) { pendingScroll.dx += dx; pendingScroll.dy += dy; } else {
                const p = pos(e);
                pendingScroll = { t: 'scroll', x: p.x, y: p.y, dx, dy };
            }
            schedule();
        }

        // ---------- keyboard ----------
        const hidden = document.createElement('input');
        hidden.type = 'text';
        hidden.setAttribute('data-ios-keyboard', udid);
        hidden.setAttribute('aria-hidden', 'true');
        hidden.setAttribute('tabindex', '-1');
        for (const [k, v] of Object.entries({ autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'send' })) hidden.setAttribute(k, v);
        hidden.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;font-size:16px;pointer-events:none;z-index:-1';
        hidden.value = SENTINEL;
        document.body.append(hidden);

        // Ours: active device, and not typed into one of the panel's own fields (those also stop propagation).
        const forUs = (e) => e.target === hidden || (isActive() && !isEditable(e.target));

        function keyDown(code) {
            if (down.has(code)) send({ t: 'key', code, down: false }); // a new press of a key whose up we never got
            down.add(code);
            send({ t: 'key', code, down: true });
        }
        function keyUp(code) {
            if (!down.has(code)) return;
            if (META_CODES.has(code)) { // macOS sends no keyup for keys pressed with Cmd held: release them now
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
            if ((isMac ? e.metaKey : e.ctrlKey) && code === 'KeyV' && !e.altKey) { beginPaste(); return; } // no preventDefault
            e.preventDefault();
            if (e.repeat && down.has(code)) return; // iOS repeats held keys itself
            keyDown(code);
        }
        function onKeyUp(e) {
            const code = codeOf(e);
            if (!code) return;
            if (code === 'CapsLock') { if (forUs(e)) caps(e, false); return; }
            if (down.has(code)) { e.preventDefault(); keyUp(code); } // always release what we pressed, active or not
        }
        // Caps Lock: one tap per change of the computer's Caps Lock state. macOS browsers send keydown when it turns
        // on and only keyup when it turns off; others send both on every press. The state tells them apart.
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
        // Browser Cmd/Ctrl+V: let the browser paste (into our hidden input, so every browser fires a paste event) and
        // send the computer's clipboard text. If no text arrives, send Cmd+V to paste the iPhone's own clipboard.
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
        function sendTyped(prev, cur) { // diff of the composition text: backspaces for removed chars, text for new ones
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
        function onHiddenKeyDown(e) { // Enter with an empty input fires no input event on some keyboards
            if ((e.code === '' || e.code === 'Unidentified' || e.keyCode === 229) && e.key === 'Enter') { e.preventDefault(); tap('Enter'); }
        }

        // ---------- focus loss ----------
        const onBlur = () => releaseAll(); // e.g. Cmd+Tab or Cmd+L: the keyups never reach us (pointercancel covers the finger)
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
                if (s) { try { s.close(); } catch { /* */ } } // the bridge releases held keys and the finger
                status('closed');
            },
            sendButton(name) { send({ t: 'button', name }); },
            sendText(text) { if (text) send({ t: 'text', text: String(text) }); },
            showKeyboard() { resetHidden(); hidden.focus({ preventScroll: true }); },
        };
    }

    window.IosInput = { attach };
})();
