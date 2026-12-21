# Fjernstyring av Android-mobiler (Mac)

> English documentation: [README.md](README.md). Denne norske versjonen er den opprinnelige bruksanvisningen.

Mobilene (USB) ← adb ← **ws-scrcpy-web** (127.0.0.1:8000) ← **logg-proxy** (127.0.0.1:8080) ← **tailscale serve** (HTTPS, kun ditt tailnet) ← mobilen din.

Ingen autostart, ingen åpne porter, ingen Funnel. Alt ligger i denne mappen.

| Kommando | Hva |
|---|---|
| `./start.sh` | Starter alt og viser URL-en du åpner på mobilen din |
| `./start.sh --local` | Bare lokalt på Mac-en (oppsett og test), ingen Tailscale |
| `./stop.sh` | Stopper alt og sjekker at ingenting kjører |
| `./status.sh` | Prosesser, porter, Tailscale, mobiler, hvem som har koblet til |
| `./setup.sh` | Installerer og bygger (kjør på nytt etter at du har endret `WSW_VERSION` og den festede commiten) |
| `./uninstall.sh` | Fjerner alt (spør først) |

## Første gang (i denne rekkefølgen)

1. **Lag innlogging i appen (før noe eksponeres):**
   `./start.sh --local` → åpne http://127.0.0.1:8080/?classic=1 på Mac-en → **Settings → Users**:
   trykk **manage users**, lag en admin-bruker med sterkt passord (fra passordbehandler), og trykk **enable login**.
   Koble til mobilene og gi hver et navn (device label). Deretter `./stop.sh`.
   `./start.sh` nekter å koble til Tailscale før innlogging er på.
2. **Tailscale-konto:** lag en gratis konto (Personal) på tailscale.com. Logg inn med en konto som har
   tofaktor (se sjekklisten). Admin → **DNS**: slå på **MagicDNS** og **HTTPS Certificates**.
3. **`./start.sh`**: første gang vises en innloggingslenke. Åpne den og godkjenn Mac-en.
4. **Mobilen din:** installer Tailscale-appen og logg inn med samme konto.
5. **Fyll inn `config.env`:** `EXPECTED_LOGIN` (Tailscale-brukernavnet ditt) og `EXPECTED_PHONE_IP`
   (mobilens 100.x-adresse). Da varsles du om alle andre tilkoblinger.
6. **Tilgangsregler:** fyll inn IP-ene i `policy/tailscale-policy.hujson` og lim inn alt i
   admin → Access controls. Lagringen nektes hvis testene feiler.
7. `./stop.sh && ./start.sh`, og åpne URL-en på mobilen med wifi av (bare mobildata).

## Panelet
`/` åpner eget panel (`panel/`), og innloggingen skjer i panelet.
- **PC:** listen til venstre. Klikk en enhet for å åpne den som flis; du kan åpne flere samtidig.
  S/M/L øverst endrer størrelsen. Tastaturet ditt går bare til den aktive flisen, den med blå ramme
  og merket «tastatur». Klikk på en flis for å gjøre den aktiv.
- **Mobil:** listen, og én enhet om gangen i fullskjerm med Tilbake/Hjem/Apper nederst.
  Tastaturknappen øverst åpner skjermtastaturet og skriver på enheten (også på fliser på berøringsskjerm).
  På Android sendes bokstaver, tall og vanlige tegn som taster. Andre tegn (æøå, emoji) går via
  utklippstavlen, og nettleseren kan spørre om tilgang første gang. Tastaturer med forslag sender ett ord om gangen.
- Under **⋯** på hver enhet: volum, av/på, skjerm av/på, skjermbilde, koble til på nytt,
  «Vis alle kontroller» (appens egen verktøylinje) og «Gi nytt navn».
