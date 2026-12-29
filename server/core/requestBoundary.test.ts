import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { boundaryTrust, checkRequest, createBoundary, isIpLiteral, parseAllowedOrigins, parseAuthority, refusalMessage, type BoundaryRequest } from './requestBoundary.ts';

// The debug scope is read once, when server/core/log.ts loads; vi.hoisted runs before the imports, so the lines can be checked.
vi.hoisted(() => {
  process.env.SWARM_DEBUG = 'boundary';
});

afterAll(() => {
  process.env.SWARM_DEBUG = '';
});

const TRUST = boundaryTrust({ bindHost: '127.0.0.1', hostname: 'Office-PC', officeUrl: 'https://office.example/', extraOrigins: [] });

function request(fields: Partial<BoundaryRequest>): BoundaryRequest {
  return { method: 'GET', url: '/api/state', upgrade: false, host: 'localhost:4317', origin: null, fetchSite: null, fetchMode: null, fetchDest: null, ...fields };
}

const verdict = (fields: Partial<BoundaryRequest>) => {
  const decision = checkRequest(request(fields), TRUST);
  return decision.allow ? 'allow' : decision.reason;
};

describe('the Host check', () => {
  it('passes loopback, IP literals, this computer and Tailscale names without an Origin', () => {
    for (const host of ['localhost:4317', 'LOCALHOST', '127.0.0.1:4317', '[::1]:4317', '192.168.1.20:4317', '100.101.102.103', '[fd7a:115c:a1e0::1]:4317'])
      expect(verdict({ host }), host).toBe('allow');
    for (const host of ['OFFICE-PC:4317', 'office-pc.local', 'office.example', 'x.tail1234.ts.net', 'office-pc.tail1234.ts.net:443'])
      expect(verdict({ host }), host).toBe('allow');
  });

  it('refuses other names, rebinding names and non-canonical IP addresses', () => {
    const refused = ['ts.net', 'xts.net', '.ts.net', 'ts.net.evil.com', 'evil.example', '127.0.0.1.nip.io', 'localhost.evil.com', 'evil.localhost', 'localhost.'];
    const notCanonical = ['127.1', '2130706433', '0x7f000001', '0177.0.0.1', '127.000.0.1', '[::1%lo0]', '::1:4317', '::1'];
    for (const host of [...refused, ...notCanonical]) expect(verdict({ host }), host).toBe('host');
  });

  it('refuses malformed or missing Hosts', () => {
    for (const host of [null, '', 'user@localhost', 'localhost/path', 'localhost, evil.example', 'localhost:0', 'localhost:65536', 'localhost:+1', 'localhost:', 'local host', '[::1']) {
      expect(verdict({ host }), String(host)).toBe('host');
    }
  });

  it('reads names, ports and bracketed IPv6', () => {
    expect(parseAuthority('Office-PC:4317')).toEqual({ hostname: 'office-pc', port: 4317 });
    expect(parseAuthority('[FD7A::1]')).toEqual({ hostname: '[fd7a::1]', port: null });
    expect(parseAuthority('a:65535')).toEqual({ hostname: 'a', port: 65535 });
    expect(isIpLiteral('10.0.0.255')).toBe(true);
    expect(isIpLiteral('10.0.0.256')).toBe(false);
    expect(isIpLiteral('[::ffff:127.0.0.1]')).toBe(true);
  });
});

