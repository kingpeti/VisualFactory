import type http from 'node:http';
import net from 'node:net';
import { debugLog } from './log.ts';

// The request boundary (#14): refuses requests and websocket upgrades a web page on another site could make through the
// manager's browser. It covers cross-site request forgery and cross-site websocket hijacking (Fetch Metadata and Origin),
// and DNS rebinding (a foreign name resolving to this machine: the Host check, on every request, since GETs read the
// office's state, prompts and screens). It is not authentication: local processes, clients that send no Origin (agent
// CLIs' hooks, MCP, curl) and pages served on the office's own origin (gateway previews, until #24) all pass.

/** What the boundary reads off a request; header values repeated in the request come joined with ', '. */
export interface BoundaryRequest {
  method: string;
  url: string;
  upgrade: boolean;
  host: string | null;
  origin: string | null;
  fetchSite: string | null;
  fetchMode: string | null;
  fetchDest: string | null;
}

/** Names and origins the office answers to besides loopback and IP addresses. */
export interface BoundaryTrust {
  /** Lowercased host names, matched whole. */
  names: ReadonlySet<string>;
  /** Name endings ('.ts.net'), matched after at least one label. */
  suffixes: readonly string[];
  /** Serialized origins (`https://office.example`) accepted whatever the Host says. */
  origins: ReadonlySet<string>;
}

export type BoundaryRefusal = 'malformed' | 'host' | 'origin' | 'cross-site';
export type BoundaryDecision = { allow: true } | { allow: false; reason: BoundaryRefusal };

