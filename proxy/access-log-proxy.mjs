// Logg-proxy: 127.0.0.1:LOG_PORT -> 127.0.0.1:APP_PORT (ws-scrcpy-web).
// - Logger hvem (Tailscale-identitet) som kobler til og når, til logs/access.log (JSON-linjer)
// - Varsler (logs/alerts.log + macOS-varsel) ved ukjent innlogging/IP
// - Sperrer endepunkter appen bare stoler på fordi trafikken kommer fra 127.0.0.1:
//   gjennom tailscale serve ser ALL trafikk lokal ut for appen.
// Ingen avhengigheter utover Node.

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const APP_PORT = Number(process.env.APP_PORT || 8000);
const LOG_PORT = Number(process.env.LOG_PORT || 8080);
const LOG_DIR = process.env.LOG_DIR || path.resolve(import.meta.dirname, '..', 'logs');
const EXPECTED_LOGIN = (process.env.EXPECTED_LOGIN || '').trim().toLowerCase();
const EXPECTED_IP = (process.env.EXPECTED_PHONE_IP || '').trim();
const HOST = '127.0.0.1';

// Endepunkter som i appen kun er beskyttet av "kommer fra denne maskinen"
const BLOCKED = [/^\/api\/server\/shutdown\b/, /^\/api\/whoami\b/, /^\/api\/embed-request\b/, /^\/api\/embed-origins\b/];
// Endringer som ikke skal kunne gjøres fra grensesnittet (lesing er lov, så sidene virker):
// - service/*: installere som tjeneste = autostart
// - updates/*: appens selvoppdatering (vi oppdaterer via ./setup.sh med fast versjon)
// - dependencies/*: ville lastet ned Linux-versjoner av adb/Node
// - server/*: omstart utenfor start.sh/stop.sh
// - tls/*: lokal HTTPS installerer mkcert og et rotsertifikat (ikke nødvendig, Tailscale gir HTTPS)
const BLOCKED_WRITE = /^\/api\/(service|updates|dependencies|server|tls)(\/|$)/;
const ALLOWED_WRITE = /^\/api\/dependencies\/check$/;
// Ikke logg hver statiske fil (støy)
const STATIC = /\.(js|css|map|png|jpe?g|svg|ico|woff2?|ttf|webmanifest)$/i;

fs.mkdirSync(LOG_DIR, { recursive: true });
const accessLog = fs.createWriteStream(path.join(LOG_DIR, 'access.log'), { flags: 'a' });
const alertLog = fs.createWriteStream(path.join(LOG_DIR, 'alerts.log'), { flags: 'a' });

function who(req) {
    const h = req.headers;
    const xff = (h['x-forwarded-for'] || '').split(',')[0].trim();
    return {
        login: h['tailscale-user-login'] || null,
        name: h['tailscale-user-name'] || null,
        ip: xff || null, // satt av tailscale serve; tom = lokalt fra Mac-en
    };
}

const lastNotified = new Map();
function checkUnusual(entry) {
    if (!entry.ip) return; // direkte fra Mac-en selv
    const reasons = [];
    if (!entry.login) reasons.push('mangler Tailscale-identitet');
    else if (EXPECTED_LOGIN && entry.login.toLowerCase() !== EXPECTED_LOGIN) reasons.push(`ukjent bruker ${entry.login}`);
    if (EXPECTED_IP && entry.ip !== EXPECTED_IP) reasons.push(`ukjent IP ${entry.ip}`);
    if (reasons.length === 0) return;
    const msg = `UVANLIG: ${reasons.join(', ')} – ${entry.method} ${entry.path}`;
    alertLog.write(`${JSON.stringify({ ...entry, alert: msg })}\n`);
    const key = reasons.join('|');
    const now = Date.now();
    if ((lastNotified.get(key) || 0) + 60_000 < now) {
        lastNotified.set(key, now);
        execFile('osascript', ['-e', `display notification ${JSON.stringify(msg)} with title "remote-betting" sound name "Basso"`], () => {});
    }
}

function log(entry) {
    accessLog.write(`${JSON.stringify(entry)}\n`);
    checkUnusual(entry);
}

