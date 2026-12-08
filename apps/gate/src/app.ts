// Pass 1: forwardAuth `/verify`; pass 2: the gate's pages, trusting the X-Agentlab-* headers the edge strips and sets.
// The one place that says yes or no, so anything it doesn't recognise is a 403.
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Logger } from '@agentlab/platform/log';
import type { GateConfig } from './cluster.ts';
import { hostOf, NONE, portOf, type Config } from './config.ts';
import { step, type FlowState } from './flow.ts';
import { TokenError } from './jwt.ts';
import * as landing from './landing.ts';
import { CALLBACK, cleared, LOGOUT, PENDING, SESSION, SignInError, type SignIn } from './oidc.ts';
import type { Onboarding } from './onboarding.ts';
import { signInT3, type T3Web } from './t3.ts';
import { cookie, Headers, isT3Path, safeNext, safePath, splitUri, wantsPage } from './request.ts';
import { emailOf, type AccessKeys } from './tokens.ts';

export const LOCAL = 'local@localhost';
export const VIEW = 'agentlab_view';
export const T3_OPEN = 'agentlab_t3'; // set once T3 was opened in this browser session: the main domain's / is T3 again
const VIEW_PATH = /^\/_agentlab\/view\/([a-z0-9-]+)\/?$/;
const T3_PATH = /^\/_agentlab\/t3\/([a-z0-9-]+)\/?$/; // the view switch that also signs the owner in to T3 (t3.ts)
const TEXT = 'text/plain';
const HTML = 'text/html; charset=utf-8';
export const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_HEADER_BYTES = 128 * 1024;

export interface Gate {
  config: GateConfig;
  keys: AccessKeys;
  onboarding: Onboarding;
  t3: T3Web;
  signin: SignIn | undefined; // undefined without GATE_SECRETS: no proofs, no HTTPS sign-in
  log: Logger;
}

export function noneAllowed(): boolean {
  return process.env['GATE_ALLOW_NONE'] === '1';
}

type Extra = [string, string][];

function send(reply: FastifyReply, status: number, type: string, body: string, extra: Extra = []): FastifyReply {
  reply.code(status).header('content-type', type).header('cache-control', 'no-store');
  reply.header('x-content-type-options', 'nosniff').header('server', 'agentlab-gate');
  const cookies = extra.filter(([k]) => k.toLowerCase() === 'set-cookie').map(([, v]) => v);
  for (const [k, v] of extra) if (k.toLowerCase() !== 'set-cookie') reply.header(k, v);
  if (cookies.length) reply.header('set-cookie', cookies);
  return reply.send(reply.request.method === 'HEAD' ? '' : body);
}

function headerEmail(value: string | undefined, name: string): string {
  const email = (value ?? '').trim().toLowerCase();
  if (!email.includes('@')) throw new TokenError(`no ${name}`);
  return email;
}

// The caller's verified email per auth mode, or TokenError.
async function whoIs(cfg: Config, keys: AccessKeys, h: Headers, onDomain: boolean): Promise<string> {
  switch (cfg.mode) {
    case 'none':
      if (!noneAllowed()) throw new TokenError('auth.mode none without GATE_ALLOW_NONE=1');
      return LOCAL;
    case 'tailscale':
      return headerEmail(h['tailscale-user-login'], 'Tailscale-User-Login');
    case 'tinyauth':
      return headerEmail(h['remote-email'], 'Remote-Email');
    case 'cloudflare-access': {
      const token = (h['cf-access-jwt-assertion'] ?? '').trim() || cookie(h.cookie, 'CF_Authorization');
      const email = await emailOf(token, cfg.team, cfg.audience, keys);
      const said = h['cf-access-authenticated-user-email'];
      if (said !== undefined && onDomain && said.trim().toLowerCase() !== email) {
        throw new TokenError('email header does not match the token');
      }
      return email;
    }
  }
}

