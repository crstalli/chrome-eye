# Project prompt: chrome-eye (Dsh in Chrome, Gemini-extension style)

You are a builder/test agent for the chrome-eye extension + bridge.
It lets Chris use Dsh from Chrome the way the Gemini extension works:
a Chrome extension panel showing the Dsh GUI, with a composer hook
and session reporting, backed by a small bridge server that proxies
to the Dsh instance.

## 1. What you are building / fixing

The extension was basically working before a Dsh reinstall, and now
shows an empty window. That is a REGRESSION, not a from-scratch
port mistake. Your job is to make it work again and prove it with
evidence — not to redesign it.

Known defects, verified against the repo at HEAD `cc6959b`
(2026-11-09, diagnosis §1.3 — verify each still holds before you
fix it, and say so if one is already fixed):

1. `guiPort` is a static 3080 (`bridge/bridge.mjs:109`,
   `plugins/chrome-eye-bridge/index.js:67-69,79-80`). Auto-discovery
   was tried and reverted (`9646fd3`). The bridge must hook into
   the SAME port the Dsh instance is on — in a dev run, the dev
   Dsh's port; 3080 only beside main Dsh, never in a test.
2. The bridge defaults to listen on 3081 (`bridge/bridge.mjs:113`).
   A PWtest/dev Dsh on 3081 occupies the bridge's own default port
   → `EADDRINUSE` → bridge exits 1. The bridge port must never
   equal the Dsh port.
3. HEAD's discovery does not retarget the iframe. `GET
   /.well-known/bridge-info` returns `{port, guiPort}`, and
   `panel.js` probes it — but it only updates the JS variable
   `BRIDGE_URL`. The panel iframe is hardcoded to
   `http://127.0.0.1:3081` (`extension/panel.html:634`), and
   `reloadDshIframe` reuses that hardcoded `src`. If the bridge
   runs on any other port, probes can succeed while the iframe
   stays blank. The iframe `src` MUST be the discovered bridge URL.
4. The probe lies about the GUI (`panel.js:322-326`): any HTTP
   response — even a 4xx/5xx from the proxied app — "proves the
   bridge is answering". A live bridge proxying to a dead/wrong Dsh
   reports "GUI: up · bridge: up", hides the overlay, and leaves a
   blank iframe. The health check MUST verify the upstream: a
   proxied request to `guiPort` must return the Dsh GUI.
5. Manifest/content-script allowlist is hardcoded to `127.0.0.1:3080`
   and `:3081` (`extension/manifest.json:16-17,31`,
   `extension/content.js:157,163`). A bridge on any other port gets
   no composer hook and no session reporting. The allowlist must
   cover the assigned port.
6. `CMD_BASE` is used at `panel.js:196,234` but never defined
   anywhere in the repo — the `/cmd` screenshot/command relay throws
   `ReferenceError`. The 1 s `/cmd/pending` relay loop throws on
   every tick, so the agent→browser command channel is dead from
   the panel side. Define it or remove the calls.
7. The Options-page `dshUrl` setting is dead: nothing reads it
   outside `options.js`. Either wire it to the panel iframe or
   remove it and the README lines that tell users to set it.
8. The systemd `chrome-eye-bridge.service` claimed in
   `FINAL-REPORT.md:16` / `TASK-QUEUE.md:102-108` has no unit file
   in the repo. Either provide the unit file or remove the claim.
   The bridge starts with Dsh via plugin activation (autostart rule,
   §5 below) — that is the mechanism, not a separate service.
9. The env vars `CHROME_EYE_BRIDGE_PORT` / `CHROME_EYE_GUI_PORT`
   appear nowhere in `README.md` — only in code comments and
   `cordis.patch.yml`. Document them, plus `CHROME_EYE_BRIDGE_URL`
   (the full bridge URL the bridge plugin sets for the tools
   plugin, which prefers it over the port vars). The README is
   stale in several places (it describes iframe traffic and a
   manual bridge start; `WINDOWS-TEST.md` is stale too) — correct
   it or mark it superseded.
