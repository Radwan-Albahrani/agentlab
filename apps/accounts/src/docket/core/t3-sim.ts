// T3 for the e2e: its database (statev2.sqlite, the tables agentlab reads), its CLI (`t3 thread`, `t3 auth`) through
// the fake shell and its socket RPC through a fake server, all on the World's clock. A restart takes it down for a
// while; when it comes back, every run it was in the middle of shows interrupted at its start, as T3 marks them.
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stamp } from '@agentlab/t3db';
import type { Exec, ExecOptions } from '../../shell.ts';
import { fakeT3Mcp, type FakeMcp } from '../../testing.ts';
import type { World } from './testing.ts';

const DDL = `
create table projection_projects (project_id text primary key, title text, workspace_root text, deleted_at text);
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
`;

const DOWN = 'T3 server is not running';
const CUT_S = 5; // how long a restart that cut a call keeps T3 down

export interface Said {
  id: string;
  thread: string;
  text: string;
  by: string;
}

export class T3Sim {
  readonly mcp: FakeMcp;
  private readonly db: Database;
  private readonly now: () => number;
  private readonly runtime: string;
  private readonly w: World;
  private downUntil = 0; // epoch s, 0: up
  private cutNext = false; // the next write lands, then T3 restarts before it answers
  private n = 0;
  stops = 0;

  constructor(w: World) {
    this.w = w;
    this.now = () => w.nowS();
    const path = w.ctx.paths.t3Db;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.run('pragma journal_mode = wal');
    this.db.run(DDL);
    this.runtime = join(w.ctx.paths.t3Home, 'userdata', 'server-runtime.json');
    this.started(this.now() - 3600);
    this.mcp = fakeT3Mcp({
      'message.dispatch': (args) => this.dispatched(args),
      'thread.stop': (args) => this.stopped(String(args['threadId'])),
    });
    w.ctx.env = { ...w.ctx.env, t3Mcp: this.mcp.url };
    w.ctx.sh.answer = (argv, opts) => this.cli(argv, opts);
  }

  close(): void {
    this.mcp.stop();
    this.db.close();
  }

  // Time passes for the world, and T3 comes back from a restart when its time is up.
  async pass(seconds: number): Promise<void> {
    for (let left = seconds; left > 0; left -= 5) {
      await this.w.later(`${Math.min(left, 5)} seconds`);
      this.isDown();
    }
  }

  // T3 goes down for `downS`, then comes back with the runs it was in shown interrupted.
  async restart(downS: number): Promise<void> {
    this.downUntil = this.now() + downS;
    await this.pass(downS);
  }

  // The next chat start or message lands, and T3 restarts before it answers: the call fails, T3 is back soon after.
  restartDuringNextWrite(): void {
    this.cutNext = true;
  }

  get cutDone(): boolean {
    return !this.cutNext;
  }

  // The chat's running turn ends: it hands `name` over (the World writes the file) and finishes.
  finish(thread: string): void {
    const at = stamp(this.now());
    const going = this.going(thread);
    if (!going) this.run(thread, 'completed', at);
    else
      this.db.run(
        "update orchestration_v2_projection_runs set status = 'completed', completed_at = ? where run_id = ?",
        [at, going],
      );
    this.say(thread, 'assistant', 'Done.', `m${(this.n += 1)}`);
  }

  threads(): string[] {
    return this.db
      .query<{ id: string }, []>(
        'select thread_id as id from orchestration_v2_projection_threads order by created_at, thread_id',
      )
      .all()
      .map((r) => r.id);
  }

  said(thread?: string): Said[] {
    const rows = this.db
      .query<{ id: string; thread: string; payload: string }, []>(
        "select message_id as id, thread_id as thread, payload_json as payload from orchestration_v2_projection_messages where role = 'user' order by created_at, rowid",
      )
      .all();
    return rows
      .map((r) => {
        const p = JSON.parse(r.payload) as { text?: string; createdBy?: string };
        return { id: r.id, thread: r.thread, text: p.text ?? '', by: p.createdBy ?? '' };
      })
      .filter((m) => !thread || m.thread === thread);
  }

  running(thread: string): boolean {
    return this.going(thread) !== '';
  }

  private started(at: number): void {
    mkdirSync(dirname(this.runtime), { recursive: true });
    writeFileSync(this.runtime, JSON.stringify({ startedAt: stamp(at), serverVersion: 'dev/sim' }));
  }

