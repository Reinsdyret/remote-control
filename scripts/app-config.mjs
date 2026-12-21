// Oppdaterer appens config.json mens appen er av (brukes av start.ps1; start.sh gjør det samme inline).
// - firstRunComplete/installMode: ingen velkomstveiviser som tilbyr å installere tjeneste (autostart)
// - allowedHosts: appen godtar bare Host-navn den kjenner (vern mot DNS-rebinding)
// Bruk: node app-config.mjs <config.json> [tailnet-vertsnavn]
import fs from 'node:fs';
import path from 'node:path';

const [f, h] = process.argv.slice(2);
if (!f) {
    console.error('bruk: node app-config.mjs <config.json> [vertsnavn]');
    process.exit(1);
}
let c = {};
try {
    c = JSON.parse(fs.readFileSync(f, 'utf8'));
} catch {}
const before = JSON.stringify(c);
c.installMode = 'user';
c.firstRunComplete = true;
delete c.allowRemoteAdmin;
if (h) {
    const a = new Set(c.allowedHosts || []);
    a.add(h);
    c.allowedHosts = [...a];
}
if (JSON.stringify(c) !== before) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(c, null, 2) + '\n');
    console.log('Oppdaterte ' + f);
}
