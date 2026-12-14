// Enable side panel on action click
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(e => console.error('sidePanel setup failed:', e));
"use strict";

// Chrome Eye service worker.
//
// Responsibilities:
//  1. Bridge ↔ content-script relay (chrome-eye:* messages).
//  2. Drive actions (type / click / navigate / getPageText / screenshot /
//     listTabs / getActiveTab / active / driveType / driveGetPageText).
//  3. Per-tab screenshot with automatic original-tab restoration.
//  4. Panel tab staging (list-tabs, stage-tab, unstage-tab, add-staged, panel-state).

console.log('Chrome Eye service worker active');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isWebUrl(url) {
  if (!url) return false;
  return url.indexOf('http://') === 0 || url.indexOf('https://') === 0;
}

function isGuiUrl(url) {
  if (!url) return false;
  return url.indexOf('chrome-extension://') === 0 ||
         url.indexOf('chrome://') === 0 ||
         url.indexOf('chrome-extension://chrome-eye') === 0;
}

function resolveTargetTab(tabId) {
  if (typeof tabId === 'number' && isFinite(tabId)) {
    return chrome.tabs.get(tabId).then(function (tab) {
      if (tab && tab.id != null) {
        if (isGuiUrl(tab.url)) {
          throw new Error('tabId ' + tabId + ' is a GUI/extension page');
        }
        return tab;
      }
      throw new Error('no tab with id ' + tabId);
    });
  }
  var activeTab = chrome.tabs.query({ active: true, currentWindow: true });
  return activeTab.then(function (activeTabs) {
    if (activeTabs && activeTabs.length) {
      for (var i = 0; i < activeTabs.length; i++) {
        if (isWebUrl(activeTabs[i].url) && !isGuiUrl(activeTabs[i].url)) {
          return activeTabs[i];
        }
      }
    }
    var windowTabs = chrome.tabs.query({ currentWindow: true });
    return windowTabs.then(function (tabs) {
      if (tabs) {
        for (var j = 0; j < tabs.length; j++) {
          if (isWebUrl(tabs[j].url) && !isGuiUrl(tabs[j].url)) {
            return tabs[j];
          }
        }
      }
      if (activeTabs && activeTabs.length) return activeTabs[0];
      throw new Error('no web tab found');
    });
  });
}