describe('the Origin check', () => {
  it("passes the Host's own origin for changes and upgrades", () => {
    expect(verdict({ method: 'POST', host: 'localhost:4317', origin: 'http://localhost:4317' })).toBe('allow');
    expect(verdict({ method: 'DELETE', host: '127.0.0.1:4391', origin: 'http://127.0.0.1:4391' })).toBe('allow');
    expect(verdict({ url: '/ws', upgrade: true, host: '[::1]:4317', origin: 'http://[::1]:4317' })).toBe('allow');
    expect(verdict({ method: 'POST', host: 'x.tail1234.ts.net', origin: 'https://x.tail1234.ts.net' })).toBe('allow');
    expect(verdict({ method: 'POST', host: 'x.tail1234.ts.net:443', origin: 'https://X.tail1234.ts.net' })).toBe('allow');
    expect(verdict({ method: 'POST', host: '192.168.1.20', origin: 'http://192.168.1.20' })).toBe('allow');
  });

  it('refuses other origins and malformed ones', () => {
    const refused = [
      ['localhost:4317', 'https://evil.example'],
      ['localhost:4317', 'http://localhost:6301'],
      ['localhost:4317', 'http://127.0.0.1:4317'],
      ['localhost:4317', 'https://localhost'],
      ['x.tail1234.ts.net', 'https://y.tail5678.ts.net'],
      ['x.tail1234.ts.net:443', 'http://x.tail1234.ts.net'],
      ['localhost:4317', 'null'],
      ['localhost:4317', 'file://'],
      ['localhost:4317', 'http://localhost:4317/path'],
      ['localhost:4317', 'http://localhost:4317, http://localhost:4317'],
      ['localhost:4317', 'http://user@localhost:4317'],
      ['localhost:4317', ''],
    ];
    for (const [host, origin] of refused) expect(verdict({ method: 'POST', host, origin }), `${host} ${origin}`).toBe('origin');
  });

  it('passes a trusted origin whatever the Host says, as behind a proxy that rewrites it', () => {
    expect(verdict({ method: 'POST', host: '127.0.0.1:4317', origin: 'https://office.example' })).toBe('allow');
    const env = boundaryTrust({ bindHost: '0.0.0.0', hostname: 'pc', officeUrl: '', extraOrigins: ['http://b.lan:8080'] });
    expect(checkRequest(request({ method: 'POST', host: 'localhost:4317', origin: 'http://b.lan:8080' }), env)).toEqual({ allow: true });
    expect(checkRequest(request({ method: 'POST', host: 'localhost:4317', origin: 'http://b.lan:8081' }), env)).toEqual({ allow: false, reason: 'origin' });
  });

  it('passes the dev proxy only when it keeps the Host', () => {
    expect(verdict({ method: 'POST', host: 'localhost:5317', origin: 'http://localhost:5317' })).toBe('allow');
    expect(verdict({ method: 'POST', host: 'localhost:4317', origin: 'http://localhost:5317' })).toBe('origin');
  });
});

describe('Fetch Metadata', () => {
  it('refuses cross-site and same-site requests except page loads outside /api and /ws', () => {
    expect(verdict({ method: 'POST', url: '/api/voice/sample', fetchSite: 'cross-site', fetchMode: 'no-cors', fetchDest: 'empty' })).toBe('cross-site');
    expect(verdict({ url: '/api/state', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'document' })).toBe('cross-site');
    expect(verdict({ url: '/API/state', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'document' })).toBe('cross-site');
    expect(verdict({ url: '/Api/voice/sample', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'document' })).toBe('cross-site');
    expect(verdict({ url: '/WS/term', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'document' })).toBe('cross-site');
    expect(verdict({ url: '/', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'iframe' })).toBe('cross-site');
    // A service worker's fetch() of a navigation; the office's own worker answers page loads with the navigation preload.
    expect(verdict({ url: '/', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'empty' })).toBe('cross-site');
    expect(verdict({ url: '/icon.png', fetchSite: 'same-site', fetchMode: 'no-cors', fetchDest: 'image' })).toBe('cross-site');
    expect(verdict({ url: '/ws', upgrade: true, fetchSite: 'cross-site', fetchMode: 'websocket' })).toBe('cross-site');
    expect(verdict({ method: 'POST', url: '/', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'document' })).toBe('cross-site');
    expect(verdict({ url: '/', fetchSite: 'same-origin, cross-site', fetchMode: 'cors' })).toBe('cross-site');
    expect(verdict({ url: '/', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'document' })).toBe('allow');
    expect(verdict({ method: 'HEAD', url: '/?tab=company', fetchSite: 'cross-site', fetchMode: 'navigate' })).toBe('allow');
  });

  it("passes Origin 'null' only with same-origin Fetch Metadata, as from a form on a no-referrer page", () => {
    expect(verdict({ method: 'POST', url: '/preview/6301/save', origin: 'null', fetchSite: 'same-origin', fetchMode: 'navigate', fetchDest: 'document' })).toBe('allow');
    expect(verdict({ method: 'POST', origin: 'null', fetchSite: 'cross-site', fetchMode: 'navigate', fetchDest: 'document' })).toBe('cross-site');
    expect(verdict({ method: 'POST', origin: 'null', fetchSite: 'none' })).toBe('origin');
    expect(verdict({ method: 'POST', origin: 'null' })).toBe('origin');
  });

  it('passes same-origin and user-typed requests, and a mode without a site', () => {
    expect(verdict({ method: 'POST', fetchSite: 'same-origin', fetchMode: 'cors' })).toBe('allow');
    expect(verdict({ url: '/', fetchSite: 'none', fetchMode: 'navigate' })).toBe('allow');
    expect(verdict({ method: 'POST', fetchMode: 'cors' })).toBe('allow');
  });
});

