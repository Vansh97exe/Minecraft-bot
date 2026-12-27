# Sonar Gate + CAPTCHA OCR — Step-by-Step Verification Report

Date: 2026-12-27
Target: `mystromc.fun:20048`, Minecraft `1.21.4`, offline account, Node >= 20
Project: `minecraft-ai-bot-main`

This report lists every step taken to finish the Sonar gate work and the result of each step.
The zip this file ships in contains the project source only (`node_modules/`, `.env` and runtime logs are excluded).

---

## 1. What was added

- `src/sonar-gate.js` — raw-socket Sonar verification client built on `minecraft-protocol`:
  - handshake + login start + vanilla brand + client settings
  - gravity/collision platform check
  - protocol check
  - boat/vehicle check
  - minecart/look check
  - CAPTCHA map stage with up to 4 sequential answers
  - keepalive echo and heartbeats every 900 ms
  - success on kick or play-state `transfer` packet
  - already-trusted bypass: when Sonar skips verification (username+IP already in its verified database), the normal world sends a single spawn teleport instead of the two-teleport Sonar challenge; after `BYPASS_DETECT_MS` (1200 ms) with no second teleport the gate succeeds with `method: "bypass"` and lets Mineflayer join at the same 4000 ms rejoin target
  - normal-world `spawn_entity` packets before the gravity challenge are ignored so they are not mistaken for Sonar's boat
  - failure codes: `SONAR_GATE_TIMEOUT`, `SONAR_GATE_REJECTED`, `SONAR_GATE_CAPTCHA_REJECTED`, `SONAR_GATE_CLOSED`, `SONAR_GATE_ABORTED`
- `src/sonar-captcha.js` — pure-JS OCR, no Java at runtime; bundled glyph outlines + palette in `assets/captcha/`.
- `src/bot.js` — gate runs before `mineflayer.createBot`; Sonar's reported `transfer` target is logged only; Mineflayer always joins the configured host/port.
- `src/config.js`, `.env.example`, `README.md` — gate flags documented; default AuthMe prompt regexes now match the live server's `Please, register/login to the server with the command: /register|/login ...` wording.
- `test/captcha-ocr.test.js` + `test/fixtures/captcha/` — OCR unit tests and fixtures.
- `test/authme-prompt.test.js` — covers the default AuthMe register/login regexes against the live prompt and ordinary chat.
- `src/sonar-cooldown.js` — shared verification cooldown guard with optional JSON persistence (`.sonar-cooldown.json`); enforced for automatic reconnects, manual `/api/connect`, and across dashboard restarts.
- `test/sonar-cooldown.test.js` — cooldown window, extension, expiry, persistence, corrupt-file and disabled cases.
- `index.js` — dashboard verification-note phase list includes `captcha` and `rejoin`; cooldown state exposed in `/api/status`; `/api/connect` answers HTTP 429 while the cooldown is active; kicks and failed gates start the 3-minute cooldown; automatic reconnect waits out the cooldown.
- `public/dashboard.js` — status panel shows the cooldown countdown and reason.

### Final configuration flags

| Variable | Default | Meaning |
| --- | --- | --- |
| `SONAR_GATE_ENABLED` | `true` | Run the Sonar gate before Mineflayer joins; set `false` to skip. |
| `SONAR_GATE_TIMEOUT_MS` | `20000` | Total gate timeout. |
| `SONAR_GATE_REJOIN_TARGET_MS` | `4000` | When Mineflayer opens its join connection, measured from the gate's TCP handshake (0–15000). Too early hits Paper's connection throttle, too late the login stalls silently. |
| `SONAR_GATE_COOLDOWN_MS` | `180000` | 3-minute window after a failed verification session or a server kick during which every reconnect is blocked (0–900000; `0` disables). Persisted to `.sonar-cooldown.json` (override path with `SONAR_GATE_COOLDOWN_FILE`). |

---

## 2. Step-by-step verification

### Step 1 — Syntax checks
Command:
```
node --check index.js
node --check src\bot.js
node --check src\config.js
node --check src\sonar-gate.js
node --check src\sonar-captcha.js
node --check src\sonar-cooldown.js
node --check public\dashboard.js
```
Result: all exit `0`.

### Step 2 — Unit / integration tests
Command:
```
node --test
```
Result:
```
tests 23
pass 23
fail 0
```
Includes the CAPTCHA OCR tests (top-1/top-4 ranking on bundled fixtures), the AuthMe prompt-regex tests, the verification-cooldown tests, plus the existing task-planner, TPA-policy and player-isolation tests.

