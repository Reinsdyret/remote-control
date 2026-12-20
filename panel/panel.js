/* Eget panel for ws-scrcpy-web.
 * - PC: liste til venstre, flere enheter samtidig som fliser. Tastaturet går kun til den aktive flisen.
 * - Mobil: liste, og én enhet om gangen i fullskjerm.
 * Strømmen tegnes av appens eget bibliotek (window.WsScrcpy.startStream); appens verktøylinje
 * skjules og styres via våre egne knapper. Ingen avhengigheter. */
(() => {
    'use strict';

    const DEMO = new URLSearchParams(location.search).has('demo');
    const mq = matchMedia('(max-width: 760px)');
    const isMobile = () => mq.matches;
    const store = {
        get: (k, d) => { try { const v = localStorage.getItem(`panel.${k}`); return v === null ? d : JSON.parse(v); } catch { return d; } },
        set: (k, v) => { try { localStorage.setItem(`panel.${k}`, JSON.stringify(v)); } catch { /* privat modus */ } },
    };

    const SIZES = { s: 440, m: 600, l: 820 };
    const scrollSpeed = () => Number(store.get('scroll', 1)) || 1;
    // Behavioral biometrics sensitivity: 0=off, 1=light, 2=strong
    const biometricLevel = () => Number(store.get('biometric', 2)) || 2;
    // Personvernmodus (for skjermopptak): skjuler serienumre, brukernavn, IP-er og Tailscale-innlogginger
    const privacy = () => store.get('privacy', false) === true;
    function anonName(udid) {
        let x = 0;
        for (const c of String(udid)) x = (x * 31 + c.charCodeAt(0)) >>> 0;
        return `Enhet ${(x % 900) + 100}`;
    }
    const showId = (udid) => (privacy() ? anonName(udid) : udid);
    window.__panelScrollSpeed = scrollSpeed(); // brukes av patch-scroll i appen
    const state = {
        devices: new Map(),   // udid -> descriptor fra appen
        labels: {},           // serial -> navn
        open: new Map(),      // udid -> { udid, el, stage, handle, status, msg }
        active: null,         // udid som får tastaturet (PC)
        filter: '',
        size: store.get('size', 'm'),
        sidebar: store.get('sidebar', true),
        trackerOnline: false,
        restored: false,
        viewer: null,         // mobil: entry som vises i fullskjerm
    };

    // ---------- små hjelpere ----------
    const ICONS = {
        heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>',
        copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>',
        phone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
        back: '<path d="M15 6l-6 6 6 6"/>',
        home: '<circle cx="12" cy="12" r="6"/>',
        recents: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
        more: '<circle cx="5" cy="12" r="1.6" class="f"/><circle cx="12" cy="12" r="1.6" class="f"/><circle cx="19" cy="12" r="1.6" class="f"/>',
        close: '<path d="M6 6l12 12M18 6L6 18"/>',
        menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
        gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
        search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
        expand: '<path d="M9 3H3v6M15 3h6v6M9 21H3v-6M15 21h6v-6"/>',
        shrink: '<path d="M3 9h6V3M21 9h-6V3M3 15h6v6M21 15h-6v6"/>',
        volUp: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9v6M14 12h6"/>',
        volDown: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M15 12h6"/>',
        power: '<path d="M12 3v9"/><path d="M6.3 6.3a8 8 0 1 0 11.4 0"/>',
        camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
        refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
        tools: '<path d="M4 6h16M4 12h10M4 18h7"/>',
        edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
        screen: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8"/>',
        logout: '<path d="M15 4h4v16h-4"/><path d="M10 8l-4 4 4 4M6 12h10"/>',
        external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v6H4V6h6"/>',
        keyboard: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
        check: '<path d="M5 12l5 5L20 7"/>',
        blank: '',
        grid: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
    };
    function icon(name) {
        const span = document.createElement('span');
        span.innerHTML = `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;
        span.querySelectorAll('.f').forEach((c) => { c.setAttribute('fill', 'currentColor'); c.setAttribute('stroke', 'none'); });
        return span.firstChild;
    }

    function h(tag, props, ...kids) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
            if (v === undefined || v === null || v === false) continue;
            if (k === 'class') el.className = v;
            else if (k === 'text') el.textContent = v;
            else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
            else if (k === 'dataset') Object.assign(el.dataset, v);
            else el.setAttribute(k, v === true ? '' : v);
        }
        for (const kid of kids.flat()) {
            if (kid === null || kid === undefined || kid === false) continue;
            el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
        }
        return el;
    }
    const iconBtn = (name, title, onclick, extra = {}) =>
        h('button', { class: `icon-btn ${extra.class || ''}`, title, 'aria-label': title, type: 'button', onclick }, icon(name));

    // Appens tastaturfangst lytter på hele siden. Tekstfelt hos oss skal ikke sende taster til mobilene.
    function keepKeys(input) {
        for (const t of ['keydown', 'keyup', 'keypress']) input.addEventListener(t, (e) => e.stopPropagation());
        return input;
    }

    function toast(text, bad = false) {
        const el = h('div', { class: `toast ${bad ? 'bad' : ''}`, text });
        document.getElementById('toasts').append(el);
        setTimeout(() => el.remove(), 3500);
    }

    // ---------- API ----------
    async function api(path, opts = {}) {
        const res = await fetch(path, {
            credentials: 'same-origin',
            ...opts,
            headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
        });
        if (res.status === 401) {
            showLogin();
            throw new Error('Ikke innlogget');
        }
        return res;
    }
    // Appens token-cookie deles ut sammen med HTML-dokumenter
    const ensureToken = () => fetch('/embed.html', { credentials: 'same-origin', cache: 'no-store' });
    async function me() {
        const r = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
        if (!r.ok) return null;
        return r.json();
    }

    // ---------- navn og status ----------
    const serialOf = (d) => (d && (d['ro.serialno'] || d.udid)) || '';
    function nameOf(udid) {
        const d = state.devices.get(udid);
        const label = state.labels[serialOf(d)] || state.labels[udid];
        if (label) return label;
        if (d && d['ro.product.model']) return prettyModel(d);
        return showId(udid);
    }
    function prettyModel(d) {
        if (d.platform === 'ios') return d['ro.product.model'] || 'iPhone';
        const man = d['ro.product.manufacturer'] || '';
        const model = d['ro.product.model'] || '';
        const m = model.toLowerCase().startsWith(man.toLowerCase()) ? model : `${cap(man)} ${model}`;
        return m.trim();
    }
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    function subOf(udid) {
        const d = state.devices.get(udid);
        if (!d) return 'Ikke tilkoblet';
        if (isIosDev(d) && d.state !== 'device') return iosNotReady(d);
        if (d.state === 'unauthorized') return 'Godkjenn USB-feilsøking på mobilen';
        if (d.state !== 'device') return 'Frakoblet';
        const parts = [];
        if (state.labels[serialOf(d)] && d['ro.product.model']) parts.push(prettyModel(d));
        if (isIosDev(d)) { if (d.ios && d.ios.iosVersion) parts.push(`iOS ${d.ios.iosVersion}`); }
        else if (d['ro.build.version.release']) parts.push(`Android ${d['ro.build.version.release']}`);
        return parts.join(' · ') || showId(udid);
    }
    const isOnline = (udid) => state.devices.get(udid)?.state === 'device';
    // iPhone eller Android? Mangler platform, er det Android (eldre proxy).
    const isIosDev = (d) => !!d && d.platform === 'ios';
    const isIos = (udid) => isIosDev(state.devices.get(udid));
    // iPhone som venter på noe fra brukeren eller oppstart (gul prikk), i motsetning til feil
    const IOS_WAIT = new Set(['unpaired', 'locked', 'no-devmode', 'no-ddi', 'starting']);
    const IOS_STATE_TEXT = {
        unpaired: 'Lås opp iPhonen og trykk «Stol på»',
        locked: 'Lås opp iPhonen',
        'no-devmode': 'Slå på Utviklermodus på iPhonen',
        'no-ddi': 'Gjør klar utviklerverktøy på iPhonen …',
        starting: 'Starter …',
        error: 'Feil med iPhonen',
    };
    const iosNotReady = (d) => (d.ios && d.ios.message) || IOS_STATE_TEXT[d.state] || 'Frakoblet';
    const needsAction = (d) => !!d && (d.state === 'unauthorized' || (isIosDev(d) && IOS_WAIT.has(d.state)));

    async function loadLabels() {
        if (DEMO) return;
        try {
            const r = await api('/api/devices/labels');
            if (r.ok) state.labels = (await r.json()) || {};
        } catch { /* vises uten navn */ }
        renderAll();
    }

    // ---------- enhetsliste (proxyen spør adb; krever innlogging) ----------
    let tracker = null; // poll-timer
    let lastListJson = "";
    async function pollDevices() {
        try {
            const r = await fetch("/panel/api/devices", { credentials: "same-origin", cache: "no-store" });
            if (r.status === 401) return showLogin();
            if (!r.ok) throw new Error(String(r.status));
            const { list } = await r.json();
            if (!state.trackerOnline) { state.trackerOnline = true; renderTop(); }
            const json = JSON.stringify(list);
            if (json !== lastListJson) {
                lastListJson = json;
                state.devices.clear();
                for (const d of list) state.devices.set(d.udid, d);
                onDevicesChanged();
            }
        } catch {
            if (state.trackerOnline) { state.trackerOnline = false; renderTop(); }
        }
        if (tracker !== false) tracker = setTimeout(pollDevices, document.hidden ? 10000 : 2500);
    }
    function connectTracker() {
        lastListJson = "";
        tracker = null;
        pollDevices();
    }

    function onDevicesChanged() {
        renderList();
        renderTop();
        if (settingsEl && settingsEl.refreshDevices) settingsEl.refreshDevices();
        for (const e of state.open.values()) {
            if (isOnline(e.udid) && (e.status === 'offline' || (e.status === 'error' && e.autoRetry))) startStream(e);
            else if (!isOnline(e.udid) && e.status !== 'offline') {
                stopHandle(e);
                setStatus(e, 'offline');
            }
            renderTileHead(e);
        }
        if (!state.restored && !isMobile()) {
            state.restored = true;
            for (const u of store.get('open', [])) if (isOnline(u)) openDevice(u, { quiet: true });
        }
    }

    // ---------- strømmer ----------
    // Kvalitetsprofiler. scale = hvor mye skarpere enn det skjermen viser; cap = maks lengste side
    // (4096 = mobilens egen oppløsning). fps/bitrate er tak – mobilen sender bare nye bilder ved endring.
    const QUALITY = {
        spar: { name: 'Spar data', pc: { fps: 30, bitrate: 3e6, scale: 0.8, min: 720, cap: 1280 }, mob: { fps: 24, bitrate: 1.5e6, scale: 0.7, min: 640, cap: 1080 } },
        auto: { name: 'Normal', pc: { fps: 60, bitrate: 8e6, scale: 1, min: 1080, cap: 1600 }, mob: { fps: 30, bitrate: 4e6, scale: 1, min: 720, cap: 1280 } },
        hoy: { name: 'Høy', pc: { fps: 60, bitrate: 16e6, scale: 1.5, min: 1440, cap: 2400 }, mob: { fps: 60, bitrate: 8e6, scale: 1.25, min: 1080, cap: 2000 } },
        maks: { name: 'Maks', pc: { fps: 120, bitrate: 32e6, scale: 99, min: 4096, cap: 4096 }, mob: { fps: 60, bitrate: 16e6, scale: 99, min: 4096, cap: 4096 } },
    };
    const qualityKey = () => (QUALITY[store.get('quality', 'auto')] ? store.get('quality', 'auto') : 'auto');
    const profile = () => QUALITY[qualityKey()][isMobile() ? 'mob' : 'pc'];

    function computeMaxSize(e) {
        const q = profile();
        const r = e.stage.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        const px = Math.round(Math.max(r.height, r.width / 0.4615) * dpr * q.scale);
        return Math.max(q.min, Math.min(q.cap, px - (px % 16)));
    }

    function setQuality(k) {
        store.set('quality', k);
        toast(`Kvalitet: ${QUALITY[k].name.toLowerCase()} – kobler til på nytt`);
        for (const e of state.open.values()) if (isOnline(e.udid)) startStream(e);
    }

    function startStream(e) {
        stopHandle(e);
        setStatus(e, 'connecting');
        e.autoRetry = true;
        if (DEMO) {
            e.stream.replaceChildren(demoScreen(e.udid));
            setTimeout(() => setStatus(e, 'live'), 400);
            return;
        }
        const ios = isIos(e.udid);
        clearTimeout(e.timer);
        e.timer = setTimeout(() => {
            if ((e.status === 'connecting' || e.status === 'waiting') && state.open.has(e.udid)) {
                stopHandle(e);
                if (!ios && e.cbrFallback && e.cbrFallback()) return;
                setStatus(e, 'error', ios ? 'Fikk ikke bilde innen 15 sekunder. Er iPhonen låst, eller er den opptatt?'
                    : 'Fikk ikke bilde innen 15 sekunder. Er skjermen låst, eller er mobilen opptatt?');
            }
        }, 15000);
        const container = h('div', { class: 'stream' });
        e.stream.replaceWith(container);
        e.stream = container;
        if (ios) return startIosStream(e, container);
        // Android: konstant bitrate (bitrate-mode=2) holder bildet etter en skjermendring lite (målt 2–5x mindre på
        // MediaTek), som gir mindre forsinkelse over Tailscale. Ikke alle kodere støtter det: feiler strømmen før
        // første bilde, prøves den én gang uten, og telefonen huskes.
        const serial = serialOf(state.devices.get(e.udid));
        const useCbr = !store.get('nocbr', []).includes(serial);
        const cbrFallback = () => {
            if (!useCbr || e.status === 'live' || !state.open.has(e.udid)) return false;
            store.set('nocbr', [...store.get('nocbr', []), serial].slice(-50));
            startStream(e);
            return true;
        };
        e.cbrFallback = cbrFallback;
        try {
            e.handle = window.WsScrcpy.startStream(container, e.udid, {
                // Biblioteket antar ws:// og port 80 hvis vi ikke sier noe, som feiler bak HTTPS (Tailscale)
                host: location.hostname,
                port: Number(location.port) || (location.protocol === 'https:' ? 443 : 80),
                secure: location.protocol === 'https:',
                pathname: '/',
                fitToScreen: false,
                maxSize: computeMaxSize(e),
                bitrate: profile().bitrate,
                maxFps: profile().fps,
                codecOptions: useCbr ? 'i-frame-interval:int=2,bitrate-mode:int=2' : undefined,
                audio: false,
                deviceKind: state.devices.get(e.udid)?.deviceKind || 'phone',
                onConnect: (info) => {
                    e.info = info ? `${String(info.codec).toUpperCase()} · ${info.resolution}` : '';
                    // Metadata er kommet, men bildet kan bruke noen sekunder til. Lerretet er 300x150
                    // (nettleserens standard) til første bilde er dekodet.
                    setStatus(e, 'waiting');
                    applyKeyboard();
                    const poll = setInterval(() => {
                        const c = e.el.querySelector('.video-layer');
                        if (e.status !== 'waiting') return clearInterval(poll);
                        if (c && (c.width !== 300 || c.height !== 150)) { clearInterval(poll); setStatus(e, 'live'); }
                    }, 150);
                },
                onDisconnect: () => { if (state.open.has(e.udid)) setStatus(e, 'stopped'); },
                onError: (err) => {
                    if (!state.open.has(e.udid)) return;
                    if (isOnline(e.udid) && cbrFallback()) return;
                    setStatus(e, isOnline(e.udid) ? 'error' : 'offline', err && err.message);
                },
            });
        } catch (err) {
            setStatus(e, 'error', err.message);
        }
    }

    // Tastaturet går til samme enhet som på Android: den aktive flisen (PC) eller den som vises (mobil).
    // Aldri mens du skriver i et av panelets egne tekstfelt.
    function keyboardTarget(e) {
        const a = document.activeElement;
        if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return false;
        return isMobile() ? e === state.viewer : e.udid === state.active;
    }

    // iPhone: eget bibliotek (panel/ios-player.js og ios-input.js), samme statusflyt som Android.
    // TODO: send kvalitet (computeMaxSize/profile) videre når IosPlayer får slike valg.
    function startIosStream(e, container) {
        if (!window.IosPlayer || !window.IosInput) {
            clearTimeout(e.timer);
            e.autoRetry = false;
            setStatus(e, 'error', 'iPhone-støtten er ikke lastet (ios-player.js / ios-input.js mangler).');
            return;
        }
        const udid = e.udid;
        let player = null;
        let input = null;
        let lastNote = '';
        e.ctl = null;
        try {
            player = window.IosPlayer.start(container, {
                udid,
                onConnect: (info) => {
                    e.info = info ? `${String(info.codec).toUpperCase()} · ${info.resolution}` : '';
                    setStatus(e, 'waiting');
                    applyKeyboard();
                    const poll = setInterval(() => {
                        if (e.status !== 'waiting') return clearInterval(poll);
                        const c = (player && player.canvas) || e.el.querySelector('.video-layer');
                        const sz = player && player.getVideoSize ? player.getVideoSize() : null;
                        if ((sz && sz.width > 0) || (c && c.width && (c.width !== 300 || c.height !== 150))) { clearInterval(poll); setStatus(e, 'live'); }
                    }, 150);
                },
                onDisconnect: () => { if (state.open.has(udid)) setStatus(e, 'stopped'); },
                onError: (err) => {
                    if (!state.open.has(udid)) return;
                    setStatus(e, isOnline(udid) ? 'error' : 'offline', err && (err.message || String(err)));
                },
                onStatus: (s) => {
                    const msg = typeof s === 'string' ? s : s && s.message;
                    if (!state.open.has(udid)) return;
                    // 'ok' = et tidligere problem (f.eks. no-frames) er borte: ikke vis som feil
                    if (s && s.state === 'ok') { if (lastNote && e.status === 'live') toast(`${nameOf(udid)}: bildet er tilbake`); lastNote = null; return; }
                    if (!msg) return;
                    if (e.status === 'connecting' || e.status === 'waiting') setStatus(e, e.status, msg);
                    else if (msg !== lastNote) toast(`${nameOf(udid)}: ${msg}`, true);
                    lastNote = msg;
                },
            });
            input = window.IosInput.attach(e.stage, {
                udid,
                getVideoRect: () => {
                    const c = (player && player.canvas) || e.el.querySelector('.video-layer');
                    return (c || e.stage).getBoundingClientRect();
                },
                isActive: () => state.open.get(udid) === e && keyboardTarget(e),
                onStatus: (s) => {
                    const st = typeof s === 'string' ? s : s && s.state;
                    if (!st || e.ctl === st) return;
                    e.ctl = st;
                    if (st === 'error' && s && s.message) toast(`${nameOf(udid)}: ${s.message}`, true);
                    renderTileHead(e);
                },
            });
        } catch (err) {
            try { if (input) input.detach(); } catch { /* */ }
            try { if (player) player.stop(); } catch { /* */ }
            setStatus(e, 'error', err.message);
            return;
        }
        e.handle = {
            ios: true, player, input,
            stop() {
                try { input.detach(); } catch { /* allerede borte */ }
                player.stop();
            },
        };
    }

    function stopHandle(e) {
        if (e.handle) {
            e.autoRetry = false;
            try { e.handle.stop(); } catch { /* allerede stoppet */ }
            e.handle = null;
        }
    }

    // Appens skjulte verktøylinje: vi trykker på knappene dens
    function toolbarButton(e, title) {
        return e.el.querySelector(`.control-buttons-list [title="${title}"]`);
    }
    // Androids knapper → nærmeste iPhone-motstykke: [knappenavn i ios-input, tekst]
    const IOS_BUTTON = {
        Back: ['back', 'Tilbake (sveip fra venstre kant)'],
        Home: ['home', 'Hjem (hjem-gest)'],
        Overview: ['app-switcher', 'Appveksler'],
        'Volume up': ['volume-up', 'Volum opp'],
        'Volume down': ['volume-down', 'Volum ned'],
        Power: ['lock', 'Lås (sideknappen)'],
    };
    function iosButton(e, name, label) {
        if (DEMO) return toast(`${label || name} → ${nameOf(e.udid)}`);
        const input = e.handle && e.handle.input;
        if (!input) return toast('Ikke tilkoblet ennå', true);
        try { input.sendButton(name); } catch (err) { toast(`Klarte ikke: ${err.message}`, true); }
    }
    function pressKey(e, title) {
        if (isIos(e.udid) && IOS_BUTTON[title]) return iosButton(e, ...IOS_BUTTON[title]);
        if (DEMO) return toast(`${title} → ${nameOf(e.udid)}`);
        const b = toolbarButton(e, title);
        if (!b) return toast('Ikke tilkoblet ennå', true);
        b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    }
    function clickTool(e, title) {
        const b = toolbarButton(e, title);
        if (!b) return toast('Ikke tilkoblet ennå', true);
        b.click();
    }
    function setCapture(e, on) {
        const input = e.el.querySelector('.control-buttons-list input[type="checkbox"][id^="input_capture_keyboard_"]');
        if (input && input.checked !== on) input.click();
    }
    function applyKeyboard() {
        for (const e of state.open.values()) {
            setCapture(e, isMobile() ? e === state.viewer : e.udid === state.active);
            if (!isMobile()) e.el.classList.toggle('active', e.udid === state.active && state.open.size > 1);
            renderTileHead(e);
        }
        renderList();
    }
    function activate(udid) {
        if (state.active === udid) return;
        state.active = udid;
        applyKeyboard();
    }

    // ---------- status-overlegg ----------
    function setStatus(e, status, msg) {
        e.status = status;
        e.msg = msg;
        const ov = e.overlay;
        ov.replaceChildren();
        ov.hidden = status === 'live';
        if (status === 'connecting' || status === 'waiting') {
            ov.append(h('div', { class: 'spinner' }), h('div', { class: 'msg', text: status === 'waiting' ? 'Venter på bilde …' : 'Kobler til …' }));
            if (msg) ov.append(h('div', { class: 'msg note', text: shortMsg(msg) })); // f.eks. «Lås opp iPhonen»
        }
        else if (status === 'offline') ov.append(h('div', { class: 'msg' }, h('b', { text: 'Frakoblet' }), 'Kobles til automatisk når enheten er tilbake.'));
        else if (status === 'error' || status === 'stopped') {
            ov.append(
                h('div', { class: 'msg' }, h('b', { text: status === 'error' ? 'Mistet forbindelsen' : 'Strømmen er stoppet' }), msg && status === 'error' ? shortMsg(msg) : ''),
                h('button', { class: 'btn primary sm', type: 'button', onclick: () => startStream(e) }, icon('refresh'), 'Koble til igjen'),
            );
        }
        renderTileHead(e);
    }
    const shortMsg = (m) => (m.length > 90 ? `${m.slice(0, 90)}…` : m);

    // ---------- åpne/lukke ----------
    function makeEntry(udid, el, stage) {
        const stream = h('div', { class: 'stream' });
        const overlay = h('div', { class: 'overlay' });
        stage.append(stream, overlay);
        const e = { udid, el, stage, stream, overlay, handle: null, status: 'idle' };
        new ResizeObserver(([r]) => {
            stage.style.setProperty('--sw', `${Math.floor(r.contentRect.width)}px`);
            stage.style.setProperty('--sh', `${Math.floor(r.contentRect.height)}px`);
        }).observe(stage);
        return e;
    }

    function openDevice(udid, { quiet = false } = {}) {
        if (!isOnline(udid)) {
            const d = state.devices.get(udid);
            if (!quiet) toast(isIosDev(d) ? iosNotReady(d) : d && d.state === 'unauthorized' ? 'Trykk «Tillat» på mobilen først' : 'Enheten er ikke tilkoblet', true);
            return;
        }
        if (isMobile()) return openViewer(udid);
        const existing = state.open.get(udid);
        if (existing) {
            activate(udid);
            existing.el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
            return;
        }
        const e = buildTile(udid);
        state.open.set(udid, e);
        document.querySelector('.grid').append(e.el);
        state.active = udid;
        saveOpen();
        renderWorkspace();
        renderTop();
        applyKeyboard();
        requestAnimationFrame(() => startStream(e));
    }

    function closeDevice(udid) {
        const e = state.open.get(udid);
        if (!e) return;
        stopHandle(e);
        e.el.remove();
        state.open.delete(udid);
        if (state.active === udid) state.active = [...state.open.keys()].pop() || null;
        if (state.viewer === e) state.viewer = null;
        saveOpen();
        applyKeyboard();
        renderWorkspace();
        renderTop();
    }
    function closeAll() {
        for (const u of [...state.open.keys()]) closeDevice(u);
    }
    function openAll() {
        for (const [u] of sortedDevices()) if (isOnline(u)) openDevice(u, { quiet: true });
    }
    const saveOpen = () => { if (!isMobile()) store.set('open', [...state.open.keys()]); };

    // ---------- flis (PC) ----------
    function buildTile(udid) {
        const el = h('article', { class: 'tile', dataset: { udid } });
        const head = h('header', { class: 'tile-head' });
        const stage = h('div', { class: 'stage' });
        const foot = h('footer', { class: 'tile-foot' });
        el.append(head, stage, foot);
        const e = makeEntry(udid, el, stage);
        e.head = head;
        if (isIos(udid)) el.classList.add('ios');
        foot.append(...navButtons(e));
        el.addEventListener('pointerdown', () => activate(udid), true);
        return e;
    }

    // Tilbake/Hjem/Åpne apper. På iPhone: kantsveip, hjem-gest og appveksler.
    function navButtons(e) {
        const ios = isIos(e.udid);
        return [
            iconBtn('back', ios ? IOS_BUTTON.Back[1] : 'Tilbake', () => pressKey(e, 'Back')),
            iconBtn('home', ios ? IOS_BUTTON.Home[1] : 'Hjem', () => pressKey(e, 'Home')),
            iconBtn('recents', ios ? IOS_BUTTON.Overview[1] : 'Åpne apper', () => pressKey(e, 'Overview')),
        ];
    }

    // ---------- skjermtastatur (mobil og berøringsskjerm) ----------
    // iPhone: ios-input.js har sitt eget skjulte felt (showKeyboard). Android: et skjult felt her. Skjermtastaturer sender
    // sjelden brukbare keydown (keyCode 229, code ''), så vi leser hva som havner i feltet og sender det som taster
    // til appens tastaturfangst (den lytter på document.body og bruker event.code). Tegn som ikke finnes på et
    // amerikansk tastatur (æøå, emoji) går via utklippstavlen: appens «push host clipboard»-knapp, så Ctrl+V.
    const touchDevice = () => matchMedia('(hover: none), (pointer: coarse)').matches;
    const KB_SENTINEL = '​'.repeat(8); // lar Backspace i et «tomt» felt gi en hendelse
    const US_SHIFT = { '~': '`', '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', '_': '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/' };
    const US_CODE = { '`': 'Backquote', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', ' ': 'Space', '\n': 'Enter' };
    function charKey(ch) {
        if (/^[a-z]$/.test(ch)) return { code: `Key${ch.toUpperCase()}`, shift: false };
        if (/^[A-Z]$/.test(ch)) return { code: `Key${ch}`, shift: true };
        if (/^[0-9]$/.test(ch)) return { code: `Digit${ch}`, shift: false };
        if (US_CODE[ch]) return { code: US_CODE[ch], shift: false };
        if (US_SHIFT[ch]) return { code: charKey(US_SHIFT[ch]).code, shift: true };
        return null;
    }
    function androidTap(code, { shift = false, ctrl = false } = {}) {
        for (const type of ['keydown', 'keyup']) {
            document.body.dispatchEvent(new KeyboardEvent(type, { code, shiftKey: shift, ctrlKey: ctrl, bubbles: true, cancelable: true }));
        }
    }
    // Alt sendes i rekkefølge, også rundt utklippstavle-veien som er asynkron
    function androidQueue(e, fn) { e.kbq = (e.kbq || Promise.resolve()).then(fn).catch(() => { /* neste kan likevel gå */ }); }
    function androidType(e, text) {
        let rest = '';
        const flushRest = () => {
            if (!rest) return;
            const t = rest;
            rest = '';
            androidQueue(e, () => androidPaste(e, t));
        };
        for (const ch of text) {
            const k = charKey(ch);
            if (!k) { rest += ch; continue; }
            flushRest();
            androidQueue(e, () => androidTap(k.code, { shift: k.shift }));
        }
        flushRest();
    }
    async function androidPaste(e, text) {
        const b = toolbarButton(e, 'push host clipboard to device');
        if (!b || !navigator.clipboard || !navigator.clipboard.writeText) return toast(`Klarte ikke å sende «${text}»`, true);
        try { await navigator.clipboard.writeText(text); } catch { return toast(`Klarte ikke å sende «${text}» (utklippstavlen er sperret)`, true); }
        b.click();
        await new Promise((r) => setTimeout(r, 400)); // appen leser utklippstavlen og sender den før vi limer inn
        androidTap('KeyV', { ctrl: true });
    }
    function androidKeyboard(e) {
        const kb = keepKeys(h('input', {
            class: 'soft-kb', type: 'text', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false',
            enterkeyhint: 'enter', 'aria-label': 'Skjermtastatur', tabindex: '-1',
        }));
        let composing = false;
        const reset = () => { kb.value = KB_SENTINEL; try { kb.setSelectionRange(KB_SENTINEL.length, KB_SENTINEL.length); } catch { /* */ } };
        const flush = () => {
            const v = kb.value;
            if (v === KB_SENTINEL) return;
            let p = 0;
            while (p < KB_SENTINEL.length && p < v.length && v[p] === KB_SENTINEL[p]) p++;
            const del = KB_SENTINEL.length - p;
            const ins = v.slice(p).replace(/​/g, '');
            for (let i = 0; i < del; i++) androidQueue(e, () => androidTap('Backspace'));
            if (ins) androidType(e, ins);
            reset();
        };
        kb.addEventListener('compositionstart', () => { composing = true; });
        kb.addEventListener('compositionend', () => { composing = false; setTimeout(flush, 0); });
        kb.addEventListener('input', (ev) => { if (!composing && !ev.isComposing) flush(); });
        kb.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); flush(); androidQueue(e, () => androidTap('Enter')); }
        });
        kb.addEventListener('blur', () => { composing = false; flush(); });
        kb.addEventListener('focus', reset);
        reset();
        e.el.append(kb);
        return kb;
    }
    function toggleSoftKeyboard(e) {
        if (DEMO) return toast(`Skjermtastatur → ${nameOf(e.udid)}`);
        if (isIos(e.udid)) {
            const input = e.handle && e.handle.input;
            if (!input || !input.showKeyboard) return toast('Ikke tilkoblet ennå', true);
            const own = [...document.querySelectorAll('input[data-ios-keyboard]')].find((i) => i.dataset.iosKeyboard === e.udid);
            if (own && document.activeElement === own) return own.blur();
            return input.showKeyboard();
        }
        if (e.status !== 'live' || !toolbarButton(e, 'Back')) return toast('Ikke tilkoblet ennå', true);
        const kb = e.kb || (e.kb = androidKeyboard(e));
        if (document.activeElement === kb) kb.blur(); else kb.focus();
    }
    // pointerdown hindres så feltet ikke mister fokus før klikket (da ville knappen bare åpnet tastaturet igjen)
    const softKbBtn = (e) => h('button', {
        class: 'icon-btn', type: 'button', title: 'Skjermtastatur', 'aria-label': 'Skjermtastatur',
        onpointerdown: (ev) => ev.preventDefault(), onclick: () => toggleSoftKeyboard(e),
    }, icon('keyboard'));

    function renderTileHead(e) {
        if (!e.head) return renderViewerBar();
        const multi = state.open.size > 1;
        const ctlWait = e.status === 'live' && (e.ctl === 'reconnecting' || e.ctl === 'connecting');
        const dotClass = ctlWait ? 'pending' : e.status === 'live' ? 'online' : '';
        e.head.replaceChildren(...[
            h('span', { class: `dot ${dotClass}`, title: ctlWait ? 'Bildet er klart, styringen kobler til …' : statusText(e) }),
            h('span', { class: 'title', title: nameOf(e.udid), text: nameOf(e.udid) }),
            multi && e.udid === state.active ? h('span', { class: 'kbd', title: 'Tastaturet ditt går til denne enheten', text: 'tastatur' }) : null,
            iconBtn(e.el.classList.contains('zoom') ? 'shrink' : 'expand', e.el.classList.contains('zoom') ? 'Forminsk' : 'Forstørr', () => {
                e.el.classList.toggle('zoom');
                renderTileHead(e);
            }),
            touchDevice() ? softKbBtn(e) : null,
            iconBtn('more', 'Mer', (ev) => openMenu(ev.currentTarget, deviceMenu(e))),
            iconBtn('close', 'Lukk', () => closeDevice(e.udid)),
        ].filter(Boolean));
    }
    const statusText = (e) => ({ live: 'Tilkoblet', waiting: 'Venter på bilde', connecting: 'Kobler til', offline: 'Frakoblet', error: 'Feil', stopped: 'Stoppet' })[e.status] || '';

    function deviceMenu(e) {
        if (isIos(e.udid)) return iosDeviceMenu(e);
        const d = state.devices.get(e.udid);
        const asleep = d && d['screen.state'] === 'asleep';
        return [
            { label: e.info ? `${nameOf(e.udid)} · ${e.info}` : nameOf(e.udid) },
            { icon: 'volUp', text: 'Volum opp', run: () => pressKey(e, 'Volume up') },
            { icon: 'volDown', text: 'Volum ned', run: () => pressKey(e, 'Volume down') },
            { icon: 'power', text: 'Av/på-knapp', run: () => pressKey(e, 'Power') },
            { icon: 'screen', text: asleep ? 'Slå på skjermen' : 'Slå av skjermen', run: () => sleepWake(e.udid, asleep ? 'wake' : 'sleep') },
            { icon: 'camera', text: 'Ta skjermbilde', run: () => clickTool(e, 'Take screenshot') },
            '-',
            { icon: 'refresh', text: 'Koble til på nytt', run: () => startStream(e) },
            { icon: 'tools', text: e.el.classList.contains('show-tools') ? 'Skjul alle kontroller' : 'Vis alle kontroller', run: () => e.el.classList.toggle('show-tools') },
            { icon: 'edit', text: 'Gi nytt navn', run: () => rename(e.udid) },
            '-',
            { icon: 'close', text: isMobile() ? 'Tilbake til listen' : 'Lukk', danger: true, run: () => (isMobile() ? closeViewer() : closeDevice(e.udid)) },
        ];
    }

    // Samme meny som Android, med iPhone-motstykker. Bare appens skjulte verktøylinje finnes ikke.
    function iosDeviceMenu(e) {
        const asleep = !!e.iosAsleep;
        return [
            { label: e.info ? `${nameOf(e.udid)} · ${e.info}` : nameOf(e.udid) },
            { icon: 'volUp', text: 'Volum opp', run: () => pressKey(e, 'Volume up') },
            { icon: 'volDown', text: 'Volum ned', run: () => pressKey(e, 'Volume down') },
            { icon: 'power', text: 'Av/på-knapp (lås)', run: () => pressKey(e, 'Power') },
            { icon: 'screen', text: asleep ? 'Slå på skjermen' : 'Slå av skjermen (lås)', run: () => sleepWake(e.udid, asleep ? 'wake' : 'sleep') },
            { icon: 'camera', text: 'Ta skjermbilde', run: () => iosScreenshot(e) },
            '-',
            { icon: 'refresh', text: 'Koble til på nytt', run: () => startStream(e) },
            { icon: 'tools', text: 'Vis alle kontroller', disabled: true, title: 'Finnes bare på Android: det er scrcpy-appens egen verktøylinje. Alle iPhone-knappene ligger allerede i denne menyen og nederst på skjermen.' },
            { icon: 'edit', text: 'Gi nytt navn', run: () => rename(e.udid) },
            '-',
            { icon: 'close', text: isMobile() ? 'Tilbake til listen' : 'Lukk', danger: true, run: () => (isMobile() ? closeViewer() : closeDevice(e.udid)) },
        ];
    }

    // Skjermbilde på iPhone: siste bilde fra lerretet, lagret som PNG i nettleseren
    function iosScreenshot(e) {
        if (DEMO) return toast(`Skjermbilde → ${nameOf(e.udid)}`);
        const c = (e.handle && e.handle.player && e.handle.player.canvas) || e.el.querySelector('canvas.video-layer');
        if (!c || e.status !== 'live' || !c.width) return toast('Ikke noe bilde ennå', true);
        const p = (n) => String(n).padStart(2, '0');
        const t = new Date();
        const stamp = `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}_${p(t.getHours())}-${p(t.getMinutes())}-${p(t.getSeconds())}`;
        const base = nameOf(e.udid).replace(/[^\p{L}\p{N} ._-]+/gu, '_').trim() || 'iphone';
        try {
            c.toBlob((blob) => {
                if (!blob) return toast('Klarte ikke å lage skjermbilde', true);
                const url = URL.createObjectURL(blob);
                const a = h('a', { href: url, download: `${base} ${stamp}.png` });
                document.body.append(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 10000);
                toast('Skjermbilde lagret');
            }, 'image/png');
        } catch (err) { toast(`Klarte ikke å lage skjermbilde (${err.message})`, true); }
    }

    // iPhone har ikke appens sleep-wake: sideknappen låser og vekker. Uten åpen strøm kobles styringen til en kort stund.
    function iosSleepWake(udid, action) {
        const e = state.open.get(udid);
        if (e) e.iosAsleep = action === 'sleep';
        if (DEMO) return toast(`Skjerm ${action === 'wake' ? 'på' : 'av'} → ${nameOf(udid)}`);
        if (e && e.handle && e.handle.input) return iosButton(e, 'lock');
        if (!window.IosInput) return toast('iPhone-støtten er ikke lastet', true);
        toast('Kobler til iPhonen …');
        let input = null;
        let done = false;
        const finish = (ok) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (ok) { try { input.sendButton('lock'); } catch (err) { toast(`Klarte ikke: ${err.message}`, true); } }
            else toast('Fikk ikke kontakt med iPhonen', true);
            setTimeout(() => { try { if (input) input.detach(); } catch { /* */ } }, 1500);
        };
        const timer = setTimeout(() => finish(false), 30000);
        try {
            input = window.IosInput.attach(h('div'), {
                udid,
                getVideoRect: () => new DOMRect(0, 0, 1, 1),
                isActive: () => false,
                onStatus: (s) => {
                    const st = typeof s === 'string' ? s : s && s.state;
                    if (st === 'ready') finish(true);
                    else if (st === 'error') finish(false);
                },
            });
        } catch (err) { done = true; clearTimeout(timer); toast(`Klarte ikke: ${err.message}`, true); }
    }

    async function sleepWake(udid, action) {
        if (isIos(udid)) return iosSleepWake(udid, action);
        if (DEMO) return toast(`Skjerm ${action === 'wake' ? 'på' : 'av'}`);
        try {
            const r = await api('/api/devices/sleep-wake', { method: 'POST', body: JSON.stringify({ udid, action }) });
            if (!r.ok) throw new Error(String(r.status));
        } catch (err) { toast(`Klarte ikke: ${err.message}`, true); }
    }

    // ---------- mobil: fullskjerm ----------
    function openViewer(udid) {
        if (state.viewer && state.viewer.udid === udid) return;
        if (state.viewer) closeViewer(true);
        const el = h('section', { class: 'viewer' });
        const bar = h('header', { class: 'vbar' });
        const stage = h('div', { class: 'stage' });
        const nav = h('nav', { class: 'navbar' });
        el.append(bar, stage, nav);
        const e = makeEntry(udid, el, stage);
        e.bar = bar;
        if (isIos(udid)) el.classList.add('ios');
        nav.append(...navButtons(e));
        document.body.append(el);
        state.viewer = e;
        state.open.set(udid, e);
        history.pushState({ viewer: udid }, '');
        renderViewerBar();
        requestAnimationFrame(() => startStream(e));
    }
    function renderViewerBar() {
        const e = state.viewer;
        if (!e || !e.bar) return;
        e.bar.replaceChildren(
            iconBtn('back', 'Tilbake til listen', () => history.back()),
            h('div', { class: 'title' }, h('div', { class: 'name', text: nameOf(e.udid) }), h('div', { class: 'sub', text: statusText(e) })),
            softKbBtn(e),
            iconBtn('more', 'Mer', (ev) => openMenu(ev.currentTarget, deviceMenu(e))),
        );
    }
    function closeViewer(skipHistory) {
        const e = state.viewer;
        if (!e) return;
        stopHandle(e);
        e.el.remove();
        state.open.delete(e.udid);
        state.viewer = null;
        if (!skipHistory && history.state && history.state.viewer) history.back();
        renderList();
    }
    window.addEventListener('popstate', () => { if (state.viewer) closeViewer(true); });

    // ---------- meny og dialog ----------
    let menuEl = null;
    function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }
    function openMenu(anchor, items) {
        closeMenu();
        menuEl = h('div', { class: 'menu', role: 'menu' });
        for (const it of items) {
            if (it === '-') menuEl.append(h('hr'));
            else if (it.label) menuEl.append(h('div', { class: 'label', text: it.label }));
            else if (it.disabled) menuEl.append(h('button', { type: 'button', class: 'disabled', 'aria-disabled': 'true', title: it.title }, icon(it.icon), it.text));
            else menuEl.append(h('button', { type: 'button', class: it.danger ? 'danger' : '', onclick: () => { closeMenu(); it.run(); } }, icon(it.icon), it.text));
        }
        document.body.append(menuEl);
        const r = anchor.getBoundingClientRect();
        const mw = menuEl.offsetWidth, mh = menuEl.offsetHeight;
        const left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw));
        const top = r.bottom + 6 + mh > window.innerHeight ? Math.max(8, r.top - mh - 6) : r.bottom + 6;
        menuEl.style.left = `${left}px`;
        menuEl.style.top = `${top}px`;
    }
    document.addEventListener('pointerdown', (ev) => { if (menuEl && !menuEl.contains(ev.target)) closeMenu(); }, true);
    window.addEventListener('resize', closeMenu);

    function dialog(title, { value = '', placeholder = '', ok = 'Lagre' } = {}) {
        return new Promise((resolve) => {
            const input = keepKeys(h('input', { value, placeholder, maxlength: '40' }));
            const done = (v) => { bd.remove(); resolve(v); };
            const form = h('form', { class: 'dialog', onsubmit: (ev) => { ev.preventDefault(); done(input.value.trim()); } },
                h('h2', { text: title }), input,
                h('div', { class: 'actions' },
                    h('button', { class: 'btn ghost', type: 'button', onclick: () => done(null) }, 'Avbryt'),
                    h('button', { class: 'btn primary', type: 'submit' }, ok)));
            const bd = h('div', { class: 'backdrop', onpointerdown: (ev) => { if (ev.target === bd) done(null); } }, form);
            input.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') done(null); });
            document.body.append(bd);
            input.focus();
            input.select();
        });
    }

    // ---------- donasjon ----------
    const DONATE = [
        { name: 'Bitcoin', code: 'BTC', network: 'Bitcoin-nettverket', tokens: ['BTC'],
          address: 'bc1qvnxlsfrj5cqdw65etuvs3sd6aqv4hx7zzkcl9c' },
        { name: 'Ethereum', code: 'ETH', network: 'Ethereum mainnet (ERC-20)', tokens: ['ETH', 'USDC'],
          address: '0x8F30264daE0528Fb589ccb34407f9a2808A68968' },
        { name: 'Polygon', code: 'POL', network: 'Polygon PoS', tokens: ['POL', 'USDC', 'USDC.e'],
          address: '0x8F30264daE0528Fb589ccb34407f9a2808A68968', note: 'Samme adresse som Ethereum, men et annet nettverk.' },
        { name: 'Monero', code: 'XMR', network: 'Monero-nettverket', tokens: ['XMR'],
          address: '88yKbu4xY33FJw6zjg3sfUBwHrwHotwKXiXJs4BiDf4JiXrkYtCkZoQPy4ZpLzmNhEi7VQbSfsjaELKCZF9NAyw653p73Qr' },
    ];

    async function copyText(text, el) {
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            // Reserve: marker teksten og kopier på gamlemåten
            const r = document.createRange();
            r.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            try { document.execCommand('copy'); } catch { return toast('Marker adressen og kopier den selv', true); }
        }
        toast('Adressen er kopiert');
    }

    function openDonate() {
        closeMenu();
        const close = () => { bd.remove(); document.removeEventListener('keydown', onKey, true); };
        const onKey = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } };
        const items = DONATE.map((c) => {
            const addr = h('code', { class: 'addr', text: c.address });
            return h('div', { class: 'coin' },
                h('div', { class: 'coin-head' },
                    h('span', { class: 'coin-name', text: c.name }),
                    h('span', { class: 'coin-tokens' }, ...c.tokens.map((t) => h('span', { class: 'chip', text: t })))),
                h('div', { class: 'hint', text: c.note ? `${c.network}. ${c.note}` : c.network }),
                h('div', { class: 'addr-row' }, addr,
                    h('button', { class: 'btn sm', type: 'button', title: `Kopier ${c.name}-adressen`, onclick: () => copyText(c.address, addr) }, icon('copy'), 'Kopier')));
        });
        const box = h('div', { class: 'dialog donate', role: 'dialog', 'aria-label': 'Støtt prosjektet' },
            h('h2', {}, icon('heart'), ' Støtt prosjektet'),
            h('p', { class: 'desc', text: 'Synes du dette er nyttig? Alle bidrag settes stor pris på, uansett størrelse.' }),
            ...items,
            h('p', { class: 'warn', text: 'Send bare på nettverket som står ved adressen. Mynter sendt på feil nettverk kan gå tapt.' }),
            h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => close() }, 'Lukk')));
        const bd = h('div', { class: 'backdrop', onpointerdown: (ev) => { if (ev.target === bd) close(); } }, box);
        document.addEventListener('keydown', onKey, true);
        document.body.append(bd);
    }

    async function rename(udid) {
        const d = state.devices.get(udid);
        const serial = serialOf(d) || udid;
        const current = state.labels[serial] || '';
        const v = await dialog('Gi enheten et navn', { value: current, placeholder: d && d['ro.product.model'] ? prettyModel(d) : showId(udid) });
        if (v === null) return;
        if (DEMO) { state.labels[serial] = v; return renderAll(); }
        try {
            const r = await api('/api/devices/labels', { method: 'PUT', body: JSON.stringify({ serial, label: v }) });
            if (!r.ok) throw new Error(String(r.status));
            if (v) state.labels[serial] = v; else delete state.labels[serial];
            renderAll();
        } catch (err) { toast(`Kunne ikke lagre navnet (${err.message})`, true); }
    }

    // ---------- tegning ----------
    let ui = null;
    function sortedDevices() {
        const q = state.filter.trim().toLowerCase();
        return [...state.devices.entries()]
            .filter(([u]) => !q || `${nameOf(u)} ${subOf(u)} ${u}`.toLowerCase().includes(q))
            .sort(([a], [b]) => (isOnline(b) - isOnline(a)) || nameOf(a).localeCompare(nameOf(b), 'no', { numeric: true }));
    }

    function renderShell() {
        const app = document.getElementById('app');
        app.className = '';
        const search = keepKeys(h('input', { type: 'search', placeholder: 'Søk etter enhet', 'aria-label': 'Søk', value: state.filter }));
        search.addEventListener('input', () => { state.filter = search.value; renderList(); });
        ui = {
            top: h('header', { class: 'top' }),
            list: h('ul', { class: 'devlist' }),
            grid: h('div', { class: 'grid' }),
            empty: h('div', { class: 'empty' }),
            body: null,
        };
        const sidebar = h('aside', { class: 'sidebar' },
            h('div', { class: 'search' }, icon('search'), search),
            ui.list,
            h('div', { class: 'sidebar-foot' },
                h('button', { class: 'btn sm', type: 'button', onclick: openAll }, icon('grid'), 'Åpne alle'),
                h('button', { class: 'btn sm ghost', type: 'button', onclick: closeAll }, 'Lukk alle')));
        const workspace = h('main', { class: 'workspace' }, ui.grid, ui.empty);
        ui.body = h('div', { class: `body ${state.sidebar ? '' : 'no-sidebar'}` }, sidebar, workspace);
        app.replaceChildren(h('div', { class: 'shell' }, ui.top, ui.body));
        document.documentElement.style.setProperty('--stage-h', `${SIZES[state.size] || SIZES.m}px`);
        renderAll();
    }

    function renderAll() {
        if (!ui) return;
        renderTop();
        renderList();
        renderWorkspace();
        for (const e of state.open.values()) renderTileHead(e);
        if (settingsEl && settingsEl.refreshDevices) settingsEl.refreshDevices();
    }

    function renderTop() {
        if (!ui) return;
        const online = [...state.devices.keys()].filter(isOnline).length;
        const sizeSeg = h('div', { class: 'seg only-desktop', title: 'Størrelse på skjermene' },
            ...['s', 'm', 'l'].map((k) => h('button', {
                type: 'button', class: state.size === k ? 'on' : '', text: k.toUpperCase(),
                onclick: () => {
                    state.size = k; store.set('size', k);
                    document.documentElement.style.setProperty('--stage-h', `${SIZES[k]}px`);
                    renderTop();
                },
            })));
        ui.top.replaceChildren(
            iconBtn('menu', 'Vis/skjul liste', () => {
                state.sidebar = !state.sidebar; store.set('sidebar', state.sidebar);
                ui.body.classList.toggle('no-sidebar', !state.sidebar);
            }, { class: 'only-desktop' }),
            h('div', { class: 'brand' }, h('span', { class: 'logo' }, icon('phone')), 'remote-control'),
            h('div', { class: 'summary' },
                h('span', { class: `live-dot ${state.trackerOnline || DEMO ? 'on' : ''}`, title: state.trackerOnline ? 'Tilkoblet serveren' : 'Ikke kontakt med serveren' }),
                ' ', h('b', { text: String(online) }), ` ${online === 1 ? 'enhet' : 'enheter'}`,
                state.open.size && !isMobile() ? ` · ${state.open.size} åpne` : ''),
            h('div', { class: 'spacer' }),
            sizeSeg,
            iconBtn('heart', 'Støtt prosjektet', openDonate, { class: 'donate-btn' }),
            iconBtn('gear', 'Innstillinger', openSettings),
        );
    }

    function renderList() {
        if (!ui) return;
        const rows = sortedDevices();
        ui.list.replaceChildren();
        if (!rows.length) {
            ui.list.append(h('li', { class: 'empty-list' },
                state.devices.size ? 'Ingen treff.' : 'Ingen enheter funnet. Koble en mobil til med USB og slå på USB-feilsøking (Android) eller trykk «Stol på» (iPhone).'));
            return;
        }
        const many = rows.length > 6;
        let lastGroup = null;
        for (const [udid, d] of rows) {
            const group = isOnline(udid) ? 'Tilkoblet' : 'Ikke tilgjengelig';
            if (many && group !== lastGroup) { ui.list.append(h('li', { class: 'group', text: group })); lastGroup = group; }
            const open = state.open.has(udid);
            const cls = ['dev', isOnline(udid) ? 'online' : 'offline', needsAction(d) ? 'unauthorized' : '', isIosDev(d) ? 'ios' : '', open ? 'open' : '',
                open && state.active === udid && state.open.size > 1 ? 'active' : ''].join(' ');
            ui.list.append(h('li', { class: cls, title: privacy() ? nameOf(udid) : udid, onclick: () => openDevice(udid) },
                h('span', { class: 'avatar' }, icon('phone'), h('span', { class: 'dot' })),
                h('div', { class: 'meta' }, h('div', { class: 'name', text: nameOf(udid) }), h('div', { class: 'sub', text: subOf(udid) })),
                open && !isMobile() ? h('span', { class: 'open-badge', text: 'ÅPEN' }) : null));
        }
    }

    function renderWorkspace() {
        if (!ui) return;
        const has = state.open.size > 0;
        ui.empty.hidden = has;
        if (!has) {
            ui.empty.replaceChildren(h('div', null,
                h('div', { class: 'phone-art' }, icon('phone')),
                h('div', { class: 'big', text: 'Ingen enheter åpne' }),
                h('div', { text: 'Klikk på en enhet i listen for å koble til. Du kan åpne flere samtidig.' })));
        }
    }

    // ---------- innstillinger (egen side, #innstillinger) ----------
    let settingsEl = null;
    const fmtTime = (iso) => {
        const d = new Date(iso);
        const today = new Date().toDateString() === d.toDateString();
        return today ? d.toLocaleTimeString('no', { hour: '2-digit', minute: '2-digit' })
            : d.toLocaleString('no', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    };
    const fmtDur = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} t ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);

    function openSettings() { if (location.hash !== '#innstillinger') location.hash = 'innstillinger'; else showSettings(); }
    function closeSettings() { if (location.hash === '#innstillinger') history.back(); else hideSettings(); }
    function hideSettings() { if (settingsEl) { settingsEl.remove(); settingsEl = null; } }
    window.addEventListener('hashchange', () => (location.hash === '#innstillinger' ? showSettings() : hideSettings()));

    function seg(options, current, onPick) {
        return h('div', { class: 'seg wrap' }, ...options.map(([v, t]) => h('button', {
            type: 'button', class: current === v ? 'on' : '', text: t,
            onclick: (ev) => { onPick(v); ev.currentTarget.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === ev.currentTarget)); },
        })));
    }
    const row = (title, hint, control) => h('div', { class: 'row' },
        h('div', { class: 'row-text' }, h('div', { class: 'k', text: title }), hint ? h('div', { class: 'hint', text: hint }) : null), control);
    const card = (title, desc, ...kids) => h('section', { class: 'card' }, h('h2', { text: title }), desc ? h('p', { class: 'desc', text: desc }) : null, ...kids);

    async function showSettings() {
        closeMenu();
        hideSettings();
        settingsEl = h('div', { class: 'settings' });
        const body = h('div', { class: 'settings-body' });
        settingsEl.append(
            h('header', { class: 'settings-head' },
                iconBtn('back', 'Tilbake', closeSettings),
                h('h1', { text: 'Innstillinger' })),
            body);
        document.body.append(settingsEl);

        // Visning
        const qHints = { spar: 'Lav oppløsning og bitrate. For dårlig nett.', auto: 'Godt bilde, passer det meste.', hoy: 'Skarpere bilde, mer data.', maks: 'Mobilens egen oppløsning. Krever godt nett og en rask mobil.' };
        const qHint = h('div', { class: 'hint', text: qHints[qualityKey()] });
        const privBox = h('input', { type: 'checkbox', class: 'switch', checked: privacy(),
            onchange: () => {
                store.set('privacy', privBox.checked);
                document.documentElement.classList.toggle('privacy', privBox.checked);
                renderAll();
                const y = body.scrollTop;
                showSettings().then(() => { const b = settingsEl && settingsEl.querySelector('.settings-body'); if (b) b.scrollTop = y; });
            } });
        body.append(card('Opptak', null,
            row('Skjul sensitiv info', 'For skjermopptak og demoer. Skjuler serienumre, brukernavn, IP-adresser og Tailscale-innlogginger i panelet. Selve mobilskjermene vises som de er.',
                h('label', { class: 'switch-wrap' }, privBox))));
        body.append(card('Visning', null,
            h('div', { class: 'row' },
                h('div', { class: 'row-text' }, h('div', { class: 'k', text: 'Bildekvalitet' }), qHint),
                seg(Object.entries(QUALITY).map(([k, q]) => [k, q.name]), qualityKey(), (k) => { setQuality(k); qHint.textContent = qHints[k]; })),
            row('Scrollfart', 'Hvor langt mobilen scroller når du scroller med mus eller styreflate.',
                seg([[0.5, 'Sakte'], [1, 'Normal'], [2, 'Rask']], scrollSpeed(), (v) => { store.set('scroll', v); window.__panelScrollSpeed = v; })),
            // --- Behavioral biometrics settings ---
            row('Biometri-sensitivitet', 'Hvor "menneskelig" touch og tasting skal se ut for bot-deteksjon. "Sterk" legger til Bezier-kurve, mikro-rystelse, touch-down-forsinkelse og log-normal tasterings-timing.',
                seg([
                    [0, 'Av'],
                    [1, 'Lett'],
                    [2, 'Sterk'],
                ], biometricLevel(), (v) => { store.set('biometric', v); window.__bhLevel = Number(v); })),
            isMobile() ? null : row('Størrelse på skjermene', 'Gjelder PC. Kan også endres med S/M/L øverst.',
                seg([['s', 'Liten'], ['m', 'Middels'], ['l', 'Stor']], state.size, (k) => {
                    state.size = k; store.set('size', k);
                    document.documentElement.style.setProperty('--stage-h', `${SIZES[k]}px`);
                    renderTop();
                }))));

        // Enheter
        const devList = h('div', { class: 'set-devices' });
        const renderDevs = () => {
            devList.replaceChildren();
            const rows = sortedDevices();
            if (!rows.length) devList.append(h('p', { class: 'desc', text: 'Ingen enheter tilkoblet.' }));
            for (const [udid, d] of rows) {
                const asleep = d['screen.state'] === 'asleep';
                devList.append(h('div', { class: 'row' },
                    h('div', { class: 'row-text' },
                        h('div', { class: 'k' }, h('span', { class: `dot-inline ${isOnline(udid) ? 'on' : ''}` }), nameOf(udid)),
                        h('div', { class: 'hint', text: privacy() ? subOf(udid) : `${subOf(udid)} · ${udid}` })),
                    h('div', { class: 'row-actions' },
                        h('button', { class: 'btn sm', type: 'button', onclick: async () => { await rename(udid); renderDevs(); } }, icon('edit'), 'Gi navn'),
                        isOnline(udid) ? h('button', { class: 'btn sm', type: 'button', onclick: () => sleepWake(udid, asleep ? 'wake' : 'sleep') }, icon('screen'), 'Skjerm av/på') : null)));
            }
        };
        renderDevs();
        let lastDevKey = '';
        settingsEl.refreshDevices = () => {
            const key = JSON.stringify(sortedDevices().map(([u, d]) => [u, d.state, d['screen.state'], nameOf(u)]));
            if (key !== lastDevKey) { lastDevKey = key; renderDevs(); }
        };
        body.append(card('Enheter', 'Navnene vises i listen og på skjermene. De lagres på serveren.', devList));

        // Konto
        const who = DEMO ? { user: { username: 'demo' } } : await me().catch(() => null);
        const cur = keepKeys(h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Nåværende passord' }));
        const nw = keepKeys(h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Nytt passord (minst 12 tegn)' }));
        const nw2 = keepKeys(h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Gjenta nytt passord' }));
        const pwMsg = h('div', { class: 'hint' });
        const pwForm = h('form', {
            class: 'pw-form',
            onsubmit: async (ev) => {
                ev.preventDefault();
                pwMsg.className = 'hint bad';
                if (nw.value.length < 12) { pwMsg.textContent = 'Det nye passordet må ha minst 12 tegn.'; return; }
                if (nw.value !== nw2.value) { pwMsg.textContent = 'De to nye passordene er ikke like.'; return; }
                if (DEMO) { pwMsg.className = 'hint ok'; pwMsg.textContent = 'Demo: ikke lagret.'; return; }
                try {
                    const r = await api('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword: cur.value, newPassword: nw.value }) });
                    if (r.ok) { pwMsg.className = 'hint ok'; pwMsg.textContent = 'Passordet er byttet.'; cur.value = nw.value = nw2.value = ''; }
                    else pwMsg.textContent = r.status === 400 ? 'Nåværende passord er feil.' : `Klarte ikke å bytte passord (${r.status}).`;
                } catch (err) { pwMsg.textContent = err.message; }
            },
        }, cur, nw, nw2, h('div', { class: 'pw-actions' }, pwMsg, h('button', { class: 'btn primary sm', type: 'submit' }, 'Bytt passord')));
        body.append(card('Konto', null,
            row('Innlogget som', privacy() ? 'Skjult' : who && who.user ? who.user.username : '–',
                h('button', { class: 'btn sm', type: 'button', onclick: logout }, icon('logout'), 'Logg ut')),
            h('div', { class: 'row col' }, h('div', { class: 'row-text' }, h('div', { class: 'k', text: 'Bytt passord' })), pwForm)));

        // Tilgangslogg
        const logBox = h('div', { class: 'log' }, h('div', { class: 'spinner' }));
        body.append(card('Tilgang', 'Hvem som har åpnet panelet og startet strømmer. Varsler kommer når noen andre enn deg kobler til.', logBox));
        loadAccess(logBox);

        // System
        let version = '';
        if (!DEMO) {
            try { const r = await api('/api/config'); if (r.ok) version = (await r.json()).runtime?.appVersion || ''; } catch { /* */ }
        }
        body.append(card('System', null,
            row('ws-scrcpy-web', version ? `Versjon ${version}` : 'Versjon ukjent', h('span', { class: `live-dot ${state.trackerOnline || DEMO ? 'on' : ''}` })),
            row('Støtt prosjektet', 'Er du fornøyd og vil gi noe tilbake? Donasjoner i krypto er hjertelig velkomne.',
                h('button', { class: 'btn sm', type: 'button', onclick: openDonate }, icon('heart'), 'Doner')),
            row('Avansert', 'Appens opprinnelige side med alle innstillinger. Knappen «Tilbake til panelet» nede i venstre hjørne tar deg tilbake.',
                h('button', { class: 'btn sm', type: 'button', onclick: () => { location.href = '/?classic=1'; } }, icon('external'), 'Åpne'))));
    }

    async function loadAccess(box) {
        const kindText = { panel: 'Åpnet panelet', login: 'Logget inn', 'login-failed': 'Feil passord', 'stream-start': 'Startet strøm', 'stream-end': 'Avsluttet strøm', blocked: 'Sperret forsøk' };
        let data;
        if (DEMO) {
            const t = Date.now();
            data = { expected: { login: 'deg@github', ip: '100.64.0.1' }, alerts: [], events: [
                { time: new Date(t - 6e4).toISOString(), kind: 'stream-start', login: 'deg@github', ip: '100.64.0.1', udid: 'DEMO000001' },
                { time: new Date(t - 9e4).toISOString(), kind: 'login', login: 'deg@github', ip: '100.64.0.1' },
                { time: new Date(t - 36e5).toISOString(), kind: 'stream-end', login: 'deg@github', ip: '100.64.0.1', udid: 'R58N91ABCD', seconds: 754 },
            ] };
        } else {
            try {
                const r = await api('/panel/api/access');
                if (!r.ok) throw new Error(String(r.status));
                data = await r.json();
            } catch (err) { box.replaceChildren(h('p', { class: 'desc', text: `Kunne ikke hente loggen (${err.message}).` })); return; }
        }
        box.replaceChildren();
        const exp = data.expected || {};
        box.append(h('p', { class: 'hint' }, exp.login || exp.ip
            ? (privacy() ? 'Varsler er slått på for ukjente tilkoblinger.' : null) || `Varsler for alt annet enn ${[exp.login, exp.ip].filter(Boolean).join(' fra ')}.`
            : 'Tips: fyll inn EXPECTED_LOGIN og EXPECTED_PHONE_IP i config.env for å få varsel om ukjente tilkoblinger.'));
        if (data.alerts && data.alerts.length) {
            box.append(h('div', { class: 'alert-box' }, h('b', { text: `${data.alerts.length} varsel${data.alerts.length === 1 ? '' : 'er'}` }),
                ...data.alerts.slice(0, 5).map((a) => h('div', { text: `${fmtTime(a.time)} · ${privacy() ? 'Ukjent tilkobling (detaljer skjult)' : a.alert}` }))));
        }
        if (!data.events.length) { box.append(h('p', { class: 'desc', text: 'Ingen tilganger ennå.' })); return; }
        const list = h('div', { class: 'log-list' });
        for (const ev of data.events.slice(0, 30)) {
            const what = kindText[ev.kind] || ev.kind;
            const dev = ev.udid ? nameOf(ev.udid) : '';
            const extra = ev.kind === 'stream-end' && ev.seconds ? ` (${fmtDur(ev.seconds)})` : '';
            list.append(h('div', { class: `log-row ${ev.kind === 'login-failed' || ev.kind === 'blocked' ? 'warn' : ''}` },
                h('span', { class: 'when', text: fmtTime(ev.time) }),
                h('span', { class: 'what', text: `${what}${dev ? ` · ${dev}` : ''}${extra}` }),
                h('span', { class: 'who', text: ev.login ? (privacy() ? 'Ekstern (skjult)' : `${ev.login}${ev.ip ? ` · ${ev.ip}` : ''}`) : 'Denne Mac-en' })));
        }
        box.append(list);
    }

    // ---------- innlogging ----------
    function showLogin() {
        closeMenu();
        for (const e of state.open.values()) stopHandle(e);
        state.open.clear();
        if (state.viewer) { state.viewer.el.remove(); state.viewer = null; }
        if (tracker) clearTimeout(tracker); tracker = false;
        ui = null;
        const user = keepKeys(h('input', { name: 'username', autocomplete: 'username', required: true, autocapitalize: 'none' }));
        const pass = keepKeys(h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true }));
        const err = h('div', { class: 'err' });
        const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Logg inn');
        const form = h('form', {
            onsubmit: async (ev) => {
                ev.preventDefault();
                btn.disabled = true; err.textContent = '';
                try {
                    await ensureToken();
                    const r = await fetch('/api/auth/login', {
                        method: 'POST', credentials: 'same-origin',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ username: user.value, password: pass.value }),
                    });
                    if (!r.ok) throw new Error(r.status === 429 ? 'For mange forsøk. Vent litt.' : 'Feil brukernavn eller passord.');
                    pass.value = '';
                    // Strømmebiblioteket ble avvist før innlogging: last siden på nytt med den nye økten
                    if (!window.WsScrcpy) { location.reload(); return; }
                    start();
                } catch (e2) {
                    err.textContent = e2.message;
                    btn.disabled = false;
                }
            },
        },
            h('div', { class: 'brand' }, h('span', { class: 'logo' }, icon('phone')), h('h1', { text: 'remote-control' })),
            h('p', { text: 'Logg inn for å se enhetene dine.' }),
            h('label', { class: 'field' }, 'Brukernavn', user),
            h('label', { class: 'field' }, 'Passord', pass),
            err, btn);
        const app = document.getElementById('app');
        app.className = '';
        app.replaceChildren(h('main', { class: 'login' }, form));
        user.focus();
    }

    async function logout() {
        hideSettings();
        if (location.hash) history.replaceState(null, '', location.pathname + location.search);
        try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* */ }
        store.set('open', []);
        showLogin();
    }

    // ---------- oppstart ----------
    function start() {
        state.restored = false;
        renderShell();
        if (DEMO) { startDemo(); if (location.hash === '#innstillinger') showSettings(); return; }
        loadLabels();
        connectTracker();
        if (location.hash === '#innstillinger') showSettings();
    }

    // Falsk mobilskjerm i demo: bakgrunn per enhet, klokke og app-ikoner
    function demoScreen(udid) {
        let hash = 0;
        for (const c of udid) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
        const hue = hash % 360;
        const clock = h('div', { class: 'demo-clock' });
        const small = h('span');
        const tick = () => {
            if (!clock.isConnected && clock.dataset.started) return clearInterval(iv);
            clock.dataset.started = 1;
            clock.textContent = small.textContent = new Date().toLocaleTimeString('no', { hour: '2-digit', minute: '2-digit' });
        };
        const iv = setInterval(tick, 10000);
        tick();
        const apps = Array.from({ length: 12 }, (_, i) => h('span', { class: 'demo-app', style: `background:hsl(${(hue + i * 37) % 360} 55% 52%)` }));
        if (isIos(udid)) {
            // iPhone: Dynamic Island, avrundede hjørner, dock og hjem-strek
            const dock = Array.from({ length: 4 }, (_, i) => h('span', { class: 'demo-app', style: `background:hsl(${(hue + 180 + i * 41) % 360} 60% 55%)` }));
            return h('div', { class: 'demo-screen ios', style: `background:linear-gradient(170deg,hsl(${hue} 55% 42%),hsl(${(hue + 90) % 360} 50% 16%))` },
                h('div', { class: 'demo-status' }, small, h('span', { class: 'demo-island' }), h('span', { text: '●●●● 87%' })),
                clock,
                h('div', { class: 'demo-name', text: nameOf(udid) }),
                h('div', { class: 'demo-apps' }, ...apps.slice(0, 8)),
                h('div', { class: 'demo-dock' }, ...dock),
                h('div', { class: 'demo-label', text: 'DEMO – ikke en ekte iPhone' }),
                h('div', { class: 'demo-homebar' }));
        }
        return h('div', { class: 'demo-screen', style:`background:linear-gradient(165deg,hsl(${hue} 45% 28%),hsl(${(hue + 60) % 360} 40% 12%))` },
            h('div', { class: 'demo-status' }, small, h('span', { text: '▂▄▆ 87%' })),
            clock,
            h('div', { class: 'demo-name', text: nameOf(udid) }),
            h('div', { class: 'demo-apps' }, ...apps),
            h('div', { class: 'demo-label', text: 'DEMO – ikke en ekte mobil' }));
    }

    function startDemo() {
        // ?demo eller ?demo=1 gir 5 enheter, ?demo=20 gir 20 (maks 60)
        const want = Math.max(1, Math.min(60, Number(new URLSearchParams(location.search).get('demo')) || 5));
        const models = [
            ['motorola', 'moto g15 power', '15'], ['samsung', 'SM-A546B', '14'], ['Google', 'Pixel 7a', '15'],
            ['Xiaomi', 'Redmi Note 13', '14'], ['OnePlus', 'Nord CE 3', '14'], ['samsung', 'SM-A156B', '14'],
            ['motorola', 'moto g54 5G', '14'], ['Nokia', 'G42 5G', '14'], ['Google', 'Pixel 8', '15'],
            ['Xiaomi', 'POCO X6', '14'], ['samsung', 'SM-S921B', '15'], ['OPPO', 'A79 5G', '14'],
        ];
        const fake = Array.from({ length: want }, (_, i) => {
            const [man, model, rel] = models[i % models.length];
            const udid = (man.slice(0, 2).toUpperCase() + (1000000 + i * 7919).toString(36).toUpperCase() + 'DEMO').slice(0, 12);
            // hver 7. er ikke godkjent, hver 11. er frakoblet, så alle tilstander kan ses
            const st = i > 0 && i % 7 === 4 ? 'unauthorized' : i > 0 && i % 11 === 6 ? 'offline' : 'device';
            return [udid, man, model, rel, st];
        });
        state.labels = {};
        fake.forEach(([udid], i) => { if (i % 3 !== 2) state.labels[udid] = `Demo ${String(i + 1).padStart(2, '0')}`; });
        for (const [udid, man, model, rel, st] of fake) {
            state.devices.set(udid, { udid, platform: 'android', state: st, 'ro.serialno': udid, 'ro.product.manufacturer': man, 'ro.product.model': model, 'ro.build.version.release': rel });
        }
        // iPhones i tillegg, i samme form som proxyen gir dem: én klar og to som venter på noe på telefonen
        const iphones = [
            ['00008110-000A1B2CDEMO401E', 'iPhone 14', 'device', null],
            ['00008101-000A3D2EDEMO0A1F', 'iPhone 12', 'unpaired', 'Lås opp iPhonen og trykk «Stol på»'],
            ['00008120-0012345EDEMO2C3A', 'iPhone 15', 'no-devmode', 'Slå på Utviklermodus: Innstillinger → Personvern og sikkerhet → Utviklermodus'],
        ];
        for (const [udid, model, st, message] of iphones) {
            state.devices.set(udid, {
                udid, platform: 'ios', state: st, 'ro.serialno': udid, 'ro.product.manufacturer': 'Apple', 'ro.product.model': model,
                ios: { iosVersion: '26.3.1', name: 'iPhone', screen: { width: 1170, height: 2532 }, message },
            });
        }
        state.labels[iphones[0][0]] = 'Demo iPhone';
        state.trackerOnline = true;
        onDevicesChanged();
        if (!isMobile() && !state.open.size) [fake.find((f) => f[4] === 'device')[0], iphones[0][0]].forEach((u) => openDevice(u));
    }

    mq.addEventListener('change', () => { if (ui) { closeAll(); if (state.viewer) closeViewer(true); renderAll(); } });

    (async function init() {
        if (DEMO) return start();
        // Innlogging sjekkes FØRST: appen gir bare ut strømmebiblioteket (ws-scrcpy.umd.js) til
        // innloggede, så uten gyldig økt (f.eks. etter omstart) mangler det og innloggingen må vises.
        try {
            await ensureToken();
            const who = await me();
            if (who && who.authEnabled && !who.user) return showLogin();
        } catch {
            return showLogin();
        }
        if (!window.WsScrcpy) {
            document.getElementById('app').replaceChildren(h('p', { text: 'Fant ikke strømmebiblioteket (ws-scrcpy.umd.js). Last siden på nytt.' }));
            return;
        }
        start();
    })();
})();
