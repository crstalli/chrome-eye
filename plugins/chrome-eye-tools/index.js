// ===========================================================================
// chrome-eye tools — direct Playwright CDP (no bridge, no panel, no SW relay)
// Connects to Chrome via CDP at 127.0.0.1:9223 for every tool call.
// tabId is a 0-based index into the list of usable pages (http/https first).
// ===========================================================================
import { chromium } from 'playwright';

import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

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
  async execute({ tabId, fullPage, quality }) {
    return withPage(tabId, async ({ page }) => {
      try {
        const screenshot = await page.screenshot({
          fullPage: fullPage ?? false,
          type: quality ? 'jpeg' : 'png',
          quality: quality,
        });
        return {
          data: screenshot.toString('base64'),
          mimeType: quality ? 'image/jpeg' : 'image/png',
          width: screenshot.width,
          height: screenshot.height,
          tabId: tabId ?? 0,
          url: page.url(),
        };
      } catch (e) {
        return { error: e.message, tabId: tabId ?? 0, url: page.url() };
      }
    });
  },
};

// ===========================================================================
// chrome-eye.readPage
// ===========================================================================
const readPageTool = {
  name: 'chrome-eye.readPage',
  description: 'Read the full HTML content of the current (or specified) tab. Returns the page HTML as a string.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        html: { type: 'string', description: 'Full page HTML' },
        url: { type: 'string', description: 'Page URL' },
        tabId: { type: 'number', description: 'Tab index read' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Read page failed: ${result.error}` : `Page HTML read (${result.html.length} chars) from tab ${result.tabId} (${result.url})`,
    }],
  },
  async execute({ tabId }) {
    return withPage(tabId, async ({ page }) => {
      try {
        const html = await page.content();
        return { html, url: page.url(), tabId: tabId ?? 0 };
      } catch (e) {
        return { error: e.message, tabId: tabId ?? 0, url: page.url() };
      }
    });
  },
};

// ===========================================================================
// chrome-eye.listTabs
// ===========================================================================
const listTabsTool = {
  name: 'chrome-eye.listTabs',
  description: 'List all open tabs/pages in the connected Chrome instance. Returns an array of tab info with index, URL, and title.',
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
              index: { type: 'number', description: 'Tab index' },
              url: { type: 'string', description: 'Page URL' },
              title: { type: 'string', description: 'Page title' },
            },
            additionalProperties: false,
          },
        },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `List tabs failed: ${result.error}` : `Found ${result.tabs.length} tabs`,
    }],
  },
  async execute() {
    const browser = await chromium.connectOverCDP(CDP_ENDPOINT);
    try {
      const contexts = browser.contexts();
      let allPages = [];
      for (const ctx of contexts) {
        for (const p of ctx.pages()) {
          allPages.push(p);
        }
      }
      const httpPages = allPages.filter(p => p.url().startsWith('http://') || p.url().startsWith('https://'));
      const otherPages = allPages.filter(p => !p.url().startsWith('http://') && !p.url().startsWith('https://'));
      const ordered = [...httpPages, ...otherPages];
      const tabs = await Promise.all(ordered.map(async (p, i) => ({
        index: i,
        url: p.url(),
        title: await p.title().catch(() => ''),
      })));
      return { tabs };
    } catch (e) {
      return { error: e.message, tabs: [] };
    } finally {
      await browser.close().catch(() => {});
    }
  },
};

// ===========================================================================
// chrome-eye.getElementRect
// ===========================================================================
const getElementRectTool = {
  name: 'chrome-eye.getElementRect',
  description: 'Get the bounding rectangle (position and size) of an element on the page, identified by a CSS selector.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
      selector: { type: 'string', description: 'CSS selector for the element' },
    },
    required: ['selector'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate relative to viewport' },
        y: { type: 'number', description: 'Y coordinate relative to viewport' },
        width: { type: 'number', description: 'Element width in pixels' },
        height: { type: 'number', description: 'Element height in pixels' },
        tabId: { type: 'number', description: 'Tab index used' },
        url: { type: 'string', description: 'Page URL' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Get element rect failed: ${result.error}` : `Element rect: ${result.width}x${result.height} at (${result.x}, ${result.y}) on tab ${result.tabId}`,
    }],
  },
  async execute({ tabId, selector }) {
    return withPage(tabId, async ({ page }) => {
      try {
        const handle = await page.waitForSelector(selector, { timeout: 5000 });
        if (!handle) throw new Error(`Element not found: ${selector}`);
        const box = await handle.boundingBox();
        if (!box) throw new Error(`Element has no bounding box: ${selector}`);
        return { ...box, tabId: tabId ?? 0, url: page.url() };
      } catch (e) {
        return { error: e.message, tabId: tabId ?? 0, url: page.url() };
      }
    });
  },
};

