import { bridgeContract } from '@agentlab/contracts';
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parity } from './expected.ts';
import { both, callRequest, exchange, parseCookie } from './http.ts';

// Two servers answering the same thing the way each stack writes it: http.server's bare JSON type and Fastify's charset.
const pythonish = Bun.serve({
  port: 0,
  fetch: (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/go') return new Response('', { status: 302, headers: { location: '/there' } });
    const headers = new Headers({ 'content-type': 'application/json', 'x-agentlab-user': 'sara@example.com' });
    headers.append('set-cookie', 'agentlab_view=abc123; Path=/; HttpOnly; SameSite=Lax; Secure');
    headers.append('set-cookie', 'old=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    return new Response(JSON.stringify({ ok: true, user: req.headers.get('x-agentlab-user') }), { headers });
  },
});
const fastifyish = Bun.serve({
  port: 0,
  fetch: (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/go') return new Response('', { status: 302, headers: { location: '/there' } });
    const headers = new Headers({
      'content-type': 'application/json; charset=utf-8',
      'x-agentlab-user': 'sara@example.com',
    });
    headers.append('set-cookie', 'old=; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Path=/');
    headers.append('set-cookie', 'agentlab_view=zzz; Path=/; SameSite=lax; Secure; HttpOnly');
    headers.set('date', new Date().toUTCString());
    return new Response(JSON.stringify({ user: req.headers.get('x-agentlab-user'), ok: true }), { headers });
  },
});
afterAll(() => {
  void pythonish.stop(true);
  void fastifyish.stop(true);
});

const targets = { python: `http://127.0.0.1:${pythonish.port}`, ts: `http://127.0.0.1:${fastifyish.port}` };

test('answers that mean the same compare the same: media type, cookie values and order, key order, date', async () => {
  const p = parity('http');
  const r = await both(targets, { path: '/x', headers: { 'x-agentlab-user': 'omar@example.com' } });
  p.same('x', r.python, r.ts);
  expect(r.ts).toEqual({
    status: 200,
    headers: { 'content-type': 'application/json', 'x-agentlab-user': 'sara@example.com' },
    cookies: [
      {
        name: 'agentlab_view',
        value: '<set>',
        attributes: { path: '/', samesite: 'lax', secure: true, httponly: true },
      },
      { name: 'old', value: '', attributes: { path: '/', expires: 'past' } },
    ],
    body: { ok: true, user: 'omar@example.com' },
  });
});

test('redirects are answers, not followed', async () => {
  const r = await exchange(targets.ts, { path: '/go' });
  expect([r.status, r.headers['location']]).toEqual([302, '/there']);
});

test('only the headers asked for are kept when a case names them', async () => {
  const r = await exchange(targets.python, { path: '/x' }, { headers: ['content-type'] });
  expect(r.headers).toEqual({ 'content-type': 'application/json' });
});

test('a JSON body is sent as JSON, and a unix socket can be the target', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'parity-sock-'));
  const unix = join(dir, 'api.sock');
  const server = Bun.serve({
    unix,
    fetch: async (req) =>
      Response.json({ method: req.method, type: req.headers.get('content-type'), got: await req.json() }),
  });
  try {
    const r = await exchange({ base: 'http://host', unix }, { path: '/api', json: { a: 1 } });
    expect(r.body).toEqual({ method: 'POST', type: 'application/json', got: { a: 1 } });
  } finally {
    void server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a contract call becomes the request its client sends', () => {
  expect(callRequest(bridgeContract.bridge.stop, { thread: 't1' }, { 'x-agent-key': 'k' })).toEqual({
    method: 'POST',
    path: '/api/t3/stop',
    headers: { 'x-agent-key': 'k' },
    json: { thread: 't1' },
  });
  expect(callRequest(bridgeContract.health, {})).toEqual({ method: 'GET', path: '/health', headers: {} });
  expect(() => callRequest(bridgeContract.bridge.stop, { thread: '' })).toThrow();
});

test('a cookie line keeps its attributes, not its value or exact expiry', () => {
  const now = Date.parse('2026-12-03T00:00:00Z');
  expect(parseCookie('s="v"; Max-Age=600; Expires=Fri, 04 Dec 2026 00:00:00 GMT; SameSite=Strict', now)).toEqual({
    name: 's',
    value: '<set>',
    attributes: { 'max-age': '600', expires: 'future', samesite: 'strict' },
  });
});
