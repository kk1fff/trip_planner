import { test as base, expect, type APIRequestContext, type Page, type Locator } from '@playwright/test';
import zlib from 'node:zlib';

/** A flat 256x256 grey PNG, used for every map tile so screenshots are deterministic. */
function solidPng(r: number, g: number, b: number): Buffer {
  const size = 256;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const TILE = solidPng(0xe5, 0xe7, 0xeb);

/**
 * Makes the browser hermetic: the vector style host is refused (the app then falls back to its
 * raster layer), raster tiles are a flat colour, and any other off-origin request fails the test.
 */
export async function isolateNetwork(page: Page, offOrigin: string[]) {
  const appOrigin = new URL(process.env.BASE_URL ?? 'http://web:3001').origin;
  // One handler, exact hostname matching, no ordering dependencies.
  await page.route(
    (url) => url.protocol.startsWith('http') && url.origin !== appOrigin,
    (route) => {
      const { hostname } = new URL(route.request().url());
      if (hostname === 'tiles.openfreemap.org') return route.abort(); // app falls back to raster tiles
      if (hostname === 'tile.openstreetmap.org') return route.fulfill({ status: 200, contentType: 'image/png', body: TILE });
      offOrigin.push(route.request().url());
      return route.abort();
    }
  );
}

export type Api = {
  createProject(body?: Record<string, unknown>): Promise<{ id: string; name: string; [k: string]: unknown }>;
  post(path: string, body?: unknown): Promise<any>;
  put(path: string, body?: unknown): Promise<any>;
  get(path: string): Promise<any>;
};

/** Reads the project's current version token (what a client holds after loading the plan). */
async function versionHeaders(request: APIRequestContext, path: string): Promise<Record<string, string>> {
  // Content writes must say which version they are based on; session/checkpoint/branch calls need nothing.
  const m = /^\/api\/projects\/([\w-]+)(\/[^?]*)?/.exec(path);
  if (!m) return {};
  const rest = m[2] ?? '';
  if (/^\/(session|checkpoints)(\/|$)/.test(rest) || /\/branch$/.test(rest)) return {};
  const res = await request.get(`/api/projects/${m[1]}`);
  const token = res.headers()['x-project-version'];
  expect(token, `X-Project-Version on GET /api/projects/${m[1]}`).toBeTruthy();
  return { 'If-Match': token };
}

function api(request: APIRequestContext): Api {
  const json = async (res: Awaited<ReturnType<APIRequestContext['get']>>): Promise<any> => {
    expect(res.ok(), `${res.url()} -> ${res.status()}`).toBeTruthy();
    return res.json();
  };
  return {
    createProject: async (body = {}) => json(await request.post('/api/projects', { data: { name: 'E2E Trip', homeTimezone: 'Asia/Tokyo', dates: ['2026-04-01', '2026-04-02', '2026-04-03'], ...body } })),
    post: async (p, body = {}) => json(await request.post(p, { data: body, headers: await versionHeaders(request, p) })),
    put: async (p, body = {}) => json(await request.put(p, { data: body, headers: await versionHeaders(request, p) })),
    get: async (p) => json(await request.get(p)),
  };
}

export const test = base.extend<{ api: Api; offOrigin: string[] }>({
  offOrigin: async ({}, use) => {
    const list: string[] = [];
    await use(list);
  },
  page: async ({ page, offOrigin }, use) => {
    await isolateNetwork(page, offOrigin);
    await use(page);
    expect(offOrigin, 'the app must not call third-party hosts directly').toEqual([]);
  },
  api: async ({ request }, use) => use(api(request)),
});

export { expect };

/** Epoch ms for a wall-clock time in Asia/Tokyo (UTC+9, no DST). */
export const jst = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, min] = hhmm.split(':').map(Number);
  return Date.UTC(y, m - 1, d, h - 9, min);
};

export interface SeedBlock {
  topic: string;
  date: string;
  start: string;
  end: string;
  endDate?: string;
  [k: string]: unknown;
}

/** Seeds blocks through the REST API (times are Asia/Tokyo wall-clock). */
export async function seedBlocks(api: Api, projectId: string, blocks: SeedBlock[]) {
  const out: Array<{ id: string; topic: string }> = [];
  for (const { date, start, end, endDate, ...rest } of blocks) {
    out.push(
      await api.post(`/api/projects/${projectId}/blocks`, {
        startUtc: jst(date, start),
        endUtc: jst(endDate ?? date, end),
        ...rest,
      })
    );
  }
  return out;
}