describe('the request target', () => {
  it('must be a path', () => {
    for (const url of ['//evil', '*', 'http://evil/api', '/api state', '/x#y', '', 'localhost:4317']) expect(verdict({ url }), url).toBe('malformed');
    expect(verdict({ url: '/' })).toBe('allow');
  });
});

describe('trust and settings', () => {
  it('trusts the computer, a named listen address and the office address', () => {
    const plain = boundaryTrust({ bindHost: '0.0.0.0', hostname: 'Office-PC', officeUrl: '', extraOrigins: [] });
    expect([...plain.names]).toEqual(['office-pc', 'office-pc.local']);
    expect([...plain.origins]).toEqual([]);
    expect(plain.suffixes).toEqual(['.ts.net']);
    expect([...boundaryTrust({ bindHost: '::', hostname: '', officeUrl: '', extraOrigins: [] }).names]).toEqual([]);
    const named = boundaryTrust({ bindHost: 'office.lan', hostname: 'pc', officeUrl: 'https://Office.Example:8443/office/', extraOrigins: ['http://b.lan:8080'] });
    expect([...named.names]).toEqual(['pc', 'pc.local', 'office.lan', 'office.example', 'b.lan']);
    expect([...named.origins]).toEqual(['https://office.example:8443', 'http://b.lan:8080']);
  });

  it('reads SWARM_ALLOWED_ORIGINS', () => {
    expect(parseAllowedOrigins('https://a.example, http://b.lan:8080, bogus, https://c.example/path, ftp://d,, https://E.example/')).toEqual({
      origins: ['https://a.example', 'http://b.lan:8080', 'https://e.example'],
      invalid: ['bogus', 'https://c.example/path', 'ftp://d'],
    });
    expect(parseAllowedOrigins(undefined)).toEqual({ origins: [], invalid: [] });
  });

  it('says how to open an office under another name, with echoed values capped', () => {
    expect(refusalMessage('host', request({ host: 'office-pc.lan:4317' }))).toBe(
      'This office doesn\'t answer to "office-pc.lan". Open it at localhost or its IP address, or add https://office-pc.lan to Settings, Notifications, "Office address for links" (or SWARM_ALLOWED_ORIGINS).',
    );
    const long = refusalMessage('origin', request({ origin: `https://${'a'.repeat(500)}.example` }));
    expect(long.length).toBeLessThan(400);
    expect(refusalMessage('cross-site', request({}))).toMatch(/other websites/);
  });
});

// ---------- the adapters, on loopback servers ----------

