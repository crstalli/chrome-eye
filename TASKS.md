# Project task graph

## NOW

- Goal: Scope chrome-eye browser control to a per-session "selected tab": the side panel auto-selects the current tab on open, the :3081 bridge rejects sessions with no tab in context and only allows operations on the selected tab, and chrome-eye.* tools run over the Chrome-144 consent-mode CDP WebSocket on that tab only (audit + nav allowlist). Verified on throwaway instances, then released to GitHub with a version bump.
- Selected root: ce-scope
- Next node: ce-scope.plugin
- Last checkpoint tag: none
- Updated: 2026-12-14T01:41:57-05:00

## Ready frontier

| id | parent | priority | objective |
|----|--------|----------|-----------|
| ce-scope.plugin | ce-scope | P0 | Reimplement chrome-eye.* tools over CDP WebSocket, scoped to selected tab |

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
- Validation: Code committed (extension/panel.js tab-context block; node --check OK). User-perspective visual verdict (panel shows harness on selected tab, gate on unselected tab) deferred to ce-scope.test with a bonzai-rtx-img screenshot, since it needs the unpacked extension in Windows Chrome.
- Git tag: none
- Release candidate: no
- Fix/retry rounds: 0/2

### ce-scope.plugin — Reimplement chrome-eye.* tools over CDP WebSocket, scoped to selected tab

- Objective: Replace the broken Playwright/connectOverCDP(:9223) backend of chrome-eye-tools with the proven raw CDP-WebSocket engine, keep the chrome-eye.* tool names, pin each session to its selected tab (read from the bridge), enforce a nav allowlist, and audit every call to JSONL.
- Priority: P0
- Parent: ce-scope
- Depends on: ce-scope.bridge
- Contributes to parent: The actual tool layer agents call; enforces "only the selected tab" at execution time (session-scoped targetId) plus audit + allowlist.
- Status: pending
- Branch: feat/chrome-eye-tab-scope
- Done criteria: chrome-eye-tools src imports the cdp engine (ws url from DevToolsActivePort); each tool resolves the session's selected tab from the bridge and attaches only that targetId; no tab => tool throws "no tab in context"; navigate enforces allowlist; every call appends a JSONL audit line; plugin registers in a throwaway DSH instance with zero import errors.
- Validation: Fresh-profile throwaway DSH (env -u DSH_PROFILE/DSH_PROFILE_DIR, --port 309x) with overlay mounting the new plugin; assert [chrome-eye] tools register; drive browser_see on the pinned tab against live Windows Chrome and confirm screenshot+text; confirm audit file grows and wrong-tab/no-tab are rejected.
- Git tag: none
- Release candidate: no
- Fix/retry rounds: 0/2

### ce-scope.test — End-to-end throwaway validation

- Objective: Prove the whole loop off to the side: throwaway DSH + throwaway bridge (CHROME_EYE_GUI_PORT=3082) + unpacked extension; no-tab session rejected, selected tab allowed, wrong tab rejected, audit written, live browser_see screenshot of the DSH tab.
- Priority: P0
- Parent: ce-scope
- Depends on: ce-scope.bridge, ce-scope.ext, ce-scope.plugin
- Contributes to parent: User-perspective pass for the root; gates release.
- Status: pending
- Branch: feat/e2e-test
- Done criteria: All four assertions pass on the throwaway stack and are captured (logs + screenshots); main web (:3080, pid 1403) and main bridge (:3081, pid 1429) untouched throughout.
- Validation: Run the throwaway stack per dsh-plugin-creator/preset-authoring (fresh profile, free port, token→cookie); record pass/fail evidence in this node's Validation line.
- Git tag: none
- Release candidate: no
- Fix/retry rounds: 0/2

### ce-scope.release — Version bump + GitHub commit/tag

- Objective: Persist the validated feature to GitHub with versioning: semver bump in package.json, commit feature branch(es), merge to master, immutable annotated ckpt tag, push branch+tag to origin (git@github.com:crstalli/chrome-eye.git).
- Priority: P1
- Parent: ce-scope
- Depends on: ce-scope.test
- Contributes to parent: Makes the work durable and versioned on GitHub; completes the root.
- Status: pending
- Branch: master
- Done criteria: package.json version bumped (minor for this feature), git log shows the merge, `git tag` lists ckpt/chrome-eye-tab-scope-1, `git ls-remote origin` shows the pushed tag and master.
- Validation: `git tag --sort=-v:refname`, `git ls-remote --tags origin`, `git log --oneline -5` all reflect the release; validator on TASKS.md passes.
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
