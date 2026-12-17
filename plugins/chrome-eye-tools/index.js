// ===========================================================================
// chrome-eye tools — chrome-devtools-mcp backend (Chrome 144+ consent mode).
//
// Backend: chrome-devtools-mcp spawned as a private stdio child (see
// mcp-client.js), connected to the browser WebSocket from
// DevToolsActivePort. NOT registered in DSH via dsh-mcp-client (that would
// put all 37 MCP schemas / ~9k tokens into every agent's context); this
// plugin proxies a curated subset under the stable chrome-eye-* names.
//
// Scoping (the :3081 bridge is the policy point):
//  - The side panel reports the current tab to the bridge
//    (POST /__chrome_eye/tab); the bridge exposes the most recently
//    selected tab at GET /__chrome_eye/tab/active.
//  - Every tool resolves that tab, matches it in MCP list_pages by URL, and
//    passes its pageId explicitly. No tab in context => error. Other tabs
//    (bank statements etc.) are never listed or touched.
//  - navigate is allowlist-only. Every call is audited to JSONL.
//
// Agent flow: chrome-eye-snapshot (a11y tree with uids) -> chrome-eye-click
// / chrome-eye-type by uid. chrome-eye-screenshot to look. readPage /
// getPageText / getPageContext / getElementRect for structured reads.
// ===========================================================================
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpClient, cdpWsUrl } from "./mcp-client.js";

let CONFIG = {
  bridgePorts: [3081, 3091, 3082, 3083, 3084, 3099],
  mcpPackage: "chrome-devtools-mcp@1.16.0",
  devToolsPortFile: "",
  allow: ["http://127.0.0.1:3080", "http://127.0.0.1:3081", "http://127.0.0.1:308", "https://muse.ai"],
  // Harness home: DSH_HOME when set (the user may have moved it off ~/.dsh),
  // otherwise ~/.dsh — mirrors how DSH itself resolves its home.
  auditFile: path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "chrome-eye-browser-audit.jsonl"),
  dryRun: false,
};
let client = null;
let bridgeBase = null;

// ---- bridge ----
// Accept the first port whose /__chrome_eye/tab/active returns JSON (200 =
// tab selected, 404 JSON = new bridge, no tab). An old bridge (pre tab-scope)
// answers bridge-info but not /active JSON, so it is skipped.
async function getBridge() {
  if (bridgeBase) return bridgeBase;
  for (const p of CONFIG.bridgePorts) {
    try {
      const infoRes = await fetch(`http://127.0.0.1:${p}/.well-known/bridge-info`, { cache: "no-store" });
      if (!infoRes.ok) continue;
      const base = `http://127.0.0.1:${p}`;
      const r = await fetch(base + "/__chrome_eye/tab/active", { cache: "no-store" });
      const body = await r.text();
      try { JSON.parse(body); } catch { continue; }
      bridgeBase = base;
      return base;
    } catch {}
  }
  throw new Error(
    "chrome-eye bridge with tab-context not reachable on ports " + CONFIG.bridgePorts.join(",") +
    " (restart the :3081 bridge with the tab-scope code, then reload the extension)"
  );
}

async function getSelectedTab() {
  const base = await getBridge();
  const r = await fetch(base + "/__chrome_eye/tab/active", { cache: "no-store" });
  if (r.status === 404) {
    throw new Error("no tab in context — open the chrome-eye side panel on the tab you want the agent to use (it selects the current tab on open)");
  }
  const info = await r.json();
  if (!info.ok || !info.tab || !info.tab.url) throw new Error("no tab in context");
  return { ...info.tab, inContext: info.inContext !== false };
}

// Resolve bridge-selected tab -> MCP page, then run fn(page) — all inside
// the client's serialization lock so selection can't change mid-call.
async function withSelectedPage(fn) {
  return client.run(async () => {
    const tab = await getSelectedTab();
    const pagesText = McpClient.textOf(await client.rawCall("list_pages", {}));
    const pages = McpClient.parsePages(pagesText);
    const match = McpClient.matchPage(pages, tab.url);
    if (!match) throw new Error("selected tab not found in Chrome: " + tab.url);
    return fn(match, tab);
  });
}