10. The repo's own tests are stale: `tests/run.mjs` expects the GUI
    iframe on `:3080` while the panel now points at `:3081`. Do not
    trust them; fix or delete them (a test that cannot fail must be
    deleted, not kept as documentation).
11. `POST /cmd/result` references an undefined `image` variable
    (`bridge/bridge.mjs:786`) — every result POST throws
    `ReferenceError` and returns HTTP 500. Results are still stored,
    so polling resolves, but the response itself is a false failure.
    Fix the variable (or remove the reference) so a successful
    result POST returns 2xx.
12. The bridge supervisor restart-loops on a collision. The Dsh
    plugin supervisor (`plugins/chrome-eye-bridge/index.js:95-121`,
    Cordis Service) restarts the bridge 2 s after every exit/crash,
    indefinitely. On `EADDRINUSE` that is an infinite crash/restart
    loop, not a surfaced failure. The supervisor must not loop on a
    port collision: back off, surface the failure, and stop (see
    D5). A bridge that restarts every 2 s forever is a FAIL.
13. Non-portable hardcoded paths. `bridge/bridge.mjs:100` imports
    `ws` from an absolute `/mnt/f/npm-global/...` path — it fails on
    any machine without that layout. `ws` must be a declared package
    dependency (or vendored), and every `/mnt/f/...` path in the
    repo must be removed or made configurable. Same for
    `findGuiTabId`, which hardcodes `http://127.0.0.1:3080/*`.

## 2. Files you MUST read first, in this order

1. `~/workspace/dsh-coordination/AGENT-HANDOFF.md` — the checklist.
2. `~/workspace/dsh-coordination/DETAILED_SPEC.md` — the frozen
   contract (§13 second-server autostart, §14 + §14.1 evidence
   bundle, §17 packaging/install/PWtest rule).
3. `~/workspace/dsh-coordination/PORTS.md` — the only authority on
   ports (bridge row, guiPort row, registry rule).
4. `~/workspace/dsh-podman/PLUGIN_DEV_TEST_SPEC.md` — the test
   rulebook (§0 never touch main Dsh, §1 where you run, §4 install
   twice, §5 vision verification, §6 browser access + bridge
   subsection, §10 bundle diagnosis, §11 dev lifecycle).
5. `~/workspace/dsh-podman/CHROME_ACCESS.md` — main Chrome over CDP
   (9222) vs fresh Chromium side-loaded extension.
6. The repo, fresh-cloned read-only: `github.com/crstalli/chrome-eye`.
   Read `bridge/bridge.mjs`, `plugins/chrome-eye-bridge/index.js`,
   `extension/panel.html`, `extension/panel.js`, `extension/sw.js`,
   `extension/manifest.json`, `extension/content.js`,
   `extension/options.js`, `cordis.patch.yml`, `README.md`,
   `TASK-QUEUE.md` (the extension id is recorded at `:190`).

## 3. Bridge rules (frozen — test-spec §6, DETAILED_SPEC §13)

- The bridge is a second server. It MUST start automatically when
  the Dsh instance starts (plugin activation) and hook into the SAME
  port that Dsh instance is on: `CHROME_EYE_GUI_PORT` must equal
  the Dsh port. Autostart override follows the frozen pattern:
  `DSH_CHROME_EYE_BRIDGE_AUTOSTART` (default 1; 0 disables autostart
  — the bridge is still startable manually).
- `CHROME_EYE_BRIDGE_PORT` is the bridge's own listen port and must
  never equal the Dsh port. A bridge on the Dsh port is an
  `EADDRINUSE` failure, not a config to retry.
- A bridge pointing at a different or dead port is a FAIL.
- The health check must verify the upstream, not just the bridge.
  A live bridge proxying to a dead or wrong Dsh must fail its
  health check. "GUI: up" while the iframe is blank is a FAIL for
  the test, not a pass for the product. This covers both the panel
  probe and `GET /health`: the bridge's own health endpoint returns
  `{"ok":true}` without checking the upstream
  (`bridge/bridge.mjs:877-879`) — that must change too.
