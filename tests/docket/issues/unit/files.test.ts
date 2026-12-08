// Files on boards: uploads known by their bytes and served only to a board's readers, Linear's uploads fetched with the
// board's key from Linear's host alone (never followed elsewhere) and cached, uploads on a synced board sent to Linear
// as the issue's attachment, and the names people go by.
import { afterAll, describe, expect, test } from 'bun:test';
import { proof } from '@agentlab/platform/auth';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '#docket/src/app.ts';
import { createBoard, setMember } from '#docket/src/boards.ts';
import { issues } from '#docket/src/db/schema.ts';
import { FileStore, safeName, sniff } from '#docket/src/files.ts';
import { createIssue, linksOf } from '#docket/src/issues.ts';
import type { LinearDeps } from '#docket/src/linear/sync.ts';
import { displayName, setHandle } from '#docket/src/people.ts';
import { ADA, OMAR, SARA, person, teamBoard, world, type World } from '../../support/helpers.ts';
import { boardOf, connected, ME } from '../../support/linear-fake.ts';

const KEY = new Uint8Array(32).fill(7);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode('%PDF-1.7\n...');
const SHOT = 'https://uploads.linear.app/org-1/a1/shot.png';

const temps: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'docket-files-'));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function as(email: string): Record<string, string> {
  return { 'x-agentlab-user': email, 'x-agentlab-proof': proof(KEY, email, '', '') };
}

// Linear's file host and its storage, as fetch reaches them: each request recorded.
class FakeHost {
  readonly asked: { url: string; method: string; headers: Record<string, string>; size: number }[] = [];
  readonly files = new Map<string, () => Response>();

  readonly fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = init?.body;
    const size = body instanceof Uint8Array ? body.length : 0;
    this.asked.push({ url, method: init?.method ?? 'GET', headers, size });
    if (init?.method === 'PUT') return Promise.resolve(new Response(null, { status: 200 }));
    const file = this.files.get(url);
    return Promise.resolve(file ? file() : new Response('not found', { status: 404 }));
  }) as typeof fetch;
}

function app(w: World, linear: LinearDeps, files: FileStore): FastifyInstance {
  return buildApp(w.ctx, { trust: () => ({ key: KEY, publishedOwner: '', allowNone: false }), linear, files });
}

async function send(a: FastifyInstance, email: string, query: string, bytes: Uint8Array, type = 'image/png') {
  const res = await a.inject({
    method: 'POST',
    url: `/api/docket/upload?${query}`,
    headers: { ...as(email), 'content-type': type },
    payload: Buffer.from(bytes),
  });
  return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
}

async function fetchFile(a: FastifyInstance, email: string, url: string) {
  const res = await a.inject({ method: 'GET', url, headers: as(email) });
  return { status: res.statusCode, headers: res.headers, bytes: res.rawPayload, text: res.body };
}

