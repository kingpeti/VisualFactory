import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_OFFICE, type OfficeAddress, officeAddress, officeCalls, officeIn, officeInCode, officeOpened, setOfficeAddress } from './officeAddress.ts';
import { boundaryTrust } from '#core/requestBoundary.ts';
import { splitCommands } from './shellCommands.ts';

const OFFICE: OfficeAddress = {
  ports: [4317, 5317],
  trust: boundaryTrust({ bindHost: '127.0.0.1', hostname: 'Desk-PC', officeUrl: 'https://office.example', extraOrigins: [] }),
  ips: () => ['192.168.1.20', 'fd00::20'],
};

type Shell = Parameters<typeof splitCommands>[1];

/** Where a line would call the office: the host, or null. */
function called(line: string, shell: Shell = 'bash', office = OFFICE): string | null {
  const calls = officeCalls(line, office);
  const commands = splitCommands(line, shell);
  const hits = commands ? commands.map((command) => calls.command(command)) : [calls.unreadable()];
  return hits.find(Boolean)?.host ?? null;
}

describe('officeIn', () => {
  it.each([
    'localhost:4317', 'LOCALHOST:4317', 'localhost.:4317', 'app.localhost:4317', '127.0.0.1:4317', '127.1:4317', '127.8.9.10:4317', '0x7f.1:4317', '2130706433:4317', '0.0.0.0:4317',
    '[::1]:4317', '[::]:4317', '[::ffff:127.0.0.1]:4317', 'desk-pc:4317', 'desk-pc.local:4317', 'desk-pc.tail1.ts.net:4317', '192.168.1.20:4317', '[fd00::20]:4317', 'office.example:4317',
    'localhost:5317', 'http://localhost:4317/api', 'http://me:pw@localhost:4317/', 'ws://localhost:4317/ws', '"http:\\/\\/localhost:4317"', 'first localhost:5201, then localhost:4317',
    'http://localhost:04317/api', 'http://[::ffff:192.168.1.20]:4317/api', 'localhost:{3000,4317}/health', 'https://office.example/api', 'wss://office.example/ws', 'https://desk-pc.tail1.ts.net/api',
  ])('finds the office in %s', (text) => {
    expect(officeIn(text, OFFICE)).not.toBeNull();
  });

  it.each([
    'localhost:4400', 'localhost:43170', 'localhost:14317', 'localhost', 'http://localhost/', 'otel-collector:4317', 'mylocalhost:4317', '192.168.1.21:4317', '[fd00::21]:4317', 'other.tail1.ts.net:4317',
    'http://office.example/', 'http://localhost:4317@localhost:5201/health', 'http://localhost:4317secret@localhost:5201/health', 'https://other.tail1.ts.net/', 'http://desk-pc.tail1.ts.net/', 'https://office.example.org/', 'port: 4317', ':4317', 'https://example.com/?port=4317', '4317',
  ])('leaves %s alone', (text) => {
    expect(officeIn(text, OFFICE)).toBeNull();
  });

  it("knows an office on a scheme's own port", () => {
    const web = { ...OFFICE, ports: [80, 443] };
    for (const text of ['http://localhost/api', 'https://127.0.0.1', 'localhost:80']) expect(officeIn(text, web), text).not.toBeNull();
    for (const text of ['http://localhost:8080', 'http://example.com']) expect(officeIn(text, web), text).toBeNull();
  });

  it("gives the host, and a preview at its own address, but never a path or query, which can hold a session's token", () => {
    expect(officeIn('http://me:pw@localhost:4317/api/hooks/secret?token=secret', OFFICE)).toEqual({ host: 'localhost:4317', preview: null });
    expect(officeIn('https://me:pw@office.example/api/hooks/secret', OFFICE)).toEqual({ host: 'office.example', preview: null });
    expect(officeIn('http://localhost:4317/preview/6301/about?token=secret', OFFICE)).toEqual({ host: 'localhost:4317', preview: 'http://localhost:6301/about' });
    expect(officeIn('https://office.example/preview/6301', OFFICE)).toEqual({ host: 'office.example', preview: 'http://localhost:6301/' });
    expect(officeIn(`http://localhost:4317/preview/6301/${'a/'.repeat(500)}`, OFFICE)?.preview).toBe(`http://localhost:6301/${'a/'.repeat(500)}`);
  });

  it('finds it in an address to open, not where a query or hash only names it', () => {
    for (const address of ['http://localhost:4317/api/state?next=http://localhost:5201/', 'http://localhost:4317?x', 'http://localhost:4317/#board', 'view-source:http://localhost:4317/', 'http:///localhost:4317/', 'http:/\\localhost:4317/']) expect(officeOpened(address, OFFICE), address).not.toBeNull();
    for (const address of ['https://github.com/search?q=localhost:4317&type=code', 'http://localhost:5201/login?next=http://localhost:4317/', 'http://localhost:4317,secret@localhost:5201/health', 'http://localhost:4317;secret@localhost:5201/health', 'http://localhost:4317(a&b)@localhost:5201/health', 'http://localhost:4317;$ecret@localhost:5201/health', 'http://localhost:5201/#/check?url=http://localhost:4317', 'https://web.archive.org/web/2024/http://localhost:4317/']) expect(officeOpened(address, OFFICE), address).toBeNull();
  });

  it('takes a password for no address, whatever origins the office trusts', () => {
    const office = { ...OFFICE, trust: { ...OFFICE.trust, origins: new Set(['http://localhost:4317']) } };
    expect(officeOpened('http://localhost:4317,secret@localhost:5201/health', office)).toBeNull();
    expect(officeOpened('http://secret@localhost:4317/api', office)).not.toBeNull();
  });

  it('judges a request by the options written into it, not by another object of the code', () => {
    const other = "const metadata = { port: 4317, host: 'localhost' }; console.log(metadata)";
    for (const options of ["{ hostname: 'localhost', port: 3000 }", "{ headers: { accept: '*/*' }, port: 3000, path: '/api' }", "{ hostname: 'localhost', port: 3000, path: '/api/security' }", "{ hostname: 'localhost', port: 3000, path: '/?next=http://localhost:4317' }", "{ port: 3000 /* not http://localhost:4317 */ }", "{ host: 'localhost', port: 3000, path: '/preview?url=http://localhost:4317' }", "{ hostname: 'localhost', port: 3000, /* example: 'http://localhost:4317' */ }", "{ host: 'localhost', port: 3000, path: '/login?next=' + encodeURIComponent('http://localhost:4317/') }"]) expect(officeInCode(`http.get(${options}); ${other}`, OFFICE), options).toBeNull();
    for (const code of ["axios({ path: '/*', url: 'http://localhost:4317/api', note: '*/', port: 3000, host: 'localhost' })", "http.get({ hostname: 'localhost', port: 4317 })", 'http.get({ port: 4317 })', `http.get({ hostname: 'localhost', port: 3000 }); http.get(metadata); ${other}`, `http.get({ ...metadata }); ${other}`, `http.get({ port: 3000, host: 'localhost', ...metadata }); ${other}`, "axios.request({ url: 'http://localhost:4317/api', port: 3000, host: 'localhost' })", "axios.request({ 'baseURL': 'http://localhost:4317', port: 3000, host: 'localhost' })", "axios.request({ url /* route */: 'http://localhost:4317/api/state', port: 3000, host: 'localhost' })", "axios.request({ ['url']: 'http://localhost:4317', port: 3000, host: 'localhost' })", "const url = 'http://localhost:4317'; axios.request({ host: 'localhost', port: 3000, url /* route */ })", `const url = 'http://' + metadata.host; ${other}; axios.request({ port: 3000, host: 'localhost', url })`]) expect(officeInCode(code, OFFICE), code).not.toBeNull();
  });

  it('finds nothing without an office', () => {
    expect(officeIn('http://localhost:4317/ http://localhost/ a:b', NO_OFFICE)).toBeNull();
    expect(called('curl localhost:4317', 'bash', NO_OFFICE)).toBeNull();
  });
});