// Bare disse to feltene fra query logges: hva slags forbindelse og hvilken enhet
function safeQuery(req) {
    try {
        const q = new URL(req.url || '/', 'http://x').searchParams;
        const out = {};
        const a = q.get('action');
        const u = q.get('udid');
        if (a && /^[a-z-]{1,32}$/.test(a)) out.action = a;
        if (u && /^[\w.:-]{1,64}$/.test(u)) out.udid = u;
        return out;
    } catch {
        return {};
    }
}

function base(req, extra) {
    return {
        time: new Date().toISOString(),
        ...who(req),
        method: req.method,
        path: (req.url || '').split('?')[0], // aldri logg hele query (kan inneholde tokens)
        ...safeQuery(req),
        ...extra,
    };
}

function blocked(req) {
    const p = (req.url || '').split('?')[0];
    if (BLOCKED.some((re) => re.test(p))) return true;
    const write = req.method !== 'GET' && req.method !== 'HEAD';
    return write && BLOCKED_WRITE.test(p) && !ALLOWED_WRITE.test(p);
}

// Eget panel (panel/) serveres herfra; "/" sendes dit. Gamle side: /?classic=1
const PANEL_DIR = path.resolve(import.meta.dirname, '..', 'panel');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function servePanel(req, res) {
    const url = new URL(req.url || '/', 'http://x');
    const rel = url.pathname === '/panel' || url.pathname === '/panel/' ? 'index.html' : url.pathname.slice('/panel/'.length);
    const file = path.resolve(PANEL_DIR, rel);
    if (!file.startsWith(PANEL_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Ikke funnet\n');
        return;
    }
    res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
    });
    fs.createReadStream(file).pipe(res);
}

// Knapp som legges inn på appens gamle side, så man alltid kommer tilbake til panelet
const BACK_BUTTON = '<a href="/panel/" style="position:fixed;left:16px;bottom:16px;z-index:2147483647;display:inline-flex;align-items:center;gap:8px;background:#5b8cff;color:#fff;padding:10px 16px;border-radius:999px;font:600 14px system-ui,-apple-system,sans-serif;text-decoration:none;box-shadow:0 8px 24px rgba(0,0,0,.45)">&larr; Tilbake til panelet</a>';

// ---- Enhetsliste til panelet (adb direkte; samme adb som appen bruker) ----
const ADB = process.env.ADB || '/opt/homebrew/bin/adb';
const UDID_OK = /^[\w.:-]{1,64}$/;
const propCache = new Map();
let devCache = { t: 0, data: null, pending: null };

function adb(args, timeout = 5000) {
    return new Promise((resolve) => execFile(ADB, args, { timeout }, (err, out) => resolve(err ? '' : String(out))));
}

async function listDevices() {
    if (devCache.data && Date.now() - devCache.t < 1500) return devCache.data;
    if (devCache.pending) return devCache.pending;
    devCache.pending = (async () => {
        const out = await adb(['devices']);
        const rows = out.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((a) => a.length >= 2 && UDID_OK.test(a[0]));
        const list = [];
        for (const [udid, st] of rows) {
            const d = { udid, state: st };
            if (st === 'device') {
                let p = propCache.get(udid);
                if (!p) {
                    const o = await adb(['-s', udid, 'shell', 'getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.version.release; getprop ro.serialno']);
                    const [man, model, rel, serial] = o.split('\n').map((s) => s.trim());
                    if (model) {
                        p = { 'ro.product.manufacturer': man, 'ro.product.model': model, 'ro.build.version.release': rel, 'ro.serialno': serial || udid };
                        propCache.set(udid, p);
                    }
                }
                Object.assign(d, p || {});
            }
            list.push(d);
        }
        devCache = { t: Date.now(), data: list, pending: null };
        return list;
    })().catch(() => {
        devCache.pending = null;
        return [];
    });
    return devCache.pending;
}

// ---- iPhones: enhetsliste fra iOS-broen (ios/bridge.py på 127.0.0.1:IOS_PORT) ----
// Broen nede = ingen iPhoner i lista; Android virker som før.
const IOS_PORT = Number(process.env.IOS_PORT || 8010);
const IOS_STATES = new Set(['device', 'unpaired', 'locked', 'no-devmode', 'no-ddi', 'starting', 'error']);