// ===========================================================================
// chrome-eye.click
// ===========================================================================
const clickTool = {
  name: 'chrome-eye.click',
  description: 'Click an element on the page identified by a CSS selector.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
      selector: { type: 'string', description: 'CSS selector for the element to click' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default: left)' },
      clickCount: { type: 'number', description: 'Number of clicks (default: 1)' },
      delay: { type: 'number', description: 'Delay between mousedown and mouseup in ms' },
    },
    required: ['selector'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean', description: 'Whether the click succeeded' },
        tabId: { type: 'number', description: 'Tab index used' },
        url: { type: 'string', description: 'Page URL' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Click failed: ${result.error}` : `Clicked ${result.selector} on tab ${result.tabId}`,
    }],
  },
  async execute({ tabId, selector, button = 'left', clickCount = 1, delay }) {
    return withPage(tabId, async ({ page }) => {
      try {
        await page.click(selector, { button, clickCount, delay });
        return { success: true, tabId: tabId ?? 0, url: page.url() };
      } catch (e) {
        return { success: false, error: e.message, tabId: tabId ?? 0, url: page.url() };
      }
    });
  },
};

// ===========================================================================
// chrome-eye.type
// ===========================================================================
const typeTool = {
  name: 'chrome-eye.type',
  description: 'Type text into an element on the page identified by a CSS selector.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
      selector: { type: 'string', description: 'CSS selector for the input element' },
      text: { type: 'string', description: 'Text to type' },
      delay: { type: 'number', description: 'Delay between keystrokes in ms' },
    },
    required: ['selector', 'text'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean', description: 'Whether typing succeeded' },
        tabId: { type: 'number', description: 'Tab index used' },
        url: { type: 'string', description: 'Page URL' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Type failed: ${result.error}` : `Typed into ${result.selector} on tab ${result.tabId}`,
    }],
  },
  async execute({ tabId, selector, text, delay }) {
    return withPage(tabId, async ({ page }) => {
      try {
        await page.fill(selector, text, { noWaitAfter: true });
        if (delay) {
          await page.keyboard.type(text, { delay });
        }
        return { success: true, tabId: tabId ?? 0, url: page.url() };
      } catch (e) {
        return { success: false, error: e.message, tabId: tabId ?? 0, url: page.url() };
      }
    });
  },
};

// ===========================================================================
// chrome-eye.navigate
// ===========================================================================
const navigateTool = {
  name: 'chrome-eye.navigate',
  description: 'Navigate the current (or specified) tab to a new URL.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
      url: { type: 'string', description: 'URL to navigate to' },
      waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'], description: 'Wait condition (default: load)' },
    },
    required: ['url'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean', description: 'Whether navigation succeeded' },
        url: { type: 'string', description: 'Final URL after navigation' },
        tabId: { type: 'number', description: 'Tab index used' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Navigate failed: ${result.error}` : `Navigated to ${result.url} on tab ${result.tabId}`,
    }],
  },
  async execute({ tabId, url, waitUntil = 'load' }) {
    return withPage(tabId, async ({ page }) => {
      try {
        await page.goto(url, { waitUntil });
        return { success: true, url: page.url(), tabId: tabId ?? 0 };
      } catch (e) {
        return { success: false, error: e.message, tabId: tabId ?? 0, url };
      }
    });
  },
};

// ===========================================================================
// chrome-eye.getPageText
// ===========================================================================
const getPageTextTool = {
  name: 'chrome-eye.getPageText',
  description: 'Extract all visible text content from the current (or specified) tab.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Extracted text content' },
        url: { type: 'string', description: 'Page URL' },
        tabId: { type: 'number', description: 'Tab index used' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Get page text failed: ${result.error}` : `Extracted ${result.text.length} chars from tab ${result.tabId} (${result.url})`,
    }],
  },
  async execute({ tabId }) {
    return withPage(tabId, async ({ page }) => {
      try {
        const text = await page.evaluate(() => document.body.innerText);
        return { text, url: page.url(), tabId: tabId ?? 0 };
      } catch (e) {
        return { error: e.message, tabId: tabId ?? 0, url: page.url() };
      }
    });
  },
};

// ===========================================================================
// chrome-eye.getPageContext
// ===========================================================================
const getPageContextTool = {
  name: 'chrome-eye.getPageContext',
  description: 'Get a structured summary of the page context including URL, title, meta description, headings, and interactive elements.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number', description: 'Tab index (defaults to first usable page)' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Page URL' },
        title: { type: 'string', description: 'Page title' },
        description: { type: 'string', description: 'Meta description' },
        headings: {
          type: 'array',
          items: { type: 'object', properties: { level: { type: 'number' }, text: { type: 'string' } } },
        },
        links: { type: 'number', description: 'Number of links' },
        buttons: { type: 'number', description: 'Number of buttons' },
        inputs: { type: 'number', description: 'Number of input fields' },
        forms: { type: 'number', description: 'Number of forms' },
        tabId: { type: 'number', description: 'Tab index used' },
        error: { type: 'string', description: 'Error message if failed' },
      },
      additionalProperties: false,
    },
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Get page context failed: ${result.error}` : `Page context for tab ${result.tabId} (${result.url}): ${result.title}, ${result.headings?.length || 0} headings, ${result.links} links, ${result.buttons} buttons, ${result.inputs} inputs`,
    }],
  },
  async execute({ tabId }) {
    return withPage(tabId, async ({ page }) => {
      try {
        const context = await page.evaluate(() => {
          const headings = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).map(h => ({
            level: parseInt(h.tagName[1]),
            text: h.innerText.trim(),
          }));
          return {
            url: window.location.href,
            title: document.title,
            description: document.querySelector('meta[name="description"]')?.getAttribute('content') || '',
            headings,
            links: document.querySelectorAll('a[href]').length,
            buttons: document.querySelectorAll('button').length,
            inputs: document.querySelectorAll('input,textarea,select').length,
            forms: document.querySelectorAll('form').length,
          };
        });
        return { ...context, tabId: tabId ?? 0 };
      } catch (e) {
        return { error: e.message, tabId: tabId ?? 0, url: page.url() };
      }
    });
  },
};

const allTools = [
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

export default class ChromeEyeToolsPlugin extends Service {
  static Config = z.object({}).default({});
  static inject = ['tools'];

  constructor(ctx, config) {
    super(ctx, 'chrome-eye-tools');
    console.error('[chrome-eye-tools] constructor called');
    
    // Register all tools
    console.error('[chrome-eye-tools] registering 9 tools');
    for (const tool of allTools) {
      ctx.tools.register(defineTool(tool));
    }
    console.error('[chrome-eye-tools] all 9 tools registered');
  }
}