function captureTabScreenshot(tab) {
  var windowId = tab.windowId;
  var hasWindow = typeof windowId === 'number' && windowId >= 0;
  var originalActive;
  return chrome.tabs.query({ active: true, currentWindow: true }).then(function (act) {
    originalActive = act && act.length ? act[0].id : null;
    return hasWindow
      ? chrome.windows.update(windowId, { focused: true })
      : Promise.resolve();
  }).then(function () {
    return chrome.tabs.update(tab.id, { active: true }).then(function () {
      return chrome.tabs.captureVisibleTab(
        hasWindow ? windowId : undefined,
        { format: 'png' }
      ).then(function (dataUrl) {
        if (originalActive && originalActive !== tab.id) {
          chrome.tabs.update(originalActive, { active: true }).catch(function () {});
        }
        var i = dataUrl.indexOf(',');
        return i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Tab staging state (panel ↔ SW)
// ---------------------------------------------------------------------------

var stagedTabs = []; // [{id, title, url, favIconUrl, active}]
var panelOpen = false;

// The staged list and the panel-open flag live in chrome.storage.session so
// they survive service-worker idle restarts (module variables do not).
var STAGED_KEY = 'ceStagedTabs';
var PANEL_OPEN_KEY = 'cePanelOpen';

function persistStaged() {
  try {
    var copy = stagedTabs.map(function (s) {
      return {
        id: s.id,
        title: s.title || '',
        url: s.url || '',
        favIconUrl: s.favIconUrl || '',
        active: !!s.active
      };
    });
    var p = chrome.storage.session.set(objFromKey(STAGED_KEY, copy));
    if (p && typeof p.catch === 'function') p.catch(function () { /* session storage full/unavailable */ });
  } catch (e) { /* storage.session unavailable — degrade to memory only */ }
}

function objFromKey(key, value) {
  var o = {};
  o[key] = value;
  return o;
}

function persistPanelOpen() {
  try {
    var p = chrome.storage.session.set(objFromKey(PANEL_OPEN_KEY, panelOpen));
    if (p && typeof p.catch === 'function') p.catch(function () {});
  } catch (e) { /* ignore */ }
}

(function restoreDurableState() {
  try {
    var p = chrome.storage.session.get([STAGED_KEY, PANEL_OPEN_KEY]).then(function (obj) {
      if (!obj) return;
      var stored = obj[STAGED_KEY];
      if (Array.isArray(stored)) {
        stagedTabs = stored
          .filter(function (s) { return s && typeof s.id === 'number'; })
          .map(function (s) {
            return {
              id: s.id,
              title: s.title || '',
              url: s.url || '',
              favIconUrl: s.favIconUrl || '',
              active: !!s.active
            };
          });
      }
      if (obj[PANEL_OPEN_KEY] === true) panelOpen = true;
    });
    if (p && typeof p.catch === 'function') p.catch(function () {});
  } catch (e) { /* storage.session unavailable — start empty */ }
})();

function getWebTabsInCurrentWindow() {
  return chrome.tabs.query({ currentWindow: true }).then(function (tabs) {
    return tabs.filter(function (t) { return isWebUrl(t.url) && !isGuiUrl(t.url); });
  });
}

function listTabsHandler() {
  return getWebTabsInCurrentWindow().then(function (tabs) {
    var out = [];
    for (var i = 0; i < tabs.length; i++) {
      var t = tabs[i];
      out.push({
        id: t.id,
        title: t.title || '',
        url: t.url || '',
        favIconUrl: t.favIconUrl || '',
        active: false
      });
    }
    return chrome.tabs.query({ active: true, currentWindow: true }).then(function (act) {
      if (act && act.length) {
        for (var j = 0; j < out.length; j++) {
          if (out[j].id === act[0].id) out[j].active = true;
        }
      }
      return { ok: true, tabs: out };
    });
  });
}

function stageTabHandler(tabId) {
  // Stage by explicit tab id (tabs.get works across windows), or fall back to
  // the active tab of the current window when no id is given.
  var lookup;
  if (typeof tabId === 'number' && isFinite(tabId)) {
    lookup = chrome.tabs.get(tabId).then(
      function (t) { return [t]; },
      function () { return []; }
    );
  } else {
    lookup = chrome.tabs.query({ active: true, currentWindow: true });
  }
  return lookup.then(function (tabs) {
    if (!tabs || !tabs.length) {
      return { ok: false, error: 'tab not found', staged: stagedTabs };
    }
    var tab = tabs[0];
    if (!isWebUrl(tab.url)) {
      return { ok: false, error: 'only http(s) tabs can be staged', staged: stagedTabs };
    }
    var exists = stagedTabs.find(function (s) { return s.id === tab.id; });
    if (!exists) {
      stagedTabs.push({
        id: tab.id,
        title: tab.title || '',
        url: tab.url || '',
        favIconUrl: tab.favIconUrl || '',
        active: !!tab.active
      });
      persistStaged();
    }
    return { ok: true, staged: stagedTabs };
  });
}

function unstageTabHandler(tabId) {
  stagedTabs = stagedTabs.filter(function (s) { return s.id !== tabId; });
  persistStaged();
  return Promise.resolve({ ok: true, staged: stagedTabs });
}

// "→ Add to session" is CONFIRM ONLY: the staged list stays armed in the SW
// (and in session storage); nothing is captured yet. The actual capture
// happens in attachStagedContext() when the GUI composer hook intercepts the
// user's next prompt send (chrome-eye:prompt-attach).
function addStagedHandler() {
  persistStaged();
  return Promise.resolve({ ok: true, armed: stagedTabs.length, staged: stagedTabs });
}

function panelStateHandler() {
  return Promise.resolve({ ok: true, panelOpen: panelOpen, staged: stagedTabs });
}

function panelOpenHandler() {
  panelOpen = true;
  persistPanelOpen();
  injectComposerHook();
  return { ok: true, panelOpen: true };
}

function panelClosedHandler() {
  panelOpen = false;
  persistPanelOpen();
  return { ok: true, panelOpen: false };
}

// The composer hook normally rides along as a manifest content script on the
// GUI ports; this is the recovery path (and the scraper import point) used
// when the side panel opens or the GUI finishes a navigation.
var SCRAPER_LOADED = false;
function injectComposerHook() {
  if (!SCRAPER_LOADED) {
    try {
      importScripts('scraper.js');
      SCRAPER_LOADED = true;
    } catch (e) { /* importScripts unavailable outside a real SW; not fatal */ }
  }
  var guiUrls = ['http://127.0.0.1:3080/*', 'http://127.0.0.1:3081/*'];
  var chain = Promise.resolve();
  guiUrls.forEach(function (url) {
    chain = chain.then(function () {
      return chrome.tabs.query({ url: url }).then(function (tabs) {
        (tabs || []).forEach(function (t) {
          if (!t || t.id == null) return;
          try {
            var p = chrome.scripting.executeScript({
              target: { tabId: t.id },
              files: ['composer-hook.js'],
              injectIntoAllFrames: true
            });
            if (p && typeof p.catch === 'function') {
              p.catch(function () { /* tab closed mid-injection; harmless */ });
            }
          } catch (e) { /* ignore */ }
        });
      }, function () { /* query failed; skip this port */ });
    });
  });
  return chain;
}

try {
  chrome.webNavigation.onCompleted.addListener(function (details) {
    var url = details && details.url;
    if (!url) return;
    if (url.indexOf('http://127.0.0.1:3080/') === 0 || url.indexOf('http://127.0.0.1:3081/') === 0) {
      injectComposerHook();
    }
  });
} catch (e) { /* webNavigation unavailable; the manifest content script covers it */ }

// ---------------------------------------------------------------------------
// Prompt-time attach (Task J): capture every staged page FRESH at the moment
// the user submits a prompt, build ONE context block, and let the hook append
// it to the composer. One-shot: the staged list clears on every attach
// attempt — even an all-failed refusal (the user must stage again).
// ---------------------------------------------------------------------------

var ATTACH_PER_PAGE_CHARS = 20000;
var ATTACH_TOTAL_BUDGET = 100000;

function isNoReceiverError(err) {
  var m = String((err && err.message) || err);
  return /receiving end does not exist|no receiver/i.test(m);
}

function captureForAttach(tabId) {
  return chrome.tabs.sendMessage(tabId, { type: 'chrome-eye:capture' }).then(function (cap) {
    return cap;
  }, function (err) {
    if (!isNoReceiverError(err)) {
      // Real failure (tab closed, content script errored): do NOT inject.
      throw new Error('tab capture failed: ' + String((err && err.message) || err) + ' (tab ' + tabId + ')');
    }
    // content.js is not (or no longer) in this tab — inject it, then retry
    // once. If injection itself is blocked (chrome:// URL, permissions), the
    // retry still runs and its failure is reported with the after-injection
    // wording, mirroring driveOnTab's error contract.
    return chrome.scripting
      .executeScript({ target: { tabId: tabId }, files: ['content.js'] })
      .catch(function () { /* injection may be blocked; retry anyway */ })
      .then(function () {
        return chrome.tabs.sendMessage(tabId, { type: 'chrome-eye:capture' });
      })
      .then(function (cap) {
        return cap;
      }, function (retryErr) {
        throw new Error('tab capture failed after content-script injection: ' +
          String((retryErr && retryErr.message) || retryErr) + ' (tab ' + tabId + ')');
      });
  });
}

function attachStagedContext() {
  if (!stagedTabs.length) {
    return Promise.resolve({ ok: false, error: 'no staged pages', attached: 0, contextText: '' });
  }

  // One-shot: consume the staged list BEFORE capturing so even a refusal
  // clears it.
  var queue = stagedTabs.slice();
  stagedTabs = [];
  persistStaged();

  var parts = [];
  var failed = [];
  var usedChars = 0;

  function step(i) {
    if (i >= queue.length) return Promise.resolve();
    var entry = queue[i];
    return captureForAttach(entry.id).then(function (cap) {
      var body = String((cap && cap.text) || '');
      if (usedChars + body.length > ATTACH_TOTAL_BUDGET) {
        failed.push({ id: entry.id, title: entry.title || '', reason: 'context budget exhausted' });
      } else {
        var truncated = body.length > ATTACH_PER_PAGE_CHARS;
        if (truncated) body = body.slice(0, ATTACH_PER_PAGE_CHARS);
        usedChars += body.length;
        parts.push({
          title: (cap && cap.title) || entry.title || '',
          url: (cap && cap.url) || entry.url || '',
          body: body,
          truncated: truncated
        });
      }
    }, function (err) {
      failed.push({
        id: entry.id,
        title: entry.title || '',
        reason: String((err && err.message) || err)
      });
    }).then(function () {
      return step(i + 1);
    });
  }

  return step(0).then(function () {
    if (!parts.length) {
      var errText = 'no captures: ' + failed.map(function (f) {
        return f.title + ': ' + f.reason;
      }).join('; ');
      return { ok: false, error: errText, attached: 0, contextText: '', failed: failed, staged: stagedTabs };
    }

    var blocks = parts.map(function (p, idx) {
      var header = '=== ' + (idx + 1) + '. ' + p.title + ' \u2014 ' + p.url +
        (p.truncated ? ' [truncated]' : '') + ' ===';
      return header + '\n' + p.body;
    });
    var contextText = '[chrome-eye: context from ' + parts.length + ' staged ' +
      (parts.length === 1 ? 'page' : 'pages') + ', captured just now]\n\n' +
      blocks.join('\n\n');
    if (failed.length) {
      contextText += '\n\n' + failed.map(function (f) {
        return '(chrome-eye could not capture: ' + f.title + ')';
      }).join('\n');
    }

    // Tell the open panel what happened (best effort: the panel may be
    // closed; the composer hook reports the outcome to the user anyway).
    try {
      var p = chrome.runtime.sendMessage({
        type: 'chrome-eye:attach-result',
        result: {
          ok: true,
          attached: parts.length,
          failed: failed.length,
          staged: stagedTabs,
          contextText: contextText
        }
      });
      if (p && typeof p.catch === 'function') p.catch(function () { /* no listener; swallow */ });
    } catch (e) { /* extension context gone; the composer reports anyway */ }

    return { ok: true, attached: parts.length, contextText: contextText, failed: failed, staged: stagedTabs };
  });
}

// ---------------------------------------------------------------------------
// Command dispatch
// ---------------------------------------------------------------------------

function driveOnTab(tabId, verb, params) {
  var msg = { type: 'chrome-eye:drive:' + verb };
  for (var k in params) {
    if (Object.prototype.hasOwnProperty.call(params, k)) {
      msg[k] = params[k];
    }
  }
  return chrome.tabs.sendMessage(tabId, msg).catch(function (err) {
    var m = String((err && err.message) || err);
    if (m.indexOf('Receiving end does not exist') === -1) {
      throw new Error('drive ' + verb + ' failed: ' + m + ' (tab ' + tabId + ')');
    }
    return chrome.scripting
      .executeScript({ target: { tabId: tabId }, files: ['content.js'] })
      .then(function () { return chrome.tabs.sendMessage(tabId, msg); })
      .catch(function (retryErr) {
        throw new Error('drive ' + verb + ' failed after content-script injection: ' +
          String((retryErr && retryErr.message) || retryErr) + ' (tab ' + tabId + ')');
      });
  });
}

function executeCmd(cmd) {
  var action = cmd.action;
  var params = (cmd.params && typeof cmd.params === 'object') ? cmd.params : {};
  var tabPromise = (typeof params.tabId === 'number') ? resolveTargetTab(params.tabId) : resolveTargetTab(null);
  return tabPromise.then(function (tab) {
    if (!tab || tab.id == null) throw new Error('no target tab (open an http(s) page and retry)');
    if (action === 'screenshot') {
      return captureTabScreenshot(tab).then(function (image) {
        return { ok: true, action: action, tabId: tab.id, url: tab.url, title: tab.title, image: image };
      });
    }
    if (action === 'click') {
      if (!params.selector) throw new Error('click requires params.selector (a CSS selector)');
      return driveOnTab(tab.id, 'click', { selector: params.selector }).then(function (r) {
        return { ok: true, action: action, tabId: tab.id, url: tab.url, result: r };
      });
    }
    if (action === 'type') {
      if (!params.selector) throw new Error('type requires params.selector (a CSS selector)');
      return driveOnTab(tab.id, 'type', { selector: params.selector, text: params.text || '', clear: params.clear !== false }).then(function (r) {
        return { ok: true, action: action, tabId: tab.id, url: tab.url, result: r };
      });
    }
    if (action === 'navigate') {
      if (!params.url) throw new Error('navigate requires params.url');
      return driveOnTab(tab.id, 'navigate', { url: params.url }).then(function (r) {
        return { ok: true, action: action, tabId: tab.id, url: params.url, result: r, note: 'page is navigating; re-screenshot after a beat to see the new page' };
      });
    }
    if (action === 'active') {
      if (typeof params.tabId !== 'number') throw new Error('active requires params.tabId');
      return chrome.tabs.get(params.tabId).then(function (t) {
        if (!t || t.id == null) throw new Error('active: no tab with id ' + params.tabId);
        return chrome.tabs.update(t.id, { active: true }).then(function () {
          var hasWindow = typeof t.windowId === 'number' && t.windowId >= 0;
          if (!hasWindow) return { ok: true, action: action, tabId: t.id, url: t.url, title: t.title, note: 'no window id' };
          return chrome.windows.update(t.windowId, { focused: true }).then(
            function () { return { ok: true, action: action, tabId: t.id, url: t.url, title: t.title }; },
            function (e) {
              return { ok: true, action: action, tabId: t.id, url: t.url, title: t.title, note: 'window focus failed (tab already active)' };
            }
          );
        });
      });
    }
    if (action === 'listTabs') {
      var limit = typeof params.limit === 'number' ? Math.max(1, Math.min(params.limit, 500)) : 50;
      return chrome.tabs.query({}).then(function (tabs) {
        var out = [];
        for (var i = 0; i < tabs.length; i++) {
          var t = tabs[i];
          out.push({ id: t.id, url: t.url || '', title: t.title || '', active: false, pinned: t.pinned || false });
        }
        return chrome.tabs.query({ active: true, currentWindow: true }).then(function (act) {
          if (act && act.length) {
            for (var j = 0; j < out.length; j++) {
              if (out[j].id === act[0].id) out[j].active = true;
            }
          }
          return { ok: true, action: action, total: out.length, tabs: out.slice(0, limit) };
        });
      });
    }
    if (action === 'getActiveTab') {
      return chrome.tabs.query({ active: true, currentWindow: true }).then(function (tabs) {
        if (!tabs || !tabs.length) return { ok: true, action: action, active: null };
        return { ok: true, action: action, active: { id: tabs[0].id, url: tabs[0].url || '', title: tabs[0].title || '' } };
      });
    }
    if (action === 'getPageText') {
      return driveOnTab(tab.id, 'getPageText', { maxChars: typeof params.maxChars === 'number' ? params.maxChars : 10000 }).then(function (r) {
        return {
          ok: true,
          action: action,
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          text: (r && r.text) || '',
          length: (r && r.length) || 0,
          truncated: !!(r && r.truncated)
        };
      });
    }
    if (action === 'getPageContext') {
      return driveOnTab(tab.id, 'getPageContext', {
        maxChars: typeof params.maxChars === 'number' ? params.maxChars : 50000,
        maxLinks: typeof params.maxLinks === 'number' ? params.maxLinks : 50,
        maxHeadings: typeof params.maxHeadings === 'number' ? params.maxHeadings : 30,
        maxForms: typeof params.maxForms === 'number' ? params.maxForms : 10,
        maxTables: typeof params.maxTables === 'number' ? params.maxTables : 5
      }).then(function (r) {
        return {
          ok: true,
          action: action,
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          context: (r && r.context) || null
        };
      });
    }
    if (action === 'readPage') {
      if (!params.tabId || typeof params.tabId !== 'number') {
        throw new Error('readPage requires params.tabId (a numeric tab id)');
      }
      return chrome.tabs.get(params.tabId).then(function (targetTab) {
        if (!targetTab || !isWebUrl(targetTab.url)) {
          throw new Error('tab ' + params.tabId + ' is not a web page');
        }
        var hasWindow = typeof targetTab.windowId === 'number' && targetTab.windowId >= 0;
        var originalActive;
        return chrome.tabs.query({ active: true, currentWindow: true }).then(function (act) {
          originalActive = act && act.length ? act[0].id : null;
          return hasWindow ? chrome.windows.update(targetTab.windowId, { focused: true }) : Promise.resolve();
        }).then(function () {
          return chrome.tabs.update(targetTab.id, { active: true });
        }).then(function () {
          return chrome.tabs.captureVisibleTab(
            hasWindow ? targetTab.windowId : undefined,
            { format: 'png' }
          );
        }).then(function (dataUrl) {
          if (originalActive && originalActive !== targetTab.id) {
            chrome.tabs.update(originalActive, { active: true }).catch(function () {});
          }
          var image = dataUrl.indexOf(',') >= 0 ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
          return driveOnTab(targetTab.id, 'getPageText', { maxChars: typeof params.maxChars === 'number' ? params.maxChars : 10000 }).then(function (r) {
            return {
              ok: true,
              action: action,
              tabId: targetTab.id,
              url: targetTab.url || '',
              title: targetTab.title || '',
              image: image,
              text: (r && r.text) || '',
              length: (r && r.length) || 0,
              truncated: !!(r && r.truncated)
            };
          });
        });
      });
    }
    if (action === 'driveType') {
      if (!params.selector) throw new Error('driveType requires params.selector');
      return driveOnTab(tab.id, 'driveType', { selector: params.selector, text: params.text || '', pressEnter: !!params.pressEnter, clear: params.clear !== false }).then(function (r) {
        return { ok: true, action: action, tabId: tab.id, url: tab.url, title: tab.title, result: r };
      });
    }
    if (action === 'driveGetPageText') {
      return driveOnTab(tab.id, 'driveGetPageText', { maxChars: typeof params.maxChars === 'number' ? params.maxChars : 10000 }).then(function (r) {
        return { ok: true, action: action, tabId: tab.id, url: tab.url, title: tab.title, text: (r && r.text) || '', length: (r && r.length) || 0, truncated: !!(r && r.truncated) };
      });
    }
    if (action === 'getElementRect') {
      if (!params.selector) throw new Error('getElementRect requires params.selector');
      return driveOnTab(tab.id, 'getElementRect', { selector: params.selector }).then(function (r) {
        return { ok: true, action: action, tabId: tab.id, url: tab.url, found: !!r.found, x: r.x || 0, y: r.y || 0, width: r.width || 0, height: r.height || 0, error: r.error || undefined };
      });
    }
    if (action === 'autoFormFill') {
      if (!params.formData || typeof params.formData !== 'object') {
        throw new Error('autoFormFill requires params.formData (object mapping field names to values)');
      }
      return driveOnTab(tab.id, 'autoFormFill', { formData: params.formData, pressEnter: !!params.pressEnter }).then(function (r) {
        return { ok: true, action: action, tabId: tab.id, url: tab.url, filled: r.filled || 0, total: r.total || Object.keys(params.formData).length, failed: r.failed || [] };
      });
    }
    return { ok: false, action: action, error: 'unknown action: ' + action };
  }).catch(function (err) {
    return { ok: false, action: action, error: String((err && err.message) || err) };
  });
}

// The loopback bridge that owns the /cmd pipeline.
var BRIDGE = 'http://127.0.0.1:3081';
(function discoverBridge() {
  fetch('http://127.0.0.1:3081/.well-known/bridge-info', { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (info) {
      BRIDGE = 'http://127.0.0.1:' + info.port;
    })
    .catch(function () { /* keep default :3081 */ });
})();

function postCmdResult(id, result, error) {
  return fetch(BRIDGE + '/cmd/result', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: id, result: result, error: error }),
  }).catch(function () { /* loopback down; swallow */ });
}

// ---------------------------------------------------------------------------
// Message listener (handles both cmd relay and panel staging)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || !message.type) {
    sendResponse({ ok: false, error: 'missing message type' });
    return false;
  }

  var type = message.type;

  // Panel staging messages
  if (type === 'chrome-eye:list-tabs') { console.log("[chrome-eye SW] list-tabs received");
    listTabsHandler().then(sendResponse);
    return true;
  }
  if (type === 'chrome-eye:stage-tab') {
    stageTabHandler(message.tabId).then(sendResponse);
    return true;
  }
  if (type === 'chrome-eye:unstage-tab') {
    unstageTabHandler(message.tabId).then(sendResponse);
    return true;
  }
  if (type === 'chrome-eye:add-staged') {
    addStagedHandler().then(sendResponse);
    return true;
  }
  // panel-state is answered SYNCHRONOUSLY: the composer hook refreshes right
  // after staging and expects the badge to update within the same task, and
  // the staged list lives in SW memory anyway (session storage is only the
  // restart-durability mirror).
  if (type === 'chrome-eye:panel-state') {
    sendResponse({ ok: true, panelOpen: panelOpen, staged: stagedTabs });
    return false;
  }
  if (type === 'chrome-eye:panel-open') {
    sendResponse(panelOpenHandler());
    return false;
  }
  if (type === 'chrome-eye:panel-closed') {
    sendResponse(panelClosedHandler());
    return false;
  }
  if (type === 'chrome-eye:prompt-attach') {
    attachStagedContext().then(sendResponse);
    return true;
  }

  // Bridge relay (existing)
  if (type === 'chrome-eye:cmd') {
    var id = message.cmdId || message.id || 'anon';
    executeCmd(message).then(function (result) {
      sendResponse({ type: 'chrome-eye:cmd-result', id: id, ok: true, ...result });
      postCmdResult(id, result, null).then(function () {});
    }, function (err) {
      var msg = String((err && err.message) || err);
      sendResponse({ type: 'chrome-eye:cmd-result', id: id, ok: false, error: msg });
      postCmdResult(id, null, msg).then(function () {});
    });
    return true;
  }

  sendResponse({ ok: false, error: 'unknown message type: ' + type });
  return false;
});