// ---- audit ----
function redact(a) {
  const r = { ...a };
  if (typeof r.text === "string" && r.text.length > 80) r.text = r.text.slice(0, 80) + `…[${r.text.length}]`;
  if (typeof r.snapshot === "string") delete r.snapshot;
  return r;
}
function audit(tool, args, outcome, extra = {}) {
  try {
    const line = { ts: new Date().toISOString(), tool, args: redact(args || {}), outcome, dryRun: CONFIG.dryRun, ...extra };
    fs.mkdirSync(path.dirname(CONFIG.auditFile), { recursive: true });
    fs.appendFileSync(CONFIG.auditFile, JSON.stringify(line) + "\n");
  } catch (e) { console.error("[chrome-eye-tools] audit failed:", e.message); }
}
async function audited(tool, args, fn) {
  try {
    const r = await fn();
    // A DENIED result (e.g. navigate outside the allowlist) is a policy
    // outcome, not an "ok" — tag it so the audit line says DENIED.
    const outcome = r && typeof r.status === "string" && r.status.startsWith("DENIED") ? "DENIED" : "ok";
    audit(tool, args, outcome);
    return r;
  } catch (e) {
    audit(tool, args, "error: " + String(e.message || e).slice(0, 200));
    throw e;
  }
}
function allowlisted(url) { return CONFIG.allow.some((p) => url.startsWith(p)); }
function parseEval(result) {
  let obj = McpClient.parseEvalText(McpClient.textOf(result));
  if (typeof obj === "string") { try { obj = JSON.parse(obj); } catch {} }
  return obj && typeof obj === "object" ? obj : { text: String(obj ?? "") };
}
const str = (v) => (v == null ? "" : String(v));

// ---- tools ----
const listTabsTool = defineTool({
  name: "chrome-eye-listTabs",
  description: "List the tab IN CONTEXT (selected by the chrome-eye side panel). Only that tab is reachable; other browser tabs are never shown or touched.",
  parameters: {},
  output: {
    schema: {
      type: "object", additionalProperties: false,
      properties: {
        tabs: {
          type: "array", required: true,
          items: {
            type: "object", additionalProperties: false,
            properties: {
              tabId: { type: "string" }, url: { type: "string" },
              title: { type: "string" }, active: { type: "boolean" },
            },
          },
        },
      },
    },
    render: (_a, r) => [{ type: "text", text: r.tabs.map((t) => `${t.title} (${t.url})${t.active ? " [selected]" : ""}`).join("\n") || "no tab in context" }],
  },
  async execute(args) {
    return audited("listTabs", args, async () => {
      const base = await getBridge();
      const tab = await getSelectedTab();
      let pool = [];
      try {
        const sid = tab.sessionId || "";
        if (sid) {
          const r = await fetch(base + "/__chrome_eye/tab?sessionId=" + encodeURIComponent(sid), { cache: "no-store" });
          const j = await r.json();
          if (j && j.ok && Array.isArray(j.selected)) {
            pool = j.selected.map((t) => ({ tabId: String(t.tabId), url: t.url, title: t.title || "", active: String(j.active) === String(t.tabId) }));
          }
        }
      } catch {}
      if (!pool.length) pool = [{ tabId: String(tab.tabId), url: tab.url, title: tab.title || "", active: tab.inContext !== false }];
      return { tabs: pool };
    });
  },
});

const snapshotTool = defineTool({
  name: "chrome-eye-snapshot",
  description: "Accessibility-tree snapshot of the selected tab with element uids. Use this first, then click/type by uid. Optional selector scopes the tree to one CSS-matched element's subtree (great for huge pages / current-view scoping).",
  parameters: {
    selector: { type: "string", description: "Optional CSS selector to snapshot only that element's accessibility subtree instead of the whole page." },
  },
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      url: { type: "string", required: true }, title: { type: "string", required: true }, snapshot: { type: "string", required: true },
    } },
    render: (_a, r) => [{ type: "text", text: `Snapshot of ${r.url} — "${r.title}"\n${r.snapshot}` }],
  },
  async execute(args) {
    return audited("snapshot", args, async () => {
      if (CONFIG.dryRun) { const t = await getSelectedTab(); return { url: t.url, title: t.title || "", snapshot: "[dryRun]" }; }
      return withSelectedPage(async (page) => {
        const snapArgs = { pageId: page.id };
        if (typeof args.selector === "string" && args.selector.trim()) snapArgs.selector = args.selector.trim();
        let text = McpClient.textOf(await client.rawCall("take_snapshot", snapArgs));
        const CAP = 60000;
        if (text.length > CAP) {
          const HEAD = 3000, TAIL = 12000;
          text = text.slice(0, HEAD) + `\n…[middle omitted: ${text.length - HEAD - TAIL} chars — head + tail shown]…\n` + text.slice(-TAIL);
        }
        return { url: page.url, title: page.title || "", snapshot: text };
      });
    });
  },
});

