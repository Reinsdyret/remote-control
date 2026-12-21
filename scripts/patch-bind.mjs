// Får ws-scrcpy-web til å lytte KUN på 127.0.0.1 (oppstrøms lytter på alle nettverkskort).
// Kjøres av oppsettet før bygging (macOS og Windows; trenger bare Node).
// Avbryter hvis koden ikke ser ut som forventet, slik at en oppdatering aldri
// stille kan åpne porten mot nettverket. Kan kjøres flere ganger.
import fs from 'node:fs';
import path from 'node:path';

const app = process.argv[2];
if (!app) {
    console.error('bruk: node patch-bind.mjs <app-mappe>');
    process.exit(1);
}

const FILE = path.join(app, 'src', 'server', 'services', 'HttpServer.ts');
const ORIG = 'server.listen(port, () => {';
const PATCHED = "server.listen(port, '127.0.0.1', () => {";
const count = (s, needle) => s.split(needle).length - 1;

let src;
try {
    src = fs.readFileSync(FILE, 'utf8');
} catch (e) {
    console.error(`patch-bind: FEIL – fant ikke ${FILE} (${e.code || e.message})`);
    process.exit(1);
}
const nOrig = count(src, ORIG);
const nPatched = count(src, PATCHED);

if (nPatched === 1 && nOrig === 0) {
    console.log('patch-bind: allerede patchet');
    process.exit(0);
}
if (nOrig !== 1 || nPatched !== 0) {
    console.error(`patch-bind: FEIL – fant '${ORIG}' ${nOrig} ganger (forventet 1). Koden har endret seg; sjekk HttpServer.ts manuelt.`);
    process.exit(1);
}
fs.writeFileSync(FILE, src.replace(ORIG, () => PATCHED));
const after = fs.readFileSync(FILE, 'utf8');
if (count(after, PATCHED) !== 1 || count(after, ORIG) !== 0) {
    console.error('patch-bind: FEIL – patch ble ikke brukt');
    process.exit(1);
}
console.log('patch-bind: OK – lytter nå kun på 127.0.0.1');
