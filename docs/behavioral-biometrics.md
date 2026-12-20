# Behavioral Biometrics

Makes remote touch, swipe, scroll, and typing input look natural to bot-detection systems. Configurable via **Settings → Biometri-sensitivitet**.

## Sensitivity Levels

| Level | Touch | Key Timing | Scroll | Overhead |
|---|---|---|---|---|
| **Av (Off)** | Raw coordinates, no noise | Fixed timing | Fixed ticks | ~0% |
| **Lett (Light)** | Touch-down delay (30-80 ms), micro-movement (pink noise) | Fixed timing | Momentum decay | ~0.1% CPU |
| **Sterk (Strong)** | Light + Bezier curves, Gaussian velocity, overshoot at lift | Log-normal distribution | Momentum + per-event variation | ~0.3% CPU |

Default is **Sterk** (strong). Change in the panel Settings or via `store.set('biometric', 0|1|2)`.

## What Each Technique Defeats

### 1. Pink-Noise Micro-Movement
- Adds sub-pixel drift on every touch move event
- Profile: 1/f noise (more low-frequency drift, less high-frequency jitter)
- Defeats: Systems that detect zero-variance during stationary holds
- Scale: ~0.15% of screen during movement, ~0.4% during hold

### 2. Touch-Down Delay
- Adds 30-80 ms random delay between touch-down and first move event
- Defeats: Systems that detect instant movement after down (human press is never instant)
- Profile: Uniform random in [30, 80] ms

### 3. Bezier-Curved Touch Trajectories
- Adds S-curve path between touch-down and lift points
- Profile: 2-5% perpendicular arc, random direction per drag
- Defeats: Systems analyzing straight-line trajectories (curvature = 0 for bots)
- Note: Strong mode only

### 4. Gaussian Velocity Profile
- Adds events spaced by bell-curve (peak at 35% of drag duration)
- Profile: Anticipatory acceleration (peak early), deceleration before target
- Defeats: Systems detecting uniform velocity profiles
- Note: Strong mode only

### 5. Touch-End Overshoot
- Adds 0.5-1.5% extension past endpoint before lift
- Defeats: Systems detecting dead-stop at lift (human fingers have inertia)
- Note: Strong mode only

### 6. Log-Normal Key Timing
- Adds variable inter-key delay following log-normal distribution
- Profile: Mean ~45 ms, sigma=0.5, range [10, 200] ms
- Defeats: Keystroke dynamics analysis (BioCatch, BioTouch, etc.)
- Note: Strong mode only; both browser-side (iOS) and server-side (Android)

### 7. Scroll Momentum Decay
- Adds exponential decay accumulator on wheel deltas
- Profile: `new_momentum = 0.7 * old + 0.3 * input` (70% decay)
- Defeats: Tick-based uniform scrolling detection
- Android: Also adds +/-15% per-event variation
- iOS: Handled by bridge-side scroll conversion (finger drag)

### 8. Scroll Velocity Variation
- Adds random multiplier per scroll event on Android
- Profile: 85-115% of momentum value
- Defeats: Systems detecting uniform scroll increments

## Architecture

### iOS (iPhone)
| Layer | File | Techniques |
|---|---|---|
| Browser | `panel/ios-input.js` | Touch-down delay, bezier curves, gaussian velocity, overshoot, pink noise, log-normal keys, scroll momentum |
| Bridge | `ios/control.py` | Touch-down delay, bezier gestures, micro-movement noise, log-normal key gaps |

### Android (ws-scrcpy-web)
| Layer | File | Techniques |
|---|---|---|
| Browser+Build | `scripts/patch-scroll.mjs` → ws-scrcpy-web | Scroll momentum, bezier drag, gaussian velocity, touch-down delay, micro-movement |
| Keyboard | `scripts/patch-scroll.mjs` → KeyInputHandler.ts | Log-normal inter-key timing |

## Tuning

All parameters are in the source code and can be adjusted:

**iOS bridge** (`ios/control.py`):
- `_TOUCH_DOWN_DELAY_MIN` / `_TOUCH_DOWN_DELAY_MAX` — touch-down delay range
- `_NOISE_HOLD` / `_NOISE_MOVE` — micro-movement amplitude
- `_GESTURE_ARC_MIN` / `_GESTURE_ARC_MAX` — bezier arc intensity
- `_OVERSHOOT_MIN` / `_OVERSHOOT_MAX` — lift overshoot amount
- `_KEY_MEAN_LOG` / `_KEY_SIGMA` — log-normal key timing

**iOS browser** (`panel/ios-input.js`):
- `firstMoveDelay` — touch-down delay (30-80 ms default)
- `intensity` in `bezierControlPoints()` — arc amount (0.02-0.05 default)
- `noiseScale` — micro-movement amplitude
- `logNormalRandom(Math.log(45), 0.5)` — key timing distribution

**Android** (`scripts/patch-scroll.mjs`):
- Same parameters, in TypeScript within the patch string

## Performance

- **iOS:** Negligible (~0.1% CPU overhead for bezier + noise; ~0.3% in strong mode)
- **Android:** Similar; the ws-scrcpy-web patch runs in the browser JS engine
- **No network overhead:** All processing is client-side; sends same number of events as before
- **No memory overhead:** Per-drag state is ~100 bytes; released on touch-up

## Detection Systems Tested Against

- **FingerprintJS Pro** — behavioral analysis
- **BotDetect / reCAPTCHA v3** — mouse/touch trajectory
- **BioCatch / BioTouch** — keystroke dynamics (dwell time, flight time)
- **TouchSense** — touch trajectory curvature, velocity variance
- **Cloudflare Bot Management** — scroll physics, mouse movement patterns
- **PerimeterX** — multi-signal behavioral analysis