const screenshotTool = defineTool({
  name: "chrome-eye-screenshot",
  description: "Screenshot (PNG, base64) of the selected tab.",
  parameters: {},
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      data: { type: "string", required: true }, mimeType: { type: "string", required: true },
      url: { type: "string", required: true }, title: { type: "string", required: true },
      path: { type: "string" },
    } },
    render: (_a, r) => {
      const blocks = [];
      if (r.data) blocks.push({ type: "image", data: r.data, mimeType: r.mimeType || "image/png" });
      blocks.push({ type: "text", text: `Screenshot of ${r.url} — "${r.title}"${r.path ? ` — saved to ${r.path}` : ""}` });
      return blocks;
    },
  },
  async execute(args) {
    return audited("screenshot", args, async () => {
      if (CONFIG.dryRun) { const t = await getSelectedTab(); return { data: "", mimeType: "image/png", url: t.url, title: t.title || "" }; }
      return withSelectedPage(async (page) => {
        const res = await client.rawCall("take_screenshot", { pageId: page.id }, 60000);
        const img = McpClient.imageOf(res);
        if (!img) throw new Error("take_screenshot returned no image: " + McpClient.textOf(res).slice(0, 200));
        // 2026-12-17: persist inline — PNG on disk + image block so the
        // session history shows the screenshot instead of a text pointer.
        const dir = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "chrome-eye-screenshots");
        fs.mkdirSync(dir, { recursive: true });
        const p = path.join(dir, `${Date.now()}-screenshot.png`);
        fs.writeFileSync(p, Buffer.from(img.data, "base64"));
        return { data: img.data, mimeType: img.mimeType || "image/png", url: page.url, title: page.title || "", path: p };
      });
    });
  },
});

async function readPageImpl(args) {
  const max = Number.isFinite(args.maxChars) && args.maxChars > 0 ? Math.floor(args.maxChars) : 8000;
  if (CONFIG.dryRun) { const t = await getSelectedTab(); return { url: t.url, title: t.title || "", text: "[dryRun]" }; }
  return withSelectedPage(async (page) => {
    const fn = `() => JSON.stringify({ url: location.href, title: document.title, text: (document.body ? document.body.innerText : '').slice(0, ${max}) })`;
    const obj = parseEval(await client.rawCall("evaluate_script", { pageId: page.id, function: fn }));
    return { url: str(obj.url) || page.url, title: str(obj.title) || page.title || "", text: str(obj.text) };
  });
}
const readPageTool = defineTool({
  name: "chrome-eye-readPage",
  description: "Visible text of the selected tab.",
  parameters: { maxChars: { type: "integer", description: "max chars of text (default 8000)" } },
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      url: { type: "string", required: true }, title: { type: "string", required: true }, text: { type: "string", required: true },
    } },
    render: (_a, r) => [{ type: "text", text: `${r.url} — "${r.title}"\n${r.text}` }],
  },
  async execute(args) { return audited("readPage", args, () => readPageImpl(args)); },
});

const getPageTextTool = defineTool({
  name: "chrome-eye-getPageText",
  description: "Visible text of the selected tab (alias of chrome-eye-readPage).",
  parameters: { maxChars: { type: "integer" } },
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      url: { type: "string", required: true }, title: { type: "string", required: true }, text: { type: "string", required: true },
    } },
    render: (_a, r) => [{ type: "text", text: r.text }],
  },
  async execute(args) { return audited("getPageText", args, () => readPageImpl(args)); },
});

