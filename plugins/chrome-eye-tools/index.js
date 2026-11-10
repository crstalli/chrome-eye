// ===========================================================================
// chrome-eye tools — direct Playwright CDP (no bridge, no panel, no SW relay)
// Connects to Chrome via CDP at 127.0.0.1:9223 for every tool call.
// tabId is a 0-based index into the list of usable pages (http/https first).
// ===========================================================================
import { chromium } from 'playwright';

const CDP_ENDPOINT = 'http://127.0.0.1:9223';

function mintId() {
  return `ce-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

// Connect to Chrome via CDP, locate the target page, create a CDP session,
// run the provided callback, then close the CDP connection (does not kill Chrome).
async function withPage(tabId, fn) {
  const browser = await chromium.connectOverCDP(CDP_ENDPOINT);
  try {
    const contexts = browser.contexts();
    let allPages = [];
    for (const ctx of contexts) {
      for (const p of ctx.pages()) {
        allPages.push(p);
      }
    }
    // Order: http/https pages first, then everything else
    const httpPages = allPages.filter(p => p.url().startsWith('http://') || p.url().startsWith('https://'));
    const otherPages = allPages.filter(p => !p.url().startsWith('http://') && !p.url().startsWith('https://'));
    const ordered = [...httpPages, ...otherPages];

    const index = tabId !== undefined ? Number(tabId) : 0;
    if (index < 0 || index >= ordered.length) {
      throw new Error(`No page at tab index ${index} (${ordered.length} pages available)`);
    }
    const page = ordered[index];
    const cdpSession = await page.context().newCDPSession(page);
    try {
      return await fn({ page, cdpSession });
    } finally {
      await cdpSession.detach().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

// ===========================================================================
// chrome-eye.screenshot
// ===========================================================================
const screenshotTool = {
  name: 'chrome-eye.screenshot',
  description: 'Capture a screenshot of the current (or specified) tab. Returns a base64-encoded PNG image. Use this to see what a page looks like before acting on it.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
      fullPage: { type: 'boolean', description: 'Capture the full page, not just the viewport (default false)' },
      quality: { type: 'number', description: 'JPEG quality 0-100 (only if format is jpeg)' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        data: { type: 'string', description: 'Base64-encoded image data' },
        mimeType: { type: 'string', description: 'Image MIME type (image/png or image/jpeg)' },
        width: { type: 'number', description: 'Screenshot width in pixels' },
        height: { type: 'number', description: 'Screenshot height in pixels' },
        tabId: { type: 'number', description: 'Tab index captured' },
        url: { type: 'string', description: 'Page URL' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error
        ? `Screenshot failed: ${result.error}`
        : `Screenshot captured: ${result.width}x${result.height} on tab ${result.tabId} (${result.url})`,
    }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(args.tabId, async ({ page, cdpSession }) => {
      const result = await cdpSession.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: args.fullPage === true,
      });
      return {
        data: result.data,
        mimeType: 'image/png',
        width: 0, // CDP doesn't return dimensions directly; page viewport can be queried if needed
        height: 0,
        tabId: args.tabId !== undefined ? args.tabId : 0,
        url: page.url(),
        error: undefined,
      };
    });
  },
};

// ===========================================================================
// chrome-eye.readPage
// ===========================================================================
const readPageTool = {
  name: 'chrome-eye.readPage',
  description: 'Read the full page content (title, URL, visible text, and HTML) from the current (or specified) tab. Use this to understand what is on a page before interacting with it.',
  parameters: {
    type: 'object',
    properties: {
      maxChars: { type: 'number', description: 'Maximum characters of HTML to return (default 100000)' },
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Page title' },
        url: { type: 'string', description: 'Page URL' },
        text: { type: 'string', description: 'Visible text content' },
        html: { type: 'string', description: 'Page HTML (truncated to maxChars)' },
        tabId: { type: 'number', description: 'Tab index' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error
        ? `readPage failed: ${result.error}`
        : `Page "${result.title}" (${result.url}): ${result.text?.slice(0, 500)}${result.text && result.text.length > 500 ? '...' : ''}`,
    }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(args.tabId, async ({ page }) => {
      const data = await page.evaluate((maxChars) => {
        const body = document.body;
        return {
          title: document.title,
          url: window.location.href,
          text: body ? body.innerText : '',
          html: document.documentElement.outerHTML,
        };
      }, args.maxChars || 100000);

      if (data.html && data.html.length > (args.maxChars || 100000)) {
        data.html = data.html.slice(0, args.maxChars) + '\n...(truncated)';
      }

      return {
        title: data.title,
        url: data.url,
        text: data.text || '',
        html: data.html || '',
        tabId: args.tabId !== undefined ? args.tabId : 0,
        error: undefined,
      };
    });
  },
};

// ===========================================================================
// chrome-eye.listTabs
// ===========================================================================
const listTabsTool = {
  name: 'chrome-eye.listTabs',
  description: 'List all open Chrome tabs with their index (tabId), URL, and title. Use tabId to target a specific tab in other tools.',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        tabs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              tabId: { type: 'number', description: 'Zero-based tab index' },
              url: { type: 'string', description: 'Page URL' },
              title: { type: 'string', description: 'Page title' },
              type: { type: 'string', description: 'Page type' },
            },
            additionalProperties: false,
          },
        },
        count: { type: 'number', description: 'Number of tabs' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error
        ? `listTabs failed: ${result.error}`
        : `Found ${result.count} tab(s):\n${result.tabs.map(t => `  [${t.tabId}] ${t.title} — ${t.url}`).join('\n')}`,
    }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(undefined, async ({ page, cdpSession }) => {
      // Use CDP Target.getTargets to list all targets including those not yet in Playwright
      const targets = await cdpSession.send('Target.getTargets');
      const tabs = targets.targetInfos
        .filter(t => t.type === 'page')
        .map((t, i) => ({
          tabId: i,
          url: t.url,
          title: t.title,
          type: t.type,
        }));
      return {
        tabs,
        count: tabs.length,
        error: undefined,
      };
    });
  },
};

// ===========================================================================
// chrome-eye.getElementRect
// ===========================================================================
const getElementRectTool = {
  name: 'chrome-eye.getElementRect',
  description: 'Get the screen coordinates of an element on the page. Returns {x, y, width, height} for the matched element. Use this to locate clickable elements on a screenshot.',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: 'CSS selector for the element' },
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    required: ['selector'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate (top-left)' },
        y: { type: 'number', description: 'Y coordinate (top-left)' },
        width: { type: 'number', description: 'Element width in pixels' },
        height: { type: 'number', description: 'Element height in pixels' },
        tabId: { type: 'number', description: 'Tab index the element belongs to' },
        found: { type: 'boolean', description: 'Whether the element was found' },
        error: { type: 'string', description: 'Error message if not found' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.found
        ? `Element found: (${result.x}, ${result.y}) ${result.width}x${result.height}px on tab ${result.tabId}`
        : `Element not found: ${result.error || 'selector not found'}`,
    }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(args.tabId, async ({ page }) => {
      const r = await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        if (!el) return { found: false };
        const b = el.getBoundingClientRect();
        return { found: true, x: b.x, y: b.y, width: b.width, height: b.height };
      }, args.selector);
      return {
        x: r.x || 0,
        y: r.y || 0,
        width: r.width || 0,
        height: r.height || 0,
        tabId: args.tabId !== undefined ? args.tabId : 0,
        found: r.found !== false,
        error: r.found ? undefined : 'selector not found',
      };
    });
  },
};

// ===========================================================================
// chrome-eye.click
// ===========================================================================
const clickTool = {
  name: 'chrome-eye.click',
  description: 'Click an element on the page by CSS selector. Use getElementRect or screenshot first to find the right selector.',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: 'CSS selector for the element to click' },
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    required: ['selector'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        matched: { type: 'boolean', description: 'Whether the element was found and clicked' },
        selector: { type: 'string', description: 'Selector that was clicked' },
        tabId: { type: 'number', description: 'Tab index' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.matched
        ? `Clicked "${result.selector}" on tab ${result.tabId}`
        : `Click failed: ${result.error || 'element not found'}`,
    }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(args.tabId, async ({ page }) => {
      let matched = false;
      let error;
      try {
        const count = await page.locator(args.selector).count();
        if (count > 0) {
          await page.click(args.selector);
          matched = true;
        } else {
          error = 'element not found';
        }
      } catch (err) {
        error = err.message;
      }
      return {
        matched,
        selector: args.selector,
        tabId: args.tabId !== undefined ? args.tabId : 0,
        error,
      };
    });
  },
};

// ===========================================================================
// chrome-eye.type
// ===========================================================================
const typeTool = {
  name: 'chrome-eye.type',
  description: 'Type text into an input or textarea element by CSS selector. Optionally clear the field first.',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: 'CSS selector for the input element' },
      text: { type: 'string', description: 'Text to type' },
      clear: { type: 'boolean', description: 'Clear the field before typing (default true)' },
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    required: ['selector', 'text'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        matched: { type: 'boolean', description: 'Whether the element was found and typed into' },
        tag: { type: 'string', description: 'HTML tag of the element' },
        valueLen: { type: 'number', description: 'Length of value after typing' },
        value: { type: 'string', description: 'The resulting value (first 200 chars)' },
        tabId: { type: 'number', description: 'Tab index' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.matched
        ? `Typed into <${result.tag}> (${result.valueLen} chars) on tab ${result.tabId}: "${result.value?.slice(0, 100)}${result.value && result.value.length > 100 ? '...' : ''}"`
        : `Type failed: ${result.error || 'selector not found'}`,
    }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(args.tabId, async ({ page }) => {
      let matched = false;
      let tag = '';
      let valueLen = 0;
      let value = '';
      let error;

      try {
        const count = await page.locator(args.selector).count();
        if (count > 0) {
          const el = page.locator(args.selector).first();
          tag = await el.evaluate(e => e.tagName);
          if (args.clear !== false) {
            await el.fill('');
          }
          await el.type(args.text);
          valueLen = await el.evaluate(e => e.value.length);
          value = await el.evaluate(e => e.value.slice(0, 200));
          matched = true;
        } else {
          error = 'element not found';
        }
      } catch (err) {
        error = err.message;
      }

      return {
        matched,
        tag: tag || '',
        valueLen,
        value,
        tabId: args.tabId !== undefined ? args.tabId : 0,
        error,
      };
    });
  },
};

// ===========================================================================
// chrome-eye.navigate
// ===========================================================================
const navigateTool = {
  name: 'chrome-eye.navigate',
  description: 'Navigate the current (or specified) tab to a URL. Returns the from and to URLs. Use chrome-eye.screenshot after navigating to see the new page.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'URL to navigate to (http:// or https://)' },
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    required: ['url'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Previous URL' },
        to: { type: 'string', description: 'New URL' },
        tabId: { type: 'number', description: 'Tab index' },
        note: { type: 'string', description: 'Note about navigation state' },
        error: { type: 'string', description: 'Error message' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.from
        ? `Navigated tab ${result.tabId}: ${result.from} → ${result.to}`
        : `Navigate failed: ${result.error || 'unknown error'}`,
    }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(args.tabId, async ({ page }) => {
      const from = page.url();
      let note = '';
      try {
        await page.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        note = 'loaded';
      } catch (err) {
        note = `navigation may have failed: ${err.message}`;
      }
      const to = page.url();
      return {
        from,
        to,
        tabId: args.tabId !== undefined ? args.tabId : 0,
        note,
        error: undefined,
      };
    });
  },
};

// ===========================================================================
// chrome-eye.getPageText
// ===========================================================================
const getPageTextTool = {
  name: 'chrome-eye.getPageText',
  description: 'Extract visible text content from the current page. Normalizes whitespace and caps at maxChars. Use this when you need the page text but not a screenshot.',
  parameters: {
    type: 'object',
    properties: {
      maxChars: { type: 'number', description: 'Maximum characters to return (default 10000)' },
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Visible page text' },
        length: { type: 'number', description: 'Length of text returned' },
        truncated: { type: 'boolean', description: 'Whether text was truncated' },
        url: { type: 'string', description: 'Page URL' },
        title: { type: 'string', description: 'Page title' },
        tabId: { type: 'number', description: 'Tab index' },
        error: { type: 'string', description: 'Error message' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.text
        ? `Page text (${result.length} chars): ${result.text.slice(0, 2000)}${result.text.length > 2000 ? '\n...(more)' : ''}${result.truncated ? '\n*(truncated)*' : ''}`
        : `getPageText failed: ${result.error || 'unknown error'}`,
    }],
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(args.tabId, async ({ page }) => {
      const data = await page.evaluate(() => ({
        text: document.body ? document.body.innerText : '',
        url: window.location.href,
        title: document.title,
      }));

      let text = data.text || '';
      const maxChars = args.maxChars || 10000;
      const truncated = text.length > maxChars;
      if (truncated) {
        text = text.slice(0, maxChars);
      }

      return {
        text,
        length: text.length,
        truncated,
        url: data.url,
        title: data.title,
        tabId: args.tabId !== undefined ? args.tabId : 0,
        error: undefined,
      };
    });
  },
};

// ===========================================================================
// chrome-eye.getPageContext
// ===========================================================================
const getPageContextTool = {
  name: 'chrome-eye.getPageContext',
  description: 'Extract structured context from the current (or specified) tab: headings, links, forms, tables, meta data, and visible text. This gives the model a rich understanding of the page similar to Gemini\'s page reading. Use chrome-eye.listTabs to find tab IDs.',
  parameters: {
    type: 'object',
    properties: {
      maxChars: { type: 'number', description: 'Maximum characters of visible text (default 50000)' },
      maxLinks: { type: 'number', description: 'Maximum links to return (default 50)' },
      maxHeadings: { type: 'number', description: 'Maximum headings to return (default 30)' },
      maxForms: { type: 'number', description: 'Maximum forms to return (default 10)' },
      maxTables: { type: 'number', description: 'Maximum tables to return (default 5)' },
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        context: { type: 'object', description: 'Structured page context with headings, links, forms, tables, meta, and text' },
        url: { type: 'string', description: 'Page URL' },
        title: { type: 'string', description: 'Page title' },
        tabId: { type: 'number', description: 'Tab index' },
        error: { type: 'string', description: 'Error message' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => {
      if (result.error) return [{ type: 'text', text: `getPageContext failed: ${result.error}` }];
      const c = result.context || {};
      const parts = [];
      if (result.title) parts.push(`**${result.title}**`);
      if (result.url) parts.push(`URL: ${result.url}`);
      if (c.headings?.length) {
        parts.push('\n## Headings:');
        c.headings.forEach(h => parts.push(`  ${'  '.repeat(h.level - 1)}- ${h.text}`));
      }
      if (c.links?.length) {
        parts.push(`\n## Links (${c.links.length}):`);
        c.links.forEach(l => parts.push(`  - [${l.text}](${l.url})`));
      }
      if (c.forms?.length) {
        parts.push(`\n## Forms (${c.forms.length}):`);
        c.forms.forEach(f => {
          parts.push(`  - Form: ${f.action || '(no action)'} [${f.method}]`);
          f.fields.forEach(fi => parts.push(`    - <${fi.tag}> name="${fi.name}" type="${fi.type}"${fi.required ? ' required' : ''}${fi.placeholder ? ` placeholder="${fi.placeholder}"` : ''}`));
        });
      }
      if (c.tables?.length) {
        parts.push(`\n## Tables (${c.tables.length}):`);
        c.tables.forEach((t, i) => {
          parts.push(`  - Table ${i + 1}: ${t.totalRows} rows x ${t.totalCols} cols`);
          if (t.headers.length) parts.push(`    Headers: ${t.headers.join(', ')}`);
        });
      }
      if (c.text) {
        parts.push(`\n## Text:\n${c.text.slice(0, 2000)}${c.text.length > 2000 ? '\n...' : ''}`);
      }
      return [{ type: 'text', text: parts.join('\n') }];
    },
  },
  isConcurrencySafe: () => false,
  async execute(args) {
    return withPage(args.tabId, async ({ page }) => {
      const context = await page.evaluate(({ maxChars, maxLinks, maxHeadings, maxForms, maxTables }) => {
        const body = document.body;
        const getText = () => body ? body.innerText : '';

        // Headings
        const headings = [];
        for (let level = 1; level <= 6; level++) {
          const els = document.querySelectorAll(`h${level}`);
          els.forEach(el => {
            const t = el.textContent.trim();
            if (t) headings.push({ level, text: t });
          });
        }

        // Links
        const links = [];
        document.querySelectorAll('a[href]').forEach(a => {
          const t = a.textContent.trim();
          const u = a.href;
          if (t || u) links.push({ text: t, url: u });
        });

        // Meta
        const meta = {};
        document.querySelectorAll('meta').forEach(m => {
          const name = m.getAttribute('name') || m.getAttribute('property');
          const content = m.getAttribute('content');
          if (name && content) meta[name] = content;
        });

        // Forms
        const forms = [];
        document.querySelectorAll('form').forEach(f => {
          const fields = [];
          f.querySelectorAll('input, textarea, select').forEach(fi => {
            fields.push({
              tag: fi.tagName.toLowerCase(),
              name: fi.name || '',
              type: fi.type || '',
              required: fi.required,
              placeholder: fi.placeholder || '',
            });
          });
          forms.push({
            action: f.action || '',
            method: f.method || 'GET',
            fields,
          });
        });

        // Tables
        const tables = [];
        document.querySelectorAll('table').forEach(t => {
          const rows = t.querySelectorAll('tr');
          let totalCols = 0;
          rows.forEach(r => {
            const cols = r.querySelectorAll('th, td');
            if (cols.length > totalCols) totalCols = cols.length;
          });
          const headers = [];
          const headerRow = t.querySelector('tr');
          if (headerRow) {
            headerRow.querySelectorAll('th').forEach(h => headers.push(h.textContent.trim()));
          }
          tables.push({
            totalRows: rows.length,
            totalCols,
            headers,
          });
        });

        return {
          headings: headings.slice(0, maxHeadings),
          links: links.slice(0, maxLinks),
          meta,
          forms: forms.slice(0, maxForms),
          tables: tables.slice(0, maxTables),
          text: getText().slice(0, maxChars),
        };
      }, { maxChars: args.maxChars || 50000, maxLinks: args.maxLinks || 50, maxHeadings: args.maxHeadings || 30, maxForms: args.maxForms || 10, maxTables: args.maxTables || 5 });

      return {
        context,
        url: page.url(),
        title: page.title() || '',
        tabId: args.tabId !== undefined ? args.tabId : 0,
        error: undefined,
      };
    });
  },
};

// ===========================================================================
// Plugin registration
// ===========================================================================
const TOOLS = [
  screenshotTool,
  readPageTool,
  listTabsTool,
  getElementRectTool,
  clickTool,
  typeTool,
  navigateTool,
  getPageTextTool,
  getPageContextTool,
];

export default class ChromeEyeToolsPlugin {
  constructor(ctx) {
    this.ctx = ctx;
    this.tools = TOOLS;
  }

  async setup() {
    for (const tool of this.tools) {
      this.ctx.mintTool(tool);
    }
  }

  async teardown() {
    for (const tool of this.tools) {
      this.ctx.unmintTool?.(tool.name);
    }
  }
}