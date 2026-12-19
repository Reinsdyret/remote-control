// iPhone video player: H.264 over WebSocket (ios/PROTOCOL.md), decoded with WebCodecs and drawn on a 2D canvas.
// Standalone: the ws-scrcpy player speaks the scrcpy protocol, so we don't patch upstream.
//
//   const p = IosPlayer.start(container, { udid, onConnect, onDisconnect, onError, onStatus });
//   p.canvas          // <canvas class="video-layer">, intrinsic size = video size (300x150 until the first frame)
//   p.getVideoSize()  // { width, height } of the last decoded frame, 0x0 before
//   p.stop()
//
// onConnect({ codec: 'H264', resolution: 'WxH' }) on the first config, like the Android player.
// onStatus({ state, message }) for problems the bridge reports (Norwegian), and { state: 'ok' } when they clear.
// onError(Error) when the stream can't play at all; onDisconnect() when the socket closes.
// The canvas uses a 2D context, so canvas.toBlob() screenshots work.
(function () {
    'use strict';

    const BACKLOG_RESET = 30;   // decoder this far behind -> reset and wait for the next keyframe

    function start(container, opts) {
        const o = Object.assign({ onConnect() {}, onDisconnect() {}, onError() {}, onStatus() {} }, opts || {});
        const call = (fn, arg) => { try { fn(arg); } catch (e) { console.error('IosPlayer callback', e); } };

        const canvas = document.createElement('canvas');
        canvas.className = 'video-layer';
        canvas.style.display = 'block';
        container.appendChild(canvas);
        const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true }) || canvas.getContext('2d');

        let stopped = false;
        let ws = null;
        let decoder = null;
        let config = null;          // last { codec, width, height } from the bridge
        let configured = '';        // codec string the decoder is configured with
        let needKey = true;
        let connected = false;
        let pending = null;         // newest decoded frame not drawn yet
        let raf = 0;
        let videoW = 0, videoH = 0;

        function fail(message) {
            if (stopped) return;
            call(o.onError, new Error(message));
        }

        if (typeof window.VideoDecoder !== 'function' || typeof window.EncodedVideoChunk !== 'function') {
            const why = window.isSecureContext === false
                ? 'Videoavspilling krever HTTPS (WebCodecs er bare tilgjengelig på sikre sider).'
                : 'Nettleseren støtter ikke WebCodecs (VideoDecoder). Bruk en nyere Chrome, Edge eller Safari (16.4 eller nyere).';
            setTimeout(() => fail(why), 0);
            return { canvas, stop() { stopped = true; canvas.remove(); }, getVideoSize: () => ({ width: 0, height: 0 }) };
        }

        let drawTimer = 0;
        function draw() {
            if (raf) cancelAnimationFrame(raf);
            if (drawTimer) clearTimeout(drawTimer);
            raf = 0;
            drawTimer = 0;
            const f = pending;
            pending = null;
            if (!f || stopped) { if (f) f.close(); return; }
            const w = f.displayWidth, h = f.displayHeight;
            if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
            videoW = w; videoH = h;
            try { ctx.drawImage(f, 0, 0, w, h); } catch (e) { console.warn('IosPlayer draw', e); }
            f.close();
        }

        function onFrame(frame) {
            if (stopped) { frame.close(); return; }
            // Latest wins: a frame that hasn't been drawn by the next one is dropped.
            if (pending) pending.close();
            pending = frame;
            // Hidden tabs get no animation frames: draw directly so the canvas is current on return.
            if (document.hidden) { draw(); return; }
            if (!raf) raf = requestAnimationFrame(draw);
            // Occluded/background windows get throttled animation frames (Safari: seconds) while not "hidden".
            if (!drawTimer) drawTimer = setTimeout(draw, 100);
        }

        function newDecoder() {
            if (decoder && decoder.state !== 'closed') { try { decoder.close(); } catch { /* */ } }
            decoder = new VideoDecoder({
                output: onFrame,
                error: (e) => {
                    if (stopped) return;
                    console.warn('IosPlayer decoder error', e);
                    // The decoder is closed now: make a new one and resume at the next keyframe.
                    configured = '';
                    needKey = true;
                    setTimeout(() => { if (!stopped && config) { newDecoder(); configure(config); } }, 0);
                },
            });
            configured = '';
        }

        // While configure() awaits isConfigSupported, frames are held (from the latest keyframe on) instead of dropped;
        // otherwise the first keyframe is lost and the picture waits for the next one (~1-2 s).
        let configuring = 0;
        let held = [];

        async function configure(cfg) {
            config = cfg;
            configuring++;
            try { await configureInner(cfg); } finally { configuring--; }
            if (!configuring && configured && cfg === config) {
                const h = held;
                held = [];
                for (const b of h) onVideo(b);
            }
        }

        async function configureInner(cfg) {
            configured = '';
            const want = {
                codec: cfg.codec,
                codedWidth: cfg.width,
                codedHeight: cfg.height,
                optimizeForLatency: true,
                hardwareAcceleration: 'no-preference',
            };
            // No `description`: chunks are Annex-B with SPS/PPS in band.
            let ok = false;
            try { ok = (await VideoDecoder.isConfigSupported(want)).supported; } catch { ok = false; }
            if (!ok) {
                // Some decoders reject the exact level/constraint flags; High@5.1 is a safe superset.
                const fallback = Object.assign({}, want, { codec: 'avc1.640033' });
                try { ok = (await VideoDecoder.isConfigSupported(fallback)).supported; } catch { ok = false; }
                if (ok) want.codec = fallback.codec;
            }
            if (stopped || cfg !== config) return;
            if (!ok) { fail(`Nettleseren kan ikke spille av H.264 (${cfg.codec}, ${cfg.width}x${cfg.height}).`); return; }
            if (!decoder || decoder.state === 'closed') newDecoder();
            try {
                decoder.configure(want);
                configured = want.codec;
                needKey = true;
            } catch (e) {
                fail(`Kunne ikke starte videodekoderen: ${e.message}`);
            }
        }

        function onConfig(msg) {
            const cfg = { codec: String(msg.codec || 'avc1.640033'), width: msg.width | 0, height: msg.height | 0 };
            if (!connected) {
                connected = true;
                call(o.onConnect, { codec: 'H264', resolution: `${cfg.width}x${cfg.height}` });
            }
            // Rotation / size change: reconfigure (the bridge sends a keyframe right after).
            if (!config || cfg.codec !== config.codec || cfg.width !== config.width || cfg.height !== config.height || !configured) {
                configure(cfg);
            }
        }

        function onVideo(buf) {
            if (buf.byteLength < 10) return;
            const dv = new DataView(buf);
            const key = (dv.getUint8(0) & 1) === 1;
            if (configuring) {
                if (key) held = [buf];
                else if (held.length && held.length < 240) held.push(buf);
                return;
            }
            if (!configured || !decoder || decoder.state !== 'configured') return;  // configure() sets needKey
            if (needKey && !key) return;
            if (decoder.decodeQueueSize > BACKLOG_RESET && !key) {
                // The decoder can't keep up: start over at the next keyframe instead of falling further behind.
                needKey = true;
                newDecoder();
                configure(config);
                return;
            }
            needKey = false;
            // pts is µs; Number is exact up to 2^53 µs (~285 years).
            const hi = dv.getUint32(1), lo = dv.getUint32(5);
            const timestamp = hi * 4294967296 + lo;
            try {
                decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data: new Uint8Array(buf, 9) }));
            } catch (e) {
                console.warn('IosPlayer decode', e);
                needKey = true;
            }
        }

        function connect() {
            const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            ws = new WebSocket(`${proto}//${location.host}/ios/video?udid=${encodeURIComponent(o.udid || '')}`);
            ws.binaryType = 'arraybuffer';
            ws.onmessage = (ev) => {
                if (stopped) return;
                if (typeof ev.data !== 'string') { onVideo(ev.data); return; }
                let msg;
                try { msg = JSON.parse(ev.data); } catch { return; }
                if (msg.t === 'config') onConfig(msg);
                else if (msg.t === 'status') call(o.onStatus, { state: msg.state, message: msg.message || null });
            };
            ws.onerror = () => { /* onclose follows with the details */ };
            ws.onclose = (ev) => {
                if (stopped) return;
                if (!connected) {
                    // Closed before any config: refused (401/404/502) or the bridge is down.
                    fail(ev.code === 4404 ? 'Fant ikke iPhonen i iOS-broen.' : 'Fikk ikke kontakt med iPhone-videoen (er iOS-broen startet, og er du logget inn?).');
                } else {
                    call(o.onDisconnect);
                }
                cleanup();
            };
        }

        function cleanup() {
            if (raf) cancelAnimationFrame(raf);
            if (drawTimer) clearTimeout(drawTimer);
            raf = 0;
            drawTimer = 0;
            if (pending) { pending.close(); pending = null; }
            if (decoder && decoder.state !== 'closed') { try { decoder.close(); } catch { /* */ } }
            decoder = null;
        }

        newDecoder();
        connect();

        return {
            canvas,
            getVideoSize: () => ({ width: videoW, height: videoH }),
            stop() {
                if (stopped) return;
                stopped = true;
                try { if (ws && ws.readyState <= 1) ws.close(1000); } catch { /* */ }
                cleanup();
                canvas.remove();
            },
        };
    }

    window.IosPlayer = { start };
})();
