// The proxy in Windows bridge mode (IOS_PORT + IOS_TOKEN_FILE), against a mock bridge that checks X-Bridge-Auth
// exactly as ios/bridge.py does (HMAC-SHA256 over "<ts>|<nonce>|<METHOD>|<path?query>", 5 s window, single-use nonce).
// Checks that every request to the bridge (/devices and both iOS WebSocket upgrades) carries a valid fresh signature,
// that the raw token never appears in any byte sent to the bridge or to the browser, that the browser's own
// auth-like headers are never forwarded, that a captured signature is refused when replayed, when stale and on
// another path, and that an oversized bridge answer is treated as an error.
// With BRIDGE_PYTHON=<ios venv python> it also runs the proxy against the real bridge.py --mock.
// Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const TOKEN = crypto.randomBytes(32).toString('hex');
const UDID = '00008110-MOCK00000000';
const WINDOW_MS = 5000;

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const freePort = async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const hmac = (msg) => crypto.createHmac('sha256', TOKEN).update(msg).digest('hex');
function sign(method, target, ts = Date.now(), nonce = crypto.randomBytes(8).toString('hex')) {
    return `${ts}.${nonce}.${hmac(`${ts}|${nonce}|${method}|${target}`)}`;
}

// Same rules as ios/bridge.py Authenticator. Returns null (ok) or a reason.
function makeVerifier() {
    const seen = new Map();
    return (value, method, target) => {
        const m = /^(\d{1,16})\.([0-9a-f]{16})\.([0-9a-f]{64})$/.exec(value || '');
        if (!m) return value ? 'malformed' : 'no';
        const [, ts, nonce, mac] = m;
        if (Math.abs(Date.now() - Number(ts)) > WINDOW_MS) return 'stale';
        const want = hmac(`${ts}|${nonce}|${method}|${target}`);
        if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return 'wrong';
        if (seen.has(nonce)) return 'replayed';
        seen.set(nonce, Date.now());
        return null;
    };
}

function startProxy(t, tmp, appPort, iosPort, tokenFile) {
    return (async () => {
        const logPort = await freePort();
        const proxy = spawn(process.execPath, [path.join(ROOT, 'proxy', 'access-log-proxy.mjs')], {
            env: { PATH: process.env.PATH, APP_PORT: String(appPort), LOG_PORT: String(logPort), LOG_DIR: path.join(tmp, 'logs'),
                IOS_PORT: String(iosPort), IOS_TOKEN_FILE: tokenFile, ADB: path.join(tmp, 'no-adb') },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        proxy.stdout.on('data', (d) => { out += d; });
        proxy.stderr.on('data', (d) => { out += d; });
        for (let i = 0; i < 100 && !out.includes('access-log-proxy:'); i++) await sleep(50);
        assert.match(out, /access-log-proxy: 127\.0\.0\.1:/);
        t.after(() => proxy.kill());
        return { logPort, output: () => out };
    })();
}

async function setup(t, { devicesBody } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-proxy-test-'));
    const tokenFile = path.join(tmp, 'bridge.token');
    fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 });

    // Fake app: signed in (auth off), nothing else.
    const app = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ authEnabled: false }));
    });
    // Mock bridge in token mode: records what it got and checks X-Bridge-Auth like bridge.py.
    const verify = makeVerifier();
    const seen = [];
    const bridge = http.createServer((req, res) => {
        const why = verify(req.headers['x-bridge-auth'], req.method, req.url);
        seen.push({ kind: 'http', url: req.url, headers: req.headers, why });
        if (why) { res.writeHead(401); res.end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(devicesBody ?? JSON.stringify({ list: [{ udid: UDID, state: 'device', model: 'iPhone 14' }], status: { state: 'no-usbmuxd', message: 'Testmelding' } }));
    });
    bridge.on('upgrade', (req, socket) => {
        const why = verify(req.headers['x-bridge-auth'], 'GET', req.url);
        seen.push({ kind: 'ws', url: req.url, headers: req.headers, raw: req.rawHeaders, why });
        if (why) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
        const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC11B85`).digest('base64');
        socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
    // TCP tap in front of the mock bridge: every byte the proxy sends towards the bridge port.
    const bridgePort = await listen(bridge);
    const wire = [];
    const tap = net.createServer((c) => {
        const u = net.connect(bridgePort, '127.0.0.1');
        c.on('data', (d) => wire.push(Buffer.from(d)));
        c.pipe(u).pipe(c);
        c.on('error', () => u.destroy());
        u.on('error', () => c.destroy());
    });
    const appPort = await listen(app);
    const iosPort = await listen(tap);
    const { logPort } = await startProxy(t, tmp, appPort, iosPort, tokenFile);
    t.after(() => { app.close(); tap.close(); bridge.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
    const wireText = () => Buffer.concat(wire).toString('latin1');
    return { logPort, bridgePort, seen, tmp, wireText };
}

function upgrade(port, pathname, extra) {
    return new Promise((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1', () => {
            let req = `GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';
            for (const [k, v] of Object.entries(extra)) req += `${k}: ${v}\r\n`;
            s.write(`${req}\r\n`);
        });
        let data = '';
        s.on('data', (d) => { data += d; if (data.includes('\r\n\r\n')) { s.destroy(); resolve(data); } });
        s.on('error', reject);
        s.on('close', () => resolve(data));
    });
}

