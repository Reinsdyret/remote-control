// The proxy in Windows bridge mode (IOS_PORT + IOS_TOKEN_FILE), against a mock bridge in token mode.
// Checks that the token goes to the bridge on /devices and on both iOS WebSocket upgrades, that the
// browser's own token-like headers are never forwarded, and that the token never reaches the browser.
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

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const freePort = async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };

async function setup(t) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-proxy-test-'));
    const tokenFile = path.join(tmp, 'bridge.token');
    fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 });

    // Fake app: signed in (auth off), nothing else.
    const app = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ authEnabled: false }));
    });
    // Mock bridge in token mode: records what it got.
    const seen = [];
    const bridge = http.createServer((req, res) => {
        seen.push({ kind: 'http', url: req.url, headers: req.headers });
        if (req.headers['x-bridge-token'] !== TOKEN) { res.writeHead(401); res.end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ list: [{ udid: UDID, state: 'device', model: 'iPhone 14' }], status: { state: 'no-usbmuxd', message: 'Testmelding' } }));
    });
    bridge.on('upgrade', (req, socket) => {
        seen.push({ kind: 'ws', url: req.url, headers: req.headers, raw: req.rawHeaders });
        if (req.headers['x-bridge-token'] !== TOKEN) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
        const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC11B85`).digest('base64');
        socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
    const appPort = await listen(app);
    const iosPort = await listen(bridge);
    const logPort = await freePort();
    const proxy = spawn(process.execPath, [path.join(ROOT, 'proxy', 'access-log-proxy.mjs')], {
        env: { PATH: process.env.PATH, APP_PORT: String(appPort), LOG_PORT: String(logPort), LOG_DIR: path.join(tmp, 'logs'),
            IOS_PORT: String(iosPort), IOS_TOKEN_FILE: tokenFile, ADB: path.join(tmp, 'no-adb') },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    proxy.stdout.on('data', (d) => { out += d; });
    proxy.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 100 && !out.includes('access-log-proxy:'); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /access-log-proxy: 127\.0\.0\.1:/);
    t.after(() => { proxy.kill(); app.close(); bridge.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
    return { logPort, seen, tmp };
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

test('device list: token sent to the bridge, never to the browser', async (t) => {
    const { logPort, seen } = await setup(t);
    const body = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: logPort, path: '/panel/api/devices', headers: { 'x-bridge-token': 'evil' } }, (res) => {
            let s = '';
            res.on('data', (c) => { s += c; });
            res.on('end', () => resolve({ status: res.statusCode, s, headers: JSON.stringify(res.headers) }));
        }).on('error', reject);
    });
    assert.equal(body.status, 200);
    const j = JSON.parse(body.s);
    const ios = j.list.filter((d) => d.platform === 'ios');
    assert.equal(ios.length, 1);
    assert.equal(ios[0].udid, UDID);
    assert.deepEqual(j.iosStatus, { message: 'Testmelding' });
    assert.ok(!body.s.includes(TOKEN) && !body.headers.includes(TOKEN), 'token leaked to the browser');
    const req = seen.find((r) => r.kind === 'http' && r.url === '/devices');
    assert.equal(req.headers['x-bridge-token'], TOKEN);
});

for (const kind of ['video', 'control']) {
    test(`/ios/${kind} upgrade: proxy adds the token, drops the browser's headers`, async (t) => {
        const { logPort, seen } = await setup(t);
        const answer = await upgrade(logPort, `/ios/${kind}?udid=${UDID}`, {
            'X-Bridge-Token': 'evil', Cookie: 'token=secret', Authorization: 'Bearer evil', Origin: `http://127.0.0.1:${logPort}`,
        });
        assert.match(answer, /^HTTP\/1\.1 101 /);
        assert.ok(!answer.includes(TOKEN));
        const up = seen.find((r) => r.kind === 'ws');
        assert.equal(up.url, `/${kind}?udid=${UDID}`);
        assert.equal(up.headers['x-bridge-token'], TOKEN, 'exactly our token (no merged browser value)');
        assert.equal(up.raw.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'x-bridge-token').length, 1);
        for (const h of ['cookie', 'authorization', 'origin']) assert.equal(up.headers[h], undefined, `${h} forwarded`);
    });
}

test('foreign Origin never reaches the bridge', async (t) => {
    const { logPort, seen } = await setup(t);
    const answer = await upgrade(logPort, `/ios/control?udid=${UDID}`, { Origin: 'https://evil.example' });
    assert.match(answer, /^HTTP\/1\.1 403 /);
    assert.equal(seen.filter((r) => r.kind === 'ws').length, 0);
});