describe('what a file is', () => {
  test('known by its first bytes: images and PDFs, never SVG or HTML', () => {
    expect(sniff(PNG)).toBe('image/png');
    expect(sniff(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniff(new TextEncoder().encode('GIF89a...'))).toBe('image/gif');
    expect(sniff(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniff(new TextEncoder().encode('\0\0\0\u0018ftypheic'))).toBe('image/heic');
    expect(sniff(new TextEncoder().encode('\0\0\0\u0018ftypavif'))).toBe('image/avif');
    expect(sniff(PDF)).toBe('application/pdf');
    expect(sniff(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
    expect(sniff(new TextEncoder().encode('<!doctype html><script>'))).toBeUndefined();
  });

  test('its name loses folders, brackets and control characters, and takes the extension its bytes have', () => {
    expect(safeName('../../etc/passwd', 'image/png')).toBe('passwd.png');
    expect(safeName('C:\\Users\\me\\shot [1].svg', 'image/png')).toBe('shot 1.png');
    expect(safeName('a\u0000b\n"c".pdf', 'application/pdf')).toBe('abc.pdf');
    expect(safeName('', 'image/jpeg')).toBe('image.jpg');
    expect(safeName('.pdf', 'application/pdf')).toBe('document.pdf');
  });
});

describe('uploads', () => {
  test('an image goes up as Markdown and comes back to the board’s readers only, never to be rendered as a page', async () => {
    const w = world();
    await teamBoard(w);
    const a = app(w, { secrets: temp(), api: () => ({}) as never }, new FileStore(temp()));
    const up = await send(a, OMAR, 'board=ENG&name=Screen%20Shot.HEIC', PNG, 'application/octet-stream');
    expect(up.status).toBe(200);
    const id = String(up.body['id']);
    expect(up.body).toEqual({
      id,
      name: 'Screen Shot.png',
      type: 'image/png',
      size: PNG.length,
      url: `/api/docket/attachment?id=${id}`,
      markdown: `![Screen Shot.png](/api/docket/attachment?id=${id})`,
      attached: false,
    });
    const got = await fetchFile(a, SARA, String(up.body['url']));
    expect(got.status).toBe(200);
    expect([...got.bytes]).toEqual([...PNG]);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.headers['content-disposition']).toBe(
      'inline; filename="Screen Shot.png"; filename*=UTF-8\'\'Screen%20Shot.png',
    );
    expect(got.headers['content-security-policy']).toContain('sandbox');
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect((await fetchFile(a, ADA, String(up.body['url']))).status).toBe(404); // an admin not on the board
    expect((await fetchFile(a, SARA, '/api/docket/attachment?id=../../etc')).status).toBe(400);
    expect((await fetchFile(a, SARA, `/api/docket/attachment?id=${'0'.repeat(32)}`)).status).toBe(404);
  });

  test('a PDF is a link; anything else, an empty file or one too large is refused, whatever its type says', async () => {
    const w = world();
    await teamBoard(w);
    const a = app(w, { secrets: temp(), api: () => ({}) as never }, new FileStore(temp()));
    const pdf = await send(a, SARA, 'board=ENG&name=spec', PDF, 'application/pdf');
    expect(pdf.body['markdown']).toBe(`[spec.pdf](/api/docket/attachment?id=${String(pdf.body['id'])})`);
    const svg = new TextEncoder().encode('<svg onload="alert(1)"/>');
    expect((await send(a, SARA, 'board=ENG&name=x.png', svg, 'image/png')).status).toBe(415);
    expect((await send(a, SARA, 'board=ENG', new Uint8Array(), 'image/png')).status).toBe(400);
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(PNG);
    expect((await send(a, SARA, 'board=ENG', big)).status).toBe(413);
    expect((await send(a, ADA, 'board=ENG', PNG)).status).toBe(404); // not on the board
    expect((await send(a, SARA, 'board=NOPE', PNG)).status).toBe(404);
  });

  test('an upload carried to another board with its issue is read there too', async () => {
    const w = world();
    const eng = await teamBoard(w);
    const a = app(w, { secrets: temp(), api: () => ({}) as never }, new FileStore(temp()));
    const up = await send(a, SARA, 'board=ENG', PNG);
    const url = String(up.body['url']);
    const ops = createBoard(w.ctx, person(OMAR), 'team', 'OPS', 'Ops');
    await setMember(w.ctx, person(OMAR), ops.id, ADA, 'viewer');
    expect((await fetchFile(a, ADA, url)).status).toBe(404);
    await createIssue(w.ctx, person(OMAR), ops, { title: 'Moved here', body: `See ${String(up.body['markdown'])}` });
    expect((await fetchFile(a, ADA, url)).status).toBe(200);
    expect(eng.id).not.toBe(ops.id);
  });
});

describe('Linear’s uploads', () => {
  async function synced() {
    const s = await connected();
    const host = new FakeHost();
    s.deps.fetch = host.fetch;
    const store = new FileStore(temp());
    await createIssue(s.w.ctx, person(SARA), boardOf(s.w, s.board), { title: 'From Linear', body: `![](${SHOT})` });
    return { ...s, host, store, a: app(s.w, s.deps, store) };
  }
  // the board's one issue says this now
  const describes = (w: World, body: string) => {
    w.ctx.db.update(issues).set({ body }).run();
  };
  const route = (url: string) => `/api/docket/file?board=ENG&url=${encodeURIComponent(url)}`;

  test('fetched once with the board’s key from Linear’s host, then served from the cache to the board’s readers', async () => {
    const { a, host } = await synced();
    host.files.set(SHOT, () => new Response(PNG));
    const first = await fetchFile(a, OMAR, route(SHOT));
    expect(first.status).toBe(200);
    expect([...first.bytes]).toEqual([...PNG]);
    expect(first.headers['content-type']).toBe('image/png');
    expect(host.asked).toEqual([{ url: SHOT, method: 'GET', headers: { authorization: 'lin_api_good' }, size: 0 }]);
    expect((await fetchFile(a, SARA, route(SHOT))).status).toBe(200);
    expect(host.asked).toHaveLength(1);
    expect((await fetchFile(a, ADA, route(SHOT))).status).toBe(404);
  });

  test('only an address of Linear’s upload host that the board shows: nothing else is ever fetched', async () => {
    const { a, host } = await synced();
    for (const url of [
      'http://uploads.linear.app/org-1/a1/shot.png',
      'https://uploads.linear.app.evil.example/x',
      'https://evil.example/uploads.linear.app/x',
      'https://user@uploads.linear.app/org-1/a1/shot.png',
      'https://uploads.linear.app:8443/org-1/a1/shot.png',
      'file:///etc/passwd',
      'http://169.254.169.254/latest/meta-data',
      'not a url',
    ]) {
      expect([url, (await fetchFile(a, SARA, route(url))).status]).toEqual([url, 400]);
    }
    expect((await fetchFile(a, SARA, route('https://uploads.linear.app/org-1/other.png'))).status).toBe(404);
    expect(host.asked).toEqual([]);
  });

  test('a redirect is followed on Linear’s host alone, with the key never sent elsewhere', async () => {
    const { a, host, w } = await synced();
    const hop = 'https://uploads.linear.app/org-1/a1/hop.png';
    const away = 'https://uploads.linear.app/org-1/a1/away.png';
    describes(w, `![](${hop}) ![](${away})`);
    host.files.set(hop, () => new Response(null, { status: 302, headers: { location: '/org-1/a1/shot.png' } }));
    host.files.set(SHOT, () => new Response(PNG));
    expect((await fetchFile(a, SARA, route(hop))).status).toBe(200);
    host.files.set(away, () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }));
    expect((await fetchFile(a, SARA, route(away))).status).toBe(502);
    expect(host.asked.map((r) => r.url)).toEqual([hop, SHOT, away]);
  });

  test('what is not an image or a PDF downloads; one too large or refused by Linear is not shown', async () => {
    const { a, host, w } = await synced();
    const page = 'https://uploads.linear.app/org-1/a1/page.html';
    const huge = 'https://uploads.linear.app/org-1/a1/huge.png';
    const gone = 'https://uploads.linear.app/org-1/a1/gone.png';
    describes(w, `[p](${page}) [h](${huge}) [g](${gone})`);
    host.files.set(page, () => new Response('<script>alert(1)</script>', { headers: { 'content-type': 'text/html' } }));
    const html = await fetchFile(a, SARA, route(page));
    expect(html.status).toBe(200);
    expect(html.headers['content-type']).toBe('application/octet-stream');
    expect(String(html.headers['content-disposition'])).toStartWith('attachment;');
    host.files.set(huge, () => new Response(PNG, { headers: { 'content-length': String(26 * 1024 * 1024) } }));
    expect((await fetchFile(a, SARA, route(huge))).status).toBe(413);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = () =>
      new ReadableStream<Uint8Array>({
        pull(c) {
          sent += 1;
          if (sent > 30) c.close();
          else c.enqueue(chunk);
        },
      });
    host.files.set(huge, () => new Response(stream())); // no length said: counted as it comes
    expect((await fetchFile(a, SARA, route(huge))).status).toBe(413);
    expect(sent).toBeLessThan(30);
    expect((await fetchFile(a, SARA, route(gone))).status).toBe(404);
  });

  test('a board without a Linear key fetches nothing', async () => {
    const w = world();
    const board = await teamBoard(w);
    await createIssue(w.ctx, person(SARA), board, { title: 'Pasted', body: `![](${SHOT})` });
    const host = new FakeHost();
    const a = app(w, { secrets: temp(), api: () => ({}) as never, fetch: host.fetch }, new FileStore(temp()));
    expect((await fetchFile(a, SARA, route(SHOT))).status).toBe(404);
    expect(host.asked).toEqual([]);
  });

  test('the cache keeps the newest files within its cap', async () => {
    const { w, host, deps } = await synced();
    const store = new FileStore(temp(), PNG.length * 2);
    const a = app(w, deps, store);
    const urls = [1, 2, 3].map((n) => `https://uploads.linear.app/org-1/c/${n}.png`);
    describes(w, urls.map((u) => `![](${u})`).join(' '));
    for (const u of urls) {
      host.files.set(u, () => new Response(PNG));
      expect((await fetchFile(a, SARA, route(u))).status).toBe(200);
      w.tick();
    }
    expect(urls.map((u) => store.cached(u) !== undefined)).toEqual([false, true, true]);
  });
});

describe('uploads on a board synced with Linear', () => {
  test('go to Linear’s storage, the Markdown names Linear’s address, and the issue gets them as an attachment', async () => {
    const s = await connected();
    const host = new FakeHost();
    s.deps.fetch = host.fetch;
    const board = boardOf(s.w, s.board);
    const made = await createIssue(s.w.ctx, person(SARA), board, { title: 'Linked' });
    s.w.ctx.db.update(issues).set({ linearId: 'lin-9' }).where(eq(issues.id, made.id)).run();
    const a = app(s.w, s.deps, new FileStore(temp()));
    const up = await send(a, SARA, `board=ENG&issue=${made.id}&name=shot.png`, PNG);
    expect(up.status).toBe(200);
    const asset = 'https://uploads.linear.app/org/1/shot.png';
    expect(up.body).toMatchObject({ url: asset, markdown: `![shot.png](${asset})`, attached: true });
    expect(s.linear.calls).toContain(`fileUpload image/png shot.png ${PNG.length}`);
    expect(host.asked).toEqual([
      {
        url: 'https://storage.example/put/1',
        method: 'PUT',
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000', 'x-goog-meta': 'linear' },
        size: PNG.length,
      },
    ]);
    expect(linksOf(s.w.ctx, made.id).map((l) => [l.url, l.title])).toEqual([[asset, 'shot.png']]);
    expect(s.w.jobs.pushed).toContainEqual({ board: board.id, issue: made.id });
    // shown at once from the copy kept here, before the Markdown is even saved
    const got = await fetchFile(a, OMAR, `/api/docket/file?board=ENG&url=${encodeURIComponent(asset)}`);
    expect([got.status, [...got.bytes]]).toEqual([200, [...PNG]]);
    expect(host.asked).toHaveLength(1);
    // a viewer's upload (for a comment) is kept and sent, never attached by them
    await setMember(s.w.ctx, person(SARA), board.id, ADA, 'viewer');
    const viewer = await send(a, ADA, `board=ENG&issue=${made.id}`, PNG);
    expect([viewer.status, viewer.body['attached']]).toEqual([200, false]);
  });
});

describe('the names people go by', () => {
  test('their own choice, else their name in Linear once they connect a key, else the hub’s; never their handle', async () => {
    const w = world();
    expect(displayName(w.ctx, SARA)).toBe('Sara');
    setHandle(w.ctx, SARA, 'sb');
    expect(displayName(w.ctx, SARA)).toBe('Sara');
    const s = await connected();
    expect(displayName(s.w.ctx, SARA)).toBe(ME.name);
    expect(displayName(s.w.ctx, OMAR)).toBe('Omar'); // not whose key it is
    setHandle(s.w.ctx, SARA, 'sb');
    expect(displayName(s.w.ctx, SARA)).toBe(ME.name);
    setHandle(s.w.ctx, SARA, 'sb', 'Sara B.');
    expect(displayName(s.w.ctx, SARA)).toBe('Sara B.');
  });
});
