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
  return Math.random().toString(36).slice(2, 10);
}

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
    const httpPages = allPages.filter(p => p.url().startsWith('http://') || p.url().startsWith('https://'));
    const otherPages = allPages.filter(p => !p.url().startsWith('http://') && !p.url().startsWith('https://'));
    const ordered = [...httpPages, ...otherPages];
    const idx = typeof tabId === 'number' && tabId >= 0 && tabId < ordered.length ? tabId : 0;
    const page = ordered[idx];
    if (!page) throw new Error('no usable page found');
    return await fn({ page });
  } finally {
    await browser.close().catch(() => {});
  }
}

// ===========================================================================
// chrome-eye.screenshot
// ===========================================================================
const screenshotTool = defineTool({
  name: 'chrome-eye.screenshot',
  description: 'Capture a screenshot of the current (or specified) tab. Returns a base64-encoded PNG image. Use this to see what a page looks like before acting on it.',
  parameters: z.object({
    tabId: z.number().int().nonnegative().optional().describe('Tab index (defaults to first usable page)'),
    fullPage: z.boolean().optional().describe('Capture the full page, not just the viewport (default false)'),
    quality: z.number().int().min(0).max(100).optional().describe('JPEG quality 0-100 (only if format is jpeg)'),
  }),
  output: {
    schema: z.object({
      data: z.string().describe('Base64-encoded image data'),
      mimeType: z.string().describe('Image MIME type (image/png or image/jpeg)'),
      width: z.number().describe('Screenshot width in pixels'),
      height: z.number().describe('Screenshot height in pixels'),
      tabId: z.number().describe('Tab index captured'),
      url: z.string().describe('Page URL'),
      error: z.string().optional().describe('Error message if failed'),
    }),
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
});

// ===========================================================================
// chrome-eye.readPage
// ===========================================================================
const readPageTool = defineTool({
  name: 'chrome-eye.readPage',
  description: 'Read the full HTML content of the current (or specified) tab. Returns the page HTML as a string.',
  parameters: z.object({
    tabId: z.number().int().nonnegative().optional().describe('Tab index (defaults to first usable page)'),
  }),
  output: {
    schema: z.object({
      html: z.string().describe('Full page HTML'),
      url: z.string().describe('Page URL'),
      tabId: z.number().describe('Tab index read'),
      error: z.string().optional().describe('Error message if failed'),
    }),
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
});

// ===========================================================================
// chrome-eye.listTabs
// ===========================================================================
const listTabsTool = defineTool({
  name: 'chrome-eye.listTabs',
  description: 'List all open tabs/pages in the connected Chrome instance. Returns an array of tab info with index, URL, and title.',
  parameters: z.object({}),
  output: {
    schema: z.object({
      tabs: z.array(z.object({
        index: z.number().describe('Tab index'),
        url: z.string().describe('Page URL'),
        title: z.string().describe('Page title'),
      })),
      error: z.string().optional().describe('Error message if failed'),
    }),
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
});

// ===========================================================================
// chrome-eye.getElementRect
// ===========================================================================
const getElementRectTool = defineTool({
  name: 'chrome-eye.getElementRect',
  description: 'Get the bounding rectangle (position and size) of an element on the page, identified by a CSS selector.',
  parameters: z.object({
    tabId: z.number().int().nonnegative().optional().describe('Tab index (defaults to first usable page)'),
    selector: z.string().describe('CSS selector for the element'),
  }),
  output: {
    schema: z.object({
      x: z.number().describe('X coordinate relative to viewport'),
      y: z.number().describe('Y coordinate relative to viewport'),
      width: z.number().describe('Element width in pixels'),
      height: z.number().describe('Element height in pixels'),
      tabId: z.number().describe('Tab index used'),
      url: z.string().describe('Page URL'),
      error: z.string().optional().describe('Error message if failed'),
    }),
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
});

// ===========================================================================
// chrome-eye.click
// ===========================================================================
const clickTool = defineTool({
  name: 'chrome-eye.click',
  description: 'Click an element on the page identified by a CSS selector.',
  parameters: z.object({
    tabId: z.number().int().nonnegative().optional().describe('Tab index (defaults to first usable page)'),
    selector: z.string().describe('CSS selector for the element to click'),
    button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button (default: left)'),
    clickCount: z.number().int().positive().optional().describe('Number of clicks (default: 1)'),
    delay: z.number().int().nonnegative().optional().describe('Delay between mousedown and mouseup in ms'),
  }),
  output: {
    schema: z.object({
      success: z.boolean().describe('Whether the click succeeded'),
      tabId: z.number().describe('Tab index used'),
      url: z.string().describe('Page URL'),
      error: z.string().optional().describe('Error message if failed'),
    }),
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Click failed: ${result.error}` : `Clicked on tab ${result.tabId}`,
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
});

// ===========================================================================
// chrome-eye.type
// ===========================================================================
const typeTool = defineTool({
  name: 'chrome-eye.type',
  description: 'Type text into an element on the page identified by a CSS selector.',
  parameters: z.object({
    tabId: z.number().int().nonnegative().optional().describe('Tab index (defaults to first usable page)'),
    selector: z.string().describe('CSS selector for the input element'),
    text: z.string().describe('Text to type'),
    delay: z.number().int().nonnegative().optional().describe('Delay between keystrokes in ms'),
  }),
  output: {
    schema: z.object({
      success: z.boolean().describe('Whether typing succeeded'),
      tabId: z.number().describe('Tab index used'),
      url: z.string().describe('Page URL'),
      error: z.string().optional().describe('Error message if failed'),
    }),
    render: (_args, result) => [{
      type: 'text',
      text: result.error ? `Type failed: ${result.error}` : `Typed into element on tab ${result.tabId}`,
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
});

// ===========================================================================
// chrome-eye.navigate
// ===========================================================================
const navigateTool = defineTool({
  name: 'chrome-eye.navigate',
  description: 'Navigate the current (or specified) tab to a new URL.',
  parameters: z.object({
    tabId: z.number().int().nonnegative().optional().describe('Tab index (defaults to first usable page)'),
    url: z.string().describe('URL to navigate to'),
    waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle']).optional().describe('Wait condition (default: load)'),
  }),
  output: {
    schema: z.object({
      success: z.boolean().describe('Whether navigation succeeded'),
      url: z.string().describe('Final URL after navigation'),
      tabId: z.number().describe('Tab index used'),
      error: z.string().optional().describe('Error message if failed'),
    }),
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
});

// ===========================================================================
// chrome-eye.getPageText
// ===========================================================================
const getPageTextTool = defineTool({
  name: 'chrome-eye.getPageText',
  description: 'Extract all visible text content from the current (or specified) tab.',
  parameters: z.object({
    tabId: z.number().int().nonnegative().optional().describe('Tab index (defaults to first usable page)'),
  }),
  output: {
    schema: z.object({
      text: z.string().describe('Extracted text content'),
      url: z.string().describe('Page URL'),
      tabId: z.number().describe('Tab index used'),
      error: z.string().optional().describe('Error message if failed'),
    }),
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
});

// ===========================================================================
// chrome-eye.getPageContext
// ===========================================================================
const getPageContextTool = defineTool({
  name: 'chrome-eye.getPageContext',
  description: 'Get a structured summary of the page context including URL, title, meta description, headings, and interactive elements.',
  parameters: z.object({
    tabId: z.number().int().nonnegative().optional().describe('Tab index (defaults to first usable page)'),
  }),
  output: {
    schema: z.object({
      url: z.string().describe('Page URL'),
      title: z.string().describe('Page title'),
      description: z.string().describe('Meta description'),
      headings: z.array(z.object({
        level: z.number(),
        text: z.string(),
      })),
      links: z.number().describe('Number of links'),
      buttons: z.number().describe('Number of buttons'),
      inputs: z.number().describe('Number of input fields'),
      forms: z.number().describe('Number of forms'),
      tabId: z.number().describe('Tab index used'),
      error: z.string().optional().describe('Error message if failed'),
    }),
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
});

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
      ctx.tools.register(tool);
    }
    console.error('[chrome-eye-tools] all tools registered');
  }
}
