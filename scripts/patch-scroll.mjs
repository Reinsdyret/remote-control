// Naturlig scrolling i ws-scrcpy-web (kjøres av setup.sh før bygging).
// Oppstrøms gjøres hvert hjul-/styreflate-event om til «ett hakk» uansett fart, events som kommer
// tett kastes, og hakket deles på 128. Her: farten følger deltaY/deltaX (inkl. styreflatens moment),
// ingenting kastes, og skalaen er som scrcpy på desktop (/16). Panelet kan justere farten via
// window.__panelScrollSpeed (standard 1).
// Avbryter hvis koden ikke ser ut som forventet; kan kjøres flere ganger.
import fs from 'node:fs';
import path from 'node:path';

const app = process.argv[2];
if (!app) {
    console.error('bruk: node patch-scroll.mjs <app-mappe>');
    process.exit(1);
}

const patches = [
    {
        file: 'src/app/controlMessage/ScrollControlMessage.ts',
        from: 'private static readonly SCROLL_DIVISOR = 128;',
        to: 'private static readonly SCROLL_DIVISOR = 16; // patch-scroll: som scrcpy desktop',
    },
    {
        file: 'src/app/interactionHandler/FeaturedInteractionHandler.ts',
        from: '    private lastScrollEvent?: { time: number; hScroll: number; vScroll: number };\n',
        to: '    // patch-scroll: lastScrollEvent (struping) fjernet\n',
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
        to: `            // patch-scroll: proporsjonal med fart (piksler/linjer/sider -> «hakk»), ingen struping
            const speed = Number((window as unknown as { __panelScrollSpeed?: number }).__panelScrollSpeed) || 1;
            const unit = event.deltaMode === 1 ? 1 / 3 : event.deltaMode === 2 ? 3 : 1 / 40;
            const hScroll = -event.deltaX * unit * speed;
            const vScroll = -event.deltaY * unit * speed;
            if (hScroll !== 0 || vScroll !== 0) {
                messages.push(new ScrollControlMessage(touchOnClient.touch.position, hScroll, vScroll, 0));
            }`,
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
        console.error(`patch-scroll: FEIL i ${p.file}: fant originalkoden ${nFrom} ganger (forventet 1). Koden har endret seg.`);
        process.exit(1);
    }
    fs.writeFileSync(f, src.replace(from, () => to));
    changed++;
}
console.log(changed ? `patch-scroll: OK (${changed} filer endret)` : 'patch-scroll: allerede patchet');
