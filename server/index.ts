import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { CLIP_MAX_BYTES, CLIP_TOO_BIG } from '../shared/clipLimits.ts';
import { DAY_PARTS } from '../shared/speech.ts';
import { ALLOWED_ORIGINS, CLIENT_PORT, DEMO, DEMO_SCALE, HOME_DIR, HOST, PORT, STATE_FILE, VERSION, WORKSPACE_ROOT, isLoopback, localAddress, networkUrls, ownAddresses } from '#core/config.ts';
import { MACHINES_DIR } from '#repos/workspace.ts';
import { realBackend } from '#backend/backend.ts';
import { handleHook, handleMcp, setOfficeUrl } from '#agents/cliRunner.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { parseRange } from '#history/journal.ts';
import { underLauncher } from '#lifecycle/officeUpdate.ts';
import { serviceWorkerSource, swVersion } from '#messages/pwa.ts';
import {
  agentPatchBody,
  approveBody,
  assignBody,
  cloudTokenBody,
  coffeeBody,
  connectFolderBody,
  connectRepoBody,
  createIssueBody,
  createRepoBody,
  decorBuyBody,
  decorPlaceBody,
  demoProgressBody,
  demoProposalBody,
  doctorDemoBody,
  doctorFixBody,
  doctorIgnoreBody,
  foldersQuery,
  githubReposQuery,
  hireBody,
  keyBody,
  mergeBody,
  messageBody,
  notifyTestBody,
  officeUpdateBody,
  parse,
  phoneReadBody,
  planBody,
  pongBody,
  prPreviewBody,
  previewBody,
  previewSyncBody,
  publishFolderBody,
  pushDeviceBody,
  pushRemoveBody,
  qaBody,
  rejectBody,
  repoIdParam,
  repoPatchBody,
  settingsBody,
  setupBody,
  usageSimulateBody,
  watchBody,
  webhookBody,
} from '#core/restInput.ts';
import { screenStatus } from '#agents/screenReply.ts';
import { parseSendBackNote, requestChangesBody } from '#pipeline/sendBack.ts';
import { handleGateway, upgradeGateway } from '#previews/previewGateway.ts';
import { PresenceHub } from '#world/presence.ts';
import { boundaryTrust, createBoundary, type BoundaryTrust } from '#core/requestBoundary.ts';
import { debugLog } from '#core/log.ts';
import { setOfficeAddress } from '#rules/officeAddress.ts';
import { claimOffice } from '#lifecycle/officeLock.ts';
import { StateFileError } from '#lifecycle/stateFile.ts';
import { HttpError, Swarm } from '#office/swarm.ts';

// One office per SWARM_HOME, claimed before anything touches the home (a test importing this file would claim its own per-file home).
// 'exit' also covers shutdown's process.exit, the force exit and a crash; a killed office leaves a dead pid for the next takeover.
const office = await claimOffice(HOME_DIR, { port: PORT, host: HOST, demo: DEMO, version: VERSION, app: path.resolve(import.meta.dirname, '..') });
if (!office.ok) {
  console.error(office.message);
  process.exit(1);
}
process.on('exit', office.release);

const swarm = new Swarm(DEMO ? createDemoBackend(DEMO_SCALE) : realBackend);
// Who else is in the 3D office (shared presence): relayed between tabs over /ws, never saved. The demo adds fake visitors.
const presence = new PresenceHub({ demo: DEMO });
// What the office answers to follows "Office address for links", so a settings change applies at once: to the request
// boundary below, and to the rule that agents don't call the office (server/rules/officeAddress.ts).
let trust: { officeUrl: string; value: BoundaryTrust } | null = null;
const getTrust = () => {
  const officeUrl = swarm.notifier.officeUrl();
  if (trust?.officeUrl !== officeUrl) trust = { officeUrl, value: boundaryTrust({ bindHost: HOST, hostname: os.hostname(), officeUrl, extraOrigins: ALLOWED_ORIGINS.origins }) };
  return trust.value;
};
let boundPort = PORT; // 0 with SWARM_PORT=0, until it listens
// Sessions the office picks back up while it starts need the address their CLIs call back on before it listens, and are
// checked from then on.
if (PORT) setOfficeUrl(`http://${localAddress(HOST)}:${PORT}`);
setOfficeAddress(() => ({ ports: [boundPort, CLIENT_PORT].filter(Boolean), trust: getTrust(), ips: ownAddresses }));
try {
  await swarm.init();
} catch (error) {
  if (!(error instanceof StateFileError)) throw error;
  console.error(error.message);
  process.exit(1); // nothing can have saved: the routes, signals and the launcher's shutdown are wired up below
}