function get(port, p, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
            let s = '';
            res.on('data', (c) => { s += c; });
            res.on('end', () => resolve({ status: res.statusCode, s, headers: JSON.stringify(res.headers) }));
        }).on('error', reject);
    });
}

// Sends one request with the given X-Bridge-Auth straight to the (mock) bridge; returns the status.
const direct = (port, p, auth) => get(port, p, auth ? { 'x-bridge-auth': auth, host: 'localhost' } : { host: 'localhost' }).then((r) => r.status);

test('device list: signed request to the bridge; the token is never on the wire nor sent to the browser', async (t) => {
    const { logPort, seen, wireText } = await setup(t);
    const body = await get(logPort, '/panel/api/devices', { 'x-bridge-token': 'evil', 'x-bridge-auth': 'evil' });
    assert.equal(body.status, 200);
    const j = JSON.parse(body.s);
    const ios = j.list.filter((d) => d.platform === 'ios');
    assert.equal(ios.length, 1);
    assert.equal(ios[0].udid, UDID);
    assert.deepEqual(j.iosStatus, { message: 'Testmelding' });
    assert.ok(!body.s.includes(TOKEN) && !body.headers.includes(TOKEN), 'token leaked to the browser');
    const req = seen.find((r) => r.kind === 'http' && r.url === '/devices');
    assert.equal(req.why, null, 'signature accepted');
    assert.equal(req.headers['x-bridge-token'], undefined, 'no raw token header');
    const w = wireText();
    assert.ok(w.length > 0);
    assert.ok(!w.includes(TOKEN), 'raw token on the wire');
    assert.ok(!w.toLowerCase().includes('x-bridge-token'));
});

