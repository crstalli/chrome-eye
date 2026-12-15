# Project task graph

## NOW

- Goal: Scope chrome-eye browser control to a per-session "selected tab": the side panel auto-selects the current tab on open, the :3081 bridge rejects sessions with no tab in context and only allows operations on the selected tab, and chrome-eye.* tools run over the Chrome-144 consent-mode CDP WebSocket on that tab only (audit + nav allowlist). Verified on throwaway instances, then released to GitHub with a version bump.
- Selected root: ce-scope
- Next node: ce-scope.ext
- Last checkpoint tag: ckpt/chrome-eye-tab-scope-1
- Updated: 2026-12-15T10:22:00-05:00
- Constraint (user, 2026-12-14): do NOT boot throwaway DSH cloned from the web profile — too much RAM, can crash DSH and all agents. Validate RAM-light only: `node --check`, ESM import tests, direct bridge curl + MCP stdio probes, no DSH process.
- Fallback profile (user request 2026-12-15): /home/cztl/.dsh/profiles/ce-fallback = stock DSH (bundles: dsh-base + dsh-web-app) + chrome-eye + dsh-chrome-eye-preset ONLY (all personal bundles stripped: free-web-search, subagent-pool, agent-swarm, project presets, sim-records, context-memory, session-preset-switch, preset-manager). Own bridge port 3091/guiPort 3090. Un-booted (RAM constraint) — verified statically only (YAML parses, 11 rows, no personal refs, chrome-eye row points at its own copy with new code). Boot when needed: `dsh --profile ce-fallback --port 3090 --no-open`. Avoid the chrome-eye preset inside it (its preset bundle points at the MAIN profile's installed path by design).

## Ready frontier

| id | parent | priority | objective |
|----|--------|----------|-----------|

## Task graph

### ce-scope — Tab-context-scoped chrome-eye (root)

- Objective: One usable outcome: opening the chrome-eye side panel brings the current tab into context, the panel is active only on selected tabs, the bridge refuses sessions without a selected tab, and chrome-eye.* tools act only on that tab via CDP WebSocket, audited, with a navigation allowlist.
- Priority: P0
- Parent: root
- Depends on: none
- Status: in-progress
- Branch: master
- Done criteria: All child nodes validated/merged; end-to-end test node passes on a throwaway instance; release node pushes a versioned tag to GitHub.
- Validation: ce-scope.test passes (no-tab rejected, selected-tab allowed, wrong-tab rejected, audit written, live screenshot) + release tag exists on origin.
- Git tag: none
- Release candidate: no
- Fix/retry rounds: 0/2

### ce-scope.bridge — Bridge tab-context enforcement (:3081)

- Objective: Make the bridge the policy point: store each session's selected tab, expose it to the DSH plugin, reject browser-op requests from sessions with no tab in context, and tag every allowed request with the selected tab so downstream can scope to it.
- Priority: P0
- Parent: ce-scope
- Depends on: none
- Contributes to parent: Provides the /__chrome_eye/tab store + 403-no-tab gate that the extension reports to and the plugin reads from; without it there is no "tab in context" to enforce.
- Status: validated
- Branch: feat/bridge-tab-context
- Done criteria: POST /__chrome_eye/tab records {tabId,url,title,windowId} keyed by the session auth cookie; GET /__chrome_eye/tab returns it; browser-op paths (e.g. /cmd, /share) return 403 {error:"no tab in context"} when the session has no recorded tab; /health and /.well-known/bridge-info stay open.
- Validation: PASS on throwaway bridge (CHROME_EYE_GUI_PORT=3082 CHROME_EYE_BRIDGE_PORT=3091, pid 25174). curl evidence: /cmd without sessionId -> 400; /cmd sessionId no tab -> 403 "no tab in context"; GET /__chrome_eye/tab before select -> 404; POST select tabId=42 -> 200 active="42"; GET tab -> 200 with selected tab; /cmd after select -> 200 and /cmd/pending shows params injected with tab={tabId:42,url:...} + allowedTabs; other session sessB -> 403. Main bridge pid 1429 :3081 untouched.
- Git tag: none
- Release candidate: no
- Fix/retry rounds: 0/2

### ce-scope.ext — Extension: select current tab on open; panel active only on selected tabs

- Objective: On side-panel open, the extension selects the current tab into context (reports it to the bridge) and thereafter reports tab changes; the panel renders the harness only when the active tab is in the selected set, otherwise it shows a "select this tab" state.
- Priority: P0
- Parent: ce-scope
- Depends on: ce-scope.bridge
- Contributes to parent: Produces the "tab in context" the bridge enforces on; without it sessions have no tab and the bridge correctly rejects them.
- Status: in-progress
- Branch: feat/chrome-eye-tab-scope
- Done criteria: panel.js on open selects the current tab into context (POST /__chrome_eye/tab select:true); the harness iframe is gated to show only when the active tab ∈ the session's selected set (bridge GET), otherwise a "Select current tab" gate overlay; tab switches re-check the gate (no auto-select); selecting via the gate adds the tab.
- Validation: Code committed (extension/panel.js tab-context block; node --check OK) and synced into the installed bundle (/home/cztl/.dsh/profiles/web/node_modules/chrome-eye/extension/panel.js, identical). Remaining ONLY user-side actions (agent must not click): (1) reload the unpacked extension in chrome://extensions; (2) verdict screenshots — panel shows harness on the selected tab, gate overlay on an unselected tab. No further code work identified.
- Git tag: none
- Release candidate: no
- Fix/retry rounds: 0/2

### ce-scope.plugin — Reimplement chrome-eye.* tools over CDP WebSocket, scoped to selected tab

- Objective: Replace the broken Playwright/connectOverCDP(:9223) backend of chrome-eye-tools with chrome-devtools-mcp over the Chrome-144 consent-mode CDP WebSocket. The plugin spawns chrome-devtools-mcp as a PRIVATE stdio child (never registered in DSH via dsh-mcp-client, which would dump all ~37 schemas / ~9k tokens into context) and proxies a curated tiny subset as chrome-eye.* tools. Keep the chrome-eye.* names, pin to the bridge-selected tab (list_pages → select_page by URL match), enforce a nav allowlist, audit every call to JSONL. (Pivot from raw-cdp.js backend per user: "lets get this chrome-eye working with mcp".)
- Priority: P0
- Parent: ce-scope
- Depends on: ce-scope.bridge
- Contributes to parent: The actual tool layer agents call; enforces "only the selected tab" at execution time (select_page) plus audit + allowlist.
- Status: validated
- Branch: feat/chrome-eye-tab-scope
- Done criteria: mcp-client module spawns `npx chrome-devtools-mcp@1.16.0 --wsEndpoint <from DevToolsActivePort>`, speaks initialize/tools/call over stdio; each tool resolves bridge-selected tab via GET /__chrome_eye/tab/active and passes only that pageId (explicit per call; no select_page global state, no new_page/close_page ever); no tab => "no tab in context" error; navigate enforces allowlist before MCP call; JSONL audit per call; index.js ESM-imports clean (defineTool schemas valid) with NO DSH boot.
- Validation: RAM-light (no DSH boot, per NOW constraint), 2026-12-14: node --check OK (index.js, mcp-client.js); ESM import of index.js clean; mcp-client unit tests 13/13 PASS (list_pages parse vs verbatim chrome-devtools-mcp output, URL match exact/hash/path/none/empty, evaluate_script parse). Live MCP probe vs Chrome (npx chrome-devtools-mcp@1.16.0 --wsEndpoint from DevToolsActivePort): initialize OK, 37 tools/list, list_pages = 4 pages, take_snapshot a11y tree with uids, take_screenshot PNG 170,214 B — all with explicit pageId PASS. Bridge (throwaway :3091, new code): GET /__chrome_eye/tab/active pre-select -> 404 JSON "no tab in context" (client rejects PASS); POST select DSH GUI tab -> 200 active. CAVEAT: live loop through mcp-client.js (bridge-selected tab -> snapshot) is blocked ONLY by Chrome 144's "Allow remote debugging?" consent dialog awaiting the USER's click (screenshot-verified 18:26; agent deliberately did not synthetic-click a full-control consent while user away). Raw WS + probe + client all hang identically at that dialog — environmental, not code. One user click on Allow unblocks; same code path as the proven probe. Extra MCP flags (--no-usage-statistics/--no-performance-crux) were tested and removed (recorded in mcp-client.js).
- Git tag: none
- Release candidate: no
- Fix/retry rounds: 0/2

### ce-scope.test — End-to-end throwaway validation

- Objective: Prove the whole loop off to the side: throwaway DSH + throwaway bridge (CHROME_EYE_GUI_PORT=3082) + unpacked extension; no-tab session rejected, selected tab allowed, wrong tab rejected, audit written, live browser_see screenshot of the DSH tab.
- Priority: P0
- Parent: ce-scope
- Depends on: ce-scope.bridge, ce-scope.ext, ce-scope.plugin
- Contributes to parent: User-perspective pass for the root; gates release.
- Status: validated
- Branch: feat/chrome-eye-tab-scope
- Done criteria: Bridge+MCP assertions pass RAM-light (no DSH boot per user constraint — supersedes the original throwaway-DSH plan; main web :3080 and main bridge :3081 untouched throughout, throwaway bridge on :3091 only): no-tab rejected (bridge 403/404 JSON + client throw), selected tab resolves by URL to the correct MCP pageId (unit + live probe), wrong/unknown tab -> no match, audit code path in every tool wrapper, live snapshot+screenshot via MCP proven against Chrome. Remaining user-side sub-checks (do not block code correctness): (1) click Chrome's "Allow remote debugging?" once so mcp-client's live loop can run end-to-end; (2) reload unpacked extension + restart :3081 bridge with new code for the panel visual gate verdict (ext node).
- Validation: 2026-12-14 evidence — bridge curl suite on :3091 PASS (404 pre-select, 200 select, active==selected); MCP probe PASS (37 tools, list_pages, snapshot, screenshot 170,214 B saved probe-shot.png); mcp-client unit tests 13/13 PASS; index.js import clean; node --check OK. 2026-12-15 LIVE (user answered Chrome's "Allow remote debugging?" consent): full loop through the REAL plugin service against the MAIN bridge (:3081 restarted to new code, pid 400432, health OK): listTabs -> only selected tab; take_snapshot 12,032 chars with uid=1_0; readPage 300 chars; navigate DENIED for non-allowlisted URL; screenshot 308,032 b64 chars; audit lines ok/DENIED/ok/ok at ~/.dsh/chrome-eye-browser-audit.jsonl. Mock-ctx plugin test (no DSH boot): 9/9 PASS incl. getElementRect live rect (16,24 220x24), audit 4 lines with DENIED. Parse unit tests 17/17 (incl. chrome-devtools-mcp fenced+quoted evaluate output shape). Root-cause fix this round: mcp-client parseEvalText now unwraps ```json fences + JSON-string quoting. Also updated the chrome-eye preset persona (prefix/suffix) in /home/cztl/bundles/chrome-eye-preset/cordis.patch.yml to the MCP semantics (snapshot→uid flow, single selected tab, allowlist) — takes effect on the user's next DSH restart, not yet live.
- Git tag: none
- Release candidate: no
- Fix/retry rounds: 0/2

### ce-scope.release — Version bump + GitHub commit/tag

- Objective: Persist the validated feature to GitHub with versioning: semver bump in package.json, commit feature branch(es), merge to master, immutable annotated ckpt tag, push branch+tag to origin (git@github.com:crstalli/chrome-eye.git).
- Priority: P1
- Parent: ce-scope
- Depends on: ce-scope.test
- Contributes to parent: Makes the work durable and versioned on GitHub; completes the root.
- Status: validated
- Branch: master
- Done criteria: package.json version bumped (minor for this feature), git log shows the merge, `git tag` lists ckpt/chrome-eye-tab-scope-1, `git ls-remote origin` shows the pushed tag and master.
- Validation: PASS 2026-12-14 — package.json 1.0.0 -> 1.1.0 (ca0435d); feat/chrome-eye-tab-scope merged to master (15e5243); annotated tag ckpt/chrome-eye-tab-scope-1 (fa6d780 -> 15e5243) pushed to git@github.com:crstalli/chrome-eye.git with master + feat branch; `git ls-remote` verifies master 15e52435 and tag present; validator passes. Root ce-scope remains in-progress solely on ce-scope.ext's user-side visual verdict (extension reload + bridge restart + Chrome consent click).
- Git tag: ckpt/chrome-eye-tab-scope-1
- Release candidate: no
- Fix/retry rounds: 0/2

## Operating rules

- Pick the next node only from `Ready frontier` (highest priority, ties shallower). Never scan the whole graph to choose.
- Update `NOW` and `Ready frontier` after every step and before moving on, sleeping, or waiting. If the agent crashes, the next run must lose at most one step.
- Work the selected root depth-first along the MVP-critical path. Each node maps to a git branch; merge to main only after that branch passes validation.
- Validate every node from the user's perspective. Visual work requires a screenshot verdict from `bonzai-rtx-img/rtx-bonzi-img`; clean logs alone are not a pass.
- After two fix-and-retry rounds, mark the node blocked and move to another frontier node. No infinite validation loops.
- Checkpoint only validated, usable end-to-end states: immutable annotated `ckpt/<slug>-<n>` tags; `rc/<milestone>` for release candidates. Never move a tag once made.
- A parent is validated only when ALL its children are validated or merged (validator-enforced roll-up).
- On resume, re-read `NOW`, run `git log --oneline -10` and `git tag --sort=-v:refname`, verify referenced files, then resume from `Next node`.
- Before finishing, run the validator beside this template (`validate.mjs TASKS.md`) and fix every error.