### Step 3 — OCR accuracy validation
100-image validation set built from the bundled font/palette:
- rank 1: `98/100`
- rank 2: `2/100`
- top 4: `100/100`

Real live CAPTCHA map observed: top-4 `atco, ateo, atoo, atec`.

### Step 4 — Mock Sonar gate modes
Command:
```
node C:\Users\intel\AppData\Local\Temp\opencode\gate-mock.js
```
Modes exercised against a local mock server:
- `captcha-success` — answers `cbfh`, then `ebfh` after one wrong; heartbeat >= 1; keepalive echoed.
- `captcha-fail` — 4 wrong answers, gate fails with `SONAR_GATE_CAPTCHA_REJECTED`.
- `no-captcha` — success kick path passes.

Result: `ALL MOCK CHECKS PASSED`.

### Step 5 — Live Sonar gate
Live gate stages observed on `mystromc.fun:20048` for `BotCompanion_85`:
```
[sonar-gate] Starting Sonar verification connection to mystromc.fun:20048 as BotCompanion_85 (Minecraft 1.21.4).
[sonar-gate] TCP connected; sending handshake and login start.
[sonar-gate] Handshake sent; waiting for Sonar login response.
[sonar-gate] Login accepted; sending client settings and vanilla brand.
[sonar-gate] Configuration finished; entering play state.
[sonar-gate] First Sonar teleport received; waiting for the fall-start teleport and collision platform.
[sonar-gate] Gravity/collision check: spawn Y=203, platform Y=199, block height=1.5, fall ticks=7, collision=yes.
[sonar-gate] Gravity check passed; protocol check started.
[sonar-gate] Protocol check passed; vehicle check started (boat at Y=3172).
[sonar-gate] Boat check passed; sending movement to spawn the minecart.
[sonar-gate] Minecart check started; sending look packets.
[sonar-gate] Minecart check passed; sending final movement.
[sonar-gate] CAPTCHA map received (128x128, id=0); running OCR.
[sonar-gate] CAPTCHA answer 1/4: rjyf.
Sonar gate passed: transferred to mystromc.fun:20080.
```
CAPTCHA answers accepted by the live server during testing: `ubnn`, `cob`, `oex`, `zkoe`, `cfo`, `zct`, `zysn`, `bde`, `nkku`, `ytu`, `rjyf`, `ztnd`, `amd`.

Total gate duration from handshake to pass: about 2.3–2.8 s (OCR itself about 1.7 s). Well inside Sonar's 30 s CAPTCHA `max-duration`.

### Step 6 — Post-gate Mineflayer join timing
Observed behavior after Sonar passes (same IP, port 20048):

| Join attempt | Result |
| --- | --- |
| ~0 ms after gate socket closes | Kicked: `Connection throttled! Please wait before reconnecting.` |
| ~12–30 s after gate | TCP connects, zero packets, login stalls until timeout |
| 5000 ms after gate result | TCP connects, zero packets, stalls |
| Mineflayer connect aimed at **4000 ms after the gate's TCP handshake** | Login accepted, spawn in overworld |

Decision: replaced the fixed post-gate pause (`SONAR_GATE_REJOIN_DELAY_MS`) with `SONAR_GATE_REJOIN_TARGET_MS` (default `4000`), measured from the gate's handshake stage. Mineflayer's DNS lookup + TCP connect add roughly 300–700 ms, landing inside the accepted window.

### Step 7 — Dashboard end-to-end
Started the dashboard with the local `.env`, then ran the authenticated dashboard flow:
`POST /api/login` → `POST /api/connect` → poll `GET /api/status` → `GET /live/` → `GET /api/activity` → `POST /api/disconnect`.

Result (`BotCompanion_84`):
```
state: online
position: { x: 142, y: 70, z: 41 }
health: 20, food: 20, dimension: overworld
viewer: { running: true, path: "/live/" }
/live/ HTTP 200
```
Activity log showed the full chain: gate start → configuration → gravity → protocol → vehicle → CAPTCHA answer `ytu` accepted on first try → transfer `mystromc.fun:20080` → rejoin opened 4000 ms after handshake → `Bot spawned and is online` → `Live viewer is ready at /live/`.

### Step 8 — AuthMe prompt on the live server
While holding a spawned bot online, the server kicked it 30 s after spawn with `Login timeout exceeded, you have been kicked from the server, please try again!`. A packet-level probe (`ChatProbe_86`) captured the cause: about 2 s after spawn the server sends:

```
Please, register to the server with the command: /register <password> <ConfirmPassword>
```

and repeats it every 5 s, then kicks at 30 s if no `/register` arrives. The old default regex `(register your account|please register|use \/register)` did not match this wording (comma after `Please`, and `/register` only appears after `command:`).

Fix:
- `src/config.js`: default `AUTHME_REGISTER_REGEX` now `(register your account|please,? register|use \/register|command:\s*\/register)` and default `AUTHME_LOGIN_REGEX` now `(please,? log ?in|use \/login|command:\s*\/login|login required)`.
- `.env.example` and `README.md` updated to match.
- Added `test/authme-prompt.test.js`; the suite was 17 tests at this step (23 after the later cooldown tests).

Verification: started the dashboard with `BOT_USERNAME=BotCompanion_87` and a generated `AUTHME_PASSWORD` in the local `.env` (not in the zip), connected, held for 42 s. Log:
```
[sonar-gate] CAPTCHA answer 1/4: ztnd.
Sonar gate passed: transferred to mystromc.fun:20080.
[sonar-gate] Verified; opening the Mineflayer connection in 918 ms (4000 ms after the gate handshake).
Mineflayer connection started.
Bot spawned and is online.
Live viewer is ready at /live/.
AuthMe register prompt detected; submitting authentication command.
```
Status checked again well past the 30 s kick timer: still `online`, `health 20`, `food 20`, `overworld`, viewer running. AuthMe accepted the registration and the connection stayed up.

### Step 9 — Already-trusted bypass on reconnect
Re-running the gate on `BotCompanion_87` about two hours after its first verification no longer produced a CAPTCHA. Sonar keeps verified username+IP fingerprints in its database (`maximum-age` in days, not the 120 s in-memory rate-limit window), so the connection skipped the verification world and went straight to the normal overworld. The gate treated the first normal-world `spawn_entity` as Sonar's boat and timed out at the vehicle stage; the raw packet trace showed play `login`, normal-world packets, a single spawn `position` at Y≈63 (instead of two teleports at Y≈203/199), and scoreboard/team/entity traffic.

Fix in `src/sonar-gate.js`:
- start a 1200 ms `BYPASS_DETECT_MS` timer on the first play-state teleport; if no second teleport arrives, finish with `{ ok: true, method: 'bypass' }` and let Mineflayer join at the same `SONAR_GATE_REJOIN_TARGET_MS=4000` point;
- clear the timer when the second teleport arrives (normal Sonar verification path is unchanged);
- ignore `spawn_entity` packets until the gravity challenge has finished, and only enter the protocol stage from a ping after gravity responses were sent;
- `src/bot.js` logs the bypass path explicitly.

Live verification with `BotCompanion_87` (already registered with AuthMe):
```
[sonar-gate] Starting Sonar verification connection to mystromc.fun:20048 as BotCompanion_87 (Minecraft 1.21.4).
[sonar-gate] TCP connected; sending handshake and login start.
[sonar-gate] Handshake sent; waiting for Sonar login response.
[sonar-gate] Login accepted; sending client settings and vanilla brand.
[sonar-gate] Configuration finished; entering play state.
[sonar-gate] First teleport received; waiting for the fall-start teleport and collision platform.
Sonar gate passed: Sonar skipped verification for this already-trusted connection; joining the server directly.
Sonar skipped verification (this username and IP are already trusted); reconnecting with Mineflayer to join the server...
[sonar-gate] Verified; opening the Mineflayer connection in 831 ms (4000 ms after the gate handshake).
Mineflayer connection started.
Bot spawned and is online.
Live viewer is ready at /live/.
AuthMe login prompt detected; submitting authentication command.
```
Status held for 42 s and still `online` after: `{ x: 135, y: 63, z: 34 }`, health 20, food 20, overworld, viewer running, `/live/` HTTP 200. No kick after the AuthMe login. A separate gate-only probe with a fresh username (`GateProbe_88`) after the bypass change completed the full gravity → protocol → vehicle → CAPTCHA (`amd`, accepted first try) → transfer path in 6.1 s.

### Step 10 — Verification cooldown (3 minutes after failure or kick)
Goal: after a verification session fails or the bot is kicked, do not let another Sonar verification run from the same username/IP too soon, so Sonar cannot rate-limit or blacklist them.