function listIosDevices() {
    return new Promise((resolve) => {
        const r = http.get({ host: HOST, port: IOS_PORT, path: '/devices', timeout: 1500 }, (up) => {
            let s = '';
            up.on('data', (c) => { s += c; });
            up.on('end', () => {
                try {
                    const list = (JSON.parse(s).list || []).filter((d) => d && UDID_OK.test(d.udid || ''));
                    resolve(list.map((d) => ({
                        udid: d.udid,
                        platform: 'ios',
                        state: IOS_STATES.has(d.state) ? d.state : 'error',
                        'ro.product.manufacturer': 'Apple',
                        'ro.product.model': String(d.model || d.productType || 'iPhone').slice(0, 64),
                        'ro.serialno': d.udid,
                        ios: {
                            iosVersion: d.iosVersion ? String(d.iosVersion).slice(0, 16) : null,
                            name: d.name ? String(d.name).slice(0, 64) : null,
                            screen: d.screen && Number(d.screen.width) && Number(d.screen.height)
                                ? { width: Number(d.screen.width), height: Number(d.screen.height) } : null,
                            message: d.message ? String(d.message).slice(0, 200) : null,
                        },
                    })));
                } catch {
                    resolve([]);
                }
            });
        });
        r.on('timeout', () => r.destroy());
        r.on('error', () => resolve([]));
    });
}

// Er nettleseren logget inn i appen? Spør appen med de samme cookiene.
function isSignedIn(req) {
    return new Promise((resolve) => {
        const r = http.request(
            { host: HOST, port: APP_PORT, path: '/api/auth/me', headers: { cookie: req.headers.cookie || '', host: req.headers.host || HOST } },
            (up) => {
                let s = '';
                up.on('data', (c) => { s += c; });
                up.on('end', () => {
                    try {
                        const j = JSON.parse(s);
                        resolve(up.statusCode === 200 && (j.authEnabled === false || !!j.user));
                    } catch {
                        resolve(false);
                    }
                });
            },
        );
        r.on('error', () => resolve(false));
        r.end();
    });
}

function tailLines(file, maxBytes = 1_500_000) {
    try {
        const st = fs.statSync(file);
        const fd = fs.openSync(file, 'r');
        const len = Math.min(st.size, maxBytes);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, st.size - len);
        fs.closeSync(fd);
        return buf.toString('utf8').split('\n').slice(len < st.size ? 1 : 0).filter(Boolean);
    } catch {
        return [];
    }
}

// Siste interessante hendelser: panel åpnet, innlogging, strøm start/slutt, sperrede forsøk
async function serveAccessLog(req, res) {
    const json = (code, body) => {
        res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
    };
    if (!(await isSignedIn(req))) return json(401, { error: 'unauthorized' });
    const events = [];
    for (const line of tailLines(path.join(LOG_DIR, 'access.log')).reverse()) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        let kind = null;
        if (e.blocked) kind = 'blocked';
        else if (e.method === 'POST' && e.path === '/api/auth/login') kind = e.status === 200 ? 'login' : 'login-failed';
        else if (e.ws && e.action === 'stream' && e.event === 'ws-start') kind = 'stream-start';
        else if (e.ws && e.action === 'stream' && e.event === 'ws-slutt') kind = 'stream-end';
        else if (e.method === 'GET' && e.path === '/panel/') kind = 'panel';
        if (!kind) continue;
        events.push({ time: e.time, kind, login: e.login, ip: e.ip, udid: e.udid, seconds: e.seconds, path: e.path });
        if (events.length >= 60) break;
    }
    const alerts = tailLines(path.join(LOG_DIR, 'alerts.log'), 200_000).reverse().slice(0, 20).map((l) => {
        try { const a = JSON.parse(l); return { time: a.time, alert: a.alert }; } catch { return null; }
    }).filter(Boolean);
    json(200, { events, alerts, expected: { login: EXPECTED_LOGIN || null, ip: EXPECTED_IP || null } });
}

async function serveDeviceList(req, res) {
    const json = (code, body) => {
        res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
    };
    if (!(await isSignedIn(req))) return json(401, { error: 'unauthorized' });
    const [android, ios] = await Promise.all([listDevices(), listIosDevices()]);
    json(200, { list: [...android.map((d) => ({ platform: 'android', ...d })), ...ios] });
}

