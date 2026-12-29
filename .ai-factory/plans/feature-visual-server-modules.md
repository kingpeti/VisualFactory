# Implementation Plan: Server modules, then Bun

Branch: feature/visual-modules-core-rules (PR 1)
Created: 2026-12-29
Milestone: M2c Server modules and Bun (#149 to #157, one PR each)

## Goal

`server/` held 86 source files and their tests in one flat folder. The owner decided on 2026-12-29 (D-006, D-007 in
`.ai-factory/ARCHITECTURE.md`): give the server real modules first, then let it run on Bun.

## Settings
- Testing: yes
- Logging: standard (moves add no logs; the Bun PRs log which runtime was chosen and why)
- Docs: yes (each PR updates the paths and the code map it changes)
- Delivery: 9 PRs into kingpeti/VisualFactory `main`, one at a time, the module PRs before #120. A PR's branch is cut
  from `main` only after the one before it merged. PR 1 also carries this plan; every PR ticks its own boxes. No commit,
  PR, issue or comment carries AI attribution.
- Size: at most 100 changed files per PR, or CodeRabbit skips the review.

## Decisions

- No framework. NestJS's modules check only injected providers, and the server is mostly plain functions, so it would
  not keep files apart; its 82 routes would have to be rewritten. It can still be put on top of these modules later,
  through its Node adapter. Elysia and bunnest sit on `Bun.serve`: the request boundary and the preview tunnel would
  need a rewrite for them.
- No workspace packages: the published server is bundled, and its build leaves packages out.
- A module is a folder in `server/`. Its files import each other as `./x.ts`, another module as `#core/x.ts` and
  shared code as `#shared/x.ts` (`imports` in `package.json`, read by Node, TypeScript, tsx, Vitest, esbuild and Bun).
- `server/modules.test.ts` lists the modules and which others each may use, only ones listed above it. A file that
  imports anything else fails the test. Tests are exempt: many run a whole office.
- A move changes no behaviour. Where a file has to be cut to fit its module, that is a commit of its own.

## The modules

From the bottom up; each may use only modules above it.

| Module | Files | Uses |
|--------|-------|------|
| `core` | config, exec, log, versions, httpError, secrets, requestBoundary, restInput, shellQuote | |
| `rules` | officeRules, shellCommands, officeAddress, gitGuard, cliRules | core |
| `repos` | github, workspace, machines, deps, deskSetup, deskTrim | core |
| `terminal` | terminal, ptyHost, ptyClient, ptyProtocol | |
| `world` | presence, demoVisitors, weather | |
| `pipeline` | issueAges, issueClaims, handOut, pacing, triage, closeCleanup, mergeGate, prOwnership, qaPrompt, qaOutcome, qaRetry, qaOrphans, qaShots, fixOutcome, sendBack | core, repos |
| `messages` | notifier, notify, webPush, pwa, voice, elevenlabs | core |
| `history` | journal, journalSample, ledger, metrics | core |
| `cloud` | cloud, box, boxMachines, boxScripts, boxHelpers, boxCli | core, rules, repos, terminal |
| `previews` | previews, previewRunner, previewGateway, syncProxy, prTheatre | core, repos |
| `lifecycle` | officeLock, officeUpdate, upstreamDrift, stateFile, reconcile, restartRecovery, watchdog | core, repos, history |
| `agents` | agentRunner, clis, cliRunner, cliSession, cliStart, cliShots, browser, prompts, screenReply, ceo, ceoFiles | core, rules, repos, terminal, cloud, pipeline |
| `backend` | backend, demo | all above |
| `office` | swarm, outbox, ticker | all above |

`server/index.ts` stays where it is and wires them. The workflow layer (M3) becomes one more module, `workflows`.

## What was tried first

In a throwaway copy of main at aa3c414, with gitGuard in `cloud`, cliRules in `agents` and previewRunner in `repos`:
all 185 files moved, no import cycles, typecheck clean, 5936 tests passed (`server/workspace.test.ts` and the package
smoke test were not run), and the demo answered the same on Node and on Bun 1.4.4. The three cuts below were only checked
on the import graph.

## Tasks

### PR 1 (#149): core and rules
- [x] Move the files and rewrite their imports; names in `package.json`
- [x] `APP_ROOT` in `core/config.ts`: the app's folder, found from its `package.json`, whatever folder a file is in
- [x] `server/modules.test.ts`
- [x] Decisions, this plan, code map, sync procedure

### PR 2 (#150): repos, terminal, cloud and previews
- [x] Cut: what gitGuard does for a Box (`boxGitGuardEnv`) goes to the cloud files, and `sq`, the shell quoting it shares
      with `boxScripts.ts`, to `core/shellQuote.ts`; then gitGuard moves to `rules`
- [x] Cut: `previews.ts` names the part of `Backend` it needs, so previewRunner can live in `previews`
- [x] Move the four modules; `scripts/build-server.mjs` gets the keeper's new path, with `dist-server/ptyHost.js` where
      it was
- [x] Check that a CLI kept by the terminal keeper survives an office restart

### PR 3 (#151): pipeline, messages, history, world and lifecycle
- [x] Move them; `officeUpdate.ts` takes `APP_ROOT`
- [x] Count the changed files before opening it: this is the biggest one, 85 files before the docs, 99 with them

### PR 4 (#152): agents
- [x] Cut: `cliRules.ts` names the session fields it reads instead of importing `SessionOptions`, and `LogEntry` goes to
      `shared/types.ts`, next to `LogKind`; then cliRules moves to `rules`
- [x] Move them, with `browser-init.js` and its path in `scripts/build-server.mjs`
- [x] Both rule scripts pass on the real CLIs (stand-in model)

### PR 5 (#153): backend and office
- [x] Move them; `swarm.ts` takes `APP_ROOT`; whole-office tests go to `office`
- [x] `server/modules.test.ts` refuses new files directly in `server/`

### PR 6 (#154): helper scripts stay on Node
- [ ] Every script the office starts or has started (hooks, MCP helper, notify, status line, git guard, the terminal
      keeper) uses a resolved Node path instead of `process.execPath`. On Bun, a repository's own `bunfig.toml` can run
      code before such a script: in a test it silenced a stand-in for the push guard.

### PR 7 (#155): the launcher can start the server on Bun
- [ ] A setting picks the runtime; Node is the default
- [ ] No answer from the server on Bun: the launcher says so and starts it on Node
- [ ] Bun reads no `.env` and no `bunfig.toml` of the folder it is started in

### PR 8 (#156): CI on Bun
- [ ] A job on a pinned Bun: demo smoke test, `npm ci` from the office, the terminal keeper over a restart and between
      runtimes. Vitest stays on Node: it stalls on Bun 1.4.4.
- [ ] The probes of 1.4.4 repeated on that version (1.5.0 changed Bun's Windows layer)

### PR 9 (#157): decide on the default
- [ ] An office runs on Bun with real agents of all three CLIs for a while (the owner's call: it uses their accounts)
- [ ] The owner decides whether Bun becomes the default, and whether `npx cubefarm` ships it (about 160 MB on Windows)

## Not in this plan

- Splitting `server/office/swarm.ts` (6463 lines, 321 methods). Folders do not shorten it; it is a decision of its own.
- Replacing npm or Vitest.
