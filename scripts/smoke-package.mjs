// Checks the npm package the way a user gets it: packs it, installs it into an empty folder, runs the command
// and boots the office in demo mode (no GitHub, no Claude). Run `npm run build` first.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cubefarm-package-'));
// An agent's reserved port when it has one (CI sets SWARM_PORT=0).
const PORT = Number(process.env.SWARM_PORT) || 4456;
const sh = (cmd, cwd) => {
  const res = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${cmd} failed:\n${res.stdout}\n${res.stderr}`);
  return res.stdout.trim();
};

let server;
try {
  const tarball = path.join(root, sh('npm pack --silent', root).split(/\r?\n/).pop());
  sh('npm init -y', tmp);
  sh(`npm install --no-audit --no-fund "${tarball}"`, tmp);
  fs.rmSync(tarball);
  const version = sh('npx --no-install cubefarm --version', tmp);
  console.log(`cubefarm --version: ${version}`);
  // The agents' pinned browser tool resolves from the installed server, the way server/agents/browser.ts finds it.
  const mcpPkg = createRequire(path.join(tmp, 'node_modules', 'cubefarm', 'dist-server', 'index.js')).resolve('@playwright/mcp/package.json');
  const mcp = spawnSync(process.execPath, [path.join(path.dirname(mcpPkg), 'cli.js'), '--version'], { encoding: 'utf8' });
  if (mcp.status !== 0) throw new Error(`the pinned @playwright/mcp does not run:\n${mcp.stdout}\n${mcp.stderr}`);
  console.log(`@playwright/mcp --version: ${mcp.stdout.trim()}`);

  const bin = path.join(tmp, 'node_modules', 'cubefarm', 'bin', 'cubefarm.js');
  server = spawn(process.execPath, [bin, '--demo', '--no-open', '--port', String(PORT)], {
    env: { ...process.env, SWARM_HOME: path.join(tmp, 'home') },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let state = null;
  for (let i = 0; i < 120 && !state; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (server.exitCode !== null) throw new Error(`the office exited with code ${server.exitCode}`);
    state = await fetch(`http://127.0.0.1:${PORT}/api/state`)
      .then((r) => r.json())
      .catch(() => null);
  }
  if (!state || !Array.isArray(state.repos)) throw new Error('the office never answered /api/state');
  const page = await fetch(`http://127.0.0.1:${PORT}/`).then((r) => r.text());
  if (!page.includes('<title>cubefarm</title>')) throw new Error('the office does not serve the client');
  console.log(`demo office up: ${state.repos.length} floors, ${state.agents.length} agents, client served`);

  // A state file that can't be loaded stops the start: an office that went on would save an empty one over it.
  if (server.exitCode !== null || server.signalCode) throw new Error(`the office exited with ${server.signalCode ?? `code ${server.exitCode}`}`);
  const stopped = once(server, 'exit', { signal: AbortSignal.timeout(30_000) });
  server.kill();
  await stopped; // the command only opens an office that already runs on the port
  const damagedHome = path.join(tmp, 'damaged-home');
  const damaged = path.join(damagedHome, 'demo-state.json');
  fs.mkdirSync(damagedHome);
  fs.writeFileSync(damaged, '{"repos":[');
  const refused = spawnSync(process.execPath, [bin, '--demo', '--no-open', '--port', String(PORT)], { env: { ...process.env, SWARM_HOME: damagedHome }, encoding: 'utf8', timeout: 60_000 });
  if (refused.status !== 1 || !refused.stderr.includes('The office did not start')) throw new Error(`an office with a damaged state file did not refuse to start (exit ${refused.status}):\n${refused.stdout}\n${refused.stderr}`);
  if (fs.readFileSync(damaged, 'utf8') !== '{"repos":[') throw new Error('the office changed a damaged state file');
  console.log('a damaged state file stops the start and stays as it is');
} finally {
  server?.kill();
  // Windows keeps the folder locked until the office has exited.
  await new Promise((r) => setTimeout(r, 1000));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