- Tannhjulet åpner innstillingene. Den gamle siden ligger under System → Avansert (`/?classic=1`).
- Skal du ta opp en demo? Innstillinger → «Skjul sensitiv info» skjuler serienumre, brukernavn, IP-er og Tailscale-innlogginger i panelet. Mobilskjermene og den gamle siden vises som de er.
- ♥ øverst (og Innstillinger → System → Støtt prosjektet) viser donasjonsadressene med kopier-knapp.
- Demo uten innlogging og uten mobiler: `/panel/?demo` (5 falske Android-enheter og tre iPhoner, der to venter på noe på telefonen) eller `/panel/?demo=20` (opptil 60 Android-enheter). Ingenting sendes til ekte mobiler.
- iPhoner virker på samme måte. Se [iPhone](#iphone).
- Testversjon for utvikling (egen database, uten innlogging, kun lokalt, uten Tailscale):
  `scripts/test-instance.sh start` gir http://127.0.0.1:8180/panel/, og `stop` sletter den igjen.

## iPhone
iPhoner koblet til med USB vises i samme liste som Android-mobilene og virker likt: samme fliser,
størrelser, forstørring, ⋯-meny, navn, tastatur og fullskjerm på mobil. Der Android har en knapp,
får iPhonen det nærmeste motstykket:
- **Tilbake** → sveip inn fra venstre kant
- **Hjem** → hjem-gest (sveip opp fra bunnen)
- **Åpne apper** → appveksleren
- **Volum** → volum
- **Av/på-knapp** → sideknappen (lås)
- **Skjerm av/på** → lås / vekk
- **Skjermbilde** → bildet som vises akkurat nå, lagret som PNG av nettleseren
- «Vis alle kontroller» finnes bare på Android (det er appens egen verktøylinje).

**Det du trenger** (én gang):
- USB-kabel til Mac-en. Lås opp iPhonen og trykk **Stol på** når den spør om denne datamaskinen.
- **Utviklermodus** på iPhonen: Innstillinger → Personvern og sikkerhet → Utviklermodus. Start
  iPhonen på nytt og bekreft. Valget dukker først opp etter at iPhonen har vært koblet til Mac-en.
- **Kameratilgang** i macOS for terminalen du kjører `./start.sh` fra (macOS spør første gang).
  Det er slik Mac-en får se iPhone-skjermen.
- Ingen Xcode, ingen Apple-ID, ingen ny signering og ingenting installert på iPhonen. `./setup.sh`
  installerer det Mac-en trenger (skal verifiseres: nøyaktig hvilke pakker).

**Æøå:** sett iPhonens maskinvaretastatur til norsk: Innstillinger → Generelt → Tastatur →
Maskinvaretastatur → Norsk. Tastene sendes som fysiske taster, så iPhonens oppsett avgjør hvilket
tegn du får. Innlimt og lengre tekst går via iPhonens utklippstavle.

**Faste oppgaver:** ingen. Etter omstart av iPhonen monteres utviklerdiskbildet automatisk igjen
(skal verifiseres: av broen eller `start.sh`).

**Kjente begrensninger:**
- Mens skjermen vises, viser iOS en ren statuslinje med klokken 09:41. Det er bare kosmetisk.
- Bildet kommer først. Berøring og taster er klare omtrent 15 sekunder etter (skal verifiseres),
  fordi iPhonen nullstiller USB-tilkoblingen når opptaket starter. Prikken på flisen er gul til da.
- Det bruker private Apple-grensesnitt (de samme som Xcode), kartlagt av pymobiledevice3. En
  iOS- eller macOS-oppdatering kan ødelegge det til verktøyene er oppdatert.
- Flere iPhoner samtidig, liggende apper og å dra ut og sette inn kabelen er ikke ferdig testet
  (skal verifiseres).

**Fjerne det:** `./uninstall.sh` fjerner iPhone-delene sammen med resten (skal verifiseres). På
iPhonen slår du av Utviklermodus (Innstillinger → Personvern og sikkerhet → Utviklermodus) og kan
nullstille tilliten med Innstillinger → Generelt → Overfør eller nullstill iPhone → Nullstill →
Nullstill sted og personvern.

## Windows

Windows har egne skript som gjør det samme som `.sh`-skriptene: `setup.ps1`, `start.ps1`, `stop.ps1`, `status.ps1` og `uninstall.ps1`, med felles hjelpere i `scripts\common.ps1`. De virker i Windows PowerShell 5.1 og PowerShell 7. Dobbeltklikk `setup.cmd`, `start.cmd`, `stop.cmd`, `status.cmd` eller `uninstall.cmd`. Disse kjører `powershell -NoProfile -ExecutionPolicy Bypass -File <skript>.ps1`. Bypass gjelder bare den ene prosessen, og PC-ens innstilling endres ikke.

0. **Bruk en PC med bare én bruker** (se «Sikkerhet på Windows» under).
1. Legg prosjektmappen et sted uten `"` eller `%` i stien. Kjør som vanlig bruker, ikke administrator.
2. **`setup.cmd`**: hent prosjektet inn under din egen brukermappe (f.eks. `C:\Users\<deg>\remote-control`), der bare du, SYSTEM og Administratorer har tilgang som standard. Kan andre skrive i mappen eller noe rett under den, nekter både `setup.cmd` og `start.cmd` å kjøre. Setup låser ikke en slik mappe i etterkant, fordi filene allerede kan være endret: slett den og hent prosjektet på nytt under brukermappen din. Så installerer setup alt **bare for deg**, i `tools\` i prosjektmappen:
   - Node, med SHA-256 som står fast i `scripts\common.ps1` (hentes ikke ved oppsett)
   - adb (platform-tools), låst versjon, med SHA-256, SHA-1 og Googles signatur
   - uv, låst versjon, med SHA-256
   - Python 3.12, via uv, uten endringer i PATH eller registeret

   Bare git hentes med `winget --scope user`, og bare hvis det mangler. Alt noteres i `state\installed.json`. ws-scrcpy-web hentes på en festet commit; setup stopper hvis klonen har en annen.
3. **`start.cmd --local`**, og lag innlogging som beskrevet over.
4. **iPhone:** installer **Apple Devices** fra Microsoft Store (Apples USB-driver). Skriptene sjekker om den finnes, men installerer den aldri selv.
5. **Tailscale:** installer Tailscale for Windows selv og logg inn fra ikonet ved klokken. Tailscale for Windows finnes bare som en systemtjeneste, så vi kan ikke kjøre en egen tailscaled som vanlig bruker slik som på Mac. Deretter **`start.cmd`**:
   - Den bruker bare `tailscale serve --https=443` mot 127.0.0.1:8080, altså kun i ditt tailnet.
   - Den stopper hvis Funnel er på, hvis port 443 allerede brukes av noe annet i serve, eller hvis maskinnavnet ikke er `TS_HOSTNAME`. Navnet havner i en offentlig sertifikatlogg.
   - `stop.cmd` fjerner bare denne ene serve-regelen og logger ikke ut av Tailscale.
   - **`tailscale serve --bg` lagres i Tailscale-tjenesten og blir stående, også etter omstart av PC-en, til du kjører `stop.cmd`.** Kjør alltid `stop.cmd` når du er ferdig. `status.cmd` sier fra hvis regelen fortsatt er på mens tjenestene er stoppet.
   - `start.cmd` advarer (men fortsetter) hvis tailnettet har maskiner som tilhører andre brukere (delt tailnet / jobb), og hvis `tailscale serve` allerede har oppsett som ikke er vårt.

Alt kjører skjult med PID-filer i `run\` og logger i `logs\`, og alle porter lytter bare på 127.0.0.1. `start.cmd` stopper hvis noe allerede lytter på en av portene, og sjekker at det som lytter er prosessen den selv startet før den sender noe dit eller slår på `tailscale serve`. iOS-broen krever en engangssignatur laget med et tilfeldig token fra `run\ios\bridge.token` (selve tokenet sendes aldri). Filen lages ny ved hver start med tilgang bare for din bruker, og slettes av `stop.cmd`. PC-en holdes våken med `SetThreadExecutionState` mens appen kjører, uten endringer i strøminnstillingene. Ingen tjenester, planlagte oppgaver eller Run-nøkler, så ingenting autostarter. `uninstall.cmd` spør før hvert steg og fjerner bare det setup la inn.

**Sikkerhet på Windows: PC-en må ha bare én bruker.** På Windows lytter appen, logg-proxyen og iOS-broen på TCP-porter på 127.0.0.1, som alle kontoer på PC-en kan nå (på Mac bruker broen en privat Unix-socket). Broen er beskyttet med signerte forespørsler og appen med innlogging, men dette kan ikke beskyttes:
- **adb** lytter på 127.0.0.1:5037 uten passord. Alle lokale kontoer kan bruke den til å styre Android-mobilene.
- **Apple Mobile Device Service** betjener alle lokale kontoer, så en annen bruker kan nå en iPhone som stoler på PC-en.
- iPhone-tunnelens interne UDP-sockets ligger på 127.0.0.1 (se `docs/windows-ios-video.md`).
- Tilgangsloggen og varslene stoler på hodene `Tailscale-User-Login` og `X-Forwarded-For`, som bare `tailscale serve` skal sette. Det holder bare fordi logg-proxyen (`LOG_PORT`) lytter på 127.0.0.1 **og** ingen annen lokal bruker kan koble til og sende oppdiktede hoder.

Bruk derfor en PC bare du logger inn på. `start.cmd` advarer hvis den finner andre brukerprofiler eller andre påloggede brukere.

**Ikke testet på ekte Windows ennå.** Skriptene er sjekket med PowerShell-parseren og PSScriptAnalyzer, og logikken er testet med PowerShell 7 på Mac. Selve kjøringen på Windows er ikke testet: installasjon, start og stopp, PowerShell 5.1, icacls, taskkill, winget, Apple Devices, Tailscale og telefoner. Se README.md, avsnittet «Windows».

## Viktig å vite
- Logg-proxyen sperrer disse knappene i appen (de gir feilmelding): **installere som tjeneste**
  (det ville gitt autostart), **oppdatere appen**, **oppdatere adb/Node** (appen ville lastet ned
  Linux-versjoner), **lokal HTTPS** (den installerer mkcert og et rotsertifikat; Tailscale gir
  allerede HTTPS) og **restart av serveren**. Velkomstveiviseren er slått av i `start.sh`.
- Ikke bruk appens egen oppdaterer. Oppdater ved å endre `WSW_VERSION` i `config.env` og den
  festede taggen og commiten (`WSW_PINNED_VERSION`/`WSW_PINNED_COMMIT` i `scripts/common.sh` og
  `scripts/common.ps1`), og kjøre `./setup.sh`. Den avbryter hvis patchen som låser appen til 127.0.0.1 ikke lenger passer.
- Appen skriver ved oppstart at den kan nås på `http://192.168.x.x:8000`. Det stemmer ikke:
  den lytter bare på 127.0.0.1 (se `./status.sh`).
- Fjern-terminalen (adb shell i nettleseren) er av med vilje. Filbrowseren kan ikke slås av.
  Den er beskyttet av innlogging og tilgangsregler.
- Gjennom `tailscale serve` ser all trafikk ut som om den kommer fra Mac-en selv. Derfor sperrer
  logg-proxyen endepunkter appen bare stoler på for lokal bruk (shutdown, whoami, embed).
- Mac-en holdes våken mens appen kjører (`caffeinate`). Hvis du lukker lokket, sover den likevel.
- Bruk ikke desktop-scrcpy samtidig med appen.

## Logger
- `logs/access.log`: hver tilgang (tid, Tailscale-bruker, IP, sti, start og slutt for strømmer)
- `logs/alerts.log` + macOS-varsel: tilgang fra ukjent bruker eller IP
- `data/logs/ws-scrcpy-web.log`: appens egen logg
- `logs/tailscaled.log`: Tailscale

## Sikkerhetssjekkliste
- [ ] Kontoen du logger inn i Tailscale med (Google/Apple/GitHub/Microsoft) har tofaktor med
      passkey eller autentiseringsapp, ikke SMS. Gjenopprettingskodene er lagret trygt.
- [ ] Gå gjennom aktive økter og tilkoblede apper hos den kontoen.
- [ ] Tailscale admin → Users: bare deg. Ingen aktive invitasjoner.
- [ ] Admin → Settings → Device management: slå på **Device approval** hvis den finnes for planen din.
- [ ] Key expiry er på for alle enheter (ikke "Disable key expiry").
- [ ] Tilgangsreglene fra `policy/` er lagt inn, og testene passerer.
- [ ] Bruk aldri `tailscale funnel`. Reglene gjør det umulig, og `start.sh` stopper hvis det skjer.
- [ ] Innlogging er på i ws-scrcpy-web, med et unikt passord.
- [ ] Mobilen din har skjermlås (PIN/biometri). Passordet ligger i passordbehandler, ikke i nettleseren.
- [ ] De styrte mobilene har ingen VPN eller Tailscale, USB-tethering av og egen wifi/mobildata.
- [ ] Ingen autostart: `launchctl list | grep -i tailscale` gir ingenting.

## Hvis du mister mobilen din
1. Fra en hvilken som helst nettleser: https://login.tailscale.com/admin/machines → mobilen → **Remove**.
   Da er den ute av tailnettet med en gang. Lagre lenken som bokmerke nå.
2. Bytt passordet i ws-scrcpy-web. Logg ut økter og bytt passord hos kontoen du bruker til Tailscale.
3. `./stop.sh` når du er ved Mac-en.
4. En ny mobil får ny 100.x-adresse. Oppdater `policy/` og `config.env`.

## Test at det virker
1. `./start.sh` → `./status.sh`: 8000 og 8080 viser bare `127.0.0.1`, funnel er av og mobilene er listet.
2. Fra en annen maskin på hjemmenettet: `curl http://<mac-ip>:8000` skal gi "connection refused".
3. Mobilen din på mobildata: åpne URL-en, så vises innloggingssiden. Feil passord skal avvises.
   Riktig passord gir mobilene med navn. Bilde og berøring skal virke.
4. `logs/access.log` har en linje med deg og din 100.x-IP. Sett `EXPECTED_PHONE_IP` til en feil
   verdi og start på nytt, så skal du få et varsel.
5. En annen enhet i tailnettet (om du har en) skal ikke nå URL-en.
6. `./stop.sh`: URL-en svarer ikke lenger, og Mac-en vises som offline i admin.