const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    const isGet = req.method === 'GET' || req.method === 'HEAD';
    if (isGet && pathname === '/panel/api/access') {
        serveAccessLog(req, res);
        return;
    }
    if (isGet && pathname === '/panel/api/devices') {
        serveDeviceList(req, res);
        return;
    }
    if (isGet && (pathname === '/panel' || pathname.startsWith('/panel/'))) {
        if (pathname.endsWith('/') || pathname === '/panel') log(base(req, { status: 200 }));
        servePanel(req, res);
        return;
    }
    if (isGet && req.url === '/' && (req.headers.accept || '').includes('text/html')) {
        res.writeHead(302, { location: '/panel/' });
        res.end();
        return;
    }
    if (blocked(req)) {
        log(base(req, { status: 403, blocked: true }));
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Sperret via fjerntilgang.\n');
        return;
    }
    const upstream = http.request(
        { host: HOST, port: APP_PORT, method: req.method, path: req.url, headers: req.headers },
        (up) => {
            const isClassicPage = req.method === 'GET' && (req.url || '').split('?')[0] === '/' &&
                /text\/html/.test(up.headers['content-type'] || '') && !up.headers['content-encoding'];
            if (isClassicPage) {
                const chunks = [];
                up.on('data', (c) => chunks.push(c));
                up.on('end', () => {
                    let html = Buffer.concat(chunks).toString('utf8');
                    html = html.includes('</body>') ? html.replace('</body>', `${BACK_BUTTON}</body>`) : html + BACK_BUTTON;
                    const headers = { ...up.headers };
                    delete headers['content-length'];
                    res.writeHead(up.statusCode || 200, headers);
                    res.end(html);
                });
                log(base(req, { status: up.statusCode }));
                return;
            }
            res.writeHead(up.statusCode || 502, up.headers);
            up.pipe(res);
            if (!STATIC.test((req.url || '').split('?')[0])) log(base(req, { status: up.statusCode }));
        },
    );
    upstream.on('error', (err) => {
        log(base(req, { status: 502, error: err.code || err.message }));
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('ws-scrcpy-web svarer ikke.\n');
    });
    req.pipe(upstream);
});

