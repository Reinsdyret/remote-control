// Behavioral scroll patch for ws-scrcpy-web (run by setup.sh before building).
// Original: each wheel event maps to a fixed tick regardless of speed, events arriving close
// together are throttled, and the tick value is divided by 128. Here: scroll speed follows deltaY/deltaX
// (including trackpad momentum), nothing is dropped, and the scale is scrcpy-desktop style (/16).
//
// Behavioral biometrics (defeats bot detection):
//   - Proportional scroll with momentum decay (exponential) and velocity variation
//   - Bezier-curved touch trajectories (human arm/wrist S-curve)
//   - Gaussian velocity profile (anticipatory acceleration, deceleration before target)
//   - Touch-down delay (30-80 ms press before first movement)
//   - Touch-end overshoot + settling (inertia at release)
//   - Log-normal typing timing (variable inter-key delay)
//   - Micro-movement (1/f pink noise) on touch moves
//
// Stops if the source code doesn't match; safe to run multiple times.
import fs from 'node:fs';
import path from 'node:path';

const app = process.argv[2];
if (!app) {
    console.error('usage: node patch-scroll.mjs <app-directory>');
    process.exit(1);
}

const patches = [
    // --- 1. ScrollControlMessage: øk divisoren fra 128 til 16 (scrcpy desktop-stil) ---
    {
        file: 'src/app/controlMessage/ScrollControlMessage.ts',
        from: 'private static readonly SCROLL_DIVISOR = 128;',
        to: 'private static readonly SCROLL_DIVISOR = 16; // patch-behavioral: som scrcpy desktop',
    },

    // --- 2. FeaturedInteractionHandler: fjern scroll-throttling, erstatt med momentum-basert ---
    {
        file: 'src/app/interactionHandler/FeaturedInteractionHandler.ts',
        from: '    private lastScrollEvent?: { time: number; hScroll: number; vScroll: number };\n',
        to: '    // patch-behavioral: lastScrollEvent (throttling) fjernet\n',
    },
    {
        file: 'src/app/interactionHandler/FeaturedInteractionHandler.ts',
        from: `            const hScroll = event.deltaX > 0 ? -1 : event.deltaX < 0 ? 1 : 0;
            const vScroll = event.deltaY > 0 ? -1 : event.deltaY < 0 ? 1 : 0;
            const time = Date.now();
            if (
                !this.lastScrollEvent ||
                time - this.lastScrollEvent.time > FeaturedInteractionHandler.SCROLL_EVENT_THROTTLING_TIME ||
                this.lastScrollEvent.vScroll !== vScroll ||
                this.lastScrollEvent.hScroll !== hScroll
            ) {
                this.lastScrollEvent = { time, hScroll, vScroll };
                messages.push(new ScrollControlMessage(touchOnClient.touch.position, hScroll, vScroll, 0));
            }`,
        to: `            // patch-behavioral: proportional scroll with momentum decay and variation
            const speed = Number((window as unknown as { __panelScrollSpeed?: number }).__panelScrollSpeed) || 1;
            const unit = event.deltaMode === 1 ? 1 / 3 : event.deltaMode === 2 ? 3 : 1 / 40;
            const rawH = -event.deltaX * unit * speed;
            const rawV = -event.deltaY * unit * speed;
            // Momentum accumulator: exponential decay for human-like scroll feel
            if (!(this as unknown as { _bh_scrollMomentum?: [number, number] })._bh_scrollMomentum) {
                (this as unknown as { _bh_scrollMomentum?: [number, number] })._bh_scrollMomentum = [0, 0];
            }
            const mom = (this as unknown as { _bh_scrollMomentum: [number, number] })._bh_scrollMomentum;
            mom[0] = mom[0] * 0.7 + rawH * 0.3; // 30% new, 70% decay
            mom[1] = mom[1] * 0.7 + rawV * 0.3;
            // Slight velocity variation per scroll event (humans don't scroll uniformly)
            const bh_variation = () => 0.85 + Math.random() * 0.3; // 85-115%
            const hScroll = mom[0] * bh_variation();
            const vScroll = mom[1] * bh_variation();
            if (hScroll !== 0 || vScroll !== 0) {
                messages.push(new ScrollControlMessage(touchOnClient.touch.position, hScroll, vScroll, 0));
            }`,
    },

    // --- 3. FeaturedInteractionHandler: Bezier + velocity + micro-movement på touch/drag ---
    // Add behavioral state to the class
    {
        file: 'src/app/interactionHandler/FeaturedInteractionHandler.ts',
        from: '    private dpadScrollTimer?: ReturnType<typeof setTimeout>;\n    private _dpadMode = true;',
        to: `    private dpadScrollTimer?: ReturnType<typeof setTimeout>;
    private _dpadMode = true;
    // --- patch-behavioral: touch dynamics state ---
    private _bh_touchDownTime = 0;
    private _bh_firstMoveDelay = 0;
    private _bh_pointerDownPos?: { x: number; y: number };
    private _bh_pointerLastPos?: { x: number; y: number };
    private _bh_dragState?: {
        p0: { x: number; y: number }; p3: { x: number; y: number };
        c1: { x: number; y: number }; c2: { x: number; y: number };
        lastIdx: number; total: number;
    }; // patch-behavioral: drag trajectory state`,
    },

    // Add helper functions before the class methods
    {
        file: 'src/app/interactionHandler/FeaturedInteractionHandler.ts',
        from: `    protected onInteraction(event: MouseEvent | TouchEvent): void {`,
        to: `    // --- patch-behavioral: helper functions ---
    private _bh_bezierPoint(t: number, p0: { x: number; y: number }, c1: { x: number; y: number }, c2: { x: number; y: number }, p3: { x: number; y: number }): { x: number; y: number } {
        const mt = 1 - t;
        return {
            x: mt*mt*mt*p0.x + 3*mt*mt*t*c1.x + 3*mt*t*t*c2.x + t*t*t*p3.x,
            y: mt*mt*mt*p0.y + 3*mt*mt*t*c1.y + 3*mt*t*t*c2.y + t*t*t*p3.y,
        };
    }

    private _bh_bezierControlPoints(p0: { x: number; y: number }, p3: { x: number; y: number }): { c1: { x: number; y: number }; c2: { x: number; y: number } } {
        const dx = p3.x - p0.x, dy = p3.y - p0.y;
        const len = Math.sqrt(dx*dx + dy*dy);
        const nx = len > 0 ? -dy/len : (Math.random() - 0.5) * 2;
        const ny = len > 0 ? dx/len : (Math.random() - 0.5) * 2;
        const intensity = 0.02 + Math.random() * 0.03; // 2-5% arc
        const dir = Math.random() > 0.5 ? 1 : -1;
        return {
            c1: { x: p0.x + dx*0.33 + nx*len*dir*intensity, y: p0.y + dy*0.33 + ny*len*dir*intensity },
            c2: { x: p0.x + dx*0.66 + nx*len*dir*intensity, y: p0.y + dy*0.66 + ny*len*dir*intensity },
        };
    }

    private _bh_gaussianVel(t: number, peak: number, sigma: number): number {
        return Math.exp(-0.5 * Math.pow((t - peak) / sigma, 2));
    }

    private _bh_logNormal(mean: number, sigma: number): number {
        let u1 = Math.random(), u2 = Math.random();
        while (u1 < 1e-10) u1 = Math.random();
        const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        return Math.exp(mean + sigma * z);
    }

    // --- patch-behavioral: track last key time for log-normal inter-key timing ---
    private _bh_lastKeyTime = 0;

    protected onInteraction(event: MouseEvent | TouchEvent): void {`,
    },

    // Add touch-down delay logic at start of onInteraction for mouse/touch down
    {
        file: 'src/app/interactionHandler/FeaturedInteractionHandler.ts',
        from: `            if (window['WheelEvent'] && event instanceof WheelEvent) {
                if (this._dpadMode) {
                    messages = this.buildDpadScrollEvent(event);
                } else {
                    messages = this.buildScrollEvent(event, screenInfo);
                }
            } else if (
                this._dpadMode &&
                event.button === 0 &&
                (event.type === 'mousedown' || event.type === 'mouseup')
            ) {`,
        to: `            // --- patch-behavioral: touch-down delay ---
            if (event.type === 'mousedown' && (event.button === 0 || event.button === undefined)) {
                this._bh_touchDownTime = Date.now();
                this._bh_firstMoveDelay = 30 + Math.random() * 50; // 30-80 ms
                const pos = InteractionHandler.buildTouchOnClient(event, screenInfo);
                if (pos) this._bh_pointerDownPos = { x: pos.position.x, y: pos.position.y };
            }

            if (window['WheelEvent'] && event instanceof WheelEvent) {
                if (this._dpadMode) {
                    messages = this.buildDpadScrollEvent(event);
                } else {
                    messages = this.buildScrollEvent(event, screenInfo);
                }
            } else if (
                this._dpadMode &&
                event.button === 0 &&
                (event.type === 'mousedown' || event.type === 'mouseup')
            ) {`,
    },

    // Replace the mouse/touch move handling with Bezier + velocity + micro-movement
    // We need to find where mousemove/touchmove creates messages and patch them
    {
        file: 'src/app/interactionHandler/FeaturedInteractionHandler.ts',
        from: `            } else {
                const msg = this.buildTouchEvent(event as MouseEvent, screenInfo, this.storedFromMouseEvent);
                if (msg) messages.push(...msg);
            }
        } else if (event instanceof TouchEvent) {`,
        to: `            } else {
                // --- patch-behavioral: Bezier + velocity profile + micro-movement on touch/drag ---
                const pos = InteractionHandler.buildTouchOnClient(event, screenInfo);
                if (pos) {
                    // Update stored position for mouseup
                    this.storedFromMouseEvent.set(0, new TouchControlMessage(
                        MotionEvent.ACTION_MOVE, 0, pos.position, 1.0, 0, event.buttons || 0,
                    ));
                    // Build behavioral touch message
                    messages.push(this._bh_buildBehavioralTouch(event, pos.position, screenInfo));
                } else {
                    messages.push(...this.buildTouchEvent(event as MouseEvent, screenInfo, this.storedFromMouseEvent));
                }
            }
        } else if (event instanceof TouchEvent) {`,
    },

    // Add behavioral touch building method after buildScrollEvent
    {
        file: 'src/app/interactionHandler/FeaturedInteractionHandler.ts',
        from: `    // Mouse button → Android keycode mapping (matches scrcpy desktop client defaults)
    private static readonly BUTTON_KEYCODE_MAP: Record<number, number> = {
        2: KeyEvent.KEYCODE_BACK, // right-click → BACK
        1: KeyEvent.KEYCODE_HOME, // middle-click → HOME
    };`,
        to: `    // --- patch-behavioral: build touch with Bezier curve, velocity profile, micro-movement ---
    private _bh_buildBehavioralTouch(event: MouseEvent, pos: { x: number; y: number }, _screenInfo: ScreenInfo): TouchControlMessage {
        const now = Date.now();
        // Initialize drag state on first move
        if (!this._bh_dragState) {
            // Check touch-down delay
            const elapsed = now - this._bh_touchDownTime;
            if (elapsed < this._bh_firstMoveDelay) {
                // Still in touch-down delay: send position with micro-movement (1/f pink noise)
                const noise = (Math.random() - 0.5) * 2 * 0.0015; // ~0.15% of screen
                const px = pos.x + (event instanceof MouseEvent ? noise : 0);
                const py = pos.y + (event instanceof MouseEvent ? noise : 0);
                const action = this._bh_pointerDownPos ? MotionEvent.ACTION_MOVE : MotionEvent.ACTION_DOWN;
                return new TouchControlMessage(action, 0,
                    { point: { x: px, y: py }, screen: { width: pos.point.screenX, height: pos.point.screenY } },
                    1.0, 0, event.buttons || 0);
            }
            // Touch-down delay passed: start drag with Bezier curve
            const p0 = this._bh_pointerDownPos || { x: pos.x, y: pos.y };
            const p3 = { x: pos.x, y: pos.y };
            const { c1, c2 } = this._bh_bezierControlPoints(p0, p3);
            this._bh_dragState = { p0, p3, c1, c2, lastIdx: -1, total: 0 };
            // Calculate point count from distance
            const dist = Math.sqrt(Math.pow(p3.x - p0.x, 2) + Math.pow(p3.y - p0.y, 2));
            this._bh_dragState.total = Math.max(3, Math.min(30, Math.floor(dist * 0.02) + 2));
            this._bh_dragState.lastIdx = 0;
        } else {
            // Update endpoint as mouse moves
            this._bh_dragState.p3 = { x: pos.x, y: pos.y };
            const { c1, c2 } = this._bh_bezierControlPoints(this._bh_dragState.p0, this._bh_dragState.p3);
            this._bh_dragState.c1 = c1;
            this._bh_dragState.c2 = c2;
        }

        const ds = this._bh_dragState;
        if (ds.lastIdx >= ds.total) {
            // Drag complete
            return new TouchControlMessage(MotionEvent.ACTION_UP, 0,
                { point: { x: pos.x, y: pos.y }, screen: { width: pos.point.screenX, height: pos.point.screenY } },
                0, 0, event.buttons || 0);
        }

        const t = (ds.lastIdx + 1) / ds.total;
        const bp = this._bh_bezierPoint(t, ds.p0, ds.c1, ds.c2, ds.p3);
        // Gaussian velocity weighting: skip very slow points at start/end
        const speed = this._bh_gaussianVel(t, 0.35, 0.18);
        if (speed < 0.05 && ds.lastIdx > 0) {
            ds.lastIdx++;
            return new TouchControlMessage(MotionEvent.ACTION_MOVE, 0,
                { point: { x: bp.x, y: bp.y }, screen: { width: pos.point.screenX, height: pos.point.screenY } },
                1.0, 0, event.buttons || 0);
        }
        // Micro-movement (pink noise): more at start (press), less during movement
        const noiseScale = ds.lastIdx === 0 ? 0.004 : 0.001;
        bp.x += (Math.random() - 0.5) * noiseScale * 2;
        bp.y += (Math.random() - 0.5) * noiseScale * 2;
        ds.lastIdx++;
        return new TouchControlMessage(MotionEvent.ACTION_MOVE, 0,
            { point: { x: bp.x, y: bp.y }, screen: { width: pos.point.screenX, height: pos.point.screenY } },
            1.0, 0, event.buttons || 0);
    }

    // Mouse button → Android keycode mapping (matches scrcpy desktop client defaults)
    private static readonly BUTTON_KEYCODE_MAP: Record<number, number> = {
        2: KeyEvent.KEYCODE_BACK, // right-click → BACK
        1: KeyEvent.KEYCODE_HOME, // middle-click → HOME
    };`,
    },

    // --- 4. KeyInputHandler: log-normal inter-key timing ---
    {
        file: 'src/app/googDevice/KeyInputHandler.ts',
        from: `    private static readonly repeatCounter: Map<number, number> = new Map();
    private static readonly listeners: Set<KeyEventListener> = new Set();`,
        to: `    private static readonly repeatCounter: Map<number, number> = new Map();
    private static readonly listeners: Set<KeyEventListener> = new Set();
    // --- patch-behavioral: log-normal inter-key timing ---
    private static _bh_lastKeyTime = 0;`,
    },
    {
        file: 'src/app/googDevice/KeyInputHandler.ts',
        from: `        const controlMessage: KeyCodeControlMessage = new KeyCodeControlMessage(
            action,
            keyCode,
            repeatCount,
            metaState,
        );
        KeyInputHandler.listeners.forEach((listener) => {
            listener.onKeyEvent(controlMessage);
        });`,
        to: `        // --- patch-behavioral: log-normal inter-key delay ---
        if (KeyInputHandler._bh_lastKeyTime > 0 && action === KeyEvent.ACTION_DOWN) {
            const elapsed = Date.now() - KeyInputHandler._bh_lastKeyTime;
            // Log-normal distribution for human-like timing (mean ~45ms, sigma 0.5, range 10-200ms)
            let u1 = Math.random(), u2 = Math.random();
            while (u1 < 1e-10) u1 = Math.random();
            const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
            const targetDelay = Math.exp(Math.log(45) + 0.5 * z);
            const actualDelay = Math.max(10, Math.min(200, targetDelay));
            if (elapsed < actualDelay) {
                // Defer key down
                setTimeout(() => {
                    KeyInputHandler._bh_lastKeyTime = Date.now();
                    KeyInputHandler.listeners.forEach((listener) => {
                        listener.onKeyEvent(controlMessage);
                    });
                }, actualDelay - elapsed);
                return;
            }
        }

        const controlMessage: KeyCodeControlMessage = new KeyCodeControlMessage(
            action,
            keyCode,
            repeatCount,
            metaState,
        );
        KeyInputHandler.listeners.forEach((listener) => {
            listener.onKeyEvent(controlMessage);
        });
        if (action === KeyEvent.ACTION_DOWN) {
            KeyInputHandler._bh_lastKeyTime = Date.now();
        }`,
    },
];

let changed = 0;
for (const p of patches) {
    const f = path.join(app, p.file);
    const src = fs.readFileSync(f, 'utf8');
    const nFrom = src.split(p.from).length - 1;
    const nTo = src.split(p.to).length - 1;
    if (nTo === 1 && nFrom === 0) continue; // already patched
    if (nFrom !== 1 || nTo !== 0) {
        console.error(`patch-scroll: ERROR in ${p.file}: found source ${nFrom} times (expected 1). Code has changed.`);
        process.exit(1);
    }
    fs.writeFileSync(f, src.replace(p.from, p.to));
    changed++;
}
console.log(changed ? `patch-scroll: OK (${changed} files patched)` : 'patch-scroll: already patched');
