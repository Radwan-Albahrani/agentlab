// [auth.tailscale] https: gives every published port a tailnet HTTPS address with `tailscale serve` (never Funnel). Only
// mappings it added are ever removed (<data>/state/tailnet-https.json), and a port serving something else is left alone.
import { Context, Effect, Layer } from 'effect';
import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isLoopback, t3FrontendAccess } from '@agentlab/platform/cluster';
import type { Cluster } from '@/core/config.ts';
import { isObject, Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { tailnetFile } from '@/core/utils/cluster.ts';
import { WINDOWS_TAILSCALE } from '@/core/utils/tailscale.ts';
import { certsOff, mappings, ownTargets, RELAY_UNIT, relayUnits, serves, type Serve } from './utils/tailnet.ts';

type Failure = Failed | TimeoutExpired;

const HOST_RULE = 'host agent T3 https: no containers';

// A doctor finding: [id, ok, what it saw, how to fix it].
export type TailnetFinding = [string, boolean, string, string];

export interface TailnetHttps {
  // whether each address is served; `root` also looks at the firewall
  readonly findings: (cfg: Cluster, command: string | null, root: boolean) => Effect.Effect<TailnetFinding[], Failure>;
  // brings `tailscale serve` and the relays to what cfg asks; answers what is served now (published port -> HTTPS port)
  readonly ensure: (cfg: Cluster, plan: Plan) => Effect.Effect<Record<string, number>, Failure>;
  // the tailscale command, or null
  readonly cli: Effect.Effect<string | null>;
  // whether the loaded firewall keeps containers off the host agent's HTTPS port (needs root)
  readonly hostClosed: (port: number) => Effect.Effect<boolean, Failure>;
}

export class NetworkTailnetService extends Context.Service<NetworkTailnetService, TailnetHttps>()(
  'agentlab/network/NetworkTailnetService',
) {
  static make(util: UtilApi, units = '/etc/systemd/system'): TailnetHttps {
    const cli = Effect.gen(function* finding() {
      if (yield* util.which('tailscale')) return 'tailscale';
      return (yield* util.exists(WINDOWS_TAILSCALE)) ? WINDOWS_TAILSCALE : null;
    });

    const asked = (command: string, args: string[]): Effect.Effect<Record<string, unknown> | null, Failure> =>
      Effect.gen(function* asking() {
        const [rc, out] = yield* util.run([command, ...args], { check: false, stdoutOnly: true, timeout: 30 });
        if (rc) return null;
        try {
          const doc: unknown = JSON.parse(out || '{}');
          return isObject(doc) ? doc : null;
        } catch {
          return null;
        }
      });

    const hostClosed = (port: number): Effect.Effect<boolean, Failure> =>
      Effect.gen(function* checking() {
        // one drop per container bridge on the way in, and one per tailnet address family on the way out
        for (const [chain, needed] of [
          ['input', 3],
          ['forward', 2],
        ] as const) {
          const [rc, out] = yield* util.run(['nft', 'list', 'chain', 'inet', 'agentlab', chain], { check: false });
          const rules = out
            .split('\n')
            .filter((l) => l.includes(`dport ${port} `) && l.includes('drop') && l.includes(HOST_RULE));
          if (rc || rules.length < needed) return false;
        }
        return true;
      });

    const relays = (wanted: Serve[], plan: Plan): Effect.Effect<void, Failure> =>
      Effect.gen(function* relaying() {
        const files: Record<string, string> = {};
        for (const s of wanted) if (s.relay) Object.assign(files, relayUnits(s));
        const there = (yield* util.exists(units)) ? readdirSync(units).filter((n) => RELAY_UNIT.test(n)) : [];
        const stale = there.filter((n) => files[n] === undefined);
        for (const name of stale.filter((n) => n.endsWith('.socket'))) {
          const service = name.replace(/socket$/, 'service');
          yield* plan.change(
            `stop ${name}`,
            null,
            util.run(['systemctl', 'disable', '--now', name, service], { check: false }),
          );
        }
        for (const name of stale)
          yield* plan.change(
            `remove ${join(units, name)}`,
            null,
            Effect.sync(() => {
              unlinkSync(join(units, name));
            }),
          );
        const written: string[] = [];
        for (const [name, text] of Object.entries(files)) {
          if (!(yield* util.differs(join(units, name), text))) continue;
          written.push(name);
          yield* plan.change(`write ${join(units, name)}`, null, util.writeIfChanged(join(units, name), text));
        }
        if (stale.length || written.length) yield* plan.change('reload systemd', ['systemctl', 'daemon-reload']);
        for (const name of Object.keys(files).filter((n) => n.endsWith('.socket'))) {
          const [down] = yield* util.run(['systemctl', 'is-active', '-q', name], { check: false });
          const service = name.replace(/socket$/, 'service');
          if (down || written.includes(name)) {
            // its port may still be held by what is about to move off loopback: apply asks again once it has
            yield* plan
              .change(`start ${name}`, ['systemctl', 'enable', '--now', name])
              .pipe(Effect.catch((error) => util.warn(`${name} did not start: ${error.message}`)));
          }
          if (written.includes(service)) {
            yield* plan.change(`restart ${service} if it runs`, ['systemctl', 'try-restart', service]);
          }
        }
      });

    const ensure = (cfg: Cluster, plan: Plan): Effect.Effect<Record<string, number>, Failure> =>
      Effect.gen(function* ensuring() {
        const file = tailnetFile(cfg.data);
        const loaded = yield* util.loadJson(file);
        const state = isObject(loaded) ? loaded : {};
        const added = new Map(
          Object.entries(isObject(state['added']) ? state['added'] : {}).map(([p, t]) => [Number(p), String(t)]),
        );
        const before = (isObject(state['served']) ? state['served'] : {}) as Record<string, number>;
        let wanted = serves(cfg);
        const hasUnits = (yield* util.exists(units)) && readdirSync(units).some((n) => RELAY_UNIT.test(n));
        // never switched on: nothing of Tailscale's or systemd's is looked at
        if (!wanted.length && !added.size && !hasUnits) return {};

        const host = wanted.find((s) => s.host);
        if (host && !plan.dry && !(yield* hostClosed(host.https))) {
          yield* util.warn(
            `the host agent gets no HTTPS address: the loaded firewall does not keep containers off port ${host.https} ` +
              '(agentctl install installs the firewall; then agentctl apply)',
          );
          wanted = wanted.filter((s) => !s.host);
        }
        yield* relays(wanted, plan);

        const command = yield* cli;
        if (!command) {
          yield* util.warn('tailnet HTTPS is not set up: Tailscale is not installed here');
          return {};
        }
        const status = wanted.length ? yield* asked(command, ['status', '--json']) : null;
        const domains = status?.['CertDomains'];
        const certs =
          status?.['BackendState'] === 'Running' &&
          Array.isArray(domains) &&
          domains.includes(cfg.domain.toLowerCase());
        const lost = certsOff(cfg, status);
        if (wanted.length && !certs) {
          // `serve` waits for a person to turn certificates on: asked for only once they are
          yield* util.warn(
            `tailnet HTTPS is not set up: Tailscale must be running with a certificate for ${cfg.domain} (turn on ` +
              'MagicDNS and HTTPS Certificates: https://login.tailscale.com/admin/dns), then agentctl apply',
          );
        }
        const doc = yield* asked(command, ['serve', 'status', '--json']);
        if (!doc) {
          yield* util.warn('tailnet HTTPS is not set up: `tailscale serve status` gave no answer');
          return before;
        }
        const now = mappings(doc);
        const access = t3FrontendAccess({ ...cfg, https_served: {} });
        // with the switch off, t3_frontend_https_port still has the install step serve these two
        const oldKey =
          !cfg.auth.tailscale?.https && access.route === 'serve'
            ? [cfg.auth.hub_port, cfg.hub.t3_frontend_https_port]
            : [];

        const save = (served: Record<string, number>): Effect.Effect<void> =>
          Effect.gen(function* saving() {
            if (plan.dry) return;
            yield* Effect.sync(() => mkdirSync(dirname(file), { recursive: true, mode: 0o700 }));
            yield* util.writeIfChanged(
              file,
              `${JSON.stringify({ added: Object.fromEntries(added), served }, null, 1)}\n`,
              0o600,
            );
          });
        const run = (what: string, args: string[]): Effect.Effect<boolean, Failure> =>
          Effect.gen(function* running() {
            let ok = true;
            yield* plan.change(
              what,
              null,
              Effect.gen(function* serving() {
                const [rc, out] = yield* util.run([command, ...args], { check: false, timeout: 60 });
                if (rc) yield* util.warn(`${what} failed: ${out.slice(-500)}`);
                ok = !rc;
              }),
            );
            return ok;
          });

        for (const [https, target] of added) {
          if (wanted.some((s) => s.https === https)) continue;
          const ours = now.get(https) === target && !oldKey.includes(https);
          if (ours && !(yield* run(`stop tailscale serve on ${https}`, ['serve', `--https=${https}`, 'off']))) continue;
          added.delete(https);
        }

        const served: Record<string, number> = {};
        for (const s of wanted) {
          const current = now.get(s.https);
          const known = current !== undefined && [...ownTargets(s), added.get(s.https)].includes(current);
          if (current !== undefined && !known) {
            yield* util.warn(
              `port ${s.https} is left alone: tailscale serve already answers there with ` +
                `${current || 'something else (a Funnel, a path or a TCP forward)'}. Free it ` +
                `(tailscale serve --https=${s.https} off) or choose another with [auth.tailscale] https_offset or ` +
                `[auth] hub_port; until then port ${s.from} stays on http`,
            );
            continue;
          }
          if (current !== s.target) {
            if (!certs) continue;
            added.set(s.https, s.target);
            yield* save(before); // recorded first: a run cut short still knows the mapping is its own
            const args = ['serve', '--bg', `--https=${s.https}`, s.target];
            if (!(yield* run(`tailscale serve: ${s.https} -> ${s.target}`, args))) continue;
          }
          // without certificates the mapping answers nobody: a port that would be https only gets its http back
          if (lost && cfg.http_off?.includes(s.from)) continue;
          served[String(s.from)] = s.https;
        }
        if (plan.dry) return before;
        for (const from of cfg.http_off ?? []) {
          if (served[String(from)] === undefined) {
            yield* util.warn(`port ${from}: HTTPS does not serve it, so its plain http stays on`);
          }
        }
        yield* save(served);
        return served;
      });

    const findings = (cfg: Cluster, command: string | null, root: boolean): Effect.Effect<TailnetFinding[], Failure> =>
      Effect.gen(function* finding() {
        const doc = command ? yield* asked(command, ['serve', 'status', '--json']) : null;
        const now = mappings(doc);
        const off = cfg.http_off ?? [];
        const lost = certsOff(cfg, command && off.length ? yield* asked(command, ['status', '--json']) : null);
        const out: TailnetFinding[] = [];
        for (const s of serves(cfg)) {
          const current = now.get(s.https);
          const url = `https://${cfg.domain}:${s.https}`;
          const foreign = current !== undefined && !ownTargets(s).includes(current);
          const [relay] = s.relay
            ? yield* util.run(['systemctl', 'is-active', '-q', `agentlab-https-${s.from}.socket`], { check: false })
            : [0];
          const closed = off.includes(s.from);
          const ok = current === s.target && !relay && !(lost && closed);
          const seen = foreign
            ? `${url} answers something else (${current || 'a Funnel, a path or a TCP forward'}), so port ${s.from} is http only`
            : `port ${s.from} is not served on ${url}`;
          out.push([
            `tailnet-https-${s.from}`,
            ok,
            ok
              ? `port ${s.from} is served on ${url}${closed ? ', and takes https only' : ''}`
              : !closed
                ? seen
                : isLoopback(s.address)
                  ? `port ${s.from} is reachable on neither: plain http is off and HTTPS does not serve it on ${url}`
                  : `port ${s.from} is not served on ${url}, so its plain http stays on`,
            foreign
              ? `tailscale serve --https=${s.https} off, or another [auth.tailscale] https_offset or [auth] hub_port; then agentctl apply`
              : 'agentctl apply',
          ]);
          if (s.host && root) {
            const closed = yield* hostClosed(s.https);
            out.push([
              'tailnet-https-host-agent',
              closed,
              closed
                ? `the firewall keeps containers off the host agent's HTTPS port ${s.https}`
                : `the loaded firewall lets containers reach the host agent's HTTPS port ${s.https}`,
              'agentctl install, then agentctl apply',
            ]);
          }
        }
        return out;
      });

    return { ensure, cli, hostClosed, findings };
  }

  static layer: Layer.Layer<NetworkTailnetService, never, Util> = Layer.effect(
    NetworkTailnetService,
    Effect.gen(function* made() {
      return NetworkTailnetService.of(NetworkTailnetService.make(yield* Util));
    }),
  );
}