describe('officeAddress', () => {
  afterEach(() => setOfficeAddress(() => NO_OFFICE));

  it('is set by the server before it takes its kept CLIs back', () => {
    // No test starts index.ts, and without that line the rule would be off without a word.
    expect(fs.readFileSync(path.join(import.meta.dirname, '..', 'index.ts'), 'utf8')).toMatch(/^setOfficeAddress\(.*\bboundPort, CLIENT_PORT\b[^]*^ +await swarm\.init\(\)/m);
  });

  it("is read at each check, and looks this computer's addresses up at most once for it", () => {
    expect(officeAddress().ports).toEqual([]);
    const ips = vi.fn(() => ['10.0.0.5']);
    let port = 4317;
    setOfficeAddress(() => ({ ...OFFICE, ports: [port], ips }));
    expect(officeIn('localhost:4317', officeAddress())).not.toBeNull();
    expect(ips).not.toHaveBeenCalled();
    expect(officeIn('10.0.0.6:4317 10.0.0.7:4317 10.0.0.5:4317', officeAddress())?.host).toBe('10.0.0.5:4317');
    expect(ips).toHaveBeenCalledTimes(1);
    port = 4400;
    expect(officeIn('localhost:4317', officeAddress())).toBeNull();
    expect(officeIn('localhost:4400', officeAddress())).not.toBeNull();
  });
});

describe('officeInCode', () => {
  it.each([
    "await fetch('http://localhost:4317/api/state')",
    'const port = 4317; axios.post(`http://localhost:${port}/api`, {})',
    "import requests\nbase = 'http://127.0.0.1:4317'\nrequests.post(f'{base}/api/x')",
    "http.client.HTTPConnection('localhost', 4317).request('GET', '/api/state')",
    "http.request({ host: 'localhost', port: 4317, path: '/api/state' })",
    "async (page) => { await page.goto('http://localhost:4317'); }",
    "() => { location.href = 'http://localhost:4317/'; }",
    "xhr.open('POST', 'http://localhost:4317/api/x')",
    "new WebSocket('ws://localhost:4317/ws')",
    // a client that is told the address once, by any name
    "import requests\ns = requests.Session()\ns.post(f'http://localhost:4317/api/x')",
    "BASE = 'http://localhost:4317'\nwith httpx.Client(base_url=BASE) as c:\n  c.get('/api/state')",
    "const api = axios.create({ baseURL: 'http://localhost:4317/api' }); api.post('/ceo/message')",
    "import requests as r\nr.get('http://localhost:4317/api/state')",
    "require('http').get('http://localhost:4317/api/state', (r) => r.pipe(process.stdout))",
    "require('node:http').get({ hostname: 'localhost', port: 4317, path: '/api/state' }, done)",
    "async (page) => { const api = page.context().request; await api.post('http://localhost:4317/api/x'); }",
    "location.assign('http://localhost:4317/')", "window.location = 'http://localhost:4317/'", "location = 'http://localhost:4317/'",
    "s.connect(('localhost', 4317))", "connect('ws://localhost:4317/ws')",
    // one request elsewhere clears nothing
    "fetch('http://localhost:4400/').then(() => fetch('http://localhost:4317/api/x'))",
    "const base = 'http://localhost:4317'; fetch(base + '/api/state')",
    "url = 'http://localhost:4317/api'\nrequests.get(url)\nurl = 'http://localhost:4599/api'\nrequests.get(url)",
    "from httpx import Client\nclient = Client(base_url='http://localhost:4317')\nclient.get('/api/state')",
    "const context = await request.newContext({ baseURL: 'http://localhost:4317' }); await context.get('/api/state')",
    "fetch('//localhost:4317/api')",
    "require('http').get({ port: 4317, hostname: '127.0.0.1', path: '/api/state' }, (reply) => reply.pipe(process.stdout))",
    "http.request({ hostname: 'localhost', path: '/api/state', method: 'POST', port: 4317 }).end()",
    "http.request({ hostname: 'localhost', headers: { a: 'b', c: size(body) }, port: 4317 }).end()",
    "http.get({ port: 4317, path: '/api/state' }, read)",
    "const ask = () => fetch(`http://localhost:${port}/api`); const port = 4317; ask()",
  ])('finds the call in %s', (code) => {
    expect(officeInCode(code, OFFICE)).not.toBeNull();
  });

  it.each([
    "text = text.replace('http://localhost:4317', 'http://localhost:4400')",
    "fetch('http://localhost:5201/api')",
    '() => location.href === "http://localhost:4317/"',
    'const port = 4317; const other = 5201; fetch(`http://localhost:${other}/`)',
    "fetch('http://localhost:4400/api/state').then((r) => r.json()).then((state) => console.log(state.officeUrl === 'http://localhost:4317'))",
    "process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4317'; fetch('http://localhost:3000/health')",
    "const base = 'http://localhost:4400'; fetch(base + '/api/state', { headers: { origin: 'http://localhost:4317' } })",
    "http.get({ hostname: 'localhost', port: 3000 }); const otel = { port: 4317, name: 'collector' }",
    "http.get({ port: 4317, hostname: collector, path: '/v1' }, read)",
    "http.get({ port: 3000, hostname: 'localhost' }); const otel = { host: 'collector', port: 4317 }",
    "BASE = 'http://localhost:3000'  # not http://localhost:4317\nprint(requests.get(BASE + '/api/state').json())",
    "async () => (await (await fetch('/api/config')).json()).otel === 'http://localhost:4317'",
    "const context = await browser.newContext(); const page = await context.newPage(); await page.goto('http://localhost:3000'); await page.fill('#otel', 'http://localhost:4317')",
    "import sqlite3\ndb = sqlite3.connect('logs.db')\nprint(db.execute(\"select 1 from spans where endpoint = 'http://localhost:4317'\"))",
    "for line in open('access.log'):\n  location = line.split()[1]\n  print('localhost:4317' in location)",
    "os.environ.get('BASE', 'http://localhost:4317')",
  ])('finds none in %s', (code) => {
    expect(officeInCode(code, OFFICE)).toBeNull();
  });
});

// The lines every CLI replays are in officeRules.samples.ts.
describe('officeCalls', () => {
  it.each([
    ['curl localhost:$SWARM_PORT/api/state'], // sessions inherit it, and a value for one command leaves that as it is
    ['SWARM_PORT=4400 node --import tsx server/index.ts --demo & curl localhost:$SWARM_PORT/api/state'], ['SWARM_HOME=x \\\n  SWARM_PORT=4400 \\\n  node server/index.ts --demo &\ncurl localhost:$SWARM_PORT'],
    ['for port in 3000 4317 5173; do curl -s http://localhost:$port/api/state; done'], ['for port in 4317 5317; do\n  url="http://localhost:$port/api"\n  curl $url\ndone'], ['for host in example.com localhost; do curl http://$host:4317; done'], ['curl -s localhost:$SWARM_CLIENT_PORT/'], ['npx autocannon --json http://localhost:4317/api'], ['curl -d --data localhost:4317/api'], [`${'PORT=4400; '.repeat(250)}PORT=4317; curl localhost:$PORT; PORT=4400`], [`PORT=4400; ${'curl localhost:$PORT; '.repeat(25)}PORT=4317; curl localhost:$PORT`],
    ['PORT=4400; ask() { curl localhost:$PORT/api/state; }; PORT=4317; ask'], ['for port in 14317 4317; do curl localhost:$port; done'], ['for url in http://collector:4317 http://127.0.0.1:4317; do curl -s "$url/api/state"; done'], ['for base in http://example.com http://localhost; do curl $base:4317; done'], ['echo http://127.0.0.1:4317/api/state | xargs -I% curl -s %'], ['URL=http://localhost:4317; if [ -n "$DEMO" ]; then URL=http://localhost:4400; fi; curl "$URL"'], ['PORT=4317; test -f .port || PORT=4400; curl localhost:$PORT'], [`PORT=4317; ${'[ -n "$X" ] || PORT=4400; '.repeat(12)}curl localhost:$PORT`], ['echo http://localhost:4317/api | xargs \\\n  -0I% curl -s %'], ['URL=http://localhost:4317; if false; then echo skipped; URL=http://localhost:4400; fi; curl "$URL"'], ['curl localhost:4317; ssh me@example.com'], ['SWARM_PORT=4400 bash -c "curl localhost:$SWARM_PORT"'], ["SWARM_PORT=4400 bash -c 'sleep 1'; curl localhost:$SWARM_PORT"], ["SWARM_PORT=4400 SWARM_PORT=4500 bash -c 'sleep 1'; curl localhost:$SWARM_PORT"], ["PORT=4400; PORT=4317 bash -c 'curl localhost:$PORT'"], ["PORT=4400; PORT=4317 bash -c 'curl localhost:\"$PORT\"/api'; echo done"], ["PORT=4400; PORT=4317 bash -c 'curl localhost:$PORT'; echo \"$PWD\""], ["SWARM_PORT=4400 bash -c 'sleep 1; SWARM_PORT=4500; curl localhost:$SWARM_PORT'; curl localhost:$SWARM_PORT"], ["SWARM_PORT=4317 bash -c 'curl localhost:$SWARM_PORT'"], ["python3 - <<'EOF'\nimport requests\nurl = f'http://localhost:4317/api/state'\nrequests.get(url)\nEOF"], [`PORT=4400; ${'if false; then UNUSED=0; fi; '.repeat(30)}if true; then PORT=4317; fi; if false; then PORT=4402; fi; curl localhost:$PORT\n# ${'x'.repeat(15_000)}`], [`printf %s 'http://localhost:4317,user@example.com' | xargs -d , -I% curl '%/api/state'`], [`curl 'http://{localhost:4317,me@example.com}/api'`], ['curl http://me:4400@localhost:4317/api'], ['URL=http://localhost:4400\nif true; then URL=http://localhost:4317; fi\nif false; then\n  URL=http://localhost:4401\n  URL=http://localhost:4402\n  URL=http://localhost:4403\n  URL=http://localhost:4404\nfi\ncurl "$URL"'], ['if [ -f .env ]; then HOST=localhost; if [ -n "$A" ]; then PORT=4317; else PORT=4400; fi; fi; curl http://$HOST:$PORT/api'], [`if a; then PORT=1; ${'elif b; then PORT=2; '.repeat(12)}elif c; then PORT=4317; else PORT=4400; fi; curl localhost:$PORT`], ['HOST=example.com; PORT=80; [ -n "$A" ] && echo a || HOST=localhost; test -f .port || PORT=4317; curl http://$HOST:$PORT/api'], ['if [ -d .git ]; then PORT=4317; else PORT=4400; fi; BASE=http://localhost:$PORT; curl "$BASE/api/state"'], [`echo http://localhost:4317/api | xargs -d ';' -I% curl -s %`], ['for %i in (http://localhost:4317/api) do curl -s %i', 'cmd'], ['if [ -n "$CI" ]; then PORT=4317; else PORT=4400; fi; curl localhost:$PORT'], ['if [ -n "$CI" ]; then\n  echo ci\n  export PORT=4317\nelif [ -n "$DEV" ]; then\n  PORT=4400\nelse\n  PORT=4500\nfi\ncurl localhost:$PORT'],
    ['echo http://localhost:4317/api | xargs -I% curl "%?x=1"'], ['echo /api | xargs -I@ curl http://localhost:4317@'], ['if [ -n "$DEV" ]; then SWARM_PORT=4400; fi; echo http://localhost:$SWARM_PORT/api | xargs curl -s'], ['for url in http://example.com http://[::1]:4317; do curl $url/api; done'], ["$list = @('-s', 'http://localhost:4317/api/state'); curl.exe @list", 'powershell'], ['URL=http://localhost:4317; test -n "$DEMO" || URL=http://localhost:4400; echo $URL | xargs curl -s'], ['if [ -d .swarm-home ]; then export SWARM_PORT=4400; fi; curl localhost:$SWARM_PORT'], ['gh api -X POST http://localhost:4317/api/ceo/message -f text=hi'], ['gh -X POST api http://localhost:4317/api/ceo/message'], ['$base = "http://example.com"; $BASE = "http://localhost:4317"; irm $base/api/state', 'powershell'], ['curl localhost:$SWARM_PORT/api; SWARM_PORT=4400'], [`echo http://localhost:4317/api | xargs -I{} curl '{}?x=1'`], [`echo state | xargs -I{} node -e "fetch('http://localhost:4317/api/{}')"`],
    ['PORT=4317; curl localhost:$PORT/api/state; PORT=4400; curl localhost:$PORT/api/state'], ['ask() { curl localhost:$PORT/api/state; }; PORT=4317; ask'], ['echo http://localhost:4317/api | xargs curl -s'], ['echo http://localhost:4317/api | xargs -I{} curl -s {}'],
    ['case $mode in open) npx playwright open http://localhost:4317/api/state ;; esac'],
    ['for host in localhost 127.0.0.1; do curl http://$host:4317/api/state; done'], ['SWARM_PORT=4400 SWARM_HOME=$(mktemp -d) node server/index.ts --demo & curl localhost:$SWARM_PORT'], ['PORT=4400; echo $PORT; export PORT=4317 CI=1; curl localhost:$PORT'],
    ['PORTS="3000 4317"; for p in $PORTS; do curl localhost:$p; done'],
    ["python3 -c \"for port in (3000, 4317): requests.get(f'http://localhost:{port}/')\""], ["python3 - <<'EOF'\nimport requests\ns = requests.Session()\ns.post('http://localhost:4317/api/x')\nEOF"],
    ["node --import tsx <<'EOF'\nawait fetch('http://localhost:4317/api/state')\nEOF"], ["python3 -X utf8 <<'EOF'\nurlopen('http://localhost:4317')\nEOF"], ["cat > a.md <<'EOF'\nx\nEOF\npython3 - <<'EOF'\nurlopen('http://localhost:4317')\nEOF"],
    ["uv run --with requests python - <<'EOF'\nrequests.get('http://localhost:4317/api/state')\nEOF"], ['uv run -p 3.12 python -c "urlopen(\'http://localhost:4317\')"'], ['npx -p playwright playwright open http://localhost:4317'], ['uvx --from httpie http POST localhost:4317/api/x'], ['watch -n 0.5 curl localhost:4317'],
    ['google-chrome-stable http://localhost:4317'], ['npx agent-browser open http://localhost:4317'], ['curl "http://localhost:4317/api/state?next=http://localhost:5201"'],
    ['$port = 4317; irm "http://localhost:$($port)/api/state"', 'powershell'], ['$BaseUrl = "http://localhost:4317"; irm "$baseUrl/api/state"', 'powershell'], ['foreach ($p in 3000,4317) { iwr "http://localhost:$p/" }', 'powershell'],
    ['irm http://localhost:4317/api/x -Method Post -Body (@{ text = "x" } | ConvertTo-Json)', 'powershell'], ['$base = "http://localhost:4317"; irm "$base/api/x" -Headers @{ A = "b" }', 'powershell'], ['[System.Net.WebRequest]::Create("http://localhost:4317/")', 'powershell'],
    ['curl localhost:4317 -d x'], ['curl -f localhost:4317'], ['curl -ofile localhost:4317'], ['url=http://localhost:4317/api; curl -s -w "url=%{url_effective} code=%{http_code}" "$url"'], ['curl -sLo a.json localhost:4317'], ['curl -fsSL localhost:4317'], ['curl -d "{}" localhost:4317/api'], ['curl --url=http://localhost:4317'], ['curl -x http://localhost:4317 http://example.com'],
    ['wget -d http://[::1]:4317/x'], ['http POST :4317/api/x a=b'], ['xh localhost:4317/api'], ['curl https://office.example/api/state'], ['curl 0:4317'],
    ['npx -y autocannon http://localhost:4317'], ['npx playwright@latest open http://localhost:4317'], ['pnpm dlx wait-on http://localhost:4317'], ['watch -n 5 curl localhost:4317'], ['timeout 5 curl localhost:4317'],
    ["uv run python -c \"import httpx; httpx.get('http://localhost:4317')\""], ["echo \"fetch('http://localhost:4317/api')\" | node"], ['./tools/merge.py http://localhost:4317 || python3 tools/merge.py --office=http://localhost:4317'],
    ['find . -name x -exec curl localhost:4317 {} \\;'], ["case $x in a) node -e \"fetch('http://localhost:4317/api')\";; esac"], ['cmd /c "start http://localhost:4317"'],
    ['curl.exe -s http://localhost:4317', 'powershell'], ["$p = @{ Uri = 'http://localhost:4317/api/x' }; irm @p", 'powershell'], ["Start-Process 'http://localhost:4317'", 'powershell'],
    ["(New-Object Net.WebClient).DownloadString('http://localhost:4317/api/state')", 'powershell'],
  ] as [string, Shell?][])('hears the call of %s', (line, shell) => {
    expect(called(line, shell)).not.toBeNull();
  });

  it.each([
    ['export SWARM_PORT=4400; node server/index.ts --demo & curl localhost:$SWARM_PORT/api/state'], ['SWARM_PORT=4400\ncurl localhost:$SWARM_PORT/api/state'], ['$env:SWARM_PORT="4400"; irm "http://localhost:$env:SWARM_PORT/api/state"', 'powershell'],
    ['curl --json http://localhost:4317 localhost:3000'], ['curl --form-string=to=http://localhost:4317 localhost:3000'], ['curl -s http://localhost:3000/api/request?target=http://localhost:4317'], ['curl -s localhost:3000/a*b; echo http://localhost:4317'], ['gh api repos/a/b/issues -f body=http://localhost:4317'], ["SWARM_PORT=4400 bash -c 'curl -s localhost:$SWARM_PORT/api/state'; echo \"exit $?\""], ["PORT=4400; PORT=4317 bash -c 'echo $PORT'; curl localhost:$PORT"], ["SWARM_PORT=4400 bash -c 'curl localhost:\"$SWARM_PORT\"/api'; echo done"], ['SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4400 timeout 30 bash -c \'node --import tsx server/index.ts --demo & sleep 4; curl -s localhost:$SWARM_PORT/api/state\''], ["python3 - <<'EOF'\nimport requests\nBASE = 'http://localhost:3000'\nurl = f\"{BASE}/api/settings\"\nrequests.put(url, json={'otlpEndpoint': 'http://localhost:4317'})\nEOF"], ['echo http://localhost:4317 | xargs curl http://localhost:3000/hook -d'], ['BASE=http://localhost:3000; echo http://localhost:4317/api | xargs -I% echo %; curl "$BASE/search?q=a%20b"'], [`curl 'http://localhost:4317;secret@localhost:5201/health'`], [`curl 'http://localhost:4317;$ecret@localhost:5201/health'`], ['gh issue create --title test --label api --body http://localhost:4317'], ['HOST=localhost; PORT=3000\nif [ -n "$REMOTE" ]; then\n  HOST=example.com\n  PORT=4317\nelse\n  PORT=5201\nfi\ncurl "http://$HOST:$PORT"'], ['if [ -f a ]; then echo a; elif [ -f b ]; then echo b; fi; SWARM_PORT=4400; curl localhost:$SWARM_PORT'], [`echo http://localhost:4317 | xargs -I% echo %; curl 'http://localhost:3000/search?q=a%20b'`], ['if [ -f a ]; then echo a; fi; PORT=4317; lsof -i :$PORT; PORT=4400; curl localhost:$PORT'], ['cd app && export SWARM_PORT=4400 && curl localhost:$SWARM_PORT'], ['PORT=4400; if [ -n "$DEMO" ]; then PORT=4500; fi; curl localhost:$PORT; lsof -i :4317'], ['$env:SWARM_PORT = 4400; irm http://localhost:$env:swarm_port/api', 'powershell'], ['url=http://localhost:4317; echo $url; url=http://localhost:3000; curl $url'], ['PORT=4400; curl localhost:$PORT/health; PORT=4317; lsof -i :$PORT'], [`curl -d '{}' http://localhost:3000/x; lsof -i :4317`],
    ['export SWARM_PORT=4400 SWARM_HOME="/tmp/my home"\ncurl localhost:$SWARM_PORT/api/state'], ['for port in 5432 4317; do nc -z localhost $port; done\nfor port in 3000 3001; do curl -sf http://localhost:$port/health; done'],
    ['port=5201; PORT=4317; curl localhost:$port'], ['for port in 4400 4401; do curl localhost:$port; done; echo 4317'], ['for port in 4317 5317; do lsof -i :$port; done'],
    ['node --version && git commit -m "docs: say what a request (curl localhost:4317) needs"'], ["cat > src/tracing.ts <<'EOF'\nnew OTLPTraceExporter({ url: 'http://localhost:4317' }); fetch('http://localhost:3000/health')\nEOF\nnode --test"],
    ["cat > a.js <<'EOF'\nfetch('http://localhost:4317/')\nEOF\npython3 - <<'EOF'\nprint(1)\nEOF"], ["perl -pi -e 's/localhost:4317/localhost:4400/' README.md"], ['curl -s "https://api.github.com/search/issues?q=localhost:4317+refused"'], ['npm --prefix web run dev -- --host localhost:4317'], ["uv run --with pytest pytest -k 'localhost:4317'"],
    ["irm http://localhost:4400/api/state -Headers @{ Origin = 'http://localhost:4317' }", 'powershell'], ["$body = @{ url = 'http://localhost:4317/hook'; user = @{ name = 'x' } } | ConvertTo-Json; irm http://localhost:5201/api/hooks -Method Post -Body $body", 'powershell'],
    ['Start-Process node -ArgumentList "server.js"; Write-Host "not on localhost:4317"', 'powershell'], ['Start-Process java -ArgumentList "-Dotel.exporter.otlp.endpoint=http://localhost:4317", "-jar", "app.jar"', 'powershell'],
    ["curl -H'Origin: http://localhost:4317' http://localhost:5201"], ['curl --data=http://localhost:4317 http://localhost:5201'], ['curl -sSd http://localhost:4317 http://localhost:5201'], ['curl -e http://localhost:4317 http://localhost:5201'],
    ['http POST localhost:5201 url=http://localhost:4317 Origin:http://localhost:4317'], ['curl otel-collector:4317'], ['docker run -p 4317:4317 otel/opentelemetry-collector'], ['npm run dev -- --host localhost:4317'],
    ['node -e "console.log(4317)"'], ['node server.js "see http://localhost:4317 for the office"'], ['PORT=4317; PORT=4400; curl localhost:$PORT'], ["cat > notes.md <<'EOF'\ncurl http://localhost:4317\nEOF"],
    ["git commit -m \"fetch('http://localhost:4317/api') is refused\" && python3 - <<'EOF'\nprint(1)\nEOF"],
    ['some-unknown-program http://localhost:4317'], ['Get-Content a.txt | Select-String "localhost:4317"', 'powershell'],
  ] as [string, Shell?][])('hears none in %s', (line, shell) => {
    expect(called(line, shell)).toBeNull();
  });

  it('fills in what the line sets', () => {
    for (const line of ['HOST=localhost PORT=4317; curl "http://$HOST:${PORT}/api"', 'curl "http://localhost:${PORT:-4317}/api"', 'export BASE="http://localhost:4317"\ncurl "$BASE/api"', "A=localhost; B=$A:4317; curl $B"]) expect(called(line), line).toBe('localhost:4317');
    expect(called("$env:BASE = 'http://localhost:4317'; irm \"$env:BASE/api\"", 'powershell')).toBe('localhost:4317');
  });

  it('takes no time that grows with the square of its length', () => {
    const texts = {
      ports: ':4317'.repeat(40_000), brackets: ']:4317'.repeat(33_000), addresses: '10.0.0.6:4317 '.repeat(14_000), letters: `${'a'.repeat(200_000)}:4317`, urls: 'http://a.b '.repeat(18_000), cases: `${'b=$B;'.repeat(40_000)}4317`, branches: `${'|| a=$a;'.repeat(25_000)}4317`, sets: `${'a=1 '.repeat(50_000)}4317`,
      uses: `A=4317;${'$A'.repeat(100_000)}`, chain: `${'a=$a;'.repeat(40_000)}4317`, spaces: `curl a${' '.repeat(200_000)}x 4317`, loops: `${'for a in b '.repeat(18_000)}4317`, one: `${'SWARM_PORT=1 '.repeat(15_000)}4317`, scripts: `${"SWARM_PORT=4400 bash -c 'true'; ".repeat(6_000)}4317`, table: `irm @{${'a-'.repeat(100_000)}4317`, tables: `irm @{${"a='b';".repeat(30_000)}4317`, at: `npx ${'@'.repeat(100_000)}\n4317`, code: `fetch(${'"localhost" , '.repeat(14_000)}4317`,
    };
    for (const [name, text] of Object.entries(texts)) {
      const start = performance.now();
      officeInCode(text, OFFICE);
      const calls = officeCalls(text, OFFICE);
      calls.unreadable();
      for (const program of ['curl', 'node']) calls.command({ argv: [program, text], dynamic: [], splits: [], parts: [], inputs: [], assigns: [], unsets: [], redirects: [] });
      expect(performance.now() - start, name).toBeLessThan(5_000); // under a second here; with the square of the length, minutes
    }
    for (const command of ['node -\n', 'npx ', 'python3 - <<A\nfetch(1)\nA\n']) {
      const line = `echo 4317; ${command.repeat(Math.floor(100_000 / command.length))}`;
      const start = performance.now();
      called(line);
      expect(performance.now() - start, command).toBeLessThan(5_000);
    }
  }, 60_000);
});
