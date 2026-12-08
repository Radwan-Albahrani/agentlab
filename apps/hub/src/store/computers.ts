// The computers agents use through agentlab-local (<data>/computers/<agent>.json, one per agent, 0600): the token its
// connector and the relay share, its pairing code while one waits, and the quick-tunnel address it last reported.
// The relay (relay.ts) is the only place that serves any of it to a computer.
import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { COMPUTER_ID, COMPUTER_STALE_S, mcpPath, PAIRING_CODE, PAIRING_TTL_S } from '@agentlab/core/local-rules';
import { ComputerToken, type PairRequest, type Paired, type ReportRequest } from '@agentlab/core/local';
import type { ComputerPage } from '@agentlab/core/hub-computer';
import { bearerIs, sameKey } from '@agentlab/platform/auth';
import { readJson, writeSecret } from '@agentlab/platform/files';

const Stored = z.object({
  id: z.string().regex(COMPUTER_ID),
  agent: z.string(),
  paired: z.boolean(), // a computer redeemed a code: until then the token is only the hub's
  name: z.string().default(''),
  token: ComputerToken,
  url: z.string().default(''), // the quick tunnel it last reported, without a path
  seen: z.number().default(0),
  why: z.string().default(''),
  pairing: z.object({ code: z.string(), expires: z.number() }).nullable().default(null),
});
export type Stored = z.infer<typeof Stored>;

// no letters or digits that read alike (0 O 1 I): the code is typed or read aloud as well as pasted
const ABC = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const code = () => {
  const pick = () => Array.from({ length: 4 }, () => ABC[randomInt(ABC.length)]).join('');
  return `${pick()}-${pick()}`;
};

const MAX_STRIKES = 10; // wrong codes or tokens, all together, within a minute
const STRIKE_WINDOW_S = 60;

export type Reached = { ok: true; computer: Stored } | { ok: false; why: 'unknown' | 'refused' | 'too many' };

export class Computers {
  readonly folder: string;
  private readonly now: () => number;
  private strikes: number[] = [];

  constructor(data: string, now: () => number = () => Date.now() / 1000) {
    this.folder = join(data, 'computers');
    this.now = now;
  }

  private file(agent: string): string {
    return join(this.folder, `${agent.replace(/[^\w-]/g, '_')}.json`);
  }

  private save(c: Stored): void {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writeSecret(this.file(c.agent), JSON.stringify(c, null, 1));
  }

  get(agent: string): Stored | undefined {
    try {
      return readJson(this.file(agent), Stored);
    } catch {
      return undefined; // a broken file reads as none: pairing again replaces it
    }
  }

  byId(id: string): Stored | undefined {
    if (!COMPUTER_ID.test(id)) return undefined;
    let names: string[];
    try {
      names = readdirSync(this.folder);
    } catch {
      return undefined;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const c = this.get(name.slice(0, -5));
      if (c?.id === id) return c;
    }
    return undefined;
  }

  // A code for the agent's next pairing: the one waiting if it still has time, else a new one. The agent keeps its
  // computer's id and token, so pairing again never changes the connector.
  startPairing(agent: string): Stored {
    const was = this.get(agent);
    const c: Stored = was ?? {
      id: randomBytes(8).toString('hex'),
      agent,
      paired: false,
      name: '',
      token: randomBytes(32).toString('hex'),
      url: '',
      seen: 0,
      why: '',
      pairing: null,
    };
    if (c.pairing && c.pairing.expires > this.now()) return c;
    const next = { ...c, pairing: { code: code(), expires: this.now() + PAIRING_TTL_S } };
    this.save(next);
    return next;
  }

  private strike(): void {
    this.strikes.push(this.now());
  }

  private throttled(): boolean {
    const from = this.now() - STRIKE_WINDOW_S;
    this.strikes = this.strikes.filter((t) => t > from);
    return this.strikes.length >= MAX_STRIKES;
  }

  // The computer that ran the command: the code is spent, and it gets its id and token.
  redeem(r: PairRequest): Paired | 'refused' | 'too many' {
    if (this.throttled()) return 'too many';
    const c = this.get(r.agent);
    const waiting = c?.pairing;
    if (
      !c ||
      !waiting ||
      waiting.expires <= this.now() ||
      !PAIRING_CODE.test(r.code) ||
      !sameKey(r.code, waiting.code)
    ) {
      this.strike();
      return 'refused';
    }
    const token = r.token ?? c.token;
    this.save({ ...c, paired: true, name: r.name, token, url: '', seen: this.now(), why: '', pairing: null });
    return { id: c.id, token };
  }

  // The computer by its id, when this bearer is its token.
  reach(id: string, authorization: string): Reached {
    if (this.throttled()) return { ok: false, why: 'too many' };
    const c = this.byId(id);
    if (!c?.paired) return { ok: false, why: 'unknown' };
    if (!bearerIs(authorization, c.token)) {
      this.strike();
      return { ok: false, why: 'refused' };
    }
    return { ok: true, computer: c };
  }

  report(id: string, authorization: string, r: ReportRequest): 'ok' | 'unknown' | 'refused' | 'too many' {
    const reached = this.reach(id, authorization);
    if (!reached.ok) return reached.why;
    this.save({
      ...reached.computer,
      url: r.url,
      why: r.why,
      seen: this.now(),
      token: r.token ?? reached.computer.token,
    });
    return 'ok';
  }

  forget(agent: string): void {
    rmSync(this.file(agent), { force: true });
  }

  page(agent: string, relay: string): ComputerPage {
    const c = this.get(agent);
    const online = c?.paired && this.now() - c.seen <= COMPUTER_STALE_S && c.url !== '';
    return {
      relay,
      pairing: c?.pairing ?? null,
      computer: c?.paired
        ? {
            name: c.name,
            address: `${relay}${mcpPath(c.id)}`,
            token: c.token,
            online: Boolean(online),
            seen: c.seen || null,
            why: c.why,
          }
        : null,
    };
  }
}
