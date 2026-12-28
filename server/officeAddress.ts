// The office's own address in a text and in the commands of a shell line, for the office rules (#119): whoever calls it
// merges and approves with the manager's login. An address counts when a web client, a browser or code that makes
// requests gets it, on any spelling, not where a commit message or a grep names it. It stops mistakes: a script file or
// an address computed in code still gets through.
// Pure, but for the address the server sets when it starts.
import net from 'node:net';
import type { BoundaryTrust } from './requestBoundary.ts';
import type { ShellCommand } from './shellCommands.ts';

export interface OfficeAddress {
  /** The server's port, and Vite's with --dev, which passes calls on. */
  ports: readonly number[];
  /** The names and origins the office answers to (requestBoundary.ts). */
  trust: BoundaryTrust;
  /** This computer's own addresses, asked for only when a host is nothing else. */
  ips: () => readonly string[];
}

export interface OfficeHit {
  /** The host and port, never a path or query: those can hold a session's token. */
  host: string;
  /** The app behind the office's preview gateway (`/preview/6301/about`), at its own address. */
  preview: string | null;
}

/** No office to recognise. */
export const NO_OFFICE: OfficeAddress = Object.freeze({ ports: [], trust: { names: new Set<string>(), suffixes: [], origins: new Set<string>() }, ips: () => [] });

let read = (): OfficeAddress => NO_OFFICE;

/** Read again at each check: a kept CLI outlives a restart on another port, and the manager can change the office's names. */
export function setOfficeAddress(address: () => OfficeAddress): void {
  read = address;
}

/** For one check: this computer's addresses are looked up once at most, which takes Windows a moment. */
export function officeAddress(): OfficeAddress {
  const { ports, trust, ips } = read();
  let known: readonly string[] | undefined;
  return { ports, trust, ips: () => (known ??= ips()) };
}

// ---------- hosts ----------

const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8);
LOOPBACK.addAddress('0.0.0.0'); // the any-address: a connection to it reaches this computer
LOOPBACK.addAddress('::', 'ipv6');
LOOPBACK.addAddress('::1', 'ipv6');

/** A host in the one form that URL gives its spellings (`127.1`, `0x7f.1`, `LOCALHOST`); '' when it is none. */
const hostName = (host: string) => (URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname.replace(/\.$/, '') : '');

/** This computer by a name: localhost, one the office answers to, or its own on a tailnet. */
const isOwnName = (name: string, names: ReadonlySet<string>) => /(?:^|\.)localhost$/.test(name) || names.has(name) || (name.endsWith('.ts.net') && names.has(name.split('.')[0]));

function isOwnAddress(address: string, ips: () => readonly string[]): boolean {
  const family = net.isIP(address);
  return family !== 0 && (LOOPBACK.check(address, family === 6 ? 'ipv6' : 'ipv4') || ips().includes(address));
}

function isOfficeHost(host: string, { trust, ips }: OfficeAddress): boolean {
  const name = hostName(host);
  return isOwnName(name, trust.names) || isOwnAddress(name.replace(/^\[|\]$/g, ''), ips);
}

/** Whether a URL without a port is the office's: a tunnel in front of it, Tailscale Serve's on 443, or the scheme's own port. */
function isOfficeUrl(url: URL, office: OfficeAddress): boolean {
  if (office.trust.origins.has(url.origin)) return true;
  const secure = url.protocol === 'https:';
  const served = office.ports.includes(secure ? 443 : 80) || (secure && url.hostname.endsWith('.ts.net'));
  return !url.port && served && isOfficeHost(url.hostname, office);
}

// ---------- a text ----------

