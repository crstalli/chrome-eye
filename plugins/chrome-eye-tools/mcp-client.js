// ===========================================================================
// mcp-client — private stdio client for chrome-devtools-mcp.
//
// chrome-devtools-mcp is spawned as a CHILD PROCESS and spoken to over stdio
// JSON-RPC. It is deliberately NOT registered with dsh-mcp-client: that would
// dump all 37 tool schemas (~9k tokens) into every agent's context. Instead
// index.js proxies a curated subset as chrome-eye.* tools.
//
// Scoping: every page-scoped MCP call carries an explicit pageId, resolved
// per call from list_pages by matching the bridge-selected tab URL
// (GET /__chrome_eye/tab/active). No tab in context => throw. The client
// never calls new_page/close_page.
// ===========================================================================
import { spawn } from "node:child_process";
import fs from "node:fs";

const DEFAULT_PORT_FILE =
  "/mnt/c/Users/chris/AppData/Local/Google/Chrome/User Data/DevToolsActivePort";

export function cdpWsUrl(portFile) {
  const f = portFile || process.env.CHROME_EYE_DEVTOOLS_PORT_FILE || DEFAULT_PORT_FILE;
  const lines = fs.readFileSync(f, "utf8").trim().split("\n");
  const port = (lines[0] || "9222").trim();
  const pathPart = (lines[1] || "").trim();
  return `ws://127.0.0.1:${port}${pathPart}`;
}

export class McpClient {
  constructor({ pkg = "chrome-devtools-mcp@1.16.0", portFile } = {}) {
    this.pkg = pkg;
    this.portFile = portFile;
    this.child = null;
    this.ready = null; // Promise while spawning/initializing
    this.buf = "";
    this.nextId = 1;
    this.pending = new Map();
    this.queue = Promise.resolve(); // serialize all calls (one browser)
  }

  _spawn() {
    const ws = cdpWsUrl(this.portFile);
    // NOTE: keep args identical to the proven probe. Extra flags
    // (--no-usage-statistics/--no-performance-crux) made the server hang
    // after initialize (tools/call never answered, 2026-12-14) — do not add.
    const child = spawn(
      "npx",
      ["-y", this.pkg, "--wsEndpoint", ws],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    this.child = child;
    this.buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => this._onData(d));
    child.stderr.on("data", (d) => {
      if (process.env.CEMCP_DEBUG) process.stderr.write("[mcp-stderr] " + d);
    }); // swallow MCP banner/logs unless CEMCP_DEBUG=1
    child.on("exit", () => {
      for (const [, p] of this.pending) p.reject(new Error("chrome-devtools-mcp exited"));
      this.pending.clear();
      this.child = null;
      this.ready = null;
    });
    return child;
  }

  _onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (process.env.CEMCP_DEBUG) process.stderr.write(`[mcp-recv] id=${msg.id} method=${msg.method || ""} err=${!!msg.error} pending=${this.pending.has(msg.id)}\n`);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
      }
    }
  }

  _send(o) {
    if (process.env.CEMCP_DEBUG) process.stderr.write(`[mcp-send] id=${o.id} method=${o.method} tool=${o.params?.name || ""}\n`);
    this.child.stdin.write(JSON.stringify(o) + "\n");
  }

  _rpc(method, params, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this._send({ jsonrpc: "2.0", id, method, params });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`MCP timeout: ${method}`));
        }
      }, timeoutMs);
    });
  }

  async ensure() {
    if (this.child && this.ready) return this.ready;
    this.ready = (async () => {
      this._spawn();
      await this._rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "chrome-eye-tools", version: "1" },
      }, 90000);
      this._send({ jsonrpc: "2.0", method: "notifications/initialized" });
    })();
    try { await this.ready; } catch (e) {
      this.ready = null;
      try { this.child?.kill("SIGTERM"); } catch {}
      this.child = null;
      throw e;
    }
    return this.ready;
  }

  /** Serialize: fn runs after all prior MCP work settles. */
  run(fn) {
    const task = this.queue.then(fn, fn);
    this.queue = task.catch(() => {});
    return task;
  }

  async rawCall(name, args = {}, timeoutMs = 60000) {
    await this.ensure();
    return this._rpc("tools/call", { name, arguments: args }, timeoutMs);
  }

  static textOf(result) {
    return (result?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  }

  static imageOf(result) {
    return (result?.content || []).find((c) => c.type === "image") || null;
  }

  /** Parse chrome-devtools-mcp list_pages markdown into [{id,title,url,selected}]. */
  static parsePages(text) {
    const pages = [];
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*(\d+):\s+(.*)$/);
      if (!m) continue;
      const rest = m[2];
      const selected = /\[selected\]\s*$/.test(rest);
      const urlMatch = rest.match(/\(([^()\s]+)\)\s*(\[selected\])?\s*$/);
      if (!urlMatch) continue;
      const title = rest.slice(0, urlMatch.index).trim();
      pages.push({ id: Number(m[1]), title, url: urlMatch[1], selected });
    }
    return pages;
  }

  static matchPage(pages, selectedUrl) {
    if (!selectedUrl) return null;
    const stripHash = (u) => { try { const x = new URL(u); x.hash = ""; return x.href; } catch { return u; } };
    const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };
    const pathOf = (u) => { try { return new URL(u).origin + new URL(u).pathname; } catch { return null; } };
    const want = stripHash(selectedUrl);
    return (
      pages.find((p) => stripHash(p.url) === want) ||
      pages.find((p) => pathOf(p.url) === pathOf(selectedUrl)) ||
      pages.find((p) => originOf(p.url) === originOf(selectedUrl)) ||
      null
    );
  }

  /**
   * Defensive parse of evaluate_script output text into a value.
   * chrome-devtools-mcp renders the script's return as a ```json fenced,
   * JSON-string-QUOTED value (because our scripts return JSON.stringify(...)
   * strings), e.g.: Script ran on page and returned:\n```json\n"{\"a\":1}"\n```
   * So: unwrap fence -> try parse -> if a string came back, parse again ->
   * brace-scan fallback -> unescape fallback -> {text}.
   */
  static parseEvalText(text, fallbackText) {
    let t = (text || "").trim();
    const fence = t.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
    if (fence) t = fence[1].trim();
    const attempt = (s) => { try { return JSON.parse(s); } catch {} return undefined; };
    let v = attempt(t);
    if (typeof v === "string") v = attempt(v) ?? v; // double-encoded: quoted JSON string
    if (v && typeof v === "object") return v;
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    if (a >= 0 && b > a) {
      const inner = t.slice(a, b + 1);
      v = attempt(inner);
      if (v && typeof v === "object") return v;
      const unesc = inner.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\\\/g, "\\");
      v = attempt(unesc);
      if (v && typeof v === "object") return v;
    }
    return { text: fallbackText ?? t };
  }
}

export default McpClient;