const getPageContextTool = defineTool({
  name: "chrome-eye-getPageContext",
  description: "Structured summary of the selected tab: url, title, meta description, headings, counts of links/buttons/inputs/forms.",
  parameters: {},
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      url: { type: "string", required: true }, title: { type: "string", required: true },
      description: { type: "string" },
      headings: { type: "array", items: { type: "object", additionalProperties: false, properties: { level: { type: "integer" }, text: { type: "string" } } } },
      links: { type: "integer" }, buttons: { type: "integer" }, inputs: { type: "integer" }, forms: { type: "integer" },
    } },
    render: (_a, r) => [{ type: "text", text: `context ${r.url} — "${r.title}", ${r.headings?.length || 0} headings, ${r.links} links, ${r.buttons} btn, ${r.inputs} inputs, ${r.forms} forms` }],
  },
  async execute(args) {
    return audited("getPageContext", args, async () => {
      if (CONFIG.dryRun) { const t = await getSelectedTab(); return { url: t.url, title: t.title || "", description: "", headings: [], links: 0, buttons: 0, inputs: 0, forms: 0 }; }
      return withSelectedPage(async (page) => {
        const fn = `() => { const h = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).slice(0, 60).map((e) => ({ level: +e.tagName[1], text: e.innerText.trim() })); const m = document.querySelector('meta[name=description]'); return { url: location.href, title: document.title, description: m ? (m.content || '') : '', headings: h, links: document.querySelectorAll('a[href]').length, buttons: document.querySelectorAll('button').length, inputs: document.querySelectorAll('input,textarea,select').length, forms: document.querySelectorAll('form').length }; }`;
        const obj = parseEval(await client.rawCall("evaluate_script", { pageId: page.id, function: fn }));
        return {
          url: str(obj.url) || page.url, title: str(obj.title) || page.title || "",
          description: str(obj.description), headings: Array.isArray(obj.headings) ? obj.headings : [],
          links: obj.links ?? 0, buttons: obj.buttons ?? 0, inputs: obj.inputs ?? 0, forms: obj.forms ?? 0,
        };
      });
    });
  },
});

const getElementRectTool = defineTool({
  name: "chrome-eye-getElementRect",
  description: "Bounding rect of an element in the selected tab by CSS selector.",
  parameters: { selector: { type: "string", required: true } },
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      selector: { type: "string", required: true }, found: { type: "boolean", required: true },
      rect: { type: "object", additionalProperties: true },
    } },
    render: (_a, r) => [{ type: "text", text: r.found ? `rect ${JSON.stringify(r.rect)}` : "not found: " + r.selector }],
  },
  async execute(args) {
    return audited("getElementRect", args, async () => {
      if (CONFIG.dryRun) return { selector: args.selector, found: false, rect: {} };
      return withSelectedPage(async (page) => {
        const sel = JSON.stringify(args.selector);
        const fn = `() => { const el = document.querySelector(${sel}); if (!el) return JSON.stringify({ found: false }); const r = el.getBoundingClientRect(); return JSON.stringify({ found: true, rect: { x: r.x, y: r.y, width: r.width, height: r.height } }); }`;
        const obj = parseEval(await client.rawCall("evaluate_script", { pageId: page.id, function: fn }));
        return { selector: args.selector, found: !!obj.found, rect: obj.rect && typeof obj.rect === "object" ? obj.rect : {} };
      });
    });
  },
});

const clickTool = defineTool({
  name: "chrome-eye-click",
  description: "Click an element in the selected tab. Pass the uid from chrome-eye-snapshot.",
  parameters: { uid: { type: "string", required: true, description: "element uid from chrome-eye-snapshot" } },
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      status: { type: "string", required: true }, url: { type: "string", required: true },
    } },
    render: (_a, r) => [{ type: "text", text: r.status }],
  },
  async execute(args) {
    return audited("click", args, async () => {
      if (CONFIG.dryRun) { const t = await getSelectedTab(); return { status: "[dryRun] click uid " + args.uid, url: t.url }; }
      const ctxTab = await getSelectedTab();
      if (ctxTab.inContext === false) throw new Error("tab is in session (read-only) but not in context — grant control in the extension (open panel, use the control grant)");
      return withSelectedPage(async (page) => {
        const res = await client.rawCall("click", { pageId: page.id, uid: args.uid });
        return { status: McpClient.textOf(res).slice(0, 300) || "clicked", url: page.url };
      });
    });
  },
});