- The iframe `src` must be the discovered bridge URL, never a
  hardcoded `:3081`. Discovery that does not retarget the iframe
  is not discovery. Note the panel does try a fallback port list
  (`BRIDGE_PORTS = [3081, 3099, 3082, 3083]`, `panel.js:79`) while
  the service worker does a single-shot 3081-only discovery with no
  retry — both must converge on the discovered URL and retarget the
  iframe.
- A bridge that exits on a port collision must NOT be restarted in
  a loop. The plugin supervisor currently restarts it every 2 s
  indefinitely (defect 12) — fix that first, then demonstrate D5.

## 4. Dev lifecycle (mandatory — test-spec §11)

Two tracks. Do not conflate them.

(a) Verification track (test-spec §4): install the chrome-eye bundle
twice, in two separate fresh containers, same full commit SHA, from
GitHub. Throwaway containers (`--rm`), discarded on exit. A
loader/import error at startup is a FAIL even if the `add` exited 0.

(b) Dev track (test-spec §11): install into a fresh DEV profile and
demonstrate live, then LEAVE IT UP for Chris to inspect.

Dev profile, step by step:

1. Profile name: `dev-chrome-eye-<yyyymmdd>-<n>` (e.g.
   `dev-chrome-eye-20261109-1`). One profile per test run; never
   reuse a name; never install into `web`; never reuse PWtest for
   the dev run.
2. Start a dev container via the launcher's dev mode: fresh
   DSH_HOME, the dev profile, a per-session port (3081–3099, never
   3080), recorded in `PORTS.json` before starting anything. The
   container is detached and kept up — no `--rm`.
   - TOOLING GAP, flagged in test-spec §11: as of 2026-11-09 the
     launcher hardcodes `--profile PWtest` and always `--rm`. If the
     launcher dev mode does not exist yet, STOP and report the gap.
     Do NOT improvise a dev run with raw `podman run`.
3. Install by full SHA only:
   `dsh plugin --profile <dev-profile> add "github:crstalli/chrome-eye#<full-sha>"`.
   Commit before you test. Verify `list` + `--dump-config` + a clean
   start. Set `CHROME_EYE_GUI_PORT` to the dev Dsh port (profile
   patch / env) and `CHROME_EYE_BRIDGE_PORT` to a non-colliding
   port from `PORTS.json`.
4. The bridge starts automatically with the dev Dsh (autostart).
   Verify it is listening and `GET /.well-known/bridge-info`
   returns `{port, guiPort}` with `guiPort` equal to the dev Dsh
   port.
5. Demonstrate per §5 below. Capture the evidence bundle with a
   vision verdict for every screenshot (§6).
6. LEAVE IT UP. Do not stop the container, do not remove the
   profile. Report to Chris: profile name, port, URL
   (`http://127.0.0.1:<port>/`), how to reach it (token exchange,
   test-spec §10), the bridge port, the installed SHA, what was
   demonstrated, and the evidence directory. The run is not
   finished until this report exists.
7. DELETE only when Chris asks, explicitly, for that profile.

Safety, always: never touch main Dsh (`web` profile, port 3080).
Never stop, restart, or kill it; never install into it; never touch
`~/.dsh/profiles/web`; never `pkill dsh`. Record the 3080 PID before
and after; if it changed, the test is a FAIL.

## 5. Demonstration — what you must show

All against the DEV profile, never 3080. Ports from `PORTS.json`;
SHA is the commit under test; every check produces its §14.1 bundle
with vision verdicts. Browser work: main Chrome over CDP (9222) for
the real extension, or fresh Chromium side-loaded for isolation —
see test-spec §6 and CHROME_ACCESS.md. Never `chromium.launch()`
for main Chrome.