  // Whether T3 is down; once its restart is over, it is up again with the runs it was in shown interrupted.
  private isDown(): boolean {
    if (!this.downUntil || this.now() < this.downUntil) return this.downUntil > 0;
    this.db.run(
      "update orchestration_v2_projection_runs set status = 'interrupted', completed_at = ? where completed_at is null",
      [stamp(this.downUntil)],
    );
    this.started(this.downUntil);
    this.downUntil = 0;
    return false;
  }

  // A write T3 takes; when a restart was set to cut it, it lands and the call still fails.
  private write<T>(work: () => T): T | Error {
    if (this.isDown()) return new Error(DOWN);
    const done = work();
    if (!this.cutNext) return done;
    this.cutNext = false;
    this.downUntil = this.now() + CUT_S;
    return new Error(`T3 closed the connection (1006): ${DOWN}`);
  }

  private going(thread: string): string {
    return (
      this.db
        .query<{ id: string }, [string]>(
          "select run_id as id from orchestration_v2_projection_runs where thread_id = ? and status in ('queued', 'running')",
        )
        .get(thread)?.id ?? ''
    );
  }

  private run(thread: string, status: string, ended: string | null, message = ''): void {
    const id = `r${(this.n += 1)}`;
    this.db.run('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?)', [
      id,
      thread,
      status,
      stamp(this.now()),
      ended,
      JSON.stringify(message ? { userMessageId: message } : {}),
    ]);
  }

  private say(thread: string, role: string, text: string, id: string, by = 'agent'): void {
    this.db.run('insert into orchestration_v2_projection_messages values (?, ?, null, ?, 0, ?, ?)', [
      id,
      thread,
      role,
      stamp(this.now()),
      JSON.stringify({ text, createdBy: by }),
    ]);
    this.db.run('update orchestration_v2_projection_threads set updated_at = ? where thread_id = ?', [
      stamp(this.now()),
      thread,
    ]);
  }

  // A message into the chat: it joins the turn that runs, or starts one.
  private message(thread: string, text: string, id: string): void {
    this.say(thread, 'user', text, id);
    if (!this.running(thread)) this.run(thread, 'running', null, id);
  }

  private dispatched(args: Record<string, unknown>): unknown {
    return this.write(() => {
      const id = String(args['messageId']);
      const known = this.db.query('select 1 from orchestration_v2_projection_messages where message_id = ?').get(id);
      if (!known) this.message(String(args['threadId']), String(args['text']), id); // T3's receipts take a command once
      return { sequence: this.n };
    });
  }

  private stopped(thread: string): unknown {
    if (this.isDown()) return new Error(DOWN);
    this.stops += 1;
    this.db.run(
      "update orchestration_v2_projection_runs set status = 'interrupted', completed_at = ? where thread_id = ? and completed_at is null",
      [stamp(this.now()), thread],
    );
    return { sequence: this.n };
  }

  private cli(argv: string[], opts: ExecOptions): Exec {
    const [, group, verb] = argv;
    const fail = (why: string): Exec => ({ code: 1, stdout: JSON.stringify({ error: why }), stderr: why });
    if (group === 'auth') {
      if (this.isDown()) return { code: 1, stdout: '', stderr: DOWN };
      return {
        code: 0,
        stdout: verb === 'session' ? JSON.stringify({ token: 't0k', sessionId: 's1' }) : '',
        stderr: '',
      };
    }
    if (group !== 'thread') return { code: 0, stdout: '', stderr: '' };
    const text = String(opts.input ?? '');
    const args = argv.slice(3);
    if (verb === 'start') {
      const title = args[args.indexOf('--title') + 1] ?? '';
      const project = args.at(-2) ?? '';
      const done = this.write(() => {
        const thread = `t${this.threads().length + 1}`;
        this.db.run(
          'insert into orchestration_v2_projection_threads (thread_id, project_id, title, runtime_mode, created_at, updated_at, payload_json) values (?, ?, ?, ?, ?, ?, ?)',
          [
            thread,
            project,
            title,
            'full-access',
            stamp(this.now()),
            stamp(this.now()),
            JSON.stringify({ createdBy: 'agent' }),
          ],
        );
        this.message(thread, text, `m${(this.n += 1)}`);
        return thread;
      });
      return done instanceof Error
        ? fail(done.message)
        : { code: 0, stdout: JSON.stringify({ threadId: done }), stderr: '' };
    }
    if (verb === 'send') {
      const done = this.write(() => {
        this.message(args.at(-2) ?? '', text, `m${(this.n += 1)}`);
      });
      return done instanceof Error ? fail(done.message) : { code: 0, stdout: '{}', stderr: '' };
    }
    return fail(`no t3 thread ${verb ?? ''}`);
  }
}