test('captured device-list signature: replay, other path and stale are refused', async (t) => {
    const { logPort, bridgePort, seen } = await setup(t);
    await get(logPort, '/panel/api/devices');
    const auth = seen.find((r) => r.url === '/devices').headers['x-bridge-auth'];
    assert.match(auth, /^\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
    assert.equal(await direct(bridgePort, '/devices', auth), 401, 'replay');
    assert.equal(seen.at(-1).why, 'replayed');
    assert.equal(await direct(bridgePort, '/devices?x=1', sign('GET', '/devices')), 401, 'signed for another path');
    assert.equal(seen.at(-1).why, 'wrong');
    assert.equal(await direct(bridgePort, '/devices', sign('GET', '/devices', Date.now() - 6000)), 401, 'stale');
    assert.equal(seen.at(-1).why, 'stale');
    assert.equal(await direct(bridgePort, '/devices', sign('GET', '/devices', Date.now() + 6000)), 401, 'from the future');
    assert.equal(await direct(bridgePort, '/devices', sign('POST', '/devices')), 401, 'other method');
    assert.equal(await direct(bridgePort, '/devices', TOKEN), 401, 'raw token');
    assert.equal(await direct(bridgePort, '/devices', sign('GET', '/devices')), 200, 'fresh signature still works');
});

for (const kind of ['video', 'control']) {
    test(`/ios/${kind} upgrade: proxy signs exactly this path, drops the browser's headers`, async (t) => {
        const { logPort, bridgePort, seen, wireText } = await setup(t);
        const answer = await upgrade(logPort, `/ios/${kind}?udid=${UDID}`, {
            'X-Bridge-Token': 'evil', 'X-Bridge-Auth': 'evil', Cookie: 'token=secret', Authorization: 'Bearer evil',
            Origin: `http://127.0.0.1:${logPort}`,
        });
        assert.match(answer, /^HTTP\/1\.1 101 /);
        assert.ok(!answer.includes(TOKEN));
        const up = seen.find((r) => r.kind === 'ws');
        assert.equal(up.url, `/${kind}?udid=${UDID}`);
        assert.equal(up.why, null, 'signature accepted');
        assert.equal(up.raw.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'x-bridge-auth').length, 1, 'exactly our signature');
        for (const h of ['cookie', 'authorization', 'origin', 'x-bridge-token']) assert.equal(up.headers[h], undefined, `${h} forwarded`);
        assert.ok(!wireText().includes(TOKEN), 'raw token on the wire');
        // The captured upgrade signature can't be replayed, nor used for the other stream.
        const auth = up.headers['x-bridge-auth'];
        assert.match(await upgrade(bridgePort, `/${kind}?udid=${UDID}`, { 'X-Bridge-Auth': auth }), /^HTTP\/1\.1 401 /);
        assert.equal(seen.at(-1).why, 'replayed');
        const other = kind === 'video' ? 'control' : 'video';
        assert.equal(makeVerifier()(auth, 'GET', `/${other}?udid=${UDID}`), 'wrong');
    });
}

test('foreign Origin never reaches the bridge', async (t) => {
    const { logPort, seen } = await setup(t);
    const answer = await upgrade(logPort, `/ios/control?udid=${UDID}`, { Origin: 'https://evil.example' });
    assert.match(answer, /^HTTP\/1\.1 403 /);
    assert.equal(seen.filter((r) => r.kind === 'ws').length, 0);
});

test('bridge answer over 1 MB is treated as an error (no iPhones listed)', async (t) => {
    const big = JSON.stringify({ list: [{ udid: UDID, state: 'device', model: 'x'.repeat(1100 * 1024) }], status: null });
    const { logPort } = await setup(t, { devicesBody: big });
    const body = await get(logPort, '/panel/api/devices');
    assert.equal(body.status, 200);
    assert.equal(JSON.parse(body.s).list.filter((d) => d.platform === 'ios').length, 0);
});

// End to end against the real bridge (needs the iOS venv: BRIDGE_PYTHON=ios/.venv/bin/python).
const PY = process.env.BRIDGE_PYTHON || '';
test('proxy against the real bridge.py --mock', { skip: !PY && 'set BRIDGE_PYTHON to the ios venv python' }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-proxy-e2e-'));
    const tokenFile = path.join(tmp, 'bridge.token');
    fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
    const app = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"authEnabled":false}'); });
    const appPort = await listen(app);
    const iosPort = await freePort();
    const br = spawn(PY, ['-I', path.join(ROOT, 'ios', 'bridge.py'), '--mock', '--port', String(iosPort), '--token-file', tokenFile],
        { stdio: 'ignore' });
    t.after(() => { br.kill(); app.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
    for (let i = 0; i < 150; i++) {
        if ((await direct(iosPort, '/devices').catch(() => 0)) === 401) break;
        await sleep(100);
    }
    const { logPort } = await startProxy(t, tmp, appPort, iosPort, tokenFile);
    const body = await get(logPort, '/panel/api/devices');
    assert.equal(JSON.parse(body.s).list.filter((d) => d.platform === 'ios').length, 2);
    for (const kind of ['video', 'control']) {
        const answer = await upgrade(logPort, `/ios/${kind}?udid=${UDID}`, {});
        assert.match(answer, /^HTTP\/1\.1 101 /, kind);
    }
    assert.equal(await direct(iosPort, '/devices', sign('GET', '/devices', Date.now() - 6000)), 401);
});
