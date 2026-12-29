# The VisualFactory fork

VisualFactory (`kingpeti/VisualFactory`) is a fork of [cubefarm](https://github.com/leonvanzyl/cubefarm). It keeps
cubefarm's office and adds a 2D dashboard, fixes and features from other cubefarm forks, and later a workflow layer
(specs, reviews, approvals) on top of the issue -> build -> QA -> fix -> merge loop.

The research behind it is in `.ai-factory/research/upstream-fork-audit/README.md`; the milestones (M0-M7) are in its
section 7.

## Decisions

The owner's decisions (OpenCode 2.x only, 2D dashboard next to the 3D office, local first, zod on REST routes,
enforced agent rules, the development loop as one workflow stage) are in `.ai-factory/ARCHITECTURE.md`, Decisions.
They override upstream conventions where the two differ.

## Tracking

Every task and feature is a GitHub issue on the [VisualFactory board](https://github.com/users/kingpeti/projects/4),
with milestones M0-M7 and `Depends on #N` lines that a cubefarm office follows. Every issue starts with
`swarm:skip`, so an office connected to this repo picks nothing up by itself: remove the label from the issues an
office should work on. The M0+M1 tasks are issues #1-#13, the M2 platform rules #14-#22, ADR-006 and ADR-008 #23 and
#24, and the RFC backlog (`WF-001`..`WF-030`) plus the M5-M7 features #25-#61.

## Baseline

How an office behaves that uses none of the M2b features (projects, pauses per provider, approval of every merge).
The tests came with #137 and describe the code of main at `79a9a43`, the commit before it. The functions are in
`server/office/swarm.ts`, the tests next to it, or in the module of the file they test.

| What | Functions | Tests |
|------|-----------|-------|
| Scheduling | `schedule`, `startPipelineWork`, `startIssueWork`, `readyIssues`, `issueTaken`, `slotsFull`, `pauseForLimit` | `schedule.test.ts`, `handOut.test.ts`, `officeLoop.test.ts` |
| Building, QA, fixes and the CEO | `runTask`, `runQa`, `onQaFinished`, `onFixFinished`, `runCeoJob`, `companyStatus` | `officeLoop.test.ts`, `officeWords.test.ts`, `mergeRetest.test.ts`, `ceo.test.ts` |
| Merging | `advanceMerges`, `advanceMerge`, `setHeld`, `sendBack`, `mergePull` | `mergeHolds.test.ts`, `mergeGate.test.ts`, `mergeRaces.test.ts`, `mergeRetest.test.ts` |
| Restart | `init`, `recover`, `reconcileRestart` | `restartOffice.test.ts`, `restartRecovery.test.ts` |
| Saved state | `init`, `writeState` | `savedState.test.ts` (its office is in `savedOffice.samples.ts`), `stateFile.test.ts` |

A PR that changes pinned behaviour, an upstream sync included, edits the test in the same PR and says so in its
description. "(until #n)" in a test's title names the issue whose PR is expected to change it.

## Import ledger

One row per feature taken from another fork. Cherry-picks keep the source commit in their message (`-x`).

| Feature | Source | Commits | Here | Adaptations | Tests |
|---------|--------|---------|------|-------------|-------|
| 2D dashboard | [supermini/AI-2DFarm](https://github.com/supermini/AI-2DFarm) | merge of 78a4d42 (51 commits), cherry-pick 951c3af | #63 | the 3D office stays the desktop default (`pocket/mode.ts`); read-only grid terminals (`ui/termSend.ts`); copyright line in LICENSE | the fork's own, `mode.test.ts`, `termSend.test.ts`, `noWorldImports.test.ts` |
| Answer the live trust menu | [konstantinknappe-hash/cubefarm](https://github.com/konstantinknappe-hash/cubefarm) | cherry-picks 79caf97, 68a8ac6 | #64 | `debugLog('trust')` when a key is pressed; the hooks review is answered before a trust question (`startupKey`), so a stale trust question can't take Codex's "Trust all" | the fork's `clis.test.ts` cases |
| Save a desk's work before reuse | [mysteryreloaded/software-development-factory](https://github.com/mysteryreloaded/software-development-factory) | cherry-pick 4d56b71 | #64 | preview desks (`swarm-preview*`, detached too) are not saved; uncommitted files over 25 MB left out and named; `leftovers` pruned to 30 days and 500 MB, and one patch over that alone doesn't push the others out; a git without `merge-tree --write-tree` (< 2.38) tells a squash merge by the files the branch changed; a new file git won't add is left out, not the whole save; unpushed merges keep their conflict resolution; names are literal pathspecs, each change saved once, in chunks bounded by command-line length; one save at a time picks the name, writes and prunes; a cloud machine's save is not pruned | the fork's `workspace.test.ts`, plus preview, big file, pruning (`leftoversToPrune`) |
| Touch-scroll a live terminal | [mysteryreloaded/software-development-factory](https://github.com/mysteryreloaded/software-development-factory) | cherry-pick 2d5b0ea, the `LiveTerminal.tsx` hunk of 37d6148 | #64 | read-only tiles pan sideways natively, a vertical swipe moves the tile then its scrollback, locally (no keys, no resize); a pinch still zooms; the e2e spec runs on the dashboard and reads scrolling from the typed tokens on screen | `termTouch.test.ts`, `e2e/terminalTouch.spec.ts` (plus a read-only tile test) |
| 60,000-character messages | [mysteryreloaded/software-development-factory](https://github.com/mysteryreloaded/software-development-factory) | cherry-pick -n 4286dec | #64 | the console's CEO input is in `consoleSections.tsx`; no `useTouch`; over-limit text is refused with the draft kept, never clipped by `maxLength`; zod on both message routes; text typed at an agent's CLI prompt has no limit (it's already there) | `shared/message.test.ts`, `server/office/managerMessages.test.ts`, `e2e/longMessage.spec.ts` |
| Merge holds | [TubadoG/cubefarm](https://github.com/TubadoG/cubefarm) | cherry-picks 32b3ed8, 2698c4c | #66 | the hold-paths box lives in `ui/consoleSections.tsx` (the dashboard's console split); the review panel's auto-merge note says a PR is held (`dashboard/review.ts`); zod checks `holdPaths` at `PATCH /api/repos/:repo`; `debugLog('holds')` when a PR is held or released; with hold paths set, a PR whose changed files can't be read warns and doesn't merge itself (nor one listing 3,000 or more paths, GitHub's cap), and the files are weighed again right before the branch is updated, the PR merges or another merge method is tried, so a list saved meanwhile still holds it (without hold paths only the label holds a PR, and its files aren't read); a passed PR whose head moved counts as held until QA re-tests it; a held PR is not updated while it waits (the manager's Merge merges the commit QA passed as it is; if GitHub refuses it because the branch is behind, the office updates the branch and QA re-tests it, and if the head moved, QA re-tests it without an update), and its card shows the hold with the merge note; one sentence on holds in the CEO prompt; patterns match in time linear in pattern and path length (no regex backtracking), once per head, labels and hold paths, and a path with a line break matches like any other; changed files are read as JSON strings, so a name with a newline stays whole; the hold-paths box (one per floor connection, so a floor connected again under the same name starts afresh, kept across console tab switches, dropped when the floor is disconnected, read-only with the recorded list during a time-lapse, which never reaches the live box, and read-only until the tab has the live office's own snapshot again, after a time-lapse or a dropped connection: the store's `synced`) keeps what's typed after a save, saves one list at a time (a newer one waits for the office's answer, so an older list can't land after it), ignores a list older than one it has (the office stamps each save, each newly connected floor and every start, `holdPathsAt`, and answers a save only once it's on disk; the live office's snapshot is taken whatever its stamp, so a save lost in a crash still reaches the box even after the clock stepped back), keeps a list the office hasn't taken (on its way, waiting or refused) over saved lists until the office reports it, and marks a refused one "Not saved" and saves it again on the next blur (an unreachable office is toasted, and a list left while the tab doesn't have the live office isn't sent, not even queued behind a save on its way: it's "Not saved" until a blur once the office is back); a save names the floor's connection (`connection`, a random id per connection, not the clock), and the office refuses one meant for an earlier floor under the same name (409); the source commits' AI co-author trailers dropped | the fork's `shared/holds.test.ts` (plus a differential test against the old regex) and `qaCard.test.ts` cases, `server/office/mergeHolds.test.ts`, `server/repos/github.test.ts`, `client/src/ui/holdPathsDraft.test.ts`, a `dashboard/review.test.ts` case |
| Re-QA when a passed PR's head moves | [mysteryreloaded/software-development-factory](https://github.com/mysteryreloaded/software-development-factory) | hand port of movedSincePass from d67a009 | #66 | `retestPatch` (it keeps `passedSha`, the last commit QA passed) is the one requeue for every path; the merge commit of a branch auto-merge updated goes back to QA instead of being trusted; the manager's Merge on a passed PR matches the commit QA passed and answers 409 (and re-tests) when the head moved, checking the head rather than GitHub's wording; a head is requeued once, only from `passed`; `debugLog('merge')` names the path (`advance`, `update-branch`, `sync`, `manual-merge`); a passed PR's conflict re-test also has QA review the fix's own non-merge commits since the last pass (`git log --no-merges -p <pass>..HEAD ^origin/<default>`, leaving out what the base brought in), where upstream's prompt points only at the merge commits; a re-test's review starts from `passedSha`, not the last head QA was given, since a head QA never passed (it gave up on it) is unreviewed; the manager's Merge on a PR back in QA or with a developer merges only the commit QA passed (409 without another round when the head moved), while a stuck PR's Merge anyway merges its current head | `movedSincePass` and `retestPatch` cases in `server/pipeline/mergeGate.test.ts`, `server/office/mergeRetest.test.ts`, `server/office/mergeRaces.test.ts`, a conflict case in `server/pipeline/qaPrompt.test.ts` |
| Request changes after QA | [rosariomoscato/droidsembly](https://github.com/rosariomoscato/droidsembly) | server part of 4ac28f4 (git apply --3way), client hand-ported | #66, #68 | its own route, `POST /api/repos/:repo/pulls/:n/request-changes`, with a zod-checked note (trimmed, 1-4,000 characters) instead of reopening a passed PR through Send back, so Send back and the CEO's triage still refuse a passed PR; a dev fix round first (the fork's flow), then the fix's usual QA requeue, rather than `retestPatch` on the request; a CEO re-run of checks doesn't turn a pending request back into `passed`; the dialog is the exported `requestChangesOn` in `ui/KanbanView.tsx`, called by the shared card actions (`useCardActions`: 3D and dashboard Kanban, review panel) and by pocket's Approvals ready cards (#68), plain English with no i18n; a drag onto an agent refused for such a PR says "you requested changes", not "failed QA"; `managerRequested` kept in the journal's `compactQa`; `debugLog('refine')` per request, `console.warn` and 409 for a PR that hasn't passed; no `docs/FORK_CHANGELOG.md` or `shared/i18n.ts`; a developer's NO CHANGE NEEDED on the request goes needs-human straight to the manager, never to QA or CEO triage, whatever the PR's head did meanwhile (GitHub can't say whether the fix pushed, or it moved), and the card says when the PR has commits since the request that QA hasn't seen, or that GitHub couldn't say; the CEO's retry-QA and re-run-checks are refused while the head is still the requested commit, and answer 502 (try again) when GitHub can't say which commit it is; a request is refused with 502 when GitHub can't say the PR's head, so a cached one is never recorded; auto-merge (hold check, check re-run, each merge method) and the CEO's check re-run look at the PR's status again after every wait on GitHub, so a request that lands meanwhile keeps its note; while GitHub merges the PR (auto-merge or the manager's Merge, one at a time), and while the office updates its branch for either, a request, a Send back, a Retry QA and the CEO's check re-run on it (whatever its status, as during a Merge anyway) are refused with 409, so a request never records a head the update replaces; the note is a textarea with no maxLength (Ctrl+Enter sends), refused in the dialog when blank or over 4,000 characters with the field marked and focused, with its draft kept per floor and PR until the office accepts it (a draft edited meanwhile is kept) | the fork's `fixOutcome`, `prOwnership`, `qaPrompt`, `sendBack` and `qaCard` cases, `requestChangesBody` cases in `server/pipeline/sendBack.test.ts`, a `compactQa` case in `shared/journal.test.ts`, `requestChanges` in `dashboard/review.test.ts`, `server/pipeline/triage.test.ts`, `server/office/mergeRetest.test.ts` and `server/office/mergeRaces.test.ts` cases, `client/src/ui/Confirm.test.ts`, `client/src/ui/changeDrafts.test.ts`, `shared/message.test.ts` cases, a `dashboard/dnd.test.ts` case |
| Upstream drift check | [iAreEddie/cubefarm](https://github.com/iAreEddie/cubefarm) | idea from 584df85, written fresh | #70 | on demand only: Check now in the console's Office row, behind an off-by-default toggle (`upstreamCheck`), with no timer and no check at startup, and a 409 while it's off (the source fetches upstream and origin into a bare mirror once a day and starts on); GitHub's compare API through `gh` instead of a git fetch, comparing origin's default branch on GitHub with its parent's by ancestry (unpushed commits don't count, cherry-picked upstream commits still do); the result rides the office update view and lasts until a restart; no notification, retry or commit list (GitHub's page lists them); zod checks `upstreamCheck` at `PATCH /api/settings`; `debugLog('upstream')`, and `console.warn` when a check fails; files named `upstreamDrift.*`, so upstream taking the source's `upstream.ts` wouldn't collide | `server/lifecycle/upstreamDrift.test.ts` |
| Request boundary | [localloop-pro/cubefarm](https://github.com/localloop-pro/cubefarm), [mgscox/cubefarm](https://github.com/mgscox/cubefarm) | ideas and test cases from 9b14196, e8a0107, 12b43f2, 7efb8b3, written fresh | #74 | IP-literal and name allowlist with `.ts.net`, "Office address for links" and `SWARM_ALLOWED_ORIGINS` origins; originless requests allowed (agents' hooks, MCP, scripts); no client-port case (the dev proxy keeps the Host instead); Origin `null` only with same-origin Fetch Metadata; the PWA worker's page loads use the navigation preload. Supersedes `storage-identity.research.plan_items[3]` of `.ai-factory/research/upstream-fork-audit/m2-research.json`: no X-Cubefarm-Request header, frame-ancestors moved to #73 | `server/core/requestBoundary.test.ts` |
| Office rules | [localloop-pro/cubefarm](https://github.com/localloop-pro/cubefarm) | idea from 1e27b69, written fresh | #93, #96, #108, #116, #148 | four kinds instead of one, a shell reader instead of patterns, a pure policy with one adapter per CLI (Claude Code, Codex and OpenCode), no calls to the office's own address (#119); the fork's auto-merge-off default is not taken | `server/rules/officeRules.test.ts`, `server/rules/officeAddress.test.ts`, `server/rules/shellCommands.test.ts`, `server/rules/cliRules.test.ts`, `server/agents/codexHook.test.ts`, `server/agents/opencodePlugin.test.ts`, `server/agents/cliSession.test.ts`, `server/agents/sdkSession.test.ts`, `server/office/sessionRules.test.ts` |
| Git guard | [localloop-pro/cubefarm](https://github.com/localloop-pro/cubefarm) | idea from 1e27b69, written fresh | #100 | git's config hooks through the session's environment instead of files in the worktree, for every CLI; GitHub's login is withheld from every session that isn't a builder's | `server/rules/gitGuard.test.ts`, `server/core/versions.test.ts` |
| OpenCode 2 | [rosariomoscato/droidsembly](https://github.com/rosariomoscato/droidsembly) | hand port of 8adf85b, fa4e3fa, b10b23b, f99c760, 14fdea2 | #111 | the agent and model are set in the prompt hook, before the office hears of the prompt; a resumed session's prompt is sent by the plugin; a turn that waits for a subagent isn't over; ids OpenCode 1 made are resumed (its migration keeps them) and end visibly when they are gone; no cloud agents | `server/agents/opencodePlugin.test.ts`, `server/agents/cliSession.test.ts`, `server/agents/clis.test.ts` |
| CEO on OpenCode 2 | [rosariomoscato/droidsembly](https://github.com/rosariomoscato/droidsembly) | hand port of 8adf85b's `mcp.servers.office` | #113 | the server is called `cubefarm`; everything is denied but the office's tools, each by its name, and it reads files with the office's `list_directory` and `read_file`, which show only the clones and its own folder; a CEO whose OpenCode has no model doesn't wait for ever | `server/agents/clis.test.ts`, `server/rules/cliRules.test.ts`, `server/office/ceoCli.test.ts` |
| CEO on Codex | [francovp/cubefarm](https://github.com/francovp/cubefarm) | hand port of 625e1df and 7685466 (upstream #299) | #105 | the OpenCode half is dropped (D-001); `save_notes` for every coding agent; the Claude CEO loads the office's MCP server only; the CEO's flags are in `server/rules/cliRules.ts` | `server/office/ceoCli.test.ts`, `server/agents/ceoFiles.test.ts`, `server/agents/ceo.test.ts`, `server/agents/clis.test.ts`, `server/rules/cliRules.test.ts`, `server/agents/cliRunner.test.ts`, `shared/models.test.ts` |

## Syncing with upstream

The `upstream` remote is local git config, so add it once per clone:

```bash
git remote add upstream https://github.com/leonvanzyl/cubefarm.git
```

To see whether there is any, turn on Check upstream drift in the console's Office row and press Check now: it reads
GitHub's compare API, and fetches or merges nothing.

To take upstream's new work:

1. `git fetch upstream`
2. Branch from `main`: `git switch -c chore/sync-upstream-<yyyy-mm-dd> main`
3. `git merge -X find-renames=20 upstream/main` (see below), then resolve conflicts. Expect them in `server/office/swarm.ts`, `server/index.ts`,
   `server/agents/cliRunner.ts`, `server/agents/clis.ts`, `server/agents/agentRunner.ts`, `server/agents/ceo.ts`,
   `client/src/ui/ManagerConsole.tsx` and `client/src/ui/KanbanView.tsx` (for functions the fork has split, see the
   table below); an upstream route with a JSON body gets a `restInput.ts` schema in the sync PR. `package.json` pins the
   Agent SDK exactly (#16): keep the fork's pin when upstream moves its range, and regenerate `package-lock.json` with
   Node 24's npm.
4. `npm run typecheck`, `npm test` and `npm run build` must pass.
5. Open a PR to `main` that lists the upstream commits taken and every conflict resolved by hand.

The fork's server files are in modules (D-006); upstream's stay directly in `server/`. Merge and cherry-pick
with `-X find-renames=20`, so that git also finds a moved file which the fork has changed a lot: `clis.ts`,
`cliRunner.ts`, `boxMachines.ts` and `qaPrompt.ts` need it. Without it, git says `modify/delete` and leaves upstream's
version in `server/`. Where import lines conflict, keep the fork's names (`#core/exec.ts`). A
file that is new upstream goes into the module it belongs to: the plan
(`.ai-factory/plans/feature-visual-server-modules.md`) says what each holds, `server/modules.test.ts` what it may import.
That test refuses a file left directly in `server/`.

Fork-only behavior goes into new files with narrow hooks into the files above, so upstream merges stay small.

### Upstream functions the fork has split

Decided in #109: the long functions CodeScene flagged are split here, not offered upstream first and not left alone. A
change for one CLI had to be read against all the others in `startCliSession`, and reviews kept finding bugs there.

The cost: when upstream changes one of these, the merge conflicts over the whole function. Take the fork's side, then
carry upstream's change over by hand to where that code is now:

| Upstream's function, in upstream's file | Here |
| --- | --- |
| `startCliSession` (`server/cliRunner.ts`), its choice between a waiting CLI and a new one (`adopt`) | `picksUp`, then `CliSession.resume` (`server/agents/cliSession.ts`) or `CliStart` (`server/agents/cliStart.ts`) |
| its state, `finish`, `send`, `exited` | `CliSession` (`server/agents/cliSession.ts`) |
| its screenshots: `collectShots`, `collectBoxShots`, `boxScreenshotFile`, and those of `PostToolUse` | `SessionShots` (`server/agents/cliShots.ts`) |
| its `hook`, a `case` for each event | `CliSession`: the `events` table, and a method for each event |
| its `watchBoot` | `BootWatch` (`server/agents/cliStart.ts`) |
| the rest: command, session files, environment, `begin`, `beginInBox` | `CliStart` (`server/agents/cliStart.ts`) |
| `wire`, `idleHook`, `reconnectClis` (`server/cliRunner.ts`) | the same, with `liveHook`, `idleToolCall`, `idlePrompt`, `takeBack` and `dropHeld` |
| `launchArgs` (`server/clis.ts`) | `claudeLaunch`, `codexLaunch` and `openCodeLaunch` |
| `describeTool` (`server/agentRunner.ts`) | the `TOOL_LINES` table |
| `createOfficeTools` (`server/ceo.ts`) | `floorTools`, `issueTools`, `triageTools` and `fileTools`, whose lines are unchanged |
| `SettingsTab` (`client/src/ui/ManagerConsole.tsx`) | `SettingsCards` (`client/src/ui/consoleSections.tsx`), with a component for each group of settings |

To see what upstream changed in one of them, before the merge is committed:
`git log -p -L :startCliSession:server/cliRunner.ts HEAD..upstream/main`.