const HOST_MAX = 255;
/** What no host holds. */
const NO_HOST = /[\s"'`/\\@=,;()<>{}|&$?#!*^~:[\]]/;

/** The host that ends right before `end`. It looks back no further than a host is long, so a long text is read in linear time. */
function hostBefore(text: string, end: number): string {
  const near = text.slice(Math.max(0, end - HOST_MAX), end);
  if (near.endsWith(']')) return near.slice(Math.max(0, near.lastIndexOf('[')));
  let start = near.length;
  while (start > 0 && !NO_HOST.test(near[start - 1])) start -= 1;
  return near.slice(start);
}

/** What follows the address when it goes through the preview gateway, without its query. */
const PREVIEW_PATH = /^\/preview\/(\d{1,5})(?![^/\s"'`?#\\)])((?:\/[^\s"'`?#\\)]{0,200})?)/i;

/** end: where the address ends in the text. */
function officeHit(host: string, text: string, end: number): OfficeHit {
  const preview = PREVIEW_PATH.exec(text.slice(end, end + 300));
  return { host, preview: preview && `http://localhost:${preview[1]}${preview[2] || '/'}` };
}

function officeByPort(text: string, office: OfficeAddress): OfficeHit | null {
  if (!office.ports.length) return null;
  // `:04317` is the same port, and `:{3000,4317}` asks both.
  const portNamed = new RegExp(String.raw`:(?:\{(?:\d{1,5},){0,20})?0{0,9}(${office.ports.join('|')})(?!\d)`, 'g');
  for (const { index, 0: named, 1: port } of text.matchAll(portNamed)) {
    const host = hostBefore(text, index);
    if (host && isOfficeHost(host, office)) return officeHit(`${host}:${port}`, text, index + named.length);
  }
  return null;
}

const URL_START = /\b(?:http|ws)(s?):\/\/([^\s"'`<>\\/?#(){},;|&$]{1,255})/gi;

function officeByUrl(text: string, office: OfficeAddress): OfficeHit | null {
  for (const { index, 0: start, 1: secure, 2: authority } of text.matchAll(URL_START)) {
    const href = `http${secure}://${authority}`;
    const url = URL.canParse(href) ? new URL(href) : null;
    if (url && isOfficeUrl(url, office)) return officeHit(url.host, text, index + start.length);
  }
  return null;
}

/** The first place where a text names the office's address. */
export const officeIn = (text: string, office: OfficeAddress): OfficeHit | null => officeByPort(text, office) ?? officeByUrl(text, office);

/** The start of a whole address, up to its path. curl and browsers take more slashes, and backslashes, for `//`. */
const AUTHORITY = /^\s*(?:view-source:)?(?:http|ws)s?:[\\/]*[^\\/]*/i;

/** The same for an address to open: its path, query and hash only name others (`?redirect_uri=...`, a search for the port). */
export function officeOpened(address: string, office: OfficeAddress): OfficeHit | null {
  const [opened] = address.split(/[?#]/, 1);
  const authority = AUTHORITY.exec(opened)?.[0];
  return authority && !officeIn(authority, office) ? null : officeIn(opened, office);
}

// ---------- what a text sets ----------

const NAME = String.raw`[A-Za-z_]\w{0,60}`;
/**
 * A loop with its list (`for port in 3000 4317`, `foreach ($p in 1,2)`), or `BASE=x`, `$base = "x"`, `const port = 4317`:
 * the value, a quoted one with the quote before it. A name right after a quote is text (`-w "url=%{url_effective}"`).
 */
const SETS = new RegExp(
  String.raw`\bfor(?:each)?\s{0,9}\(?(?:const|let|var)?\s{0,9}\$?(${NAME})\s{1,9}(?:in|of)\s{1,9}([^;\n{]{1,300})`
  + String.raw`|(?<![\w$"'-])(?:\$(?:env:)?)?(${NAME})\s*:?=(?![=>])\s*("[^"\n]{0,300}|'[^'\n]{0,300}|\x60[^\x60\n]{0,300}|[^\s"'\x60;&|()]{1,300})`,
  'gi',
);
/** `$BASE`, `${BASE}`, `${PORT:-4317}`, `$env:BASE`, PowerShell's `$($port)`, Python's `{port}`, cmd's `%PORT%`. */
const USES = new RegExp(
  String.raw`\$\{(?:env:)?(${NAME})(?::?[-=]([^}\n]{0,300}))?\}|\$\(\s{0,9}\$(?:env:)?(${NAME})\s{0,9}\)`
  + String.raw`|\$(?:env:)?(${NAME})|\{(${NAME})\}|%(${NAME})%`,
  'gi',
);
/** More than any real line uses, so a crafted one can't grow without end. */
const USES_MAX = 2000;

/** PowerShell's names have no case. The exact one goes first: bash's have. No name starts with a `$`. */
const anyCase = (name: string) => `$${name.toLowerCase()}`;

/** The values a text gives each variable, with where in the text it does, in that order. */
type Values = Map<string, { from: number; value: string }[]>;

/** The value at a place: the last one given before it, else the last of all (a function that stands before the setting). */
function valueAt(values: Values, name: string, place: number): string | undefined {
  const given = values.get(name) ?? values.get(anyCase(name)) ?? [];
  let low = 0; // how many are given before the place, found by halving: a text can set one name thousands of times
  let high = given.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (given[middle].from < place) low = middle + 1;
    else high = middle;
  }
  return (given[low - 1] ?? given.at(-1))?.value;
}

/** place: where in the text that set the values this one stands; without it, it is that text. */
function fill(text: string, values: Values, place?: number): string {
  let left = USES_MAX;
  return text.replace(USES, (use: string, braced: string | undefined, fallback: string | undefined, nested: string | undefined, bare: string | undefined, python: string | undefined, cmd: string | undefined, offset: number) => {
    left -= 1;
    if (left < 0) return use;
    return valueAt(values, braced ?? nested ?? bare ?? python ?? cmd ?? '', place ?? offset) ?? fallback ?? use;
  });
}

/** Of a loop's list the item with the office's port or name in it, else the first. */
function loopItem(list: string, office: OfficeAddress): string {
  const items = list.match(/[^\s,'"`()[\]]+/g) ?? [''];
  const port = new RegExp(String.raw`(?<!\d)(?:${office.ports.join('|')})(?!\d)`);
  return items.find((item) => office.ports.length > 0 && port.test(item)) ?? items.find((item) => isOfficeHost(item, office)) ?? items[0];
}

/** What follows a bash value that holds for one command only: maybe more of them, and the command. */
const ONE_COMMAND = new RegExp(
  String.raw`^["']?(?:(?:[ \t]|\\\r?\n){1,9}\w{1,60}=(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'|\$\([^()\n]{0,300}\)|\$(?!\()|[^\s;&|"'$]){0,300}){0,20}`
  + String.raw`(?:[ \t]|\\\r?\n){1,9}(?!\w{1,60}=)[\w./]`,
);

/** `SWARM_PORT=4400 node ...` sets it for that command, and leaves the name's own value as it is. */
function isForOneCommand(text: string, { index, 0: whole, 3: name }: RegExpExecArray): boolean {
  const end = index + whole.length;
  return whole.startsWith(`${name}=`) && ONE_COMMAND.test(text.slice(end, end + 1000));
}

/** What a text sets. SWARM_PORT and SWARM_CLIENT_PORT are the office's until then: sessions inherit them. */
function valuesOf(text: string, office: OfficeAddress): Values {
  const values: Values = new Map();
  const set = (name: string, value: string, from: number) => {
    for (const key of [name, anyCase(name)]) {
      const given = values.get(key) ?? [];
      given.push({ from, value: value.slice(0, 300) });
      values.set(key, given);
    }
  };
  if (office.ports.length) for (const name of ['SWARM_PORT', 'SWARM_CLIENT_PORT']) set(name, String(office.ports[0]), -1);
  for (const match of text.matchAll(SETS)) {
    const { index, 1: item, 2: list, 3: name, 4: value } = match;
    if (item) set(item, loopItem(fill(list, values, index), office), index);
    else if (!values.has(name) || !isForOneCommand(text, match)) set(name, fill(value.replace(/^["'`]/, ''), values, index), index);
  }
  return values;
}

// ---------- code ----------

/** Code that asks an address for something, opens it, or makes a client that will. */
const CODE_CALL = new RegExp(
  String.raw`\b(?:fetch|axios|got|request|urlopen|urlretrieve|HTTPS?Connection|create_connection|WebSocket|EventSource|goto|sendBeacon|file_get_contents|curl_init|window\.open)\s*\(`
  + String.raw`|(?:(?<![\w.])|\b(?:net|tls|s|sock|socket|ws|websockets?)\.)connect\s*\(` // not sqlite3's
  + String.raw`|\b(?:axios|got|https?|request|requests|httpx|session|client)(?:["']\))?\.(?:get|post|put|patch|delete|head|request|stream|ws_connect)\s*\(`
  + String.raw`|\b(?:requests|httpx|aiohttp|axios|got|ky)\.(?:Session|Client|AsyncClient|ClientSession|create|extend)\s*\(|\bnewContext\s*\((?=[^;]{0,300}baseURL)`
  + String.raw`|\b(?:get|post|put|patch|delete|head|fetch|open)\s*\((?=\s*[frb]?["'\x60](?:http|ws)s?:\/\/)` // any object's, with a whole address
  + String.raw`|\.open\s*\(\s*["'](?:GET|POST|PUT|PATCH|DELETE)\b`
  + String.raw`|\blocation\.(?:assign|replace)\s*\(|\b(?:location\.href|(?:window|document|top|parent)\.location)\s*=(?!=)|(?<![\w.$])location\s*=(?=\s*["'\x60])`
  + String.raw`|\bNet::HTTP\b|\bLWP\b`,
  'gi',
);
/** What a call is given first: a whole address, or a variable (`fetch(base + '/x')`). */
const GIVEN = new RegExp(String.raw`^\s{0,9}(?:[frb]?\\?["'\x60]((?:http|ws)s?:\/\/[^\s"'\x60]{1,300})|(${NAME})\s{0,9}[,)+])`, 'i');
const WHOLE_ADDRESS = /^(?:http|ws)s?:\/\//i;
/** A page's own address. Only for fetch: a client object may have the office's as its base. */
const PAGE_FETCH = /^fetch\s*\(\s*\\?["'`]\/(?!\/)/i;
/** `'localhost', 4317` and `host: 'localhost', port: 4317`. */
const PORT_ARGUMENT = /["']\s*,\s*(?:["']?port["']?\s*[:=]\s*)?(?=\d)/gi;

/**
 * The office's address in code that also makes a request. An edit of a file that names it makes none, and code whose
 * every request goes to another address only compares the office's with something, or sends it.
 */
export function officeInCode(code: string, office: OfficeAddress): OfficeHit | null {
  const values = valuesOf(code, office);
  const filled = fill(code, values);
  const calls = [...filled.matchAll(CODE_CALL)];
  if (!calls.length) return null;
  // A variable that is the office's anywhere may be so at the call.
  const officeNames = new Set([...filled.matchAll(SETS)].filter(([set]) => officeIn(set, office)).map(({ 3: name }) => name));
  const goesElsewhere = ({ index, 0: call }: RegExpExecArray) => {
    if (PAGE_FETCH.test(filled.slice(index, index + 40))) return true;
    const [, address, name = ''] = GIVEN.exec(filled.slice(index + call.length, index + call.length + 330)) ?? [];
    const asked = address ?? (officeNames.has(name) ? '' : valueAt(values, name, code.length) ?? '');
    return WHOLE_ADDRESS.test(asked) && !officeOpened(asked, office);
  };
  return calls.every(goesElsewhere) ? null : officeIn(filled.replace(PORT_ARGUMENT, ':'), office);
}

// ---------- the programs of a shell line ----------

const HTTPIE = new Set(['http', 'https', 'xh', 'xhs']);
/** Programs that ask or open the address they are given. */
const WEB_CLIENTS = new Set([
  ...HTTPIE, 'curl', 'curlie', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'start-bitstransfer', 'websocat', 'wscat',
  'ab', 'autocannon', 'bombardier', 'hey', 'k6', 'oha', 'siege', 'vegeta', 'wrk', 'lighthouse', 'wait-on', 'playwright', 'playwright-cli', 'agent-browser',
  'start-process', 'start', 'saps', 'invoke-item', 'ii', 'open', 'xdg-open', 'explorer',
  'chrome', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'firefox', 'msedge', 'microsoft-edge',
]);
const INTERPRETERS = String.raw`(?:node|nodejs|deno|bun|tsx|ts-node|py|python[\d.]{0,9}|ruby|perl|php)`;
const INTERPRETER = new RegExp(`^${INTERPRETERS}$`);
/** An interpreter's option whose value is the next word: that is no script. */
const INTERPRETER_VALUE = /^(?:--(?:import|require|loader|env-file|input-type|conditions)|-[rXWC])$/;
/** An argument that is code: a blank, bracket or quote in it, or perl's `s/a/b/`. */
const CODE_WORD = /[\s('"]|^s\W/;
const OWN_HEREDOC = new RegExp(String.raw`(?<![\w.-])${INTERPRETERS}(?![\w-])[^\n|;&]{0,300}<<`, 'i');
const PIPED_IN = new RegExp(String.raw`\|[^\n|;&]{0,300}(?<![\w.-])${INTERPRETERS}(?![\w-])`, 'i');

/** Whether an interpreter is given no script or code, so that it reads its input. */
const readsInput = (words: string[]) => words.includes('-') || words.every((word, index) => word.startsWith('-') || INTERPRETER_VALUE.test(words[index - 1]));

/** The code an interpreter in a line reads from its own heredoc, or from a pipe. */
function inputCode(line: string): string {
  const own = line.search(OWN_HEREDOC);
  if (own >= 0) return line.slice(own);
  return PIPED_IN.test(line) ? line.slice(Math.max(0, line.indexOf('<<'))) : '';
}

/** Programs that start another one, some with a subcommand for it. */
const RUNNERS: ReadonlyMap<string, readonly string[]> = new Map([
  ['npx', []], ['bunx', []], ['uvx', []], ['watch', []],
  ['npm', ['exec', 'x']], ['pnpm', ['exec', 'dlx']], ['yarn', ['exec', 'dlx']], ['bun', ['x']], ['uv', ['run']], ['poetry', ['run']], ['pipx', ['run']],
]);
/** Their options whose value is the next word (`uv run --with requests python`). */
const RUNNER_VALUE = /^(?:--(?:with|from|python|project|directory|package|dir|prefix|filter)|-[pC])$/;

/** A program's plain name: no folder, extension or `@version`. */
const programName = (word: string) => word.replace(/^.*[\\/]/s, '').toLowerCase().replace(/(?!^)@.*$/s, '').replace(/\.(?:exe|cmd|bat)$/, '');

/** Where the first word after `start` is that is no option, number or option's value; -1 when there is none. */
const wordAfter = (words: string[], start: number) => words.findIndex((word, index) => index > start && !/^(?:-|[\d.]+$)/.test(word) && !RUNNER_VALUE.test(words[index - 1]));

/** Where the program stands that a runner starts; -1 when these words start none. */
function startedAt(words: string[]): number {
  const subcommands = RUNNERS.get(programName(words[0] ?? ''));
  if (!subcommands) return -1;
  const next = wordAfter(words, 0);
  if (!subcommands.length) return next;
  return subcommands.includes(words[next]) ? wordAfter(words, next) : -1;
}

/** The words from the program on that really runs: `npx -y autocannon <url>` runs autocannon. */
function fromProgram(words: string[]): string[] {
  for (let runners = 0; runners < 5; runners += 1) {
    const start = startedAt(words);
    if (start < 0) break;
    words = words.slice(start);
  }
  return words;
}

/** An option of a web client whose value is text to send, not an address to ask. */
const TEXT_OPTION = /^(?:--(?:header|data|data-[a-z]+|referer|user-agent|cookie|write-out|user|post-data|body-data)|-(?:body|headers|useragent|contenttype|form))$/i;
/** curl's own (others have a `--json` without a value), short ones also after those without a value (`-sSd`); the text may follow at once (`-HOrigin:...`). */
const CURL_TEXT = /^--(?:json|form|form-string)$|^-[afgijklnpqsvBGIJLMNORSZ#0-6]{0,8}[HdFeAbwu]$/;
const CURL_TEXT_VALUE = /^-[afgijklnpqsvBGIJLMNORSZ#0-6]{0,8}[HdFeAbwu]./;
/** HTTPie's `Header:value`, `field=value`, `field:=json` and `file@path`. */
const HTTPIE_ITEM = /^[\w-]+(?:=|@|:(?!\d|\/\/))/;

function addressWords(program: string, words: string[]): string[] {
  if (HTTPIE.has(program)) return words.filter((word) => !HTTPIE_ITEM.test(word)).map((word) => word.replace(/^:(?=\d)/, 'localhost:')); // `http :5000/x`
  const curl = program === 'curl';
  const takesText = (word: string) => TEXT_OPTION.test(word) || (curl && CURL_TEXT.test(word));
  const holdsText = (word: string) => takesText(word.split('=', 1)[0]) || (curl && CURL_TEXT_VALUE.test(word));
  const addresses: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    if (takesText(words[index])) index += 1; // its text is the next word, whatever that looks like
    else if (!holdsText(words[index])) addresses.push(words[index]);
  }
  return addresses;
}

// ---------- a shell line ----------

/** A web client's name, or .NET's, in a line that can't be read as commands. Names that are words too only with an address after them that isn't a setting's value. */
const CLIENT_NAMED = new RegExp(
  String.raw`(?<![\w.-])(?:curl|wget|xh|iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer|websocat|wscat)(?:\.exe)?(?![\w.:=-])`
  + String.raw`|(?<![\w.-])(?:start(?:-process)?|xdg-open|playwright(?:-cli)?|agent-browser|lighthouse|wait-on|curlie|xhs|autocannon|bombardier|k6|oha|siege|vegeta|wrk|(?:google-)?chrome|chromium|firefox|msedge)\s[^\n;|]{0,200}?(?<!=\s?["']?)https?:`
  + String.raw`|\b(?:WebClient|HttpClient|(?:Http)?WebRequest|DownloadString|UploadString)\b`,
  'i',
);
/** An entry of a PowerShell table, which makes a line unreadable: a header or field to send. Only a splat's `Uri` is an address to ask. */
const TABLE_ENTRY = /(?<![$\w:.-])(["']?)(?!uri\b)[\w-]{1,60}\1\s{0,9}=\s{0,9}(?:'[^'\n]{0,300}'|"[^"\n]{0,300}")/gi;

/** What a line calls that can't be read as commands. */
function unreadableCall(line: string, office: OfficeAddress): OfficeHit | null {
  const asked = CLIENT_NAMED.test(line) ? officeIn(line.includes('@{') ? line.replace(TABLE_ENTRY, '') : line, office) : null;
  return asked ?? officeInCode(line, office);
}

export interface OfficeCalls {
  /** The office's address, when this command of the line would ask or open it. */
  command(command: ShellCommand): OfficeHit | null;
  /** The same for a line splitCommands can't read. */
  unreadable(): OfficeHit | null;
}

const NO_CALLS: OfficeCalls = { command: () => null, unreadable: () => null };

function firstHit<Item>(items: readonly Item[], look: (item: Item) => OfficeHit | null): OfficeHit | null {
  for (const item of items) {
    const hit = look(item);
    if (hit) return hit;
  }
  return null;
}

const PLACES_MAX = 20;

/** Where in the line a command stands that uses a variable: after its program, a word like its first with one. The same command may stand there twice. */
function placesOf(line: string, argv: readonly string[]): number[] {
  const word = argv.find((text) => text.search(USES) >= 0);
  if (!word) return [line.length];
  const places: number[] = [];
  for (let at = line.indexOf(word); at >= 0 && places.length < PLACES_MAX; at = line.indexOf(word, at + 1)) places.push(at);
  const own = places.filter((at) => line.slice(Math.max(0, at - 300), at).split(/[;&|\n]/).at(-1)?.toLowerCase().includes(argv[0]));
  return own.length && places.length < PLACES_MAX ? own : [...places, line.length];
}

/** A word that xargs puts its input in, which stands elsewhere in the line. */
const isInput = (word: string) => word === '' || word.includes('{}');

const mentionsOffice = (text: string, office: OfficeAddress) => office.ports.some((port) => text.includes(String(port))) || officeIn(text, office) !== null;

/** What of a shell line calls the office. All that isn't a web client or an interpreter passes: git, grep, docker, an unknown program. */
export function officeCalls(line: string, office: OfficeAddress): OfficeCalls {
  const values = valuesOf(line, office);
  const filled = fill(line, values);
  if (!mentionsOffice(filled, office)) return NO_CALLS;
  let input: OfficeHit | null | undefined; // of the whole line, so it is read once
  const fromInput = () => {
    if (input === undefined) input = officeInCode(inputCode(filled), office);
    return input;
  };
  const callOf = (argv: string[]) => {
    const [first = '', ...words] = fromProgram(argv);
    const program = programName(first);
    if (WEB_CLIENTS.has(program)) return firstHit(addressWords(program, words), (word) => (isInput(word) ? officeIn(filled, office) : officeOpened(word, office)));
    if (!INTERPRETER.test(program)) return null;
    return (readsInput(words) ? fromInput() : null) ?? firstHit(words, (word) => (CODE_WORD.test(word) ? officeInCode : officeOpened)(word, office));
  };
  return {
    command: ({ argv }) => firstHit(placesOf(line, argv), (place) => callOf(argv.map((word) => fill(word, values, place)))),
    unreadable: () => unreadableCall(filled, office) ?? unreadableCall(fill(line, values, line.length), office), // a function runs with the values set after it too
  };
}