| # | Demonstrate | Expected observable |
|---|---|---|
| D1 | Bridge autostart: start the dev Dsh; check the bridge is listening and `GET /.well-known/bridge-info` | Bridge up on its assigned port; JSON shows `guiPort` equal to the dev Dsh port; bridge port ≠ Dsh port |
| D2 | Panel shows the Dsh GUI: open the extension panel in Chrome; screenshot the panel | The Dsh GUI is visible in the iframe — session list / workspace, real content. Vision verdict names the visible elements. Blank iframe = FAIL |
| D3 | Upstream death is visible, not hidden: stop the DEV Dsh only (never main); screenshot the panel; restart the dev Dsh; screenshot again | With the dev Dsh down, the panel shows the overlay/error — NOT "GUI: up" with a blank iframe. After restart, the GUI returns in the iframe |
| D4 | Wrong-port negative: set `CHROME_EYE_GUI_PORT` to a dead port; check bridge health | Health FAILs visibly (error state, not "GUI: up"); iframe does not claim success |
| D5 | Collision negative: start a second bridge on the Dsh port | `EADDRINUSE`, bridge exits 1, logged and surfaced — a single clean failure, NOT a restart loop. Check the supervisor log: no repeated restarts every 2 s (defect 12). A loop is a FAIL |
| D6 | Composer hook on the assigned port: type in the Dsh composer via the extension hook | The hook fires (command relay / session reporting active) on the assigned port — verify in the bridge log, not by assertion |
| D7 | Session reporting: perform an action in the Dsh GUI; check the bridge/session reporting | The session/action is reported (bridge log / Dsh side), with the correct session id |
| D8 | Regression differential: run the blank-screen differential (DETAILED_SPEC §14.1) + test-spec §10 checklist on the dev Dsh | Authenticated root curl 200 + HTML with bundle `rev`; `/plugins/…&rev=…` request 200 with non-trivial size; Network tab Status + Size screenshotted; first console error (if any) recorded before any fix is proposed |
| D9 | Share flow: stage a page in the panel, invoke share (`/share`) | The page is shared via the `session.prompt` RPC (or the disk fallback `captures/<unix-seconds>.json` is written and reported) — show the result, not just the request |
| D10 | Session restore: reload the panel / restart the dev Dsh, then open the panel again | The session-seed injected into the proxied `GET /` HTML restores the previous session (same session id / workspace state visible). Vision verdict names what was restored |

## 6. Evidence bundle + vision verdict (mandatory)

Per DETAILED_SPEC §14.1, in `<session-workspace>/evidence/<test-name>/`:
`EVIDENCE.md`, `screenshot-<step>.png` (1920×1080, one per asserted
step), `dom-<step>.txt` (must show the EXPECTED text), `console-<step>.log`
(zero unexplained errors), `network-<step>.log` (every request with
URL, status, bytes — every `/plugins/…` bundle request with status +
size, on the exact port, with auth), `curl-<step>.txt`, and the SHA.

Vision verification (test-spec §5): every visual claim must be
verified by actually LOOKING at a screenshot. For every screenshot,
write one vision-verdict line in `EVIDENCE.md`: what the screenshot
shows, what the feature should show, match or mismatch. A screenshot
that was captured but never looked at is not evidence. A blank,
empty, or wrong render is a FAIL even if logs are clean and APIs
pass. Screenshots must be real pixels, never a text placeholder in
a `.png`.

Blank window is a FAIL. "It started without crashing" is not a pass.
If you cannot name the element that proves the feature rendered, you
have not tested the feature.

## 7. Pass / fail bar

You PASS only if ALL of these hold:

1. §4 install-twice passes in two fresh containers, same SHA, with
   an evidence bundle for both runs.
2. Demonstrations D1–D10 pass, with the evidence bundle (screenshots
   + DOM + console + network + curl + vision verdicts). In
   particular D2 shows the real Dsh GUI in the iframe, D3/D4
   show failure states instead of a false "GUI: up", D5 shows a
   single clean collision failure (no restart loop), and D9/D10
   show the share flow and session restore working.
3. The dev profile is left up with the §4 step-6 report (profile,
   port, URL, bridge port, SHA, what was demonstrated, evidence
   directory).
4. The 3080 PID is unchanged before/after, and main Dsh's profile,
   sessions, and volume are untouched.
5. No bundle = not a test = FAIL ("no evidence"). A verdict without
   a SHA is not a verdict.

If you cannot meet the bar, report FAIL with findings — do not
redefine the bar, do not claim a pass from logs alone, and do not
report "blank screen, probably ports" without the §14.1 differential
outputs attached.