const ECHO_MAX = 200;
const NAME = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/i;
const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`);

/** A Host header's name and port: no userinfo, path, list or space; IPv6 only in brackets. Null when it's none of that. */
export function parseAuthority(host: string | null): { hostname: string; port: number | null } | null {
  if (!host) return null;
  const match = host.match(/^(\[[^\]]*\]|[^:[\]]+)(?::(\d{1,5}))?$/);
  if (!match) return null;
  const [, hostname, portText] = match;
  const port = portText === undefined ? null : Number(portText);
  if (port !== null && (port < 1 || port > 65535)) return null;
  if (hostname.startsWith('[') ? !net.isIPv6(hostname.slice(1, -1)) : !NAME.test(hostname)) return null;
  return { hostname: hostname.toLowerCase(), port };
}

/** A canonical IP literal: a dotted quad without leading zeros, or a bracketed IPv6 address without a zone. */
export function isIpLiteral(hostname: string): boolean {
  if (IPV4.test(hostname)) return true;
  const inner = hostname.match(/^\[(.+)\]$/)?.[1];
  return !!inner && !inner.includes('%') && net.isIPv6(inner);
}

function trustedName(hostname: string, trust: BoundaryTrust): boolean {
  if (hostname === 'localhost' || isIpLiteral(hostname) || trust.names.has(hostname)) return true;
  return trust.suffixes.some((suffix) => hostname.endsWith(suffix) && hostname.length > suffix.length);
}

/** An Origin header as `{ origin, hostname, port }`: http(s), no path, not 'null'; null otherwise. */
function parseOrigin(value: string): { origin: string; hostname: string; port: number } | null {
  if (!/^https?:\/\/[^/?#@\s,]+$/i.test(value)) return null;
  try {
    const url = new URL(value);
    return { origin: url.origin, hostname: url.hostname.toLowerCase(), port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80 };
  } catch {
    return null;
  }
}

function pathOf(url: string): string {
  return url.split('?')[0];
}

/** Express matches routes case-insensitively, so /API/state reaches the API too. */
function officeApiPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === '/api' || lower.startsWith('/api/') || lower === '/ws' || lower.startsWith('/ws/');
}

/**
 * Whether the office takes this request; the first failing step wins: the target must be a path, the Host a trusted
 * name or an IP address, Fetch Metadata same-origin (or absent) except for top-level page loads outside /api and /ws,
 * and an Origin, when there is one, the Host's own or a trusted one. No Origin passes: browsers send one on every
 * request that changes something, the office's other callers don't. Origin 'null' passes only with same-origin Fetch
 * Metadata, which no page can forge: browsers send it for a form on a no-referrer page (a preview's app, say).
 */
export function checkRequest(request: BoundaryRequest, trust: BoundaryTrust): BoundaryDecision {
  if (!/^\/(?!\/)[^\s#]*$/.test(request.url)) return { allow: false, reason: 'malformed' };
  const authority = parseAuthority(request.host);
  if (!authority || !trustedName(authority.hostname, trust)) return { allow: false, reason: 'host' };
  const site = request.fetchSite;
  if (site !== null && site !== 'same-origin' && site !== 'none') {
    const pageLoad =
      !request.upgrade &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      request.fetchMode === 'navigate' &&
      (request.fetchDest === null || request.fetchDest === 'document') &&
      !officeApiPath(pathOf(request.url));
    if (!pageLoad) return { allow: false, reason: 'cross-site' };
  }
  if (request.origin === null || (request.origin === 'null' && site === 'same-origin')) return { allow: true };
  const origin = parseOrigin(request.origin);
  if (!origin) return { allow: false, reason: 'origin' };
  if (trust.origins.has(origin.origin)) return { allow: true };
  const hostPort = authority.port ?? (origin.origin.startsWith('https:') ? 443 : 80);
  return origin.hostname === authority.hostname && origin.port === hostPort ? { allow: true } : { allow: false, reason: 'origin' };
}

/** An http(s) origin without a path, as `URL.origin` writes it; null for anything else. */
function originOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** SWARM_ALLOWED_ORIGINS: a comma list of http(s) origins without a path; anything else comes back as invalid. */
export function parseAllowedOrigins(raw: string | undefined): { origins: string[]; invalid: string[] } {
  const origins: string[] = [];
  const invalid: string[] = [];
  for (const entry of (raw ?? '').split(',').map((part) => part.trim()).filter(Boolean)) {
    const origin = originOf(entry);
    if (origin) origins.push(origin);
    else invalid.push(entry);
  }
  return { origins, invalid };
}

/**
 * What the office trusts beyond loopback and IP addresses: this computer's name (and `<name>.local`), the listen
 * address when it's a name, Tailscale's `.ts.net` names, and the hosts and origins of "Office address for links"
 * (`officeUrl`, '' for none) and SWARM_ALLOWED_ORIGINS.
 */
export function boundaryTrust(options: { bindHost: string; hostname: string; officeUrl: string; extraOrigins: readonly string[] }): BoundaryTrust {
  const names = new Set<string>();
  const origins = new Set<string>();
  const hostname = options.hostname.trim().toLowerCase();
  if (NAME.test(hostname)) names.add(hostname).add(`${hostname}.local`);
  const bindHost = options.bindHost.trim().toLowerCase();
  if (net.isIP(bindHost) === 0 && NAME.test(bindHost)) names.add(bindHost);
  for (const raw of [options.officeUrl, ...options.extraOrigins]) {
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      names.add(url.hostname.toLowerCase());
      origins.add(url.origin);
    } catch {
      // Settings and parseAllowedOrigins only keep valid URLs; anything else adds nothing.
    }
  }
  return { names, suffixes: ['.ts.net'], origins };
}

function echo(value: string): string {
  return value.length > ECHO_MAX ? `${value.slice(0, ECHO_MAX)}…` : value;
}

/** The refusal's answer, in words the manager can act on; echoed header values are capped. */
export function refusalMessage(reason: BoundaryRefusal, request: BoundaryRequest): string {
  if (reason === 'host') {
    const name = echo(parseAuthority(request.host)?.hostname ?? request.host ?? '');
    return `This office doesn't answer to "${name}". Open it at localhost or its IP address, or add https://${name} to Settings, Notifications, "Office address for links" (or SWARM_ALLOWED_ORIGINS).`;
  }
  if (reason === 'origin') return `This office doesn't take requests from pages on ${echo(request.origin ?? '')}. Open the office itself, or add that address to Settings, Notifications, "Office address for links" (or SWARM_ALLOWED_ORIGINS).`;
  if (reason === 'cross-site') return "This office doesn't take requests from other websites.";
  return 'This office only takes requests for a path.';
}

// ---------- adapters ----------

const HEADERS: Record<string, 'host' | 'origin' | 'fetchSite' | 'fetchMode' | 'fetchDest'> = {
  host: 'host',
  origin: 'origin',
  'sec-fetch-site': 'fetchSite',
  'sec-fetch-mode': 'fetchMode',
  'sec-fetch-dest': 'fetchDest',
};