// ---- iOS control ----
// WS /ios/control?udid= -> iOS-broen 127.0.0.1:IOS_PORT/control?udid= (tastatur, berøring, knapper).
// Krever innlogging FØR oppgraderingen. Logges som Android-strømmene: ws-start / ws-slutt.
const IOS_CONTROL_PORT = Number(process.env.IOS_PORT || 8010);
async function handleIosControlUpgrade(req, socket, head) {
    const udid = new URL(req.url || '/', 'http://x').searchParams.get('udid') || '';
    const tag = { ws: true, action: 'control', platform: 'ios' };
    socket.on('error', () => {}); // klienten kan forsvinne mens vi sjekker innlogging
    if (!UDID_OK.test(udid)) {
        log(base(req, { ...tag, status: 400 }));
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
    }
    if (!(await isSignedIn(req))) {
        log(base(req, { ...tag, status: 401 }));
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return;
    }
    if (socket.destroyed) return;
    const started = Date.now();
    const entry = base(req, { ...tag, udid, event: 'ws-start' });
    let connected = false;
    let ended = false;
    const up = net.connect(IOS_CONTROL_PORT, HOST, () => {
        connected = true;
        log(entry);
        // Bare det WebSocket trenger; cookies o.l. sendes ikke videre til broen.
        const keep = /^(upgrade|connection|sec-websocket-(key|version|extensions|protocol))$/i;
        let raw = `GET /control?udid=${encodeURIComponent(udid)} HTTP/1.1\r\nHost: ${HOST}:${IOS_CONTROL_PORT}\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) if (keep.test(req.rawHeaders[i])) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        up.write(`${raw}\r\n`);
        if (head && head.length) up.write(head);
        socket.pipe(up).pipe(socket);
    });
    up.setNoDelay(true);
    socket.setNoDelay(true);
    const end = (why) => {
        if (ended) return;
        ended = true;
        if (connected) {
            accessLog.write(
                `${JSON.stringify({ ...entry, time: new Date().toISOString(), event: 'ws-slutt', seconds: Math.round((Date.now() - started) / 1000), why })}\n`,
            );
            socket.destroy();
        } else {
            log(base(req, { ...tag, status: 502, error: why }));
            socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
        up.destroy();
    };
    up.on('error', (e) => end(e.code || 'upstream-error'));
    socket.on('error', (e) => end(e.code || 'client-error'));
    up.on('close', () => end('lukket'));
    socket.on('close', () => end('lukket'));
}
// ---- /iOS control ----

// ---- iOS video ----
// WS /ios/video?udid= -> iOS-broen 127.0.0.1:IOS_PORT/video?udid= (H.264-skjermbilde, se ios/PROTOCOL.md).
// Krever innlogging FØR oppgraderingen. Logges som Android-strømmene (action 'stream' -> stream-start/stream-end
// i /panel/api/access). Broen nede = 502, logget.
const IOS_VIDEO_PORT = Number(process.env.IOS_PORT || 8010);
async function handleIosVideoUpgrade(req, socket, head) {
    const udid = new URL(req.url || '/', 'http://x').searchParams.get('udid') || '';
    const tag = { ws: true, action: 'stream', platform: 'ios' };
    socket.on('error', () => {}); // klienten kan forsvinne mens vi sjekker innlogging
    if (!UDID_OK.test(udid)) {
        log(base(req, { ...tag, status: 400 }));
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
    }
    if (!(await isSignedIn(req))) {
        log(base(req, { ...tag, udid, status: 401 }));
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return;
    }
    if (socket.destroyed) return;
    const started = Date.now();
    const entry = base(req, { ...tag, udid, event: 'ws-start' });
    let connected = false;
    let ended = false;
    const up = net.connect(IOS_VIDEO_PORT, HOST, () => {
        connected = true;
        log(entry);
        // Bare det WebSocket trenger. Cookies sendes ikke til broen, og ingen permessage-deflate (H.264 komprimeres ikke).
        const keep = /^(upgrade|connection|sec-websocket-(key|version|protocol))$/i;
        let raw = `GET /video?udid=${encodeURIComponent(udid)} HTTP/1.1\r\nHost: ${HOST}:${IOS_VIDEO_PORT}\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) if (keep.test(req.rawHeaders[i])) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        up.write(`${raw}\r\n`);
        if (head && head.length) up.write(head);
        socket.pipe(up).pipe(socket);
    });
    up.setNoDelay(true);
    socket.setNoDelay(true);
    const end = (why) => {
        if (ended) return;
        ended = true;
        if (connected) {
            accessLog.write(
                `${JSON.stringify({ ...entry, time: new Date().toISOString(), event: 'ws-slutt', seconds: Math.round((Date.now() - started) / 1000), why })}\n`,
            );
            socket.destroy();
        } else {
            log(base(req, { ...tag, udid, status: 502, error: why }));
            socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
        up.destroy();
    };
    up.on('error', (e) => end(e.code || 'upstream-error'));
    socket.on('error', (e) => end(e.code || 'client-error'));
    up.on('close', () => end('lukket'));
    socket.on('close', () => end('lukket'));
}
// ---- /iOS video ----

// WebSocket (skjermbilde og styring går her)
server.on('upgrade', (req, socket, head) => {
    if ((req.url || '').split('?')[0] === '/ios/control') return void handleIosControlUpgrade(req, socket, head);
    if ((req.url || '').split('?')[0] === '/ios/video') return void handleIosVideoUpgrade(req, socket, head);
    if (blocked(req)) {
        log(base(req, { ws: true, status: 403, blocked: true }));
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
    }
    const started = Date.now();
    const entry = base(req, { ws: true, event: 'ws-start' });
    log(entry);
    const up = net.connect(APP_PORT, HOST, () => {
        let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        up.write(`${raw}\r\n`);
        if (head && head.length) up.write(head);
        socket.pipe(up).pipe(socket);
    });
    let ended = false;
    const end = (why) => {
        if (ended) return;
        ended = true;
        accessLog.write(
            `${JSON.stringify({ ...entry, time: new Date().toISOString(), event: 'ws-slutt', seconds: Math.round((Date.now() - started) / 1000), why })}\n`,
        );
        socket.destroy();
        up.destroy();
    };
    up.on('error', (e) => end(e.code || 'upstream-error'));
    socket.on('error', (e) => end(e.code || 'client-error'));
    up.on('close', () => end('lukket'));
    socket.on('close', () => end('lukket'));
});

server.listen(LOG_PORT, HOST, () => {
    console.log(`access-log-proxy: ${HOST}:${LOG_PORT} -> ${HOST}:${APP_PORT}, logg i ${LOG_DIR}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
        server.close();
        accessLog.end();
        alertLog.end();
        process.exit(0);
    });
}
