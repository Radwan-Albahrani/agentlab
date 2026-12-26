// [auth.tailscale] https: what `tailscale serve` is to answer on which port, what it answers now, and the loopback relays.
import { isLoopback, listenAddress, tailnetHttpsPorts } from '@agentlab/platform/cluster';
import { isRecord } from '@agentlab/core/json';
import type { Cluster } from '@/core/config.ts';

export interface Serve {
  from: number; // the port people use over plain http today
  https: number; // the tailnet HTTPS port it gets
  address: string; // where `from` listens
  open: string; // where it listens with plain http on
  target: string; // what `tailscale serve` proxies to: always this host's loopback
  relay: boolean; // `address` is not loopback: a relay on 127.0.0.1:<from> leads there
  host: boolean; // the host agent's T3, which no container may reach
}

const everywhere = (address: string): boolean => address === '0.0.0.0' || address === '::';
const bracketed = (address: string): string => (address.includes(':') ? `[${address}]` : address);

export function serves(cfg: Cluster): Serve[] {
  const ha = cfg.host_agent;
  const hostPort = ha.enabled ? ha.port : 0;
  return [...tailnetHttpsPorts(cfg, hostPort)].map(([from, https]) => {
    const host = from === hostPort;
    const address = host ? ha.address : listenAddress(cfg, from);
    const open = host ? ha.open_address : cfg.publish_address;
    const local = isLoopback(address) ? address : '127.0.0.1';
    const relay = !isLoopback(address) && !everywhere(address);
    return { from, https, address, open, target: `http://${bracketed(local)}:${from}`, relay, host };
  });
}

// Targets that are agentlab's own port, however an earlier setup wrote it.
export function ownTargets(s: Serve): string[] {
  return [s.target, `http://${bracketed(s.address)}:${s.from}`, `http://${bracketed(s.open)}:${s.from}`];
}

// Each port `tailscale serve status --json` answers on: the target of a plain tailnet-only "/" proxy, else '' (a
// Funnel, a path or TCP forward, a foreground serve: never agentlab's).
export function mappings(status: unknown): Map<number, string> {
  const out = new Map<number, string>();
  if (!isRecord(status)) return out;
  const table = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
  const portOf = (key: string): number => Number(key.slice(key.lastIndexOf(':') + 1));
  const read = (doc: Record<string, unknown>, foreground: boolean): void => {
    const funnel = new Set(
      Object.entries(table(doc['AllowFunnel']))
        .filter(([, on]) => on === true)
        .map(([key]) => portOf(key)),
    );
    for (const [port, how] of Object.entries(table(doc['TCP']))) {
      const n = Number(port);
      const sites = Object.entries(table(doc['Web'])).filter(([key]) => portOf(key) === n);
      const handlers = sites.length === 1 ? table(table(sites[0]?.[1])['Handlers']) : {};
      const only = Object.keys(handlers).length === 1 ? table(handlers['/'])['Proxy'] : undefined;
      const plain = !foreground && !funnel.has(n) && table(how)['HTTPS'] === true && typeof only === 'string';
      out.set(n, plain ? only : '');
    }
    for (const n of funnel) out.set(n, '');
  };
  read(status, false);
  for (const session of Object.values(table(status['Foreground']))) read(table(session), true);
  return out;
}

// Whether Tailscale, running, says it has no certificate for this machine (`status --json`).
export function certsOff(cfg: Cluster, status: Record<string, unknown> | null): boolean {
  const domains = status?.['CertDomains'];
  return (
    status?.['BackendState'] === 'Running' && !(Array.isArray(domains) && domains.includes(cfg.domain.toLowerCase()))
  );
}

export const RELAY_UNIT = /^agentlab-https-(\d+)\.(socket|service)$/;

export function relayUnits(s: Serve): Record<string, string> {
  const name = `agentlab-https-${s.from}`;
  const head = '# agentlab: written by agentctl apply ([auth.tailscale] https).\n';
  const what = `agentlab: loopback way to port ${s.from} for tailscale serve`;
  return {
    [`${name}.socket`]:
      `${head}[Unit]\nDescription=${what}\n\n[Socket]\nListenStream=127.0.0.1:${s.from}\n\n` +
      '[Install]\nWantedBy=sockets.target\n',
    [`${name}.service`]:
      `${head}[Unit]\nDescription=${what}\nRequires=${name}.socket\nAfter=${name}.socket\n\n[Service]\n` +
      `ExecStart=/usr/lib/systemd/systemd-socket-proxyd ${bracketed(s.address)}:${s.from}\nDynamicUser=yes\n`,
  };
}
