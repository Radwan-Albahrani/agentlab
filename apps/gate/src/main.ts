// Start the gate; auth.mode "none" needs GATE_ALLOW_NONE=1 so a test config can't open a real server.
import { initWideEvents, logger } from '@agentlab/platform/log';
import { buildGate, LOCAL, noneAllowed, type Gate } from './app.ts';
import { GateConfig } from './cluster.ts';
import { Provider, SignIn } from './oidc.ts';
import { askDone, Onboarding } from './onboarding.ts';
import { askPair } from './t3.ts';
import { AccessKeys } from './tokens.ts';

export const DEFAULT_CONFIG = '/etc/agentlab/cluster.json';

// The gate as configured by its environment, or the exit code it refuses to start with.
export function fromEnv(env: Record<string, string | undefined> = process.env): Gate | number {
  const log = logger('gate');
  const config = new GateConfig(env['GATE_CONFIG'] || DEFAULT_CONFIG, log);
  const cfg = config.current();
  if (cfg?.mode === 'none') {
    if (!noneAllowed()) {
      log.error('auth.mode is "none" but GATE_ALLOW_NONE is not 1: refusing to start');
      return 2;
    }
    log.warn(`!!! auth.mode none: EVERY request is allowed as ${LOCAL}. Local testing only. !!!`);
  } else if (!cfg || (cfg.mode === 'cloudflare-access' && (!cfg.team || !cfg.audience))) {
    log.warn('auth.cloudflare.team / audience missing: every request will be denied until cluster.json has them');
  }
  const folder = env['GATE_SECRETS'] ?? '';
  const signin = folder ? new SignIn(folder, new Provider(log)) : undefined;
  if (cfg?.mode !== 'none' && !signin?.secrets.get('key')) {
    log.warn('no session key in GATE_SECRETS: the hub trusts no answer of the gate until agentctl apply ran');
  }
  if (cfg?.https && !signin?.ready()) {
    log.warn('HTTPS sign-in has no client yet: HTTPS requests are refused until agentctl cloudflare setup ran');
  }
  const onboarding = new Onboarding(log, askDone(env['GATE_ACCOUNTS_KEYS'] ?? ''));
  const t3 = { mint: askPair(env['GATE_ACCOUNTS_KEYS'] ?? ''), io: {} };
  return { config, keys: new AccessKeys(log), onboarding, t3, signin, log };
}

export async function main(): Promise<number> {
  const gate = fromEnv();
  if (typeof gate === 'number') return gate;
  const port = Number(process.env['GATE_PORT'] || 8080);
  const app = buildGate(gate);
  await app.listen({ host: '0.0.0.0', port });
  gate.log.info(`gate listening on :${port}`);
  const stop = (): void => {
    void app.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return 0;
}

if (import.meta.main) {
  initWideEvents('gate'); // the T3 sign-in's wide events
  const code = await main();
  if (code !== 0) process.exit(code);
}
