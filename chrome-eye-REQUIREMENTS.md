# Requirements: chrome-eye (Dsh in Chrome, Gemini-extension style)

Source of truth for behavior: the code in `github.com/crstalli/chrome-eye`
(HEAD `cc6959b`, inspected 2026-11-09) + this doc. Where the code and
the intent diverge, the divergence is written in §4 — not silently
resolved. Testing rules: `PLUGIN_DEV_TEST_SPEC.md` (§4 install-twice,
§5 vision verification, §6 bridge rules, §11 dev lifecycle) +
DETAILED_SPEC §13 (autostart), §14.1 (evidence bundle), §17.5 /
`PORTS.md` (ports).

Context: the extension was basically working before a Dsh reinstall
and now shows an empty window. That is a REGRESSION. The lead
hypothesis is the client-bundle / plugin-serving breakage found
2026-11-06 (typer-registry import failure, combo rev mismatch
between the fresh VM and Chris's PC), with ports as a secondary check.
No fix may be claimed without the §14.1 blank-screen differential
distinguishing "wrong port" from "bundle failed to load".

## Ports, env vars, config

| Item | Value / source | Rule |
|---|---|---|
| Main dsh web | 3080, fixed | NEVER bound by a test, never stopped by an agent. Assert PID unchanged. |
| Dev / PWtest dsh web | 3081–3099, one per session, assigned by launcher | Never 3080. Recorded in `PORTS.json` before starting anything. |
| Bridge listen port | Assigned per run, never the Dsh port | `CHROME_EYE_BRIDGE_PORT`. Default 3081 ONLY beside main Dsh on 3080. A bridge on the Dsh port is `EADDRINUSE` → bridge exits 1. Edge: an empty string (`CHROME_EYE_BRIDGE_PORT=""`) becomes `Number("") = 0` (random port) via `??` vs `||` in the plugin — treat empty as unset. |
| Bridge upstream (guiPort) | MUST equal the Dsh instance the bridge proxies | `CHROME_EYE_GUI_PORT`. Default 3080 in code — a dev/test profile MUST override it to its own Dsh port. A bridge pointing at a different or dead port is a FAIL. |
| Bridge URL (full) | Set by the bridge plugin; the tools plugin prefers it over the port vars | `CHROME_EYE_BRIDGE_URL`. Document it alongside the two port vars. |
| Bridge autostart | `DSH_CHROME_EYE_BRIDGE_AUTOSTART` (default 1; 0 disables autostart only) | Follows the frozen `DSH_<SERVICE>_AUTOSTART` pattern (DETAILED_SPEC §13). Bridge starts on plugin activation; stops when Dsh stops. |
| Bridge discovery | `GET /.well-known/bridge-info` → `{port, guiPort}` | The panel MUST use it to retarget the iframe `src`. Discovery that does not retarget the iframe is not discovery. |
| Main Chrome CDP | 9222, `--remote-debugging-port=9222` | Loopback only. `connectOverCDP` only, never `chromium.launch()` for main Chrome. |
| B65 llama-server / Bonsai | 8001 / 8080 (host) | From inside a container: `host.containers.internal:8001` / `:8080`. |

## Requirements

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| CE-1 | Bridge starts automatically when the Dsh instance starts (plugin activation) and stops when Dsh stops. No manual start step. | Start the dev Dsh; check the bridge process/port | Bridge listening on its assigned port within seconds of Dsh start; no manual command run | Bridge start log + `bridge-info` JSON |
| CE-2 | Bridge hooks into the SAME port the Dsh instance is on: `CHROME_EYE_GUI_PORT` = Dsh port | `GET /.well-known/bridge-info`; compare `guiPort` with the dev Dsh port | `guiPort` equals the dev Dsh port exactly | `bridge-info` JSON + `PORTS.json` |
| CE-3 | Bridge port never equals the Dsh port | Start a second bridge on the Dsh port | `EADDRINUSE`, bridge exits 1, logged and surfaced | Exit code + log lines |
| CE-4 | Panel iframe shows the Dsh GUI: `src` is the discovered bridge URL, never a hardcoded `:3081` | Open the extension panel in Chrome; screenshot | Dsh GUI visible in the iframe — session list / workspace, real content. Vision verdict names the visible elements | Screenshot + vision verdict + DOM dump |
| CE-5 | Health check verifies the upstream, not just the bridge | Stop the DEV Dsh only; observe the panel; restart it | With Dsh down: overlay/error shown, NOT "GUI: up" with a blank iframe. After restart: GUI returns | Screenshots before/during/after + vision verdicts |
| CE-6 | Wrong upstream fails visibly | Set `CHROME_EYE_GUI_PORT` to a dead port; check bridge health | Health FAILs visibly (error state); iframe does not claim success | Screenshot + health output |
| CE-7 | Composer hook works on the assigned port | Type in the Dsh composer via the extension hook | Hook fires; command relay / session reporting active on the assigned port | Bridge log lines showing the hook |
| CE-8 | Session reporting reports the correct session | Perform an action in the Dsh GUI | The session/action reported with the correct session id | Bridge log / Dsh-side record |
| CE-9 | `/cmd` screenshot/command relay works (no `ReferenceError`) | Invoke a `/cmd` relay | Relay executes; no `ReferenceError` in console | Console log |
| CE-10 | Options-page `dshUrl` is wired to the panel iframe, or removed with its README lines | Set `dshUrl` in Options; open the panel | If kept: panel uses it. If removed: no README text tells users to set it | Panel behavior + README grep |
| CE-11 | Env vars documented in the README | Read `README.md` | `CHROME_EYE_BRIDGE_PORT`, `CHROME_EYE_GUI_PORT`, and `CHROME_EYE_BRIDGE_URL` documented with defaults and rules | README excerpt |
| CE-12 | Installable by full SHA; installs twice cleanly | `test-plugin-add-twice.sh "github:crstalli/chrome-eye#<sha>"` | Both fresh-container installs exit 0; bundle in `list` + selected in `--dump-config` both runs; clean start both runs | §14.1 bundle for both runs |
| CE-13 | Regression differential run before any port claim | Blank-screen differential (§14.1) + test-spec §10 checklist on the dev Dsh | Authenticated root curl 200 + HTML with bundle `rev`; `/plugins/…&rev=…` 200 with non-trivial size; Network tab Status + Size screenshotted; first console error recorded | Differential outputs in bundle |
| CE-14 | `POST /cmd/result` returns 2xx on a successful result (no `ReferenceError`) | Invoke a `/cmd` command end-to-end and observe the result POST | Result POST returns 2xx; no `ReferenceError` in the bridge log or console | Bridge log + console log |
| CE-15 | Bridge supervisor does not restart-loop on a port collision | Start a second bridge on the Dsh port; watch the supervisor log for 30 s | One clean `EADDRINUSE` failure, logged and surfaced; no repeated restarts | Supervisor log excerpt with timestamps |
| CE-16 | Share flow works: staged page → `session.prompt` RPC, or disk fallback | Stage a page in the panel; invoke share | Shared via RPC, or `captures/<unix-seconds>.json` written and the fallback reported | Share result + fallback file if used |
| CE-17 | Session restore works: the session-seed injected into the proxied `GET /` HTML restores the previous session | Reload the panel / restart the dev Dsh; open the panel again | Same session id / workspace state visible after reload | Screenshots before/after + vision verdicts |
| CE-18 | No non-portable hardcoded paths | Grep the repo for `/mnt/f/` and other absolute host paths | No absolute host paths in code; `ws` is a declared dependency (or vendored); `findGuiTabId` uses the assigned port, not hardcoded `:3080` | Grep output + `package.json` |
| CE-19 | README accurately describes the current behaviour | Read `README.md` + `WINDOWS-TEST.md` | Bridge start is described as plugin autostart (not manual); the iframe path is described as going through the bridge; env vars documented; no stale test instructions | README excerpts |

## Autostart behavior

- The bridge is a second server (DETAILED_SPEC §13). It starts
  automatically when Dsh starts and its plugin activates, unless
  `DSH_CHROME_EYE_BRIDGE_AUTOSTART=0`. It stops when Dsh stops.
- Setting the var to `0` disables only the autostart, not the
  plugin — the bridge is still startable manually.
- A failed bridge start must be logged and surfaced in health/status
  — never silently skipped, never presented as working.
- The bridge's port is recorded in `PORTS.json` either way, and the
  `guiPort` it proxies must equal the Dsh port it sits next to.

## §4 — Conflicts and divergences (code vs intent)

All verified against the repo at HEAD `cc6959b` (2026-11-09,
diagnosis §1.3). Each is a defect to fix, not a design choice:

1. **Static `guiPort`.** `bridge/bridge.mjs:109`
   (`CHROME_EYE_GUI_PORT ?? 3080`),
   `plugins/chrome-eye-bridge/index.js:67-69,79-80` (defaults bridge
   3081 / gui 3080). Auto-discovery was tried and reverted (`9646fd3`:
   "fix: replace broken `!!js ctx.webStartup.port` with static
   defaults" — the expression failed with "cannot get property
   webStartup without inject"). No `webStartup` reference remains.
   Requirement CE-2 is the fix: guiPort must come from the profile's
   env/patch and equal the Dsh port.
2. **Bridge/Dsh port collision is structural.** Bridge defaults to
   3081 (`bridge/bridge.mjs:113`); a PWtest/dev Dsh on 3081 occupies
   it → `EADDRINUSE` → bridge exits 1 (`bridge/bridge.mjs:964-970`).
   A bridge in a dev profile still gets `guiPort: 3080` unless that
   profile's own `cordis.patch.yml` overrides it
   (`cordis.patch.yml:5-6` warns profiles "MUST override", but
   nothing enforces it and nothing in the test flow does it).
3. **Discovery does not retarget the iframe.** `GET
   /.well-known/bridge-info` (`bridge/bridge.mjs:889-893`) returns
   `{port, guiPort}`; `extension/panel.js:82-103` probes it but only
   updates the JS variable `BRIDGE_URL`. The iframe is
   `<iframe id="dsh-iframe" src="http://127.0.0.1:3081">`
   (`extension/panel.html:634`, hardcoded), and `reloadDshIframe`
   (`panel.js:310-319`) reuses that hardcoded `src`. The panel does
   try a fallback port list (`BRIDGE_PORTS = [3081, 3099, 3082,
   3083]`, `panel.js:79`), but `extension/sw.js:322-330` does a
   one-shot 3081-only discovery with no fallback and no retry — and
   neither retargets the iframe.
4. **The probe lies — twice.** `panel.js:322-326`: "Any HTTP response
   — even a 4xx/5xx from the proxied app — proves the bridge is
   answering." A live bridge proxying to a dead/wrong Dsh reports
   "GUI: up · bridge: up", hides the overlay, and leaves a blank
   iframe. The overlay (`panel.html:640-646`) only covers "bridge
   unreachable". And the bridge's own `GET /health` returns
   `{"ok":true}` without checking the upstream
   (`bridge/bridge.mjs:877-879`). The `forward()` error path returns
   HTTP 500 on a dead upstream — which the probe still counts as
   "GUI: up".
5. **Manifest/content-script hardcoding.**
   `extension/manifest.json:16-17,31` and
   `extension/content.js:157,163` allow only `127.0.0.1:3080` and
   `:3081`. A bridge on any other port gets no composer hook and no
   session reporting.
6. **`CMD_BASE` undefined — the whole command channel is dead from
   the panel side.** `panel.js:196,234` use `CMD_BASE`, never defined
   anywhere in the repo — the `/cmd` relay would throw
   `ReferenceError`. The 1 s `/cmd/pending` relay loop throws on
   every tick, so no agent command ever reaches the browser. Does
   not cause the blank iframe; the agent-command channel is broken
   as written.
7. **Dead Options `dshUrl`.** Nothing reads it outside `options.js`
   (repo-wide grep); `README.md:72-73` ("update the server URL on
   the options page") is misleading for the panel iframe.
8. **Systemd service claimed but absent.** `FINAL-REPORT.md:16` /
   `TASK-QUEUE.md:102-108` claim a `chrome-eye-bridge.service`; no
   unit file exists in the repo (verified by `find`). The bridge
   starts via plugin activation — that is the mechanism. Either
   provide the unit file or remove the claim.
9. **Env vars undocumented.** `CHROME_EYE_BRIDGE_PORT` /
   `CHROME_EYE_GUI_PORT` appear nowhere in `README.md` — only in
   code comments and `cordis.patch.yml`. The bridge plugin also sets
   `CHROME_EYE_BRIDGE_URL` (the full bridge URL), which the tools
   plugin prefers over the port vars — also undocumented. The README
   is stale in several places (iframe traffic, manual bridge start;
   `WINDOWS-TEST.md` stale too). The tools-plugin header omits
   `getPageContext` — minor doc drift, fix with the README pass.
10. **Repo tests stale.** `tests/run.mjs` expects the GUI iframe on
    `:3080` while the panel now points at `:3081`; no chrome-eye
    test was run against a live Dsh (read-only inspection). Do not
    cite them as passing evidence.
11. **Unverified (flagged, not guessed).** Whether the bridge's
    `forward()` error path returns a visible error page vs a hang
    when the upstream Dsh port is dead; whether the systemd bridge
    service exists/enabled on Chris's PC; the unresolved 2026-11-06
    bundle items on Chris's PC (`cordis.yml` + plugin list, the
    shared `~/.dsh/profiles/node_modules/` symlink farm,
    authenticated Network tab status/size).
12. **`POST /cmd/result` throws on every call.**
    `bridge/bridge.mjs:786` references an undefined `image`
    variable — every result POST throws `ReferenceError` → HTTP 500.
    Results are still stored, so polling resolves; the failure is
    on the response only. Fix the variable or remove the reference
    (CE-14).
13. **Bridge supervisor restart-loops on collision.**
    `plugins/chrome-eye-bridge/index.js:95-121` (Cordis Service)
    restarts the bridge 2 s after every exit/crash, indefinitely.
    On `EADDRINUSE` that is an infinite crash/restart loop. The
    supervisor must back off, surface the failure, and stop (CE-15).
    There are three bridge start paths in the repo — manual
    (`node bridge.mjs`), the Dsh plugin supervisor, and a claimed
    systemd unit with no unit file — and only the supervisor path is
    the autostart mechanism.
14. **Non-portable hardcoded paths.** `bridge/bridge.mjs:100`
    imports `ws` from an absolute `/mnt/f/npm-global/...` path — it
    fails on any machine without that layout. `findGuiTabId`
    hardcodes `http://127.0.0.1:3080/*`. Both must go (CE-18).
15. **Share flow and session restore are untested features, not
    just plumbing.** The share flow (`/share` → `session.prompt`
    RPC, disk fallback `captures/<unix-seconds>.json`) and the
    session-seed injection into proxied `GET /` HTML exist in code
    and have no demo anywhere. They are requirements CE-16/CE-17,
    demonstrated in prompt steps D9/D10.
16. **Auth cookie minted from a credentials file.** The bridge mints
    its auth cookie from `~/.dsh/.credentials.yaml`. Document the
    mechanism and the file it reads; do not log or copy the file's
    contents anywhere.
17. **`CHROME_EYE_BRIDGE_PORT=""` edge.** An empty string becomes
    `Number("") = 0` (random port) via `??` vs `||` in the plugin.
    Treat empty as unset (see env table).
18. **Engines range matches Chris's Dsh.** `package.json` declares
    `engines.dsh >=0.1.2 <0.2.0` — compatible with the 0.1.2-rc.1
    core on Chris's PC (unlike the pool plugin's `>=0.2.0`). Verify
    at install time anyway; a refusal or warning is a finding, not
    a thing to bypass.
19. **One honest test exists.** `bridge/test.sh` starts its own
    bridge on `:3081` and exits 0 only if all checks pass (health,
    Origin-stripping, `/share` fallback + capture file, CORS
    preflights/ACAO headers, WS round-trip via `ws-smoke.mjs`). It
    is a real test — but it binds `:3081` itself, so it collides
    with a PWtest Dsh on 3081 and is not a substitute for the
    dev-profile demo. `tests/run.mjs` remains stale (expects the GUI
    iframe on `:3080`).
20. **Minor robustness notes (no requirement change).**
    `RESTART_DELAY_MS` is declared after the class that uses it
    (`plugins/chrome-eye-bridge/index.js:196`) — works at runtime
    (only referenced after module evaluation) but fragile to
    reorder. `/cmd/pending` sorts lexicographically by id
    (`bridge.mjs:729-740`), so "oldest first" ordering is only as
    good as agent-supplied ids. `postCmdResult` swallows failures
    (`sw.js:341`) — results are silently lost if the bridge is on
    another port. The bridge never exits on a request failure
    (log-and-survive `unhandledRejection`/`uncaughtException`
    handlers). CORS is `ACAO: *` on all JSON responses — by design,
    tested by `bridge/test.sh` step 3c, not an accident.
