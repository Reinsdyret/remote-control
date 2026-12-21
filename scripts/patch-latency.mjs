// Lavere forsinkelse i ws-scrcpy-web (kjøres av setup.sh før bygging).
// 1) Nettleseren: oppstrøms legger dekodede bilder i en kø og tegner det ELDSTE per skjermoppdatering,
//    så køen kan bli liggende full (opptil ~100 ms gammelt bilde). Her tegnes alltid det NYESTE, og de
//    eldre lukkes (VideoFrame.close) så de ikke holder på GPU-minne.
// 2) Serveren: Nagle av (setNoDelay) på socketene mot scrcpy/adb, så små styringsmeldinger går ut straks.
// Avbryter hvis koden ikke ser ut som forventet; kan kjøres flere ganger.
import fs from 'node:fs';
import path from 'node:path';

const app = process.argv[2];
if (!app) {
    console.error('bruk: node patch-latency.mjs <app-mappe>');
    process.exit(1);
}

const patches = [
    {
        file: 'src/app/player/WebCodecsPlayer.ts',
        from: `        if (this.receivedFirstFrame) {
            const data = this.decodedFrames.shift();
            if (data) {
                const frame: VideoFrame = data.frame;`,
        to: `        if (this.receivedFirstFrame) {
            // patch-latency: nyeste bilde vinner, eldre lukkes
            while (this.decodedFrames.length > 1) this.dropFrame(this.decodedFrames.shift()!.frame);
            const data = this.decodedFrames.shift();
            if (data) {
                const frame: VideoFrame = data.frame;`,
    },
    {
        file: 'src/server/ScrcpyConnection.ts',
        from: `    private startForwarding(): void {
        // Video: TCP → channel 0 → WS
`,
        to: `    private startForwarding(): void {
        // patch-latency: ingen Nagle mot scrcpy/adb
        this.videoSocket?.setNoDelay(true);
        this.controlSocket?.setNoDelay(true);
        // Video: TCP → channel 0 → WS
`,
    },
];

let changed = 0;
for (const p of patches) {
    const f = path.join(app, p.file);
    const src = fs.readFileSync(f, 'utf8');
    // Windows-kloner kan ha CRLF (git core.autocrlf): bruk filens linjeskift i mønstrene
    const eol = (t) => (src.includes('\r\n') ? t.replace(/\r?\n/g, '\r\n') : t);
    const from = eol(p.from);
    const to = eol(p.to);
    const nFrom = src.split(from).length - 1;
    const nTo = src.split(to).length - 1;
    if (nTo === 1 && nFrom === 0) continue; // allerede patchet
    if (nFrom !== 1 || nTo !== 0) {
        console.error(`patch-latency: FEIL i ${p.file}: fant originalkoden ${nFrom} ganger (forventet 1). Koden har endret seg.`);
        process.exit(1);
    }
    fs.writeFileSync(f, src.replace(from, () => to));
    changed++;
}
console.log(changed ? `patch-latency: OK (${changed} filer endret)` : 'patch-latency: allerede patchet');