const typeTool = defineTool({
  name: "chrome-eye-type",
  description: "Set the value of an input/textarea in the selected tab. Pass the uid from chrome-eye-snapshot.",
  parameters: {
    uid: { type: "string", required: true, description: "element uid from chrome-eye-snapshot" },
    text: { type: "string", required: true },
  },
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      status: { type: "string", required: true }, url: { type: "string", required: true },
    } },
    render: (_a, r) => [{ type: "text", text: r.status }],
  },
  async execute(args) {
    return audited("type", args, async () => {
      if (CONFIG.dryRun) { const t = await getSelectedTab(); return { status: `[dryRun] type ${args.text.length} chars into uid ${args.uid}`, url: t.url }; }
      const ctxTab = await getSelectedTab();
      if (ctxTab.inContext === false) throw new Error("tab is in session (read-only) but not in context — grant control in the extension (open panel, use the control grant)");
      return withSelectedPage(async (page) => {
        const res = await client.rawCall("fill", { pageId: page.id, uid: args.uid, value: args.text });
        return { status: McpClient.textOf(res).slice(0, 300) || "filled", url: page.url };
      });
    });
  },
});

const navigateTool = defineTool({
  name: "chrome-eye-navigate",
  description: "Navigate the selected tab to a URL. Allowlist-only (default: DSH GUI on 127.0.0.1). Others are denied and audited.",
  parameters: { url: { type: "string", required: true } },
  output: {
    schema: { type: "object", additionalProperties: false, properties: {
      status: { type: "string", required: true }, url: { type: "string", required: true },
    } },
    render: (_a, r) => [{ type: "text", text: r.status }],
  },
  async execute(args) {
    return audited("navigate", args, async () => {
      const tab = await getSelectedTab();
      if (tab.inContext === false) throw new Error("tab is in session (read-only) but not in context — grant control in the extension (open panel, use the control grant)");
      if (!allowlisted(args.url)) {
        return { status: `DENIED: ${args.url} not in allowlist (${CONFIG.allow.join(", ")})`, url: tab.url };
      }
      if (CONFIG.dryRun) return { status: `[dryRun] -> ${args.url}`, url: tab.url };
      return withSelectedPage(async (page) => {
        await client.rawCall("navigate_page", { pageId: page.id, type: "url", url: args.url }, 60000);
        return { status: `navigated to ${args.url}`, url: args.url };
      });
    });
  },
});

const allTools = [listTabsTool, snapshotTool, screenshotTool, readPageTool, getPageTextTool, getPageContextTool, getElementRectTool, clickTool, typeTool, navigateTool];

export default class ChromeEyeToolsPlugin extends Service {
  static Config = z.object({
    bridgePorts: z.array(z.number()).default([3081, 3091, 3082, 3083, 3084, 3099]),
    mcpPackage: z.string().default("chrome-devtools-mcp@1.16.0"),
    devToolsPortFile: z.string().default(""),
    allow: z.array(z.string()).default(["http://127.0.0.1:3080", "http://127.0.0.1:3081", "http://127.0.0.1:308", "https://muse.ai"]),
    auditFile: z.string().default(path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "chrome-eye-browser-audit.jsonl")),
    dryRun: z.boolean().default(false),
  }).default({});
  static inject = ["tools"];

  constructor(ctx, config) {
    super(ctx, "chrome-eye-tools");
    CONFIG = { ...CONFIG, ...config };
    client = new McpClient({ pkg: CONFIG.mcpPackage, portFile: CONFIG.devToolsPortFile || undefined });
    let ws = "(unknown)";
    try { ws = cdpWsUrl(CONFIG.devToolsPortFile || undefined); } catch (e) { ws = "ERR " + e.message; }
    console.error(`[chrome-eye-tools] ctor; mcp=${CONFIG.mcpPackage} cdp=${ws} bridgePorts=${CONFIG.bridgePorts.join(",")} audit=${CONFIG.auditFile}`);
    for (const t of allTools) ctx.tools.register(t);
    console.error(`[chrome-eye-tools] registered ${allTools.length} tools: ${allTools.map((t) => t.name).join(", ")}`);
  }
}