export function buildGate(gate: Gate): FastifyInstance {
  const app = Fastify({
    logger: false,
    return503OnClosing: true,
    // the Python gate's limits: a slow client gets 30 s, and a big Cookie jar still fits (it took 64 KiB a line)
    requestTimeout: REQUEST_TIMEOUT_MS,
    http: { maxHeaderSize: MAX_HEADER_BYTES },
    // a path that isn't valid percent-encoding is still a path: pass 2 answers it as the Python gate did
    frameworkErrors: (error, req, reply) => {
      if (error.code === 'FST_ERR_BAD_URL' && (req.method === 'GET' || req.method === 'HEAD')) {
        page(req, reply).catch((e: unknown) => {
          gate.log.error('request failed:', e);
          send(reply, 500, TEXT, 'Internal error\n');
        });
        return;
      }
      send(reply, 400, TEXT, 'Bad request\n');
    },
  });
  // forwardAuth requests carry the original request's headers but never its body: nothing is parsed
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, _payload, done) => {
    done(null, undefined);
  });

  function deny(reply: FastifyReply, h: Headers, host: string | undefined, email: string, why: string): FastifyReply {
    gate.log.warn(`deny host=${hostOf(host) || '-'} email=${email} why=${why}`);
    if ((h.accept ?? '').includes('text/html')) return send(reply, 403, HTML, landing.denied());
    return send(reply, 403, TEXT, 'Forbidden: not signed in, or not yours.\n');
  }

  // The main domain's bare / is the hub: a browser landing there goes to it; `/?t3` (the hub's and the menu's T3
  // links) opens T3 and marks the session, so T3's home still reloads as T3. Other paths are T3 as before.
  function frontDoor(cfg: Config, h: Headers): Extra | undefined {
    const uri = splitUri(h['x-forwarded-uri']);
    if (uri.path !== '/' || !wantsPage(h)) return undefined;
    if (new URLSearchParams(uri.query).has('t3')) {
      const secure = cfg.mode === 'none' ? '' : '; Secure';
      return [
        ['Location', '/'],
        ['Set-Cookie', `${T3_OPEN}=1; Path=/; HttpOnly; SameSite=Lax${secure}`],
      ];
    }
    if (cookie(h.cookie, T3_OPEN)) return undefined;
    return [['Location', `${cfg.hubUrl()}/`]];
  }

  // The person signed in on this host over HTTPS, or undefined once this answered the request itself.
  async function signedIn(cfg: Config, host: string, h: Headers, reply: FastifyReply): Promise<string | undefined> {
    const signin = gate.signin;
    if (!signin?.ready()) {
      deny(reply, h, host, '-', 'HTTPS sign-in is not set up yet: run agentctl cloudflare setup');
      return undefined;
    }
    const uri = splitUri(h['x-forwarded-uri']);
    const session = signin.sessionEmail(cookie(h.cookie, SESSION), host);
    const pending = signin.pending(cookie(h.cookie, PENDING), host);
    const from: FlowState = session ? 'signedIn' : pending ? 'authorizing' : 'signedOut';
    if (uri.path === CALLBACK) {
      let email: string;
      try {
        email = await signin.finish(cfg.team, host, new URLSearchParams(uri.query), pending);
      } catch (error) {
        if (!(error instanceof SignInError)) throw error;
        step(from, { type: 'callback.failed' });
        gate.log.warn(`sign-in failed host=${host} why=${error.message}`);
        send(reply, 403, HTML, landing.signinFailed(), [['Set-Cookie', cleared(PENDING)]]);
        return undefined;
      }
      step(from, { type: 'callback.ok' });
      gate.log.info(`signed in host=${host} email=${email}`);
      send(reply, 302, TEXT, '', [
        // absolute: forwardAuth resolves a relative Location against the gate's own address
        ['Location', `https://${host}${safePath(pending?.r || '/')}`],
        ['Set-Cookie', signin.sessionCookie(email, host)],
        ['Set-Cookie', cleared(PENDING)],
      ]);
      return undefined;
    }
    if (uri.path === LOGOUT) {
      step(from, { type: 'logout' });
      const to = `https://${cfg.team}.cloudflareaccess.com/cdn-cgi/access/logout`;
      send(reply, 302, TEXT, '', [
        ['Location', to],
        ['Set-Cookie', cleared(SESSION)],
      ]);
      return undefined;
    }
    const { action } = step(from, { type: 'visit', page: wantsPage(h) });
    if (action === 'admit') return session;
    if (action === 'refuse') {
      send(reply, 401, TEXT, 'Unauthorized: the sign-in expired, reload the page.\n');
      return undefined;
    }
    try {
      const next = safePath(uri.path + (uri.query ? `?${uri.query}` : ''));
      const started = await signin.start(cfg.team, host, next);
      send(reply, 302, TEXT, '', [
        ['Location', started.location],
        ['Set-Cookie', started.cookie],
      ]);
    } catch (error) {
      if (!(error instanceof SignInError)) throw error;
      gate.log.warn(`cannot start a sign-in host=${host} why=${error.message}`);
      send(reply, 503, TEXT, 'Sign-in is unavailable right now; try again in a minute.\n');
    }
    return undefined;
  }

  async function verify(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const h = Headers.parse(req.headers);
    const host = h['x-forwarded-host'];
    const cfg = gate.config.current();
    if (!cfg) return deny(reply, h, host, '-', 'no cluster.json yet');
    const place = cfg.where(host, portOf(host, h['x-forwarded-port']), h['x-agentlab-site']);
    const signin = gate.signin;
    let email: string | undefined;
    if (cfg.https && place) {
      const proto = (h['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase();
      if (proto === 'https') {
        email = await signedIn(cfg, hostOf(host), h, reply);
        if (email === undefined) return reply; // answered: off to sign in, back from it, or refused
      } else if (signin?.live()) {
        const uri = safePath(h['x-forwarded-uri'] ?? '/');
        return send(reply, 308, TEXT, '', [['Location', `https://${hostOf(host)}${uri}`]]);
      }
    }
    if (email === undefined) {
      try {
        email = await whoIs(cfg, gate.keys, h, place === 'domain');
      } catch (error) {
        if (!(error instanceof TokenError)) throw error;
        return deny(reply, h, host, '-', error.message);
      }
    }
    const admin = cfg.mode === 'none' || cfg.admins.has(email);
    const decision = cfg.decide(place, email, cookie(h.cookie, VIEW), admin);
    if (!decision.ok) return deny(reply, h, host, email, decision.why);
    const agent = decision.agent;
    if (
      place === 'domain' &&
      cfg.owned(email).includes(agent) &&
      isT3Path(h['x-forwarded-uri']) &&
      (await gate.onboarding.pending(agent, cfg.upstream(agent)))
    ) {
      return send(reply, 302, TEXT, '', [['Location', `${cfg.hubUrl()}/agents/${agent}/onboarding`]]);
    }
    const front = place === 'domain' ? frontDoor(cfg, h) : undefined;
    if (front) return send(reply, 302, TEXT, '', front);
    const extra: Extra = [
      ['X-Agentlab-User', email],
      ['X-Agentlab-Admin', admin ? '1' : '0'],
      ['X-Agentlab-Agent', agent],
    ];
    // every signed-in mode: the hub trusts this answer only with the proof (no session key, no proof)
    const proof = signin?.proof(email, admin ? '1' : '0', agent) ?? '';
    if (proof) extra.push(['X-Agentlab-Proof', proof]);
    return send(reply, 200, TEXT, 'ok\n', extra);
  }

  async function page(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const h = Headers.parse(req.headers);
    const host = h.host;
    const email = (h['x-agentlab-user'] ?? '').trim().toLowerCase();
    if (!email) return deny(reply, h, host, '-', 'page request without pass 1 headers');
    const cfg = gate.config.current();
    if (!cfg) return deny(reply, h, host, email, 'no cluster.json yet');
    if (cfg.where(host, portOf(host, h['x-forwarded-port']), h['x-agentlab-site']) !== 'domain') {
      return deny(reply, h, host, email, 'gate pages live on the main domain only');
    }
    const admin = h['x-agentlab-admin'] === '1';
    const agent = (h['x-agentlab-agent'] ?? '').trim();
    const current = cfg.agents.has(agent) ? agent : NONE;
    const url = splitUri(req.url);
    const secure = cfg.mode === 'none' ? '' : '; Secure';
    if (url.path.replace(/\/+$/, '') === '/_agentlab/view/me') {
      return redirect(reply, safeNext(url.query), `${VIEW}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
    }
    const m = VIEW_PATH.exec(url.path) ?? T3_PATH.exec(url.path);
    if (m?.[1]) {
      const id = m[1];
      if (!cfg.mayOpen(email, admin).includes(id)) return deny(reply, h, host, email, 'not an agent you may open');
      const to = safeNext(url.query);
      const view = `${VIEW}=${id}; Path=/; HttpOnly; SameSite=Lax${secure}`;
      // only the owner's own browser is paired: an admin opening someone else's agent never is
      const paired =
        !T3_PATH.test(url.path) || !cfg.owned(email).includes(id)
          ? []
          : await signInT3(gate.t3, gate.log, id, cfg.upstream(id), {
              cookie: h.cookie ?? '',
              userAgent: h['user-agent'] ?? '',
              ip: (h['x-forwarded-for'] ?? '').split(',')[0]?.trim() ?? '',
            });
      // opening an agent's chats: T3, not the front door
      return send(reply, 303, TEXT, '', [
        ['Location', to === '/' ? '/?t3' : to],
        ['Set-Cookie', view],
        ...paired.map((c): [string, string] => ['Set-Cookie', c]),
      ]);
    }
    let pending = false;
    if (cfg.owned(email).includes(current)) pending = await gate.onboarding.pending(current, cfg.upstream(current));
    return send(reply, 200, HTML, landing.menu(cfg, email, admin, current, pending));
  }

  function redirect(reply: FastifyReply, to: string, setCookie: string): FastifyReply {
    return send(reply, 303, TEXT, '', [
      ['Location', to],
      ['Set-Cookie', setCookie],
    ]);
  }

  app.route({
    method: ['GET', 'HEAD'],
    url: '/health',
    handler: (_req, reply) => send(reply, 200, TEXT, 'ok\n'),
  });
  // forwardAuth may keep the original method, so /verify answers them all
  app.all('/verify', verify);
  app.all('/*', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD') return page(req, reply);
    return send(reply, 405, TEXT, 'Method not allowed\n');
  });
  // a method Fastify has no route for (WebDAV's PROPFIND, say) is refused like any other non-GET request
  app.setNotFoundHandler((_req, reply) => send(reply, 405, TEXT, 'Method not allowed\n'));
  app.setErrorHandler((error, _req, reply) => {
    gate.log.error('request failed:', error);
    return send(reply, 500, TEXT, 'Internal error\n');
  });
  return app;
}