/** Waits for the grid, the map and the live (SSE) connection. */
export async function openProject(page: Page, projectId: string) {
  await page.goto(`/p/${projectId}`);
  await expect(page.getByTestId('schedule-grid-body')).toBeVisible();
  await expect(page.getByTitle('Live SSE connected')).toBeAttached();
}

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const WRITE_TOOLS = new Set(['create_block', 'augment_block', 'delete_block', 'set_day_hotel', 'remove_day_hotel', 'build_full_plan', 'restore_project_version']);

export interface Mcp {
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  raw(name: string, args?: Record<string, unknown>): Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }>;
  close(): Promise<void>;
}

/** An MCP client speaking Streamable HTTP to the app, scoped by `?session=` or `?project=`. */
export async function connectMcp(scope: { sessionId?: string; projectId?: string }): Promise<Mcp> {
  const base = process.env.BASE_URL ?? 'http://web:3001';
  const q = scope.sessionId ? `session=${scope.sessionId}` : `project=${scope.projectId}`;
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?${q}`)));
  // Write tools need the version the agent last saw. Like a well-behaved agent, fetch the current
  // token first (the plan tools return it as `projectVersion`; here we read it over HTTP).
  let projectId = scope.projectId;
  const currentToken = async () => {
    if (!projectId) {
      const info = JSON.parse(((await client.callTool({ name: 'get_session_info', arguments: {} })) as any).content[0].text);
      projectId = info.resolved.projectId as string;
    }
    const res = await fetch(`${base}/api/projects/${projectId}`);
    return res.headers.get('x-project-version')!;
  };
  const raw = async (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({
      name,
      arguments: WRITE_TOOLS.has(name) && args.baseVersion === undefined ? { ...args, baseVersion: await currentToken() } : args,
    }) as any;
  return {
    raw,
    call: async (name, args = {}) => {
      const res = await raw(name, args);
      const text = res.content.find((c: { type: string }) => c.type === 'text')?.text ?? '';
      try {
        return JSON.parse(text);
      } catch {
        return { error: text };
      }
    },
    close: () => client.close(),
  };
}

/** Reads the session id from the MCP menu in the header. */
export async function readSessionId(page: Page): Promise<string> {
  await page.getByTestId('mcp-menu-btn').click();
  const id = (await page.getByTestId('session-key-value').textContent())!.trim();
  await page.keyboard.press('Escape');
  return id;
}

import type { Browser, BrowserContext } from '@playwright/test';

/**
 * A fresh browser profile (own cookies => own sessions) with the same network isolation as the `page`
 * fixture. Call `done()` at the end: it closes the context and fails on any third-party request.
 */
export async function newIsolatedContext(browser: Browser, opts: { storageState?: string } = {}): Promise<{ ctx: BrowserContext; page: Page; done: () => Promise<void> }> {
  const ctx = await browser.newContext({
    baseURL: process.env.BASE_URL ?? 'http://web:3001',
    viewport: { width: 1440, height: 900 },
    timezoneId: 'UTC',
    locale: 'en-US',
    colorScheme: 'light',
    ...opts,
  });
  const page = await ctx.newPage();
  const offOrigin: string[] = [];
  await isolateNetwork(page, offOrigin);
  return {
    ctx,
    page,
    done: async () => {
      await ctx.close();
      expect(offOrigin, 'the app must not call third-party hosts directly').toEqual([]);
    },
  };
}

/** A phone distance chip's box must contain its own text (a 0-width Leaflet icon holder once squeezed it to ~20px). */
export async function expectChipFits(chip: Locator) {
  const m = await chip.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const small = el.querySelector('small')!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el.firstChild!);
    const t = range.getBoundingClientRect();
    return { overflow: el.scrollWidth - el.clientWidth, left: Math.min(small.left, t.left) - r.left, right: r.right - Math.max(small.right, t.right) };
  });
  expect(m.overflow).toBeLessThanOrEqual(1);
  expect(m.left).toBeGreaterThanOrEqual(0);
  expect(m.right).toBeGreaterThanOrEqual(0);
}
