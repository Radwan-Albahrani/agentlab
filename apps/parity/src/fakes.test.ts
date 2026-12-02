// The fake T3 answers its commands and tools as told and records every call; Python's own T3 client works against it.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describeParity, PYTHON, REPO } from './env.ts';
import { FAKE_T3_TOKEN, fakeT3, type FakeT3 } from './fakes.ts';
import { runCommand, workdir } from './process.ts';

let t3: FakeT3 | undefined;
afterEach(() => {
  t3?.stop();
  t3 = undefined;
});

async function mcp(url: string, body: unknown, token = FAKE_T3_TOKEN): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('the commands answer by the longest argv prefix, issue a token by default, and are recorded', async () => {
  t3 = fakeT3();
  t3.cli('agent-t3', ['busy'], { stdout: { busy: false } });
  t3.cli('agent-t3', ['worktrees-of'], { stdout: 'plain\n', stderr: 'note', exit: 3 });
  t3.cli('agent-t3', ['worktrees-of', 'th1'], { stdout: ['/w/a'] });
  const run = (cmd: string[]): ReturnType<typeof runCommand> => runCommand({ cmd, env: t3?.env ?? {} });
  expect((await run(['agent-t3', 'busy'])).json).toEqual({ busy: false });
  expect((await run(['agent-t3', 'worktrees-of', 'th1'])).json).toEqual(['/w/a']);
  const other = await run(['agent-t3', 'worktrees-of', 'th2']);
  expect([other.exit, other.stdout, other.stderr]).toEqual([3, 'plain\n', 'note']);
  expect((await run(['t3', 'auth', 'session', 'issue', '--json'])).json).toEqual({
    token: FAKE_T3_TOKEN,
    sessionId: 'fake-session',
  });
  expect((await run(['t3', 'thread', 'list'])).exit).toBe(0);
  expect(t3.calls()).toEqual([
    { via: 'agent-t3', args: ['busy'] },
    { via: 'agent-t3', args: ['worktrees-of', 'th1'] },
    { via: 'agent-t3', args: ['worktrees-of', 'th2'] },
    { via: 't3', args: ['auth', 'session', 'issue', '--json'] },
    { via: 't3', args: ['thread', 'list'] },
  ]);
});

test('the MCP endpoint wants the issued token, answers tools as told and records each call', async () => {
  t3 = fakeT3();
  t3.tool('t3_thread_interrupt', (args) => ({ stopped: args['threadId'] }));
  t3.tool('t3_thread_organize', () => new Error('no such thread'));
  expect((await mcp(t3.url, { jsonrpc: '2.0', id: 1, method: 'initialize' }, 'other')).status).toBe(401);
  const init = await mcp(t3.url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  expect(init.headers.get('mcp-session-id')).toBe('fake-mcp-session');
  expect(((await init.json()) as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-06-18');
  expect((await mcp(t3.url, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
  const call = (id: number, name: string): Promise<unknown> =>
    mcp(t3?.url ?? '', {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: { threadId: 'th1' } },
    }).then((r) => r.json());
  expect(await call(2, 't3_thread_interrupt')).toMatchObject({ result: { structuredContent: { stopped: 'th1' } } });
  expect(await call(3, 't3_thread_organize')).toMatchObject({
    result: { isError: true, content: [{ text: 'no such thread' }] },
  });
  expect(await call(4, 'unknown_tool')).toMatchObject({ result: { isError: true } });
  expect(t3.calls().map((c) => (c.via === 'mcp' ? c.tool : c.via))).toEqual([
    't3_thread_interrupt',
    't3_thread_organize',
    'unknown_tool',
  ]);
});

describeParity('fake T3 with the Python client', () => {
  test("Python's t3tools answers a chat's question through the fake: token issued, tools called, token revoked", async () => {
    t3 = fakeT3();
    t3.tool('t3_pending_request_list', () => ({ requestIds: ['r1'] }));
    t3.tool('t3_pending_request_read', () => ({ questions: [{ id: 'q1' }] }));
    t3.tool('t3_pending_request_respond', () => ({ ok: true }));
    const w = workdir('parity-t3py-');
    const workspace = join(w.dir, 'workspace');
    mkdirSync(workspace);
    const r = await runCommand({
      cmd: [
        PYTHON,
        '-c',
        [
          'import json, sys',
          `sys.path.insert(0, ${JSON.stringify(join(REPO, 'image', 'accounts'))})`,
          'import t3tools',
          "print(json.dumps(t3tools.answer('th1', 'yes')))",
        ].join('\n'),
      ],
      env: { ...t3.env, AGENT_WORKSPACE: workspace },
    });
    w.remove();
    expect(r.json ?? r.stdout + r.stderr).toEqual([true, { answered: ['r1'] }]);
    const calls = t3.calls();
    expect(calls.map((c) => (c.via === 'mcp' ? c.tool : c.args.slice(0, 3).join(' ')))).toEqual([
      'auth session issue',
      't3_pending_request_list',
      't3_pending_request_read',
      't3_pending_request_respond',
      'auth session revoke',
    ]);
    expect(calls[3]).toEqual({
      via: 'mcp',
      tool: 't3_pending_request_respond',
      arguments: { threadId: 'th1', requestId: 'r1', answers: { q1: 'yes' } },
    });
    expect(calls[4]).toEqual({ via: 't3', args: ['auth', 'session', 'revoke', 'fake-session'] });
  });
});