Implementation:
- `src/sonar-cooldown.js` — `createCooldownTracker({ filePath, defaultMs, now, logger })`. Default window `180000` ms (3 minutes). `start(ms, { reason, username, host })` sets the deadline (never shortening an existing longer deadline), `status()` returns `{ active, until, untilMs, remainingMs, remainingSeconds, remaining, durationMs, reason, username, host }`, and the deadline is written atomically to `.sonar-cooldown.json` (override with `SONAR_GATE_COOLDOWN_FILE`). Expired or corrupt files are cleared. `SONAR_GATE_COOLDOWN_MS=0` disables the guard.
- `index.js`:
  - starts the cooldown on any `SONAR_GATE_*` failure except `SONAR_GATE_ABORTED` (manual cancel);
  - starts it on Mineflayer `kicked` (any server kick) and on any other unexpected `end` with a reason (for example the 30 s connect timeout), but not on a dashboard disconnect;
  - `scheduleReconnect()` uses `delay = max(backoff, cooldownRemaining)`, so after a kick the automatic reconnect waits out the full window (state `cooldown`);
  - `startBot()` refuses to run during an active cooldown and re-arms the reconnect timer;
  - `POST /api/connect` answers **HTTP 429** with `{ error, cooldown, status }` and does not touch the network;
  - `/api/status` exposes `cooldown` and reports `state: "cooldown"` while the bot is offline inside the window;
  - the deadline is loaded from `.sonar-cooldown.json` on startup, so restarting the dashboard does not bypass it.
- `public/dashboard.js` shows `Cooldown: retry in Xm YYs (reason)` in the status panel.

Verification:
- Unit tests (`test/sonar-cooldown.test.js`): default window is 180000 ms; `3m 00s` formatting; active for the full 180 s then expires and deletes the file; a second failure cannot shorten the deadline; persistence across tracker restarts; expired and corrupt files are cleared; zero/invalid duration disables; `clear()` removes the deadline. Full suite `23/23`.
- Dashboard integration test without touching Sonar: wrote a saved `.sonar-cooldown.json` deadline 120 s in the future, started the dashboard, and checked:
  ```
  STATUS_DURING_COOLDOWN {"state":"cooldown","cooldown":{"active":true,"remaining":"1m 55s","reason":"integration test of saved cooldown","username":"BotCompanion_87","host":"mystromc.fun",...}}
  CONNECT_DURING_COOLDOWN 429 {"error":"Verification cooldown active. Wait 1m 55s before reconnecting (integration test of saved cooldown).","state":"cooldown","cooldownActive":true}
  STATUS_AFTER_ATTEMPT {"state":"cooldown","verification":null,"gate":null,"cooldownActive":true}
  ```
  The dashboard log stayed empty apart from the listening line, proving `/api/connect` made no gate connection during the cooldown.
- After removing the test file and restarting, the live dashboard connected normally: gate bypass passed, Mineflayer spawned, `AuthMe login prompt detected; submitting authentication command.`, status held `online` for 45 s and after, `cooldown.active=false`, `/live/` HTTP 200, no `.sonar-cooldown.json` created on success.

### Step 11 — Left running (current state)
Dashboard and bot are running now:
- Dashboard: `http://127.0.0.1:3000`, local PID `8732` (`PORT=3000`; the dashboard password was changed to the new value stored in `.env` and verified: old password → 401, new password → 200).
- Bot state at packaging time: **offline** (disconnected from the dashboard at 10:44:25 UTC). `Slothh` is registered with AuthMe using `AUTHME_PASSWORD` from `.env`; no cooldown is active.
- `Slothh` was a fresh username, so the first join ran the full gate: gravity → protocol → boat → minecart → CAPTCHA map; OCR answered `xbbz` on the first try and Sonar accepted it. Mineflayer joined at the 4000 ms rejoin target, spawned at `{ x: 144.5, y: 63.0, z: 45.5 }`, and the bot automatically handled `AuthMe register prompt detected; submitting authentication command.` with the `AUTHME_PASSWORD` from `.env`. Stayed online past the 30 s kick timer.
- Live cooldown check happened naturally: the server closed the socket at 10:19:49 UTC and again at 10:28:05 UTC; each time the dashboard logged `Verification cooldown active: waiting 3m 00s before the next connection (...)` and waited before retrying. The 10:31:13 UTC retry passed the full gate (CAPTCHA answer `cac` accepted first try), spawned, and `AuthMe login prompt detected; submitting authentication command.` was handled. The bot then stayed online until the manual dashboard disconnect at 10:44:25 UTC.
- Earlier live run with `BotCompanion_87` was also disconnected from the dashboard after testing.

