// Guards the server's modules. Each folder in server/ is one, and its files may import only their own folder (`./`),
// shared/ and the modules listed for it, by name: `#core/exec.ts` (package.json's "imports"). Type imports count too.
// Tests and their samples may use any module: many of them run a whole office.
// Files still directly in server/ have not been moved yet (.ai-factory/plans/feature-visual-server-modules.md).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** Each module, with the modules it may use: only ones listed above it, so no two can need each other. */
const MODULES: Record<string, string[]> = {
  core: [],
  rules: ['core'],
  repos: ['core'],
  terminal: [],
  world: [],
  pipeline: ['core', 'repos'],
  messages: ['core'],
  history: ['core'],
  cloud: ['core', 'rules', 'repos', 'terminal'],
  previews: ['core', 'repos'],
  lifecycle: ['core', 'repos', 'history'],
};

const SERVER = import.meta.dirname;

/** What may stand between an import's keyword and its path: spaces and comments. */
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n)*`;
const IMPORT = new RegExp(String.raw`\b(?:from|import)${GAP}(?:\(${GAP})?(['"\`])(.+?)\1`, 'g');

/** The files and folders that a source text imports: static, `export … from`, side-effect, dynamic and `import()` types. */
function importsOf(source: string): string[] {
  return [...source.matchAll(IMPORT)].map((match) => match[2]);
}

/** Why `file` (its path in server/, with `/`) may not import `spec`, or null when it may. */
function refusal(file: string, spec: string): string | null {
  const module = file.split('/')[0];
  if (spec.startsWith('.')) {
    const target = path.posix.join(path.posix.dirname(file), spec);
    return target.startsWith(`${module}/`) ? null : `${file}: '${spec}' leaves the module, import it by name (#core/exec.ts)`;
  }
  const used = /^#([^/]+)\//.exec(spec)?.[1];
  return !used || used === 'shared' || MODULES[module]?.includes(used) ? null : `${file}: ${module} may not use '${spec}'`;
}

/**
 * The quoted paths in a browser file: relative, from client/ (`/src/main.tsx`) and by name (`#shared/types.ts`). All of
 * them, since not only imports take code into the browser: Vite also follows script tags, workers and globs.
 */
function pathsIn(source: string): string[] {
  return [...source.matchAll(/(['"`])((?:\.{0,2}|#[\w-]+)\/[^'"`\s]*)\1/g)].map((match) => match[2]);
}

/** Whether `spec`, a quoted path in `file` (its own path in the repo, with `/`), leads to server code. */
function reachesServer(file: string, spec: string): boolean {
  const base = spec.startsWith('.') ? path.posix.dirname(file) : spec.startsWith('/') ? 'client' : '';
  const named = spec.replace(/^#([^/]+)/, (name, folder: string) => (folder === 'shared' ? folder : MODULES[folder] ? `server/${folder}` : name));
  return /^server(\/|$)/.test(path.posix.join(base, named));
}

/** The files the browser gets, client/ and the shared/ code it uses, as paths in the repo with `/`. */
function browserFiles(): string[] {
  return ['client', 'shared'].flatMap((folder) =>
    fs
      .readdirSync(path.join(SERVER, '..', folder), { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.(tsx?|js|html)$/.test(file))
      .map((file) => `${folder}/${file.replaceAll(path.sep, '/')}`),
  );
}

/** The modules' source files, as paths in server/ with `/`. */
function sourceFiles(): string[] {
  return Object.keys(MODULES).flatMap((module) =>
    fs
      .readdirSync(path.join(SERVER, module), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !/\.(test|samples)\.ts$/.test(file))
      .map((file) => `${module}/${file.replaceAll(path.sep, '/')}`),
  );
}

describe('the server modules', () => {
  it('import only what their module may use', () => {
    const imports = sourceFiles().flatMap((file) => importsOf(fs.readFileSync(path.join(SERVER, file), 'utf8')).map((spec) => ({ file, spec })));
    expect(imports).toContainEqual({ file: 'rules/officeRules.ts', spec: './shellCommands.ts' });
    expect(imports.map(({ file, spec }) => refusal(file, spec)).filter(Boolean)).toEqual([]);
  });

  // Reads every file under client/ and shared/ (~600): seconds on Windows under load, where opening each file is slow.
  it('stay out of the browser code', { timeout: 60_000 }, () => {
    const paths = browserFiles().flatMap((file) => pathsIn(fs.readFileSync(path.join(SERVER, '..', file), 'utf8')).map((spec) => ({ file, spec })));
    expect(paths).toContainEqual({ file: 'client/src/store.ts', spec: '../../shared/types' });
    expect(paths).toContainEqual({ file: 'client/index.html', spec: '/src/main.tsx' });
    expect(paths.filter(({ file, spec }) => reachesServer(file, spec))).toEqual([]);
  });

  it('are the folders in server/', () => {
    const folders = fs.readdirSync(SERVER, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    expect(folders.map((folder) => folder.name).sort()).toEqual(Object.keys(MODULES).sort());
  });

  it('have their names in package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(SERVER, '..', 'package.json'), 'utf8')) as { imports: Record<string, string> };
    const names = Object.keys(MODULES).map((module) => [`#${module}/*`, `./server/${module}/*`]);
    expect(pkg.imports).toEqual({ ...Object.fromEntries(names), '#shared/*': './shared/*' });
  });

  it('use only modules listed above them', () => {
    const order = Object.keys(MODULES);
    for (const [module, uses] of Object.entries(MODULES)) expect(order.slice(0, order.indexOf(module))).toEqual(expect.arrayContaining(uses));
  });
});

describe('what the check sees', () => {
  it('finds every kind of import', () => {
    const source = `import fs from 'node:fs';
import type { A } from './a.ts';
import {
  b,
} from "#core/b.ts";
export * from './c.ts';
import './d.ts';
const e = await import('./e.ts');
type F = import('./f.ts').F;
import /* why */ './g.ts';
import type { H } from // why
  './h.ts';
const i = await import(\`./i.ts\`);
const j = await import(/* why */ './j.ts');`;
    expect(importsOf(source)).toEqual(['node:fs', './a.ts', '#core/b.ts', './c.ts', './d.ts', './e.ts', './f.ts', './g.ts', './h.ts', './i.ts', './j.ts']);
  });

  it.each(['./officeRules.ts', '#core/exec.ts', '#shared/types.ts', 'node:fs', 'zod', '@anthropic-ai/claude-agent-sdk'])('lets rules import %s', (spec) => {
    expect(refusal('rules/shellCommands.ts', spec)).toBeNull();
  });

  it.each([
    ['rules/officeRules.ts', '../swarm.ts'],
    ['rules/officeRules.ts', '../core/exec.ts'],
    ['rules/officeRules.ts', '../rulesOfThumb/a.ts'],
    ['rules/deeper/a.ts', '../../core/exec.ts'],
    ['rules/officeRules.ts', '../../shared/types.ts'],
    ['core/exec.ts', '#rules/officeRules.ts'],
    ['core/exec.ts', '#agents/clis.ts'],
  ])('refuses %s importing %s', (file, spec) => {
    expect(refusal(file, spec)).toContain(spec);
  });

  it('finds every quoted path in the browser code', () => {
    const source = `import { a } from './a.ts';
import "../b.ts";
const c = await import(/* why */ \`#core/c.ts\`);
const d = new Worker(new URL('../../server/d.ts', import.meta.url));
const e = import.meta.glob('../../server/*.ts');
<script type="module" src="/src/main.tsx"></script>
const color = '#ffcc00', text = 'and/or', url = 'https://example.com/a';`;
    expect(pathsIn(source)).toEqual(['./a.ts', '../b.ts', '#core/c.ts', '../../server/d.ts', '../../server/*.ts', '/src/main.tsx']);
  });

  it.each([
    ['../../server', true],
    ['../../server/swarm.ts', true],
    ['../../server/messages/notifier', true],
    ['#messages/notifier.ts', true],
    ['#shared/../server/swarm.ts', true],
    ['/../server/swarm.ts', true],
    ['/src/server/a.ts', false],
    ['#shared/types.ts', false],
    ['#dev/2/', false],
    ['../../shared/types', false],
    ['../../serverless/a.ts', false],
    ['./serverDown', false],
  ])('knows whether the browser gets server code with %s: %s', (spec, server) => {
    expect(reachesServer('client/src/store.ts', spec)).toBe(server);
  });
});