describe('the boundary in front of a server (loopback only)', () => {
  const servers: http.Server[] = [];
  const logged: string[] = [];
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => void logged.push(parts.map(String).join(' ')));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    logged.length = 0;
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });
  const listen = async (server: http.Server) => {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    return (server.address() as AddressInfo).port;
  };
  const send = (port: number, options: { method?: string; path?: string; headers?: Record<string, string>; body?: Buffer | string }) =>
    new Promise<{ status: number; type: string; nosniff: string; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path ?? '/', headers: options.headers }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), nosniff: String(res.headers['x-content-type-options']), body }));
      });
      req.on('error', reject);
      req.end(options.body);
    });

  /** An express app behind the boundary, the way server/index.ts builds the office. */
  const office = async () => {
    const warnings: string[] = [];
    const reached: string[] = [];
    const boundary = createBoundary(() => TRUST, (line) => warnings.push(line));
    const app = express();
    app.use(boundary.middleware);
    app.use(express.json({ limit: '1mb' }));
    app.all(/.*/, (req, res) => {
      reached.push(`${req.method} ${req.url}`);
      res.json({ ok: true });
    });
    const server = http.createServer(app);
    const wss = new WebSocketServer({ noServer: true });
    const connected: string[] = [];
    wss.on('connection', (_socket, req) => connected.push(String(req.headers.origin)));
    server.on('upgrade', (req, socket, head) => {
      if (!boundary.guardUpgrade(req, socket as net.Socket)) return;
      wss.handleUpgrade(req, socket, head, (socket) => wss.emit('connection', socket, req));
    });
    const port = await listen(server);
    return { port, warnings, reached, connected, wss };
  };

  it('answers a foreign Host with a 403 JSON before the handler, and a refused page as text', async () => {
    const { port, reached } = await office();
    const api = await send(port, { path: '/api/state', headers: { host: 'evil.example' } });
    expect(api.status).toBe(403);
    expect(api.type).toMatch(/^application\/json/);
    expect(JSON.parse(api.body).error).toContain('"evil.example"');
    const page = await send(port, { path: '/', headers: { host: 'evil.example:4317' } });
    expect([page.status, page.nosniff]).toEqual([403, 'nosniff']);
    expect(page.type).toMatch(/^text\/plain/);
    expect(reached).toEqual([]);
  });

  it('refuses a foreign Origin before reading its body', async () => {
    const { port, reached } = await office();
    const big = Buffer.alloc(2 * 1024 * 1024, 'a');
    const refused = await send(port, { method: 'POST', path: '/api/repos/x/sync', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: big });
    expect(refused.status).toBe(403);
    expect(reached).toEqual([]);
  });

  it('passes matching-Origin and originless changes on', async () => {
    const { port, reached } = await office();
    const json = { 'content-type': 'application/json' };
    expect((await send(port, { method: 'POST', path: '/api/a', headers: { ...json, origin: `http://127.0.0.1:${port}` }, body: '{}' })).status).toBe(200);
    expect((await send(port, { method: 'POST', path: '/api/hooks/tok', headers: json, body: '{}' })).status).toBe(200);
    expect(reached).toEqual(['POST /api/a', 'POST /api/hooks/tok']);
  });

  it('refuses a request with two Host lines', async () => {
    const { port, reached } = await office();
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`));
      let text = '';
      socket.on('data', (chunk) => (text += chunk.toString()));
      socket.on('end', () => resolve(text));
      socket.on('error', reject);
    });
    // Node itself may refuse the repeated Host (400); either way the request never reaches the office.
    expect(answer).toMatch(/^HTTP\/1\.1 (403|400) /);
    expect(reached).toEqual([]);
  });

  it('refuses a foreign upgrade with a 403 and lets matching and originless ones through', async () => {
    const { port, connected, wss } = await office();
    const open = (origin?: string) =>
      new Promise<number>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin ? { origin } : {});
        socket.on('open', () => {
          socket.close();
          resolve(101);
        });
        socket.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        socket.on('error', () => resolve(0));
      });
    expect(await open('https://evil.example')).toBe(403);
    expect(await open(`http://127.0.0.1:${port}`)).toBe(101);
    expect(await open()).toBe(101);
    expect(connected).toEqual([`http://127.0.0.1:${port}`, 'undefined']);
    wss.close();
  });

  it('warns once per refusal, at most 100 times and then once more, without session tokens', async () => {
    const warnings: string[] = [];
    const boundary = createBoundary(() => TRUST, (line) => warnings.push(line));
    const run = (rawHeaders: string[], url = '/api/hooks/SECRETtoken42?x=SECRETquery') => {
      const req = { method: 'POST', url, rawHeaders } as unknown as http.IncomingMessage;
      let status = 0;
      const res = { writeHead: (code: number) => (status = code), end: () => undefined } as unknown as http.ServerResponse;
      boundary.middleware(req, res, () => (status = 200));
      return status;
    };
    const refuse = (origin: string, url?: string) => run(['Host', 'localhost:4317', 'Origin', origin], url);
    // Accepted pairs don't use up the refusals' warnings.
    for (let port = 1; port <= 100; port++) expect(run(['Host', `localhost:${port}`])).toBe(200);
    expect(refuse('https://evil.example')).toBe(403);
    expect(refuse('https://evil.example', '/api/mcp/SECRETtoken42')).toBe(403);
    expect(warnings).toEqual(['  refused a request from https://evil.example (POST /api/hooks/…)']);
    expect(refuse('https://case.example', '/API/Hooks/SECRETtoken42')).toBe(403);
    expect(warnings[1]).toBe('  refused a request from https://case.example (POST /API/Hooks/…)');
    for (let i = 0; i < 101; i++) refuse(`https://evil${i}.example`);
    expect(warnings).toHaveLength(101);
    expect(warnings[100]).toBe('  refused more requests than it reports; SWARM_DEBUG=boundary logs each one');
    refuse('https://evil-more.example');
    expect(warnings).toHaveLength(101);
    const lines = [...warnings, ...logged];
    expect(logged.some((line) => line.startsWith('[boundary] refused'))).toBe(true);
    for (const line of lines) expect(line).not.toMatch(/SECRET/);
  });

  it('logs each accepted Host and Origin pair once, for the phone check', async () => {
    const { port } = await office();
    await send(port, { path: '/api/state' });
    await send(port, { path: '/api/state' });
    const accepted = logged.filter((line) => line.startsWith('[boundary] accepted'));
    expect(accepted).toEqual([`[boundary] accepted {"host":"127.0.0.1:${port}","origin":null}`]);
  });
});