const app = express();
// The request boundary (server/core/requestBoundary.ts) goes first, before the gateway, the agents' callbacks and any body
// parser: a request another website makes through the manager's browser is refused before anything reads it.
const boundary = createBoundary(getTrust);
app.use(boundary.middleware);
// Previews through the office's own address, for browsers on other devices (server/previews/previewGateway.ts). First: their
// request bodies pass on untouched.
const proxied = (port: number) => swarm.previewProxied(port);
app.use((req, res, next) => void (handleGateway(req, res, proxied) || next()));
// Agent CLIs calling back: hooks (a tool result can be a large screenshot, hence the limit) and the CEO's office tools.
// The token in the path is the session's; unknown tokens get an empty answer.
app.post('/api/hooks/:token', express.json({ limit: '64mb' }), (req, res) => void res.json(handleHook(String(req.params.token), req.body)));
app.post('/api/mcp/:token', express.json({ limit: '4mb' }), (req, res, next) => void handleMcp(String(req.params.token), req, res).catch(next));
app.all('/api/mcp/:token', (_req, res) => void res.status(405).set('Allow', 'POST').end());
app.use(express.json({ limit: '1mb' }));

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;
const route = (fn: Handler) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (err) {
    next(err);
  }
};
const num = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid number: ${v}`);
  return n;
};
// A repo id travels URL-encoded as one path segment, which Express has decoded once already.
const repoId = (req: Request) => repoIdParam(req.params.repo);

app.get('/api/state', route(() => swarm.snapshot()));

app.get('/api/github/repos', route((req) => swarm.listGithubRepos(parse(githubReposQuery, req.query).owner || undefined)));

app.post(
  '/api/repos',
  route((req) => {
    const { fullName, ...floor } = parse(connectRepoBody, req.body);
    return swarm.connectRepo(fullName, floor);
  }),
);

// Your projects folder
app.get('/api/folders', route((req) => swarm.listProjectFolders(parse(foldersQuery, req.query).dir || undefined)));
app.post(
  '/api/folders/connect',
  route((req) => {
    const { path: folder, ...floor } = parse(connectFolderBody, req.body);
    return swarm.connectFolder(folder, floor);
  }),
);
app.post(
  '/api/folders/publish',
  route((req) => {
    const { path: folder, ...options } = parse(publishFolderBody, req.body);
    return swarm.publishFolder(folder, { ...options, name: options.name || undefined });
  }),
);
app.post('/api/setup', route((req) => swarm.setup(parse(setupBody, req.body ?? {}))));
app.post(
  '/api/repos/new',
  route((req) => {
    const { name, owner, ...options } = parse(createRepoBody, req.body);
    return swarm.createRepo(name, { ...options, owner: owner || undefined });
  }),
);
// A floor's settings
app.patch(
  '/api/repos/:repo',
  route(async (req) => {
    const patch = parse(repoPatchBody, req.body ?? {});
    const view = swarm.updateRepo(repoId(req), patch);
    // A list the office answers as saved is on disk: a crash can't lose it, and the restarted office stamps its own
    // list (holdPathsAt) later than that answer.
    if (patch.holdPaths) await swarm.writeState();
    return view;
  }),
);
app.delete('/api/repos/:repo', route((req) => swarm.disconnectRepo(repoId(req))));
app.post('/api/repos/:repo/sync', route((req) => swarm.syncRepo(repoId(req))));
app.post('/api/repos/:repo/sync-folder', route((req) => swarm.syncFolderNow(repoId(req))));
app.post(
  '/api/repos/:repo/issues',
  route(async (req) => {
    const { title, body, assignTo } = parse(createIssueBody, req.body);
    return { number: await swarm.createIssue(repoId(req), title, body, assignTo || undefined) };
  }),
);
app.post('/api/repos/:repo/issues/:n/close', route((req) => swarm.closeIssueByManager(repoId(req), num(req.params.n))));
app.post('/api/repos/:repo/plan', route((req) => swarm.planFloor(repoId(req), parse(planBody, req.body ?? {}).mission)));
app.post('/api/repos/:repo/onboard', route((req) => swarm.onboardFloor(repoId(req))));
// The floor's app, for the preview monitor
app.post('/api/repos/:repo/preview', route((req) => swarm.startPreview(repoId(req), parse(previewBody, req.body ?? {}).pr ?? null)));
app.delete('/api/repos/:repo/preview', route((req) => swarm.stopPreview(repoId(req))));
// A finished ping-pong game, for the floor's leaderboard
app.post('/api/repos/:repo/pong', route((req) => swarm.recordPong(repoId(req), parse(pongBody, req.body))));
// The PR theatre: open PRs running beside the floor's app, and what the app viewer has on screen
app.post('/api/repos/:repo/pr-previews/:n', route((req) => swarm.startPrPreview(repoId(req), num(req.params.n), parse(prPreviewBody, req.body ?? {}).restart === true)));
app.delete('/api/repos/:repo/pr-previews/:n', route((req) => swarm.stopPrPreview(repoId(req), num(req.params.n))));
app.post(
  '/api/previews/watch',
  route((req) => {
    const { viewer, repoId: repo, pr } = parse(watchBody, req.body);
    return swarm.watchPreview(viewer, repo || null, repo ? (pr ?? null) : null);
  }),
);
app.post('/api/repos/:repo/preview/sync', route((req) => swarm.previewSyncUrl(repoId(req), parse(previewSyncBody, req.body ?? {}).pr)));
app.get('/api/repos/:repo/pulls/:n/qa-shots/:i', async (req, res, next) => {
  try {
    const index = Number(req.params.i);
    const shot = Number.isInteger(index) && index >= 0 ? await swarm.qaShot(repoId(req), num(req.params.n), index) : null;
    res.setHeader('Cache-Control', 'no-store');
    if (!shot) return void res.status(404).end();
    res.setHeader('Content-Type', shot.mime);
    // Screenshots can be SVG: never let one run script as a page of the office.
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    res.end(shot.data);
  } catch (err) {
    next(err);
  }
});
app.post('/api/repos/:repo/pulls/:n/merge', route((req) => swarm.mergePull(repoId(req), num(req.params.n), parse(mergeBody, req.body ?? {}).method)));
app.post('/api/repos/:repo/pulls/:n/close', route((req) => swarm.closePull(repoId(req), num(req.params.n))));
app.post('/api/repos/:repo/pulls/:n/qa', route((req) => swarm.sendToQa(repoId(req), num(req.params.n), parse(qaBody, req.body ?? {}).agentId || undefined)));
app.post('/api/repos/:repo/pulls/:n/fix', route((req) => swarm.sendBackToDev(repoId(req), num(req.params.n), parseSendBackNote(req.body))));
app.post('/api/repos/:repo/pulls/:n/request-changes', route((req) => swarm.requestChanges(repoId(req), num(req.params.n), parse(requestChangesBody, req.body ?? {}).note)));
app.post('/api/repos/:repo/agents', route((req) => swarm.hireAgent(repoId(req), { ...parse(hireBody, req.body ?? {}), strict: true })));

app.patch('/api/agents/:id', route((req) => swarm.updateAgent(String(req.params.id), parse(agentPatchBody, req.body ?? {}))));
app.delete('/api/agents/:id', route((req) => swarm.fireAgent(String(req.params.id))));
app.post(
  '/api/agents/:id/assign',
  route((req) => {
    const { issueNumber, note, waitForDeps } = parse(assignBody, req.body);
    return swarm.assign(String(req.params.id), issueNumber, note || undefined, waitForDeps === true);
  }),
);
app.post('/api/agents/:id/stop', route((req) => swarm.stopAgent(String(req.params.id))));
app.post('/api/agents/:id/reset', route((req) => swarm.resetAgent(String(req.params.id))));
app.post('/api/agents/:id/message', route((req) => swarm.message(String(req.params.id), parse(messageBody, req.body).text)));
app.post('/api/agents/:id/sign-in', route((req) => swarm.signIn(String(req.params.id))));
app.get('/api/agents/:id/prompt', route((req) => swarm.agentPrompt(String(req.params.id))));
app.get('/api/agents/:id/screen', (req, res) => {
  const shot = swarm.screenshot(String(req.params.id));
  res.setHeader('Cache-Control', 'no-store');
  if (!shot) return void res.status(screenStatus(shot)).end();
  res.setHeader('Content-Type', shot.mime);
  res.end(shot.data);
});

app.patch('/api/settings', route((req) => swarm.updateSettings(parse(settingsBody, req.body ?? {}))));

// Phone messages read aloud (docs/voice.md). The key goes in and never comes back out.
const sendAudio = (res: Response, audio: Buffer, cache = 'private, max-age=3600') => {
  // Real clips are mp3; the demo's chime is a WAV.
  res.setHeader('Content-Type', audio.subarray(0, 4).toString('latin1') === 'RIFF' ? 'audio/wav' : 'audio/mpeg');
  res.setHeader('Cache-Control', cache);
  res.end(audio);
};
app.put('/api/voice/key', route((req) => swarm.voice.setKey(parse(keyBody, req.body).key)));
// Settings → Cloud agents (docs/cloud.md): keys and tokens go in, never come back out.
app.put('/api/cloud/key', route((req) => swarm.setCloudKey(parse(keyBody, req.body).key)));
app.put(
  '/api/cloud/token',
  route((req) => {
    const body = parse(cloudTokenBody, req.body);
    return swarm.setCloudToken(body.kind, body.value);
  }),
);
app.post('/api/cloud/test', route(() => swarm.testCloud()));
app.post('/api/cloud/orphans', route(() => swarm.deleteCloudOrphans()));
app.post('/api/cloud/demo-expire', route(() => swarm.expireSignIns()));
app.get('/api/voice/voices', route(() => swarm.voice.voices()));
app.get(
  '/api/voice/messages/:id',
  route(async (req, res) => {
    const { id } = parse(z.object({ id: z.coerce.number().int().positive() }), req.params);
    const q = parse(z.object({ cached: z.literal('1').optional(), part: z.coerce.number().int().min(0).max(99).default(0) }), req.query);
    if (!q.cached) return sendAudio(res, await swarm.voice.messageAudio(id));
    // The phone's ▶: a saved clip or a 404, never a new synthesis. Not kept by the browser, so "Clear saved clips" holds.
    const { audio, parts } = await swarm.voice.cachedAudio(id, q.part);
    res.setHeader('X-Voice-Parts', String(parts));
    sendAudio(res, audio, 'no-store');
  }),
);
app.delete('/api/voice/cache', route(() => swarm.voice.clearCache()));
// The 🎙 with ElevenLabs: the recorded clip as the raw body (its Content-Type, X-Clip-Ms its length). A body over the
// cap is refused before it's read, in the same words as clipProblem's.
const clipBody = express.raw({ type: () => true, limit: CLIP_MAX_BYTES });
app.post(
  '/api/voice/transcribe',
  (req, res, next) => clipBody(req, res, (err?: unknown) => next((err as { type?: unknown } | undefined)?.type === 'entity.too.large' ? new HttpError(413, CLIP_TOO_BIG) : err)),
  route(async (req) => {
    const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    return { text: await swarm.voice.transcribe(audio, req.get('content-type'), Number(req.get('x-clip-ms'))) };
  }),
);
app.get(
  '/api/voice/sample',
  route(async (req, res) => sendAudio(res, await swarm.voice.sampleAudio(parse(z.object({ voiceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'not a voice id').optional() }), req.query).voiceId))),
);
app.get(
  '/api/voice/standup',
  route(async (req, res) => {
    const q = parse(z.object({ n: z.coerce.number().int().min(1).max(99), part: z.enum(DAY_PARTS) }), req.query);
    sendAudio(res, await swarm.voice.standupAudio(q.n, q.part));
  }),
);
// Notifications (docs/pocket.md). Webhook URLs, tokens and push subscriptions go in; only hints come back out.
app.put('/api/notify/webhooks/:channel', route((req) => swarm.notifier.setWebhook(String(req.params.channel), parse(webhookBody, req.body ?? {}))));
app.post('/api/notify/test', route((req) => swarm.notifier.test(parse(notifyTestBody, req.body).channel)));
app.get('/api/notify/push/key', route(() => swarm.notifier.pushKey()));
app.post('/api/notify/push/devices', route((req) => swarm.notifier.subscribe(parse(pushDeviceBody, req.body ?? {}).subscription)));
app.delete('/api/notify/push/devices', route((req) => swarm.notifier.unsubscribe(parse(pushRemoveBody, req.body).endpoint)));
// The office's own update: Update now / Later
app.post('/api/office/update', route((req) => swarm.updateOffice(parse(officeUpdateBody, req.body).action)));
app.post('/api/office/upstream', route(() => swarm.checkUpstream()));
// Claude's usage: resume full speed after a usage warning; in the demo, a warning or the limit on demand
app.post('/api/usage/resume', route(() => swarm.resumeFullSpeed()));
app.post('/api/usage/simulate', route((req) => swarm.simulateUsage(parse(usageSimulateBody, req.body).kind)));
// The office doctor (#262): a finding's one-click fix or Ignore; in the demo, its scenarios
app.post(
  '/api/doctor/fix',
  route((req) => {
    const { id, fix } = parse(doctorFixBody, req.body);
    return swarm.doctorFix(id, fix);
  }),
);
app.post('/api/doctor/ignore', route((req) => swarm.doctorIgnore(parse(doctorIgnoreBody, req.body).id)));
app.post('/api/doctor/demo', route((req) => swarm.demoDoctor(parse(doctorDemoBody, req.body).action)));

// The journal, for the time-lapse replay (read-only); the demo can write itself a sample day.
app.get('/api/journal/days', route(() => swarm.journal.days()));
app.get(
  '/api/journal/events',
  route((req) => {
    const { from, to, seek } = parseRange(req.query, Date.now());
    return swarm.journal.read(from, to, seek);
  }),
);
app.post('/api/journal/sample', route(() => swarm.journalSample()));

// The CEO and the manager's phone
app.post('/api/ceo/message', route((req) => swarm.messageCeo(parse(messageBody, req.body).text)));
app.post('/api/ceo/review', route(() => swarm.requestReview()));
app.post('/api/phone/read', route((req) => swarm.markPhoneRead(parse(phoneReadBody, req.body ?? {}).at || Date.now())));
app.post(
  '/api/requests/:id/approve',
  route((req) => {
    const { name, ...overrides } = parse(approveBody, req.body ?? {});
    return swarm.approveRequest(String(req.params.id), { ...overrides, name: name || undefined });
  }),
);
app.post('/api/requests/:id/reject', route((req) => swarm.rejectRequest(String(req.params.id), parse(rejectBody, req.body ?? {}).note)));
// The demo office only: the CEO grows (or shrinks) a floor's team on demand.
app.post(
  '/api/demo/proposals',
  route((req) => {
    const { kind, floor } = parse(demoProposalBody, req.body);
    return swarm.demoPropose(kind, floor);
  }),
);

// Office progression (#210): the lobby kiosk, a floor's decorations, the player's coffees, and the demo's coins and
// tenure for QA.
app.post('/api/repos/:repo/decor/buy', route((req) => swarm.buyDecoration(repoId(req), parse(decorBuyBody, req.body).item)));
app.post('/api/repos/:repo/decor/place', route((req) => swarm.placeDecoration(repoId(req), parse(decorPlaceBody, req.body))));
app.post('/api/progress/coffee', route((req) => swarm.drankCoffee(parse(coffeeBody, req.body).id)));
app.post('/api/progress/demo', route((req) => swarm.demoProgress(parse(demoProgressBody, req.body))));

// Serve the built client: the published package, or `npm start` after `npm run build`.
const dist = path.resolve(import.meta.dirname, '../dist');
if (fs.existsSync(dist)) {
  // The installable app's worker, versioned by the build and the office's commit so an update replaces it (server/messages/pwa.ts).
  app.get('/sw.js', (_req, res) => {
    const html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(serviceWorkerSource(swVersion(html, VERSION, swarm.officeCommit())));
  });
  app.use(express.static(dist));
  app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  // express.json() flags malformed bodies with a 4xx status of its own.
  const parserStatus = (err as { status?: unknown })?.status;
  const status = err instanceof HttpError ? err.status : typeof parserStatus === 'number' && parserStatus >= 400 && parserStatus < 500 ? parserStatus : 500;
  const message = err instanceof Error ? err.message : String(err);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: message });
});

const server = http.createServer(app);
// Two sockets: /ws carries the office's state to every tab, /ws/term?agent=<id> one agent's terminal to whoever opened it.
const wss = new WebSocketServer({ noServer: true });
const terms = new WebSocketServer({ noServer: true });
wss.on('connection', (ws) => {
  swarm.addClient(ws);
  presence.attach(ws);
});
terms.on('connection', (ws, req) => swarm.attachTerminal(new URL(req.url ?? '', 'http://localhost').searchParams.get('agent') ?? '', ws));
server.on('upgrade', (req, socket, head) => {
  if (!boundary.guardUpgrade(req, socket as Socket)) return;
  const { pathname } = new URL(req.url ?? '', 'http://localhost');
  const target = pathname === '/ws' ? wss : pathname === '/ws/term' ? terms : null;
  if (!target && upgradeGateway(req, socket as Socket, head, proxied)) return;
  if (!target) return void socket.destroy();
  target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
});

server.listen(PORT, HOST, () => {
  const port = (server.address() as AddressInfo).port;
  // Claimed with SWARM_PORT=0, the lock says port 0 until it learns the bound one. A lock left unparsable is stale
  // 10 s after that write, and another office could take this home over: exit at once, before serving anything (the
  // graceful shutdown can take longer). 'exit' still releases; agents' CLIs stay in the terminal keeper, as after a crash.
  try {
    if (port !== PORT) office.publishPort(port);
  } catch (error) {
    console.error(`  ${error instanceof Error ? error.message : String(error)}\n  Stopping at once: another office could take over ${HOME_DIR}.`);
    process.exit(1);
  }
  boundPort = port;
  setOfficeUrl(`http://${localAddress(HOST)}:${port}`);
  const scale = DEMO_SCALE ? `, ${DEMO_SCALE.floors} floors × ${DEMO_SCALE.agents} people` : '';
  const shown = localAddress(HOST) === '127.0.0.1' ? 'localhost' : localAddress(HOST);
  console.log(`\n  🏢 cubefarm ${VERSION} on http://${shown}:${PORT}${DEMO ? `  (DEMO MODE: fake GitHub + fake agents${scale})` : ''}`);
  if (!isLoopback(HOST)) {
    for (const url of networkUrls(HOST, port)) console.log(`     on your network: ${url}`);
    console.log(`     ⚠ listening on ${HOST}: anyone who can reach this machine can use the office and its agents, with no sign-in`);
  }
  for (const entry of ALLOWED_ORIGINS.invalid) console.warn(`     ⚠ SWARM_ALLOWED_ORIGINS: ignored "${entry}" (not an http or https origin without a path)`);
  const trusted = getTrust();
  debugLog('boundary', 'trust', { names: [...trusted.names], suffixes: trusted.suffixes, origins: [...trusted.origins] });
  console.log(`     state: ${STATE_FILE}`);
  console.log(`     workspaces: ${WORKSPACE_ROOT}`);
  console.log(`     agents' machines: ${DEMO ? '(pretend ones, in the demo)' : MACHINES_DIR}\n`);
});

// Floors' apps don't outlive the office. (A hard kill skips this; the next start clears the orphans.) Agents' CLIs
// carry on through a restart and stop when the office quits.
let closing = false;
const shutdown = (signal: string) => {
  if (closing) return;
  closing = true;
  console.log(`\n  ${signal}: stopping floor previews…`);
  const force = setTimeout(() => process.exit(0), 15_000);
  presence.stop();
  void swarm
    .shutdown(signal === 'restart')
    .catch((err) => console.error(err))
    .finally(() => {
      clearTimeout(force);
      process.exit(0);
    });
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGHUP', () => shutdown('SIGHUP')); // its terminal window closed (macOS, Linux; Windows' console too)
// The launcher asks the office to stop: to restart it (an update, a code change) unless it says it's quitting.
if (underLauncher()) {
  process.on('message', (msg) => {
    const m = msg as { type?: unknown; restart?: unknown } | null;
    if (m?.type === 'office:shutdown') shutdown(m.restart === false ? 'stop' : 'restart');
  });
}