/**
 * The boundary's view of a Node request. Headers come from rawHeaders, with repeats joined: Node keeps only the first
 * Host or Origin in `req.headers`, so a smuggled second one would otherwise go unseen.
 */
export function requestFacts(req: http.IncomingMessage, upgrade: boolean): BoundaryRequest {
  const facts: BoundaryRequest = { method: req.method ?? '', url: req.url ?? '', upgrade, host: null, origin: null, fetchSite: null, fetchMode: null, fetchDest: null };
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const field = HEADERS[req.rawHeaders[i].toLowerCase()];
    if (!field) continue;
    const value = req.rawHeaders[i + 1];
    const seen = facts[field];
    facts[field] = seen === null ? value : `${seen}, ${value}`;
  }
  return facts;
}

/** A path for the log: no query, and no session token after /api/hooks/ or /api/mcp/. */
function loggedPath(url: string): string {
  const path = pathOf(url);
  const token = path.match(/^\/api\/(hooks|mcp)\//i);
  return echo(token ? `${token[0]}…` : path);
}

function warning(reason: BoundaryRefusal, facts: BoundaryRequest): string {
  const where = `(${echo(facts.method)} ${loggedPath(facts.url)})`;
  if (reason === 'host') return `  refused a request for "${echo(facts.host ?? '')}" ${where}`;
  if (reason === 'origin') return `  refused a request from ${echo(facts.origin ?? '')} ${where}`;
  if (reason === 'cross-site') return `  refused a cross-site request from ${echo(facts.origin ?? 'another site')} ${where}`;
  return `  refused a malformed request (${echo(facts.method)})`;
}

const SEEN_MAX = 100;

/**
 * The boundary in front of the office: `middleware` for every HTTP request (before any body is read), `guardUpgrade` for
 * every websocket upgrade (the office's own and the preview gateway's). Each refusal warns once per reason and value,
 * up to SEEN_MAX of them; past that, one line says the rest go unreported.
 */
export function createBoundary(getTrust: () => BoundaryTrust, warn: (line: string) => void = console.warn) {
  const accepted = new Set<string>();
  const refused = new Set<string>();
  let quiet = false;
  const decide = (facts: BoundaryRequest): BoundaryDecision => {
    const decision = checkRequest(facts, getTrust());
    if (decision.allow) {
      const key = `${facts.host} ${facts.origin}`;
      if (!accepted.has(key) && accepted.size < SEEN_MAX) {
        accepted.add(key);
        debugLog('boundary', 'accepted', { host: facts.host, origin: facts.origin });
      }
      return decision;
    }
    const { reason } = decision;
    debugLog('boundary', 'refused', { reason, method: facts.method, path: loggedPath(facts.url), host: facts.host, origin: facts.origin, fetchSite: facts.fetchSite });
    const value = reason === 'host' ? facts.host : reason === 'malformed' ? facts.method : (facts.origin ?? facts.fetchSite);
    const key = `${reason}:${value}`;
    if (refused.has(key)) return decision;
    if (refused.size < SEEN_MAX) {
      refused.add(key);
      warn(warning(reason, facts));
    } else if (!quiet) {
      quiet = true;
      warn('  refused more requests than it reports; SWARM_DEBUG=boundary logs each one');
    }
    return decision;
  };

  /** Express (or plain Node) middleware: a refusal answers 403 and the request goes no further. */
  const middleware = (req: http.IncomingMessage, res: http.ServerResponse, next: () => void): void => {
    const facts = requestFacts(req, false);
    const decision = decide(facts);
    if (decision.allow) return next();
    const message = refusalMessage(decision.reason, facts);
    const api = pathOf(facts.url).toLowerCase().startsWith('/api/');
    res.writeHead(403, {
      'Content-Type': api ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(api ? JSON.stringify({ error: message }) : message);
  };

  /** True when the upgrade may go on; false when it was refused with a 403 and its socket closed. */
  const guardUpgrade = (req: http.IncomingMessage, socket: net.Socket): boolean => {
    if (decide(requestFacts(req, true)).allow) return true;
    socket.on('error', () => undefined);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
    return false;
  };

  return { middleware, guardUpgrade };
}