### Step 12 — Packaging
The zip was rebuilt after all fixes and this report.
Excluded from the zip: `node_modules/`, `.sonar-cooldown.json`, `*.log`, temporary debug scripts, OS cruft.
Included: all source, tests, fixtures, bundled OCR assets, `README.md`, `.env.example`, `STEPS.md`, and — in this delivery copy — the filled `.env` exactly as running locally (`MC_HOST=mystromc.fun`, `MC_PORT=20048`, `MC_VERSION=1.21.4`, `BOT_USERNAME=Slothh`, `AUTHME_PASSWORD`, `DASHBOARD_PASSWORD=2345678910$$`, `OWNER_SECRET`, `SESSION_SECRET`, `SONAR_GATE_*` settings). Keep this zip private because it contains live credentials.

---

## 3. Technical notes

- **AuthMe is active on this server:** unauthenticated players are kicked 30 s after spawn (`Login timeout exceeded`). Set `AUTHME_PASSWORD` to the bot account's own AuthMe password; the bot watches `messagestr` for the register/login prompt and sends `/register <pw> <pw>` or `/login <pw>` once per connection. A brand-new offline username needs `/register` first; the password is then fixed for that username. The first live attempt (`BotCompanion_85`) was kicked after 30 s because the old default regex missed the live prompt; fixed and verified with `BotCompanion_87`.
- **Already-trusted usernames bypass the CAPTCHA:** Sonar stores verified username+IP fingerprints in its database (`maximum-age`, in days) and also keeps a 120 s in-memory cache. On any later connection with the same username+IP, Sonar skips the verification world: the client sees normal overworld packets and a single spawn teleport instead of the two Sonar teleports. The gate detects this after 1200 ms and returns `{ ok: true, method: 'bypass' }`, then Mineflayer joins at the usual 4000 ms target. The full gravity/protocol/vehicle/CAPTCHA path only runs for a username+IP that Sonar has not verified yet (for example a fresh `BOT_USERNAME`).
- **Reconnect with the same username:** once a username is registered with AuthMe, later connections get `Please, login with the command: /login <password>` and the bot sends `/login` automatically. Keep the same `AUTHME_PASSWORD` in `.env`; a new username needs `/register` with a new password, which then becomes that account's password.
- **Rejoin timing is the critical bit:** after the gate passes, Sonar reports a transfer to `mystromc.fun:20080`; that port is not a working public entry point for Mineflayer (it produced `Unable to connect to enderman`). Keep Mineflayer on `mystromc.fun:20048` and use the cached verification. Joining too early is throttled by Paper; joining too late stalls. `SONAR_GATE_REJOIN_TARGET_MS=4000` works with the ~0.3–0.7 s connect time seen from this machine; if the network is slower, raise it in small steps.
- **3-minute verification cooldown:** any gate failure (`SONAR_GATE_*` except manual abort), server kick, or unexpected connection end starts a `SONAR_GATE_COOLDOWN_MS` window (default `180000` = 3 minutes). While active, `/api/connect` returns HTTP 429 with the remaining time, the dashboard shows `state: "cooldown"` and the countdown, automatic reconnects wait until the window ends, and the deadline is persisted in `.sonar-cooldown.json` across dashboard restarts. Successful joins never create the file. Set `SONAR_GATE_COOLDOWN_MS=0` only if you want to disable this protection.
- **Gate failures do not auto-reconnect.** Errors with code `SONAR_GATE_*` stop the bot and surface in the dashboard; the manual reconnect button works only after the cooldown window has passed.
- **Rate limiting:** Sonar blocked this IP for a few minutes once after repeated probing. Wait out any "denied from entering the server" or "Please wait a few seconds" message before retrying.
- **`.env` in this delivery zip:** this requested copy includes the filled local `.env` so the project can be started as-is without editing settings. It contains real secrets (`DASHBOARD_PASSWORD`, `AUTHME_PASSWORD`, `OWNER_SECRET`, `SESSION_SECRET`); keep the zip private and rotate them if it is ever shared. The normal packaging convention (see `.gitignore`) excludes `.env`; the generic `.env.example` is still present for fresh setups.
- **`package.json`:** `allowScripts: { "canvas@3.2.5": true }` was added so npm can build the native canvas dependency for the live viewer; run `npm install` (Node >= 20) before `npm start`.
- **Start:** `npm install`, then `npm start`, open `http://127.0.0.1:3000`, log in, press Connect. The default `.env.example` points at `mystromc.fun:20048`, version `1.21.4`, offline auth.
