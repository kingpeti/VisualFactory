# Implementation Plan: M2b Linked repositories, limits and human merge

Branch: feature/visual-linked-repositories
Created: 2026-12-27

## Original Request
M2b Linked repositories, limits and human merge of VisualFactory (GitHub milestone "M2b Linked repositories, limits and human merge": issues #25, #118, #119, #120, #121, #122, #123, #124, #125, #104, #126, #75, #127, in that order, one PR per issue). Source of truth: the issue bodies and comments, .ai-factory/ARCHITECTURE.md decisions, and the analysis of 2026-12-27, checked against current main.

## Settings
- Testing: yes
- Logging: verbose
- Docs: yes (each PR updates the docs it changes; docs checkpoint at every PR)
- Delivery: 16 PRs into kingpeti/VisualFactory `main`, one of this plan at a time. A PR's branch is cut from `main` only
  after the one before it merged (review threads answered and resolved, CodeRabbit's approval, the three CI tests,
  squash merge by the owner or on their word). Phase N below is PR N; three issues take two PRs (6a/6b, 8a/8b, 13a/13b).
  PR 1 also carries this plan; every PR ticks its own boxes. PR titles stay within 66 characters. No commit, PR, issue
  or comment carries AI attribution.

## Context

- Why M2b: the owner's plan of 2026-12-27 (one floor for a whole project with several repositories, architecture checks,
  every merge by a person, Hungarian speech, work that survives usage limits). It was worked into the milestones; what
  needs no workflow engine is here, before M3. Later parts: #128 to #134.
- How this plan was made: six planners read the code at c03cae8, two critics attacked the draft (24 findings), the
  findings were checked against the code and applied, and an independent check found 17 more small corrections, also
  applied. Nothing was run: names and behaviour come from reading, sizes are estimates.
- #109's split of long functions is on main (#117, #135, #136), so no PR waits for it. It cut `consoleSections.tsx`,
  `ceo.ts`, `ceoFiles.ts`, `agentRunner.ts` and `clis.ts` by subject, and the CLI runtime into files: `CliSession` and
  `startCliSession` are in `server/cliSession.ts`, `CliStart` and `BootWatch` in `server/cliStart.ts`, the hook routes,
  the helper programs and the kept CLIs in `server/cliRunner.ts`.
- Server files are moving into modules before PR 4 (D-006, `feature-visual-server-modules.md`). Paths below were written
  before that: `server/swarm.ts` means the file of that name in its module, which the table in that plan gives for every
  file, and a file they call new goes into the module it belongs to.
- Baseline: main 79a9a43, Node 24 as in CI, green on ubuntu, windows and macos.
- Safety (CLAUDE.md): never touch the live office (`C:\Projects\office-swarm`, ports 4317/5317, `~/.cubefarm`), demo
  mode only: `npm run build`, then `SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4391 node --import tsx server/index.ts
  --demo`.
- Checks per PR: `npm run typecheck`, the affected Vitest files per task, full `npm test` and `npm run build`. UI
  changes get screenshots from the demo in the PR (branch `evidence/pr-<n>`).
- Real CLIs: PR 3 (both rule scripts) and PR 10 (Codex) run against a stand-in model, without a login or usage. PR 8a
  (one QA task text through `claude -p`) and PR 11 (resuming a long Claude Code conversation) use the owner's Claude
  account: ask before running them. PRs 12 and 13a use only the demo's voice key; a real ElevenLabs key stays the
  owner's.

## The order

| PR | Issue | What the owner gets | Size (lines, estimate) |
|---|---|---|---|
| 1 | #25 | Nothing visible: today's behaviour is pinned | 560, tests only |
| 2 | #118 | A damaged state file never empties the office | 420 (built: 1750, 1190 of it tests) |
| 3 | #119 | Agents can't merge or approve through the office's own address | 450 (built: about 1120, 450 of it tests and samples) |
| 4 | #120 | "I approve every merge", per floor or for all | 550 |
| 5 | #121 | An issue waits for one in another repository | 480 |
| 6a | #122 | Floors form a project | 460 |
| 6b | #122 | The CEO proposes a split over repositories, a button files it | 580 |
| 7 | #123 | One board for the project | 520 |
| 8a | #124 | QA checks a pull request against the project's rules | 480 |
| 8b | #124 | "Change the rule" as the other way out | 430 |
| 9 | #125 | Claude's limit no longer stops Codex, and survives a restart | 560 |
| 10 | #104 | A failed Codex turn is noticed at once | 300 |
| 11 | #126 | A task stopped by a limit goes on by itself | 540 |
| 12 | #75 | No voice costs from another site's link | 250 |
| 13a | #127 | Talk to the CEO in Hungarian | 450 |
| 13b | #127 | The notes that need you come in Hungarian, spoken | 350 |

The first request built in two repositories in the right order works after PR 5 (asked for as two issues) and in one go
after PR 6b.

## Logging conventions for this plan

- Server: `debugLog(scope, message, data?)` (`server/log.ts`) for verbose flow, `console.warn` for refusals and failures
  the manager can recover from, `console.error` for unexpected ones. New scopes are named in the tasks.
- Client: `console.debug('[scope] ...')` for verbose flow, `console.warn` for failures.
- Never log tokens, keys, prompts, issue or chat text, or the contents of `state.json`; log ids, counts, decisions and
  hosts.

## Rules that every PR of this plan keeps

- An office without projects, and a floor without the new settings, behaves as before: same prompts, same saved state,
  no extra sessions. PR 1's tests hold this. A test marked "(until #n)" is changed only by the PR for #n.
- A new saved field is absent from `state.json` while it isn't used. On the wire it is always sent (`null`, `false`,
  `{}`): floors and agents go to open tabs as patches, and a patch can't take a key away.
- A model's answer can hold a pull request, never let one through. Nothing is approved by speech.
- Every route with a body is parsed with zod through `server/restInput.ts` (D-004). Every new `Backend` method and CEO
  tool gets a demo fake.
- An author never tests their own pull request earlier than today.

## Decisions

The owner's (2026-12-27): a project stands above unchanged repository records; super-board gives ideas, not the engine;
the project manager is a job that runs when needed; work paused by a limit goes on by itself. Made with this plan, each
explained in its phase:

1. A project is a small record of its own in the state (`name`, `home`, `repos`), absent when there is none. The name is
the
   key until #26 gives it an id. A repository belongs to at most one project (6a).
2. A split over several repositories is filed by code after the File button, exactly as shown. A typed or spoken yes
   files nothing (6b).
3. The office works out on the server what every issue waits for. A state it doesn't know means the issue waits, and the
   card says why (5).
4. "I approve every merge" holds each pull request before any file list is read, so auto-merge's repairs go on. While
the
   office-wide switch is on, no floor is exempt (4).
5. A refused call to the office is recognised by what the command does and where it goes, on every spelling of the
   office's addresses. It prevents mistakes; proof that a person approved comes with #128 (3).
6. A damaged state file is copied aside and the last good copy is loaded; a file that can't be read stops the start (2).
7. The project's rules are read from GitHub's default branch for every QA round, never from the pull request. The first
   conflict goes back to the developer, the second to the manager (8a).
8. Only an issue filed by "Change the rule" exempts a pull request from that rule (8b).
9. A pause belongs to a provider and is saved. The manager can end one early with "Try again now" (9).
10. A waiting task is an agent that is 'stopped' with the provider they wait for. Only tasks on this computer whose
reset is
    known and at most 12 hours away wait; a build with an open pull request ends as today (11).
11. Claude Code's question about resuming a long conversation is answered by the office only for tasks that waited (11).
12. Translated texts are a typed dictionary in `shared/`, where a missing one doesn't compile (13b).

**Open for the owner**, built as recommended until they say otherwise:

- In a project, a pull request that changes an `ARCHITECTURE.md` always waits for the owner's Merge, also on a floor
  that merges by itself (8a).
- With Hungarian on and a voice set, the few notes that need the owner are spoken even while "Also speak office alerts"
  is off; with ElevenLabs about a cent a note (13b).

## Corrections to the issues

Noted by the PR that needs them: #118 (a file that can't be read isn't set aside, the start stops), #119 (previews
through the office's own address stay refused in a browser; the board can also be written through `gh api graphql`),
#120 (conflicts before QA are sent back even with auto-merge off), #121 (any number missing from the synced list counts
as closed today, not only beyond the first 100), #122 (the office files the split, not the CEO).

## Commit Plan

One commit per task, squashed at the merge. PR 1 starts with `docs(aif): plan M2b linked repositories, limits and
merge`.

## Tasks

### Phase 1: Pin today's scheduling, merging, restarts, state and prompts (M2b, PR 1)
PR: `test(server): pin today's office before projects and pauses`. Closes #25. Branch
`feature/visual-linked-repositories`, with this plan.
Depends on nothing. Tests and one docs section, no runtime change, no paid model call.
The merge gate, holds, races and re-tests are well covered (mergeGate, mergeHolds, mergeRaces, mergeRetest), restart
decisions are tested as pure functions (reconcile, restartRecovery, qaOrphans, fixOutcome), and the developer's and
QA's system prompts are pinned word for word (`BEFORE` in prompts.test.ts). Nothing pins what M2b changes. The order
in which `Swarm.schedule()` hands out work has no test: most tests stub it, scale.test.ts checks byte budgets, and
cliProblem.test.ts only that an unusable CLI gets no work. stateFile.test.ts checks one key of the saved file, no test
reads `companyStatus()`, and none has a held PR repaired or a red PR with auto-merge off.
Chosen: tests at Swarm level on the demo backend, with expected values written out as in prompts.test.ts. Rejected:
Vitest snapshots (the repo has none, and `-u` accepts any change unread) and a Playwright spec (CI doesn't run e2e).
These tests pass today. Before each commit, break the line a test guards once by hand and see it fail.

- [x] Task 1.1: The saved state of an office without the new features. (depends on nothing)
  Files: `server/savedOffice.samples.ts`, `server/savedState.test.ts` (new).
  `savedOffice(): Record<string, unknown>` returns a fresh object: state.json as main writes it today, all 14
  top-level keys (settings, repos, agents, qa, requests, ceo, messages, phoneReadAt, prLimits, ops, held, progress,
  pong, officeId). Two floors (demo-co/pixel-todo linked to demo-co/weather-api), the CEO, one idle agent a floor with
  a career in `progress`, QA record #7 `passed` with `heldFor: 'label swarm:hold'`, one held issue, one phone message.
  Make it once from a real save, then fix ids and times by hand. Tasks 1.4 and PR 2 use it too.
  Helper `startFrom(state)`: write `STATE_FILE`, `new Swarm(backend)` on a demo backend whose `listIssues` and
  `listPulls` keep #7 open, `schedule` and `maybeHeartbeat` stubbed, fake timers as in cliProblem.test.ts's `open`.
  Tests: after `init()` and `writeState()` the file `toEqual`s the sample, except `holdPathsAt` (restamped at every
  start) and `mergeNote` (cleared); one new saved key fails it. check: run it at that commit and name any other value
  that a start changes; keys may not differ. A floor connected and an agent hired now save the sample's keys. Unknown
  fields on settings, a floor, an agent and a QA record survive a load; an unknown top-level key is dropped (init copies
  a fixed list), so a top-level key of a later version is lost when an older version starts on the file. A file with
  only settings, repos, agents and qa (the first version's keys) loads with autoMerge true and holdPaths [].
  Logging: none.

- [x] Task 1.2: Who gets work, and in what order. (depends on nothing)
  Files: `server/schedule.test.ts` (new).
  Harness: demo backend, `deskExists` true, `startSession` a stub, `Swarm.prepare` a promise that never settles, so
  the real `schedule()`, `assign`, `runQa` and `runFix` mark agents busy and nothing goes further. The test sets
  `repoRt` issues and pulls, `state.qa` and the agents itself, and calls `schedule()`.
  Tests: with three free agents, a queued PR, a failed PR and three issues, the test starts first, then the fix, then
  one issue. The only free agent wrote the queued PR and a colleague is busy: the author gets the test after
  `SELF_QA_WAIT_MS` (15 minutes), not before; with every colleague stopped, at once. #125 keeps this test as it is: a
  pause never lets an author test earlier. Two floors with `sessionLimit` 1: consecutive calls begin on different
  floors (`scheduleOffset`). Ready issues go by longest chain, then most waiting, then lowest number. Not started: an
  issue that waits for an open `#N`, `swarm:skip`, a held issue, a taken one, any issue on a floor without auto-assign
  (its QA still runs). At the session limit nothing starts, the CEO included. "(until #121)": a dependency on a number
  that isn't in the synced list counts as closed, and `owner/repo#N` is ignored. "(until #125)": after
  `pauseForLimit(reset)` nothing starts on any floor, Codex and OpenCode agents and the CEO's queue included; one phone
  message; the next `schedule()` after the reset starts work; the pause isn't in the saved file. The PR that changes an
  "(until #n)" test edits it there.
  Logging: none.

- [x] Task 1.3: Repairs on held pull requests, and none with auto-merge off. (depends on nothing)
  Files: `server/mergeHolds.test.ts` (edit: `floor()` also returns `setPull(patch: Partial<PullInfo>)`).
  Tests: a PR held by `swarm:hold` with a red Actions check gets `rerunFailedJobs` once for its head and, past
  `RERUN_GRACE_MS` and still red, goes back with fixReason `checks` and mergeFixes 1; a conflicting one goes back with
  `conflict`. Passed again it is held again, with a second message. With auto-merge off, a passed red or conflicting PR
  gets no re-run, no send-back and no merge, and stays `passed`: the gap #120 is about.
  Logging: none.

- [x] Task 1.4: The office stops in the middle of work. (depends on 1.1)
  Files: `server/restartOffice.test.ts` (new).
  Uses `savedOffice()` with one agent or record changed per row, and `demo: false` on the backend where a session has
  to resume (the demo resumes nobody, see ceoCli.test.ts). The rows are the crash points, one `it.each`:
  building with a session id: resumed with `resumeNote`, same session, same desk; without one: back in line, no
  strike; testing: `queued`, same round, same sessionFailures, tester free; fixing: resumed, or `failed` with its
  fixInstructions when it can't be; the PR merged on GitHub before the office saved: the record goes, `mergePull` isn't
  called and the issue isn't handed out again; a PR opened but not noted yet: one `queued` record; passed and held: no
  second "held for you" message, and passedSha, mergeFixes, retests, rerunSha and heldFor are as saved.
  These fail if a new field or status (#126 adds "paused until") falls through `reconcileRestart` or `recover`.
  Logging: none.

- [x] Task 1.5: What the office tells its sessions and the CEO. (depends on nothing)
  Files: `server/officeWords.test.ts` (new), `server/ceo.test.ts` (edit).
  ceo.test.ts: `ceoSystemPrompt` and `ceoJobPrompt` for chat, triage, onboard, plan and review, word for word (today
  only fragments). They stay in ceo.ts; #109 splits only `createOfficeTools`.
  officeWords.test.ts, a demo floor linked to a second one, `startSession` a spy: the full `prompt` and `systemAppend`
  of a build and of a first QA round, through `runTask` and `runQa`; and the key lists of
  `JSON.parse(companyStatus())` for the company, a floor, an agent, a backlog issue and a pull request, plus the values
  of `waitsFor` and `merge`. #119, #120, #122 and #124 may add to these only with their setting on, #125 only while a
  provider is paused.
  Logging: none.

- [x] Task 1.6: One issue from backlog to merge, and the written baseline. (depends on 1.1 to 1.5)
  Files: `server/officeLoop.test.ts` (new), `docs/fork.md` (edit).
  `createDemoBackend({ floors: 1, agents: 4 })` (no usage warning at that size), fake clock as in scale.test.ts, and
  `Math.random` as a seeded sequence within 0.4 to 0.9, so that QA passes, checks are green and no merge leaves a
  conflict. Run until three PRs merged, at most 30 minutes of fake time. Assert facts, not the exact order (disk
  writes and fake timers interleave): each merged PR went queued, testing, passed; its tester isn't its author;
  `mergePull` got the head QA passed; its issue closed; `startSession` was called once with task `issue` and once with
  `qa` for it. More sessions than that for an office without new settings is a regression.
  Logging: none.

Docs: `docs/fork.md`, new section "Baseline" after Tracking: the main commit this PR starts from (b98d1d2 or later), a
table of five rows (scheduling,
QA and fixes, merging, restart, saved state) with the functions in swarm.ts and the test files that pin each, and the
rule: a PR that changes pinned behaviour edits that test in the same PR and says so; "(until #n)" names who does.
Gate: `npx vitest run` on the new files three times in a row on Windows; no server started; `git diff --stat` shows
only tests, samples and docs.
Risks: word-for-word prompts make upstream syncs edit tests; that is wanted, and a sync PR lists them.
Risks: Swarm-level tests start timers: stop each office with `shutdown()` and `vi.clearAllTimers()`.
Risks: about 550 changed lines, most of them the state sample and prompt texts; if it grows, 1.6's loop test goes last.

### Phase 2: Keep a copy of state.json, never save over a damaged one (M2b, PR 2)
PR: `fix(server): never save over a state file that failed to load`. Closes #118. Branch `feature/visual-state-safety`.
Depends on PR 1.
`Swarm.init()` reads, parses and cleans up the state in one `try` whose `catch` says `// first run`. A cut-off file, an
empty one or a `null` in `agents` leaves the empty default state (or, if a later line throws, a half cleaned one), and
the `save()` at the end of `init()` writes it over the file 1.5 s later. `sweepMachines()` removes every agent's
machine on this computer too, since no agent is left to own it. Chosen: a small module that decides between new
office, state, copy and refusal, with the clean-up left where it is. Moving that out of swarm.ts was rejected: about 95
lines and a dozen private types would move, and every upstream sync would conflict there. Renaming the damaged
file aside was rejected too: if the office stops before its first save there is no state.json, and the next start is
a "first run". A new version that can't load the state isn't rolled back by the launcher (`rollBack` in office.mjs
covers install and build only): the office stops with the message, and the state stays as the old version left it.

- [x] Task 2.1: The state file's rules in a module of their own. (depends on PR 1)
  Files: `server/stateFile.ts` (new), `server/journal.ts` (edit), `server/stateFile.test.ts` (edit).
  journal.ts: `writeAtomic(file: string, data: string, flush = false)`: passes `{ flush }` to `fs.writeFile`, so the
  bytes are on disk before the rename (a power cut is how a renamed file ends up empty). Other callers don't change.
  stateFile.ts:
  `export class StateFileError extends Error {}`: the office must not start; its message is for the manager.
  `export const stateCopyFile = (file: string) => file + '.last-good'` (demo-state.json gets its own the same way).
  `export type StateLoad = { from: 'new' } | { from: 'state'; text: string } |`
  `{ from: 'copy'; copyAt: number; damaged: { problem: string; aside: string } | null }` (null: the file was gone).
  `export async function loadStateFile(file: string, take: (loaded: Record<string, unknown>) => void):`
  `Promise<StateLoad>`. `take` is the caller's clean-up; it may throw and may be called twice.
  1. Read the file. `ENOENT` without a copy: `from: 'new'`. With a whole copy the file is gone by mistake (or the
     manager didn't know of the copy): `from: 'copy'`, as for a damaged one. An empty office would replace the copy at
     its next start and remove everybody's machines. File gone, copy damaged: the copy is set aside and a new office
     starts, since the refusal in 6 (both damaged) tells the manager to move the state file away for that.
  2. `EBUSY`, `EPERM`, `EACCES`: try five times, 200 ms apart (virus scanners and backups on Windows). Still failing,
     or any other read error: `StateFileError`. The file may be whole, so it isn't set aside and the copy isn't used.
  3. Parse: a plain object whose `repos` and `agents` are arrays (every version since the first saved both). An empty
     file, `null`, `[]`, `{}`, cut-off JSON and NUL bytes are damaged. Then `take(loaded)`; a throw is damaged too.
  4. Good: `keepStateCopy(file, text)` writes the text just read to the copy with `writeAtomic(..., true)`. `init` calls
     it as its last step: a later part of the start can still trip over the file, and then the last copy is the one that
     works. After a recovery it keeps the recovered state, without the old work. A failed copy (full disk) is a
     `console.warn` and the office goes on.
  5. Damaged: read, parse and `take` the copy. Only if that works: write the damaged file's bytes to
     `<file>.damaged-<yyyymmdd-hhmmss>` (`wx`, flushed); a name that is taken gets `-2`, `-3` and so on. The state
     file itself stays damaged: the office's first save replaces it (Task 2.2), when old work is dropped. With the
     copy's text put there now, an office that stopped before that save would start on it as on any other file, and take
     the old work up.
  6. No copy, a damaged copy, or a file that can't be set aside: `StateFileError`, and nothing on disk has changed. It
     names the file, the problem and the way on: repair it, or move it away to start a new office. While the copy is or
     may be whole (it is locked, or the disk is full) it says to start again instead.
  Tests (temp folder each): missing gives `new` and writes no file; '', '{"repos":[', NULs, 'null', '[]' and '{}'
  without a copy reject, name the file and leave its bytes and the folder's listing as they were; the same with a copy
  call `take` with the copy and leave the damaged bytes in the aside file and in the state file; twice within one second
  leaves two aside files; a `take` that throws on the first text only; a damaged copy too; `EBUSY` twice then the text
  (spy on `fs.readFile`) loads; `EBUSY` for ever rejects and leaves both files; a good load writes a copy equal to the
  text; a copy that can't be written still loads. Today every damaged case ends in an empty office.
  Logging: `debugLog('state', 'loaded', { from, bytes })`. Never the text, and never JSON.parse's own message: it
  quotes the file, which holds chats and preview env values. A `SyntaxError` is reported as "it is not whole JSON
  (<n> bytes)", an empty file as "it is empty", a throwing clean-up by its name and message.

- [x] Task 2.2: The office starts from it, or not at all. (depends on 2.1)
  Files: `server/swarm.ts` (`init`, `reconcileRestart`, `writeStateFile`, `sweepMachines`), `server/reconcile.ts`,
  `server/restartRecovery.ts`, `server/index.ts`, `scripts/smoke-package.mjs` (edit); tests:
  `server/stateRecovery.test.ts` (new), `server/reconcile.test.ts`, `server/restartRecovery.test.ts` (edit).
  init: the `try {` line becomes `const cleanUp = (loaded: Partial<Persisted>) => {` and `} catch { // first run }`
  becomes `};`. The clean-up between them keeps its text and indentation, so upstream merges stay clean. Then
  `const fresh = structuredClone(this.state)` and `loadStateFile(STATE_FILE, take)`, where `take` first puts back
  `structuredClone(fresh)` and `messageSeq = 1`, so a half-done first try leaves nothing behind, and calls `cleanUp`.
  `from: 'copy'`: `console.warn` and `postMessage('office', ...)`: "The office's saved state was damaged (<problem>), so
  it started from the copy made at its last start (<date>). People, floors, settings and results from after that are
  missing. Nothing merges by itself on these floors until you turn auto-merge on again: check held paths and auto-assign
  first. A floor you have to connect again starts with auto-merge on and no held paths. Open work starts over from the
  queue, and QA tests the open pull requests again. The CEO's chats, plans,
  reviews and team proposals from the copy are dropped: ask again for what you still need. The damaged file is kept as
  <aside>."
  The copy names who was at work and what the CEO was doing at the last start, so taking that up would do old work
  again. `this.stateLost` and `this.recovering` (new private fields, not saved) turn true right after `loadStateFile`
  returns, before the phone message: that message starts a save 1.5 s later, and `init` waits for the voice, the cloud,
  the terminal keeper and the Boxes before it gets to `reconcileRestart`. In this run:
  - Nothing is saved and no work is handed out until the old work is dropped: `writeState` and `schedule` return at once
    while `this.recovering` is true. `reconcileRestart` only marks who was at work as stopped; `finishRestart` puts
    their work back in line, after the floors' first sync. So after `finishRestart` and the `orphanedQa` line below it
    `init` awaits the first save (`writeState(true)`, which writes during the recovery too), and only then turns
    `recovering` off. A save that fails is a `StateFileError`: the office stops, as work handed out now would be done
    again after the next start. An office that stops before that save leaves the damaged file, so its next start takes
    the copy again, by the same rules.
  - Nobody resumes. `ReconcileAgent` gains `recovered: boolean`, and `reconcileRestart` passes `this.recovering`. With
    it `reconcileStep` gives open work 'reattach' if the copy has the agent at work and their CLI is followed, else
    'requeue', whatever the desk; today it says 'keep' for 'stopped' and 'error' with a desk and always for 'done'. A
    CLI that works for one the copy has as stopped (the manager wrote to them later) isn't followed: `reconcileRestart`
    takes up only who was at work, and `init` closes the rest. So everyone else with a task is cleared and the work
    goes back in line, no strike: a desk may hold a later task's work, and a message would resume the old conversation
    there. `prepareDesk` saves what is on a desk as leftovers before its next task, and an open pull request keeps its
    QA record. A CLI the terminal keeper or a Box kept is followed only on an issue, and if its `resumeId` is known and
    is the copy's `sessionId` (`followKeptCli`).
  - Every QA record with a verdict ('passed', 'failed', 'fixing', 'needs-human') goes back to 'queued' before the first
    sync, which would merge a passed one. What became of the pull request after the copy (new commits, requested
    changes, a later round) is lost, so an old pass merges nothing and old findings send nobody out. `passedSha` stays,
    as after any re-test: the review starts there, and the manager's Merge takes no later commit unseen. What the
    manager decided stays as it is (`fixReason: 'manager'`, a QA they stopped). `devSessionId` goes from
    every record: the next fix starts a conversation of its own.
  - Auto-merge is turned off on every floor, and the message says so: it may have been off, or a path held, since the
    copy.
  - The CEO's saved conversation goes, or the next chat goes on with an old plan, and open team proposals are rejected
    (with team changes on auto the first scheduler pass would carry them out).
  - Of `ceo.job` and `ceo.queue` only triage and onboard jobs stay. An old plan or chat would run first and can file its
    issues twice; an onboarding files none and nothing else would study that floor; a stuck pull request that isn't
    `escalated` yet has only its triage job to reach the manager.
  - `sweepMachines()` returns at once (`stateLost`), so machines of people hired after the copy are still there if the
    manager repairs the file, and `sweepFloor()` (desks and finished branches) and `pruneQaShots` wait too. In a Box no
    branch is swept before its work is saved (`savedOn`). The next start sweeps as usual; unpushed work is saved to
    leftovers as today. In a Box whose agent the copy doesn't know the CLI would work on, on an issue somebody else gets
    now: before the recovery ends, `init` stops the CLIs there (`sweepStrays(machine, [])` for each of
    `boxMachines.list()` that no agent has) and pauses the Box. It waits at most 30 s for that: the office opens only
    afterwards. While Upstash can't be reached, or its key is missing, it asks again every minute; an ordinary start and
    another key do the same, as the office may have been stopped before that was through. Orphaned Boxes can't
    be deleted in this run: they may be somebody's the copy doesn't know, and the next start saves their work first. An
    agent at work by then has the Box left alone where their CLI is starting, until it has a record; what runs in a second
    one with their machine's label, or in theirs on an account whose key was saved since, is stopped at once (#140).
  - The next desk in a cloud machine is a hard reset without a look. So a cloud agent has `savedOn`, the
    Upstash account where their Box was last saved and which Box that was, once it was: a recovery and a move out of the
    cloud clear it. While it is missing or isn't the account whose key is used (each change of the key makes it another
    one, also back to an earlier key), `prepare` first saves what their Box there has on no GitHub branch to leftovers
    (`saveWork`), and sets up no desk there while it can't. `prepareDesk` refuses any other Box (`UnsavedBox`), such as
    a second one with their label once theirs was deleted, and that one is saved first; one the office just made is fine. The save is the one `remove`
    uses, and works like a local desk's now: merges, new files up to 25 MB, a branch without a commit, any git setting;
    and only the branch the desk is on, as earlier, squash-merged tasks look unpushed (every branch when it is on none,
    as in a stopped rebase). A step that fails is a failure, no longer "nothing to save", so a machine whose work can't be
    saved stays, paused, and the phone says so once.
  `from: 'new'`: as today, with a clean default state (the clean-up may have had a damaged copy).
  writeStateFile: `writeAtomic(STATE_FILE, JSON.stringify(this.state, null, 2), true)` instead of its own temp and
  rename; the path is the same, and a locked file is now tried again.
  index.ts: `await swarm.init()` in a try: a `StateFileError` prints its message and `process.exit(1)`; anything else
  is thrown on. Routes, signal handlers and the launcher's shutdown message are set up after init, so nothing can save
  before the state is loaded; the exit handler releases the office lock.
  Restart: CLIs in the terminal keeper wait for the next start as after a crash. A CLI whose agent the copy doesn't know
  is stopped: by the keeper on this computer, by the step above in a Box. Cloud agents: `officeId` comes from the copy,
  so their Boxes are still this office's. `reconcileRestart` asks GitHub which issues and pull requests are still open.
  Tests: with `savedOffice()` cut in half and no copy, `init()` rejects and the bytes are the same 2 s of fake time
  later (today: an empty office is saved); with a copy the snapshot has its floors, one phone message names both files,
  and `machines.remove` isn't called though `machines.list` has an unknown one; `agents: [null]` takes the same way; a
  copy with a CEO chat job and a queued plan starts no CEO session; one with a stuck pull request whose triage is queued
  runs that triage; a copy with a working agent (`demo: false`, saved session, desk there) puts the issue back in line
  and resumes no session; a kept CLI on another or an unknown session isn't followed, one on the copy's session is; from
  an undamaged file the same agent resumes and the job is taken up; a second start is `from: 'state'` and sweeps; one
  after a stop in `reconcileRestart` (`issueState` never answers) or in the first sync (`listPulls` never does) is
  `from: 'copy'` again, starts no CEO session and puts the issue back in line; the file of the first save has the issue
  in line and its agent without a task; when that save fails, `init()` rejects, no session has started and the damaged
  bytes are as they were; with `user()` slower than 2 s of fake time the damaged bytes are still there after the phone
  message; a stopped, a failed and a done agent with a desk are cleared (reconcile.test.ts: each status with and without
  `recovered` and a live CLI); a passed pull request with green checks isn't merged before a new QA pass; an onboarding
  in the queue runs; the CLI in a Box nobody owns is stopped and the Box stays; the overlapping saves test stays; a
  missing file starts the demo.
  Logging: the two `console.warn`s above. Paths, dates and sizes only.

Docs: docs/how-it-works.md "Where things live": two lines after state.json, for `state.json.last-good` (the state the
office last started from, renewed at the end of every start that had one to load) with a list of what starts over, and
`state.json.damaged-<time>` / `state.json.last-good.damaged-<time>` (kept when it couldn't be loaded; yours to delete).
A state the office can't read and has no copy of stops the start. CLAUDE.md code map: one line for `stateFile.ts`.
Gate: a demo with its own SWARM_HOME and port. Start, stop, look at `demo-state.json.last-good`; cut the state file in
half and start: same floors and team, the phone message, a `.damaged-` file, and the console line (issues and pull
requests start afresh at every start: the demo's GitHub lives in memory). Cut both: the office refuses, exit code 1,
both files unchanged. Delete both: a fresh demo. Through the launcher in a throwaway clone, after a build:
`node scripts/office.mjs --demo` ends with the message on its console (with `--dev` it waits for a file change).
CI: `scripts/smoke-package.mjs` starts the packed office on a cut file and expects exit code 1 and the same bytes.
Risks: the copy is as old as the last start, so an office that runs for weeks can lose weeks; the message says so.
Risks: after a recovery work under way is done again from the issue; what lay on the desks is in leftovers.
Risks: settings made after the copy (hold paths, later "I approve every merge") are off again after a recovery, which is
why nothing merges by itself then, and an issue that waited because the manager closed its pull request after the copy
is handed out again.
Risks: a clean-up bug in a new version looks like a damaged file: the state is set aside, not lost, but the copy runs.

### Phase 3: Refuse agents' calls to the office's own address, and gh project writes (M2b, PR 3)
PR: `feat(rules): refuse agents' calls to the office's own address`. Closes #119. Branch
`feature/visual-rules-office-address`. Depends on PR 2 (order only) and #117 (merged).
A call without an Origin passes `checkRequest` (requestBoundary.ts) and `checkCommand` (officeRules.ts) ignores curl, so
an agent can merge through the office with the manager's login; `serverToolCalls` and `openCodeOther` (cliRules.ts) drop
a tool's input, so nobody sees what a web fetch or `browser_navigate` opens. A new pure file knows the office's
addresses, read live at each check and not saved in `OfficeRules`, since a kept CLI outlives a restart on another port.
Rejected: refusing every line that names the address (commit messages, grep), and Playwright's `--blocked-origins`
(gives the agent no reason).

- [x] Task 3.1: Know the office's address in a text and in a shell line. (depends on nothing) (#119)
  Files: `server/officeAddress.ts`, `server/officeAddress.test.ts` (new).
  `interface OfficeAddress { ports: readonly number[]; trust: BoundaryTrust; ips: () => readonly string[] }`: trust is
  `boundaryTrust`'s (this PC's name, "Office address for links", SWARM_ALLOWED_ORIGINS), ips this computer's own.
  `NO_OFFICE` matches nothing. `setOfficeAddress(read: () => OfficeAddress): void`, `officeAddress(): OfficeAddress`.
  `officeIn(text: string, office: OfficeAddress): OfficeHit | null`, `OfficeHit { host: string; preview: string | null
  }`: (1) the host right before each `:<port>` (no digit after it, at most 255 characters back, so linear), read by `new
  URL('http://' + host).hostname`, which gives 127.1, 0x7f.1, 2130706433 and LOCALHOST one form. The office's:
  localhost, `*.localhost`, 127.x.x.x, 0.0.0.0, `[::]`, `[::1]`, trust.names, `<a trust name>.<tailnet>.ts.net`, ips().
  (2) A URL whose origin is in trust.origins (Tailscale Serve, no port). `host` holds no path or query: they can carry a
  session's token. `preview` turns `/preview/6301/about` into `http://localhost:6301/about`.
  `officeCalls(line: string, office: OfficeAddress): { command(command: ShellCommand): OfficeHit | null; unreadable():
  OfficeHit | null }` first fills in what the line sets (`BASE=..`, `$base = ".."`, `const port = 4317` into `$BASE`,
  `${port}`, `${PORT:-4317}`); SWARM_PORT starts as the office's, as sessions inherit it. Then:
  - Web clients (curl, wget, httpie, xh, iwr, irm, websocat, load testers, wait-on, playwright, open, browsers; after
    npx or bunx too): a word with the address, not a text option's value (-H, -d, --data*, --json, -F, -Body, -Headers).
  - Interpreters (node, deno, bun, tsx, python, ruby, perl, php): the address as an argument, or in code (-e, -c, stdin)
    that also has a call (`CODE_CALL`: fetch, axios, requests.x, urlopen, http.get, WebSocket, goto, location).
  - All else passes: git, gh, grep, sed, echo, docker, npm, unknown programs. It fails open on purpose.
  `unreadable()` (`splitCommands` gave null): the address with CODE_CALL, a client's name, Start-Process or WebClient.
  Tests: each spelling is found on 4317, not on 43170 or 4400; `otel-collector:4317` isn't the office; no path comes
  back; a 200,000 character line takes under a second. A prototype judged 67 sample lines right. Logging: none.

- [x] Task 3.2: The rule for shells, web fetches and browser tools on the three CLIs. (depends on 3.1) (#119)
  Files: `server/officeRules.ts`, `officeRules.samples.ts`, `cliRules.ts`, `index.ts`, `config.ts`,
  `scripts/office.mjs`, `scripts/officeSteps.mjs` with `.d.mts`, and their tests (edit).
  officeRules.ts: ToolCall gains `{ kind: 'web'; name: string; text: string; code: boolean }`, RuleId 'office', and
  `checkToolCalls(rules, calls, platform = process.platform, office: OfficeAddress = NO_OFFICE)`. `checkCommand` asks
  `officeCalls` after `releaseOrSettings`, `unreadableLine` last, so today's refusals keep their reason. For all kinds.
  `officeDenial(kind: RulesKind, hit: OfficeHit): Denial`: "agents don't call the office itself (localhost:4317):
  merges, approvals and messages are the manager's. Say what you need in your final message (others:
  `insteadFor(kind)`). An app or demo office you start has a port of its own." A gateway path is refused, naming the
  preview's own address: a page opened there has the office's origin (#24).
  cliRules.ts: `webCalls(tool: string, input: Record<string, unknown>): ToolCall[]` takes strings, nested too, under
  url(s), uri, href, link, endpoint, and code under code, function, script, expression. `toolCalls` and
  `claudeCanUseTool` add them: WebFetch, webfetch, any browser server's navigate, tabs, evaluate and run_code. Bodies
  and file contents aren't read. `toolGuard` gains `office = officeAddress()` last.
  index.ts: before `await swarm.init()` (and PR 2's try), which takes kept CLIs back and writes their programs (3.3), as
  `if (PORT) setOfficeUrl(...)` stands today: `trust` and `getTrust` moved up, `let boundPort = PORT`, and
  `setOfficeAddress(() => ({ ports: [boundPort, CLIENT_PORT].filter(Boolean), trust: getTrust(), ips: ownAddresses }))`.
  The listen callback only corrects `boundPort` for SWARM_PORT=0. config.ts: `CLIENT_PORT =
  envPort(process.env.SWARM_CLIENT_PORT, 0)`, `ownAddresses(): string[]`. Vite proxies `/api`, so its port counts:
  `serverEnv(dev, env)` in officeSteps.mjs gives it to the server with --dev and drops it without.
  Nothing to exempt: CLIs call their hook and MCP addresses themselves, not by a tool. Cloud agents stay unchecked.
  Samples: `SAMPLE_OFFICE` and about 35 lines, bash and PowerShell, builder and tester. Refused: merge, approve and CEO
  message by curl and irm, `BASE=..; curl $BASE/x`, node -e, a python heredoc. Allowed: a commit message with the
  address, grep, sed, a python edit of README.md, an Origin header, OTEL_EXPORTER_OTLP_ENDPOINT=.., `SWARM_PORT=4400
  node --import tsx server/index.ts --demo & curl localhost:4400/api/state`.
  Tests: all three CLIs replay them (refused ones pass today); per CLI and kind, fetch, navigate, new tab, evaluate and
  a nested url to the office are refused, 5201, 6301, 4400 and an issue body pass; a new port counts at the next call.
  Logging: today's `rules` `denied` lines, with rule 'office'; never the command, path, query or body.

- [x] Task 3.3: When the office gives no answer. (depends on 3.1 and 3.2) (#119)
  Files: `server/clis.ts`, `server/cliRunner.ts`, tests of codexHook, opencodePlugin, cliSession (edit).
  `MAYBE_REFUSED` becomes `maybeRefused(ports: readonly number[]): string`, today's pattern plus
  `(?<!\d)(?:4317|5317)(?!\d)`; without ports today's alone (an empty group matches every line). CODEX_HOOK_SOURCE
  becomes `codexHookSource(ports)`, OPENCODE_PLUGIN_FILES `openCodePluginFiles(ports)`; `writeHelpers` passes
  `officeAddress().ports`, and `helpersWritten` keeps the ports it wrote for: one learned at listen (SWARM_PORT=0)
  writes them again for the next CLI. A line that names the office's port is refused, other ports go on. Rejected: all
  of loopback, which stops agents testing their app. MCP calls and webfetch are refused then already; a failed hook
  blocks Claude Code, and the keeper's empty answer leaves it to `acceptEdits`.
  Tests: both programs, unanswered, refuse `curl localhost:4317/api/state` and `PORT=4317; curl localhost:$PORT` (they
  run today) and run `curl localhost:5201` and the demo office line; without ports `ls` runs. cliSession: helpers
  written before listen (`setOfficeAddress` with the configured port, then `reconnectClis`) contain that port; the next
  `startCliSession` writes them again only if the port changed. Logging: none.

- [x] Task 3.4: Refuse writes to GitHub project boards. (depends on nothing) (#119)
  Files: `server/officeRules.ts`, `server/cliRules.ts`, `server/officeRules.samples.ts`, tests (edit).
  `GH_PROJECT_WRITES` (gh 2.103): close, copy, create, delete, edit, field-create, field-delete, item-add, item-archive,
  item-create, item-delete, item-edit, link, mark-template, unlink. As GH_SETTINGS' `project` they are R6 for every
  kind; list, view, item-list and field-list pass. `SHELL_DENIALS` gains them, cloud agents' too.
  Same write, other ways: GRAPHQL_SETTINGS gains the `<verb>ProjectV2..` mutations, API_SETTINGS
  `users/<name>/projectsV2` (`orgs/` is there), `checkMcp` refuses `projects_write` and
  `(add|create|update|delete)_project*`. `gh issue create --project` stays.
  Tests (samples): item-edit, `gh project $ACTION`, an updateProjectV2ItemFieldValue mutation and `gh api -X PATCH
  users/x/projectsV2/3/items/7` are R6 (allowed today); item-list and a projectsV2 query pass. Logging: as 3.2.

- [x] Task 3.5: Demo, docs, real CLIs and the PR. (depends on 3.1 to 3.4) (#119)
  Files: `server/demo.ts`, `server/demo.test.ts`, `scripts/codex-rules.ts`, `scripts/opencode-rules.ts`, docs (edit).
  `demoDeniedOfficeCall(rules: OfficeRules, issueNumber: number, inBox: boolean, office = officeAddress()):
  LogEntry[][]` beside `demoDeniedPush`, when issueNumber % 3 is 1: a curl to this office and the refusal
  `checkToolCalls` gives; [] in a Box or with NO_OFFICE (tested). Both scripts call `setOfficeAddress` with their
  stand-in's port and gain a refused curl to it, OpenCode's also a `webfetch` (check: that its input is called `url`).
Docs: how-it-works.md, Safety model: a bullet for both rules, the office's port in "No answer at all", the gaps below in
"Not covered yet". fork.md: the Office rules row. CLAUDE.md: officeAddress.ts in the code map.
Gate: a demo on its own SWARM_HOME and SWARM_PORT: issue number % 3 = 1 shows the red refusal, the work goes on. Both
scripts on the real CLIs (stand-in model, no usage), as builder and tester. The demo writes no helper programs: check
index.ts's order (address, `init()`, listen) in the diff.
Risks:
- An OpenCode kept through a restart on another port keeps the plugin with the old one; the live check still covers it.
- Still gets through until pairing (#128): a script file, an address computed in code, `nc`, a clicked link.
- A line refused by mistake: only a web client or code with a call can be, and the text says what to do instead.
- Builders can't update a project board any more (say so in the PR). About 450 lines, half of them samples and tests.

### Phase 4: Every merge waits for the manager (M2b, PR 4)
PR: `feat(merge): let a floor hold every merge for the manager`. Closes #120. Branch `feature/visual-approve-merges`.
Depends on PR 3 (agents can't reach the Merge route) and PR 1's tests.
`advanceMerges` returns at once when a floor's auto-merge is off, so after QA passed, red checks aren't run again and
conflicts aren't sent back. A held PR takes every step but the merge and the branch update, but `holdReason` needs a
changed file that matches, so `**` lets a PR with an empty file list merge. Chosen: a floor flag that `holdFor` answers
before it reads any file, checked where hold paths already are: right before the branch update, the merge and each
further merge method. Rejected: auto-merge off as the setting (no repairs), a hidden `**` path (files are read, and the
gap stays), and a saved approval (it would outlive the commit; Merge acts at once on what QA passed).

- [ ] Task 4.1: The setting and the hold. (depends on PR 3)
  Files: `shared/types.ts`, `shared/holds.ts`, `shared/journal.ts`, `server/swarm.ts`, `server/prompts.ts`,
  `server/ceo.ts` and their tests (edit).
  types.ts: `RepoView.approveMerges?: boolean` ("every PR waits for the manager's Merge"; absent only in old journals),
  `SwarmSettings.approveMerges?: boolean` (the same for every floor, new ones included), and
  `QaView.passedSha?: string | null` ("the commit QA passed: what Merge merges").
  holds.ts: `export const APPROVAL_HOLD = 'every merge waits for you'` and
  `export function approvesMerges(settings: Pick<SwarmSettings, 'approveMerges'>, repo: Pick<RepoView,`
  `'approveMerges'>): boolean`: either flag. While the office switch is on no floor is exempt; off, each floor's own
  flag counts again.
  swarm.ts: `PersistedRepo.approveMerges?: boolean`. The key is written only while on and deleted when switched off, in
  the settings too, so other offices save the same file (PR 1's sample). Only state.json leaves it out: `repoView`
  always sends `approveMerges: !!repo.approveMerges`, false included, because floors reach the tabs as patches and
  `patchOf` can't take a key away. `compactRepo` (journal.ts) keeps it for the time-lapse. Settings are sent whole.
  `holdFor`: first line `if (approvesMerges(this.state.settings, repo)) return APPROVAL_HOLD;`, so no file list is
  read and one that can't be read doesn't matter. It wins over a label or path; switched off, those are weighed again.
  `advanceMerges`: a floor that approves tells the manager when the PR could merge, not while checks run (with every
  PR held, most messages would come too early): with `early = held === APPROVAL_HOLD && !rec.heldFor` it skips
  `setHeld` and passes `held: false` to `advanceMerge`, whose own `holdFor` before the update and the merge then holds
  it. `advanceMerge` looks at `mergingPrs` before that `holdFor` too: a PR whose Merge is running isn't announced as
  waiting for one. Waiting, re-runs and send-backs happen as for any PR. Label and path holds keep today's timing.
  `setHeld`: for this reason the message is "PR #n on <repo> passed QA and waits for your merge: <title>.", the
  notification "PR #n waits for your merge"; the slow checks message ends "It waits for your merge once they finish."
  `updateRepo` and `updateSettings` take `approveMerges?: boolean` and call `syncRepo` for the auto-merge floors it
  changes, so waiting PRs are weighed at once: switched on they are held, switched off they merge by themselves.
  New commits: `retestPatch` queues the PR, `setQa` clears `heldFor`, and the next pass holds and tells again. Behind
  the base: "updated when you merge"; Merge updates it, QA tests the result, and it waits again. Restart: both flags
  and `heldFor` are saved, so nobody is told twice. People's own PRs (no `swarm/` branch) are left alone as today, and
  with auto-merge off nothing merges and nothing is repaired, whatever this flag says.
  Prompts and texts: `private promptFloor(repo: PersistedRepo): PersistedRepo` returns `repo` itself, or `{ ...repo,
  autoMerge: false, approveMerges: true }` on such a floor. `buildSystemAppend`, `buildQaSystemAppend` and
  `agentPromptPreview` take it: "the manager merges it", and QA isn't told that nobody reads the code after it. So do
  `renderQaComment` and the toast of `onQaFinished`, whose words for auto-merge off then fit. Three texts that name no
  setting today get a second wording for such a floor: the toast of `onFixFinished` ("it waits for your merge once it
  passes again"), the answer of `triageRerunChecks` to the CEO ("it waits for the manager's merge once they go green")
  and the rule in server/prompts.ts on who merges ("the manager merges them once QA and the checks pass").
  `ceoSystemPrompt` says that floors with auto-merge on merge by themselves: while any floor approves, it adds "On a
  floor with managerApprovesMerges the manager merges every PR, with auto-merge on too."
  `companyStatus`: only on such a floor, `managerApprovesMerges: true` beside autoMerge, and a PR held for this reason
  has `merge: "waits for the manager's merge"`, with its mergeNote after it.
  Tests (`server/mergeHolds.test.ts`, on PR 1's `setPull`): a green PR isn't merged, `prFiles` isn't called, one message
  after three ticks; none while its Merge is running; one with no files isn't either (with `**` it merges today);
  pending: no message and no heldFor, then green: held; red: one re-run, then `checks`; conflict: `conflict`; behind: no
  update until `mergePull`, then queued, and held again after the next pass; a new head: queued, held again, told again;
  the office switch holds a floor without the flag and one connected later; switched on while `prDetails` is open, or
  between two merge methods: held; switched off: merged; `{ autoMerge: true, approveMerges: true }` in one patch never
  merges; a restart sends no second message; on, then off: `patchOf` of the two `repoView`s carries `approveMerges:
  false`; with it on, the QA comment, both toasts and the re-run answer don't say that the PR merges by itself, without
  it they are as today. journal.test.ts: a recorded floor keeps it, and off is recorded too. savedState.test.ts: on and
  off leaves no key in the file. officeWords.test.ts: prompts and status with it on.
  Logging: `debugLog('holds')` in `setHeld` as today; add `debugLog('merge', 'approval setting', { floor, on })`.

- [ ] Task 4.2: Routes, and Merge on the commit the manager saw. (depends on 4.1)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts`, `server/swarm.ts` (edit).
  `repoPatchBody` and `settingsBody` get `approveMerges: z.boolean().optional()`. Both PATCH routes `await
  swarm.writeState()` when it is in the body, as `holdPaths` does: a crash must not lose the switch.
  `mergeBody` gets `passedSha: z.string().regex(/^[0-9a-f]{7,64}$/i, 'must be a commit').optional()`.
  `qaView` sends `passedSha` while the record is `passed`. `mergePull(repoId, number, method = 'squash', seenSha?:
  string)`: on a floor that approves, what the manager saw and the record have to agree, or it is a 409 before GitHub is
  asked. It compares with the record and not with the PR list, which can be 45 s old.
  - With `seenSha`: the record is `passed` at that very commit. Passed at another one: "QA passed newer commits of PR #n
    since you looked: check them, then merge". Not `passed` any more, or gone: "PR #n no longer stands as passed: look
    at it again". Else a stuck head (needs-human, which merges unpinned) would go in without the Merge anyway question.
  - Without `seenSha` (Merge anyway, a PR without a QA record, a tab from before the update): as today for a
    `needs-human` record and for a PR without one. Refused when the record is `passed`: "PR #n has passed QA: reload the
    page, check it, then merge". Refused too when it is `queued`, `testing`, `failed` or `fixing`: "PR #n went back to
    work since you looked: wait for QA, then merge". No button offers a merge there, only a question left open or an old
    tab does, and without a `passedSha` the developer's newest push would go in unseen.
  On such a floor `mergePull` also tries the next merge method when GitHub says one isn't allowed (squash, merge,
  rebase, as `advanceMerge` does), at the same commit, and stops if the record changed meanwhile. Every merge of the
  floor comes this way, and both callers in the client send `squash`: a repository that turned squash merging off could
  merge nothing from the office. On other floors nothing changes, with or without `seenSha`.
  Tests: 'yes' for the flag and 'main' for the commit are 400; the client's bodies pass; seen A and passed B, seen A and
  now needs-human, seen A and no record, none and passed, none and fixing: each a 409 without a GitHub call; seen B
  merges B; none on a needs-human one merges its head; squash not allowed: `merge` is tried at the same commit, without
  the setting it isn't; each of the refused ones on a floor without the setting goes on as today.
  Logging: `debugLog('merge', 'refused: not the commit seen', { repo, pr, seenSha, passedSha, status })`.

- [ ] Task 4.3: The console, the boards, pocket mode and the demo. (depends on 4.2)
  Files: `client/src/api.ts`, `client/src/qaCard.ts`, `client/src/dashboard/review.ts`,
  `client/src/dashboard/ReviewPanel.tsx`, `client/src/ui/consoleSections.tsx`, `client/src/ui/KanbanView.tsx`,
  `client/src/ui/AgentSettings.tsx`, `client/src/pocket/PocketApprovals.tsx`, `server/backend.ts`, `server/demo.ts`,
  `server/swarm.ts` (`init`'s demo block), `qaCard.test.ts`, `review.test.ts`, `pocketData.test.ts` (edit).
  qaCard.ts: for `heldFor === APPROVAL_HOLD` the note is `QA ✓ · ✋ waits for your merge` plus the mergeNote, tone
  `warn`; the 3D whiteboard, both boards and pocket take their text from here. `waitingOnYou` and the Reviewer badge
  already list held PRs. `autoMergeNote(autoMerge, item, approves = false)`: until it is held "You approve every merge
  here: once QA and the checks pass, it waits for you" (never "merges on its own shortly"); held "It passed QA: it
  waits for you to press Merge"; the
  panel's label reads "You approve every merge".
  `api.mergePull(repoId, n, method = 'squash', passedSha?: string)`: KanbanView's `merge` and PocketApprovals read
  `qa.passedSha` before they open the question, so a pass that lands, or is lost, while it is open is refused.
  FloorRow: a checkbox "I approve every merge" beside Auto-merge, usable while auto-merge is off (else a floor would
  have to merge what waits before it can be protected), checked and disabled while the office switch is on. Under it,
  when on: "This holds what the office merges. It doesn't stop a cloud agent, a settings file that changes the git
  guard's environment, or a merge on GitHub itself: protect the branch there with a ruleset."
  SettingsCards: the office switch as its own small function `MergeApprovalSettings`, listed after `CeoPolicySettings`.
  Either switch asks before it goes off and lets pull requests go: "<n> pull requests wait for you. Switched off, they
  merge by themselves, unless a label or a hold path holds them." n counts the open ones held for `APPROVAL_HOLD` on
  floors with auto-merge on: the floor's own for its checkbox, for the office switch those of every floor whose own flag
  is off. With none it doesn't ask.
  KanbanToolbar's auto-merge label and AgentSettings' prompt preview key take the setting into account.
  Demo: `Backend.demoApproves?(floor: number): boolean` beside `demoTeam`, true for floor 2 of the usual demo and false
  for the big company; `init` turns the flag on when it connects that floor. Floor 1 still merges by itself.
  Tests: the notes and review texts with and without the reason; pocket's `ready` list has the held PR; what each switch
  counts, with a floor that has auto-merge off. Logging: none.

Docs: docs/how-it-works.md step 6: a bullet after "Hold for my review" with the setting, the office switch, when the
phone hears, that new commits wait again, and what it doesn't cover (#98, #99, #95). docs/pocket.md, Approvals row:
"or where you approve every merge".
Gate: a demo in the browser: on floor 2 a passed PR waits (card, review view, pocket's Approvals) and Merge merges it,
floor 1 merges by itself; the office switch holds floor 1 too; off again asks first, and an open tab shows it off
without a reload; after a restart both switches are still on (the demo's pull requests aren't: its GitHub lives in
memory, so a held PR over a restart is a test in 4.1). Screenshots.
Risks: on a repository that only merges up-to-date branches each Merge can cost one more QA round and a second press.
Risks: it holds the office, not the agents: a merge around the office is stopped only by PR 3's rules and GitHub.
Risks: demo floor 2 now waits for a person, so a demo chain that needs its merge (#121, #122) stops until Merge.

### Phase 5: Wait for an issue in another repository (M2b, PR 5)
PR: `feat(issues): wait for an issue in another repository`. Closes #121. Branch `feature/visual-cross-repo-waits`.
Depends on PR 4. Needs the part of #109's split that is on main since #135 (the CEO's tools, `describeOfficeTool`).
Today `blockers` (shared/issues.ts) reads only `#N`: `Depends on acme/api#4` gives no blocker and the issue starts at
once; `setDependsOn` misses that line too and writes a second one above it. `blockers` also counts a number outside the
open list as closed, and `listIssues` (server/github.ts) reads 100. Approach: the server works out what every issue
waits for, over all floors, and sends it as `RepoView.waits`, so the scheduler, a refused drag and the card agree.
Rejected: working it out in the tab (it doesn't know GitHub's answer on an unlisted issue) and GitHub's own "blocked
by" links (typed records stay in #53). Nothing new is saved: after a restart, what isn't known waits.

- [ ] Task 5.1: References and the graph over all floors, pure. (depends on PR 4)
  Files: `shared/issues.ts`, `issues.test.ts`, `types.ts`, `journal.ts` (edit). Types: `IssueRef { repo: string | null;
  number: number }` (null: the issue's own repository); `IssueStanding = 'open' | 'closed' | 'unknown'`; `IssueWait
  extends IssueRef { unknown?: true; mutual?: true }`; `FloorIssues { id: string; issues: readonly { number: number;
  body: string }[] }`; `IssueNode { waits: IssueWait[]; chain: number; waiting: number }`.
  A reference is `(?:[\w.-]+\/[\w.-]+)?#\d+(?!\d)` (the lookahead keeps it linear). `dependencyRefs(body): IssueRef[]`:
  those after "Depends on" / "Blocked by", each once, names without case. `parseRef(text): IssueRef | null` reads "4",
  "#4", "acme/api#4". `refLabel(ref, short = false)`: `#3`, `acme/api#4`, short `api#4`. `issueGraph(floors: readonly
  FloorIssues[], standing: (repo: string, number: number) => IssueStanding | null): Map<string, IssueNode>`, keyed by
  `issueKey(repo, number)`, only issues that wait or are waited for. A reference takes the id of the floor it names,
  null for the own one. `standing` null (no such floor) and closed: dropped. Unknown: a wait with `unknown`. `mutual`:
  the other one waits for this one too. `chain` and `waiting` are holdUps' numbers across floors, so a backend issue a
  frontend waits for goes first; `holdUps` goes, its three tests move here. References are kept in a WeakMap by issue
  object and body: the scheduler asks often. `blockers(body, open)` keeps its signature and tests. `waitsOf({ issues,
  waits }, issue): IssueWait[]`: `waits[number] ?? []`, or `blockers` without `waits` (old journals, fixtures).
  `waitersOf(repos, repoId, number): IssueRef[]`, on any floor. `setDependsOn` and `waitsMessage` take `readonly
  (number | IssueWait)[]` and know both forms; the message adds ` (GitHub hasn't said whether acme/api#4 is closed)`
  for an unknown one. RepoView gains `waits?: Record<number, IssueWait[]>`; `compactRepo` keeps it.
  Tests: `Depends on #3, acme/api#4 and acme/web#5` gives three (today one); `Acme/API#4 & acme/api#4` one; `Depends on
  docs/readme and #3` none, as today; `#11111/a` 5000 times ends within 50 ms; setDependsOn replaces a cross-repository
  line (today it stays). Graph: open, closed, unknown, unconnected; web#7 and api#4 waiting for each other are
  `mutual`; api#4 with two waiters on web has `waiting` 2. Logging: none.

- [ ] Task 5.2: The server knows, asks and waits. (depends on 5.1)
  Files: `server/closeCleanup.ts`, `closeCleanup.test.ts`, `github.ts`, `swarm.ts` (edit); `issueWaits.test.ts` (new).
  github.ts exports `ISSUE_LIST_LIMIT = 100`. closeCleanup.ts: `IssueList { complete: boolean; newest: number }`, set
  by `syncRepo` as `rt.listed?` from the raw list: `complete` under the limit, `newest` its highest number or 0.
  `issueStanding(n, f: FloorState, listed: IssueList | undefined, openAt: number | undefined): IssueStanding`: what
  `issueOpen` knows; else closed when the list is complete, `n <= newest` and GitHub hasn't said "open" since
  `fetchedAt`; else open when `openAt` is set; else unknown. `newest` guards an issue filed a moment ago on the other
  floor: a list from before it must not read as "closed".
  Swarm: `standing(repoId, n)`, `issueGraph()` built on each call, and `askIssue(repoId, n)`: `Backend.issueState`,
  CLOSED into `closedIssues`, OPEN into `openAt`, null changes nothing; after the await the floor may be gone.
  `askWaits(repo)` runs beside `askGitHub` in `syncRepo`: the unknown issues this floor waits for, on any floor, at
  most `MAX_WAIT_ASKS = 10` a sync, one without an answer again after `WAIT_ASK_AGAIN_MS = 2 * 60_000`. Answers expire
  as today (open after ASK_AGAIN_MS, closed after a day). `readyIssues` takes waits and rank from the graph; `assign`
  with `waitForDeps` refuses with `waitsMessage`, by hand in the console still overrides. `repoView` always sends
  `waits`, `{}` for none: `patchOf` (outbox.ts) loses an undefined field. `emitWaiters()` sends the floors whose waits
  differ from those last sent, after `syncRepo`, `learnIssueClosed`, `closeResolvedIssues` and `connectRepo`; else
  floor 1's card keeps its hourglass.
  Tests (demo backend, stubbed `listIssues`, `issueState`, `schedule`): web#7 isn't ready while api#4 is open (today it
  is) and is after api's sync without it, when web is sent again. Only web has synced, as after a restart: OPEN and
  null keep it waiting, null marked unknown; CLOSED frees it. `Depends on #250` with a list of 100: asked (today it
  counts as closed). api#12, newer than api's list: asked. A short list, an older number: closed without a call. Eleven
  unknown: ten calls. Disconnecting api frees web#7. The "(until #121)" tests in schedule.test.ts (PR 1) change here.
  Logging: debugLog scope `waits`: how many were asked, the states, how many are left; never titles or bodies.

- [ ] Task 5.3: The CEO's tools. (depends on 5.2)
  Files: `server/ceo.ts`, `swarm.ts`, `agentRunner.ts` (edit) and tests. Both tools are in #109's
  `issueTools(handlers)`. `fileIssue` answers `Filed acme/app#12 on floor 1: <title>.`; its description gains
  "(owner/repo#N for an issue on another floor)"; `ceoSystemPrompt` doesn't change. `set_dependencies.depends_on`:
  `z.array(z.union([z.number().int().positive(), z.string().max(200)])).max(10)`, strings through `parseRef`.
  `DependsRequest`: `repo: string`, `dependsOn: IssueRef[]`, `floors: FloorIssues[]` and `standing` replace `issues`
  and `closed`. `planDependencies` keeps its refusals and words, over all floors (a cycle, a chain over two steps).
  New: `acme/x has no floor in this office, so an issue can't wait for acme/x#3.` `Swarm.setDependencies` calls
  `askIssue` for each named issue that isn't listed, then plans. `companyStatus`: `waitsFor` stays a number in the own
  repository, else "acme/api#4", with ` (not known to be closed)` when unknown. `floorCapacity` takes `waits(n)` and
  `chain(n)`, not bodies. `describeOfficeTool` prints strings as given.
  Tests: the cycle web#7, api#4, web#7 and a chain of 3 over three floors are refused, as is a repository without a
  floor; `acme/api#4` writes `Depends on acme/api#4`, `[]` removes it. Logging: none.

- [ ] Task 5.4: Cards, whiteboard and dragging. (depends on 5.1)
  Files: `client/src/store.ts`, `ui/CardView.tsx`, `dashboard/dnd.ts`, `boardDrag.ts`, `DevBoard.tsx`,
  `world/whiteboard.ts`, `boardHands.ts`, `KanbanBoard.tsx`, `draw.ts` (edit); their tests. `kanbanFor` uses `waitsOf`:
  `⏳ after #3, weather-api#1`, `?` behind an unknown one; short names and `fitText`, as a sticky holds about 25
  characters. CardView has full names and reasons: "waits for acme/api#4: GitHub hasn't said whether it's closed",
  "acme/api#4 waits for this one too: take one of the lines out", other floors' waiting issues, and "acme/x#3 has no
  floor here, so it isn't waited for". `dropTarget(..., waits?)`, `dependencyPairs(..., waits?)` (strings only on the
  same board) and `DropContext.waits?` get the floor's waits; a blocked `DropAction`'s `waits` become labels
  (`string[]`).
  Tests: a floor that waits for another repository's issue: the note, `blocked` on a drag, a warning at the 3D desk
  (today none); an unknown wait blocks too; `#N` fixtures without `waits` pass unchanged. Logging: none.

- [ ] Task 5.5: The demo pair, docs, verify, PR. (depends on 5.1-5.4)
  Files: `server/demo.ts`: pixel-todo's seeded #2 (due dates) also shows the day's weather and ends in `Depends on
  demo-co/weather-api#1` (Add /forecast endpoint). No new issue, so no number moves. Tests: demo.test.ts, the pair.
  Logging: none.
Docs: docs/how-it-works.md, the `Depends on #N` line: both forms, unknown waits, a repository without a floor doesn't
hold, a full URL isn't read. docs/agents.md: `set_dependencies` across floors. CLAUDE.md: the shared/issues.ts line.
Gate: a demo: pixel-todo #2 reads "after weather-api#1" on the whiteboard and the dashboard; dragging it asks;
weather-api #1 is taken first. Restart while it is being built: #2 still waits (later than that the demo's GitHub, which
starts over, has lost #1's PR, and #1 is only built again). Then press Merge on #1's PR (floor 2 waits for you since PR
4): once #1 is closed, #2 starts by itself.
Risks: an unlisted number in a full list, or above its newest, costs one `gh` call after a restart, ten a sync.
Risks: a mistyped number above the newest starts today and now waits for good; the card says why, by hand it starts.
Risks: about 480 changed lines, 200 of them tests.

### Phase 6a: Projects: floors that belong together (M2b, PR 6a)
PR: `feat(projects): group the floors of one product`. Refs #122 (PR 6b closes it). Branch `feature/visual-projects`.
Depends on PR 5. Needs the part of #109's split that is on main since #135 (the console's sections).
Today floors know each other only through `links` on each repository record (`linkedRepos` in server/swarm.ts), and
testers aren't told about them (`qaSystemPrompt` has no `linked`). Approach: a small record of its own in state.json,
`projects: [{ name, home, repos }]`, absent when there is none; repository records, keys and routes stay. Rejected: a
name and a home flag on each repository record (a rename is several writes, two homes are possible, #26's id would be
copied). Of use alone: agents of one product read and know its other repositories, and the console and the CEO's status
say what belongs together. Until PR 6b the CEO files on several floors as today.

- [ ] Task 6a.1: The project record. (depends on PR 5) (#122)
  Files: `server/projects.ts`, `shared/projects.ts` and their tests (new); `shared/types.ts`, `journal.ts`,
  `server/restInput.ts`, `restInput.test.ts`, `index.ts`, `swarm.ts`, `savedState.test.ts`, `client/src/api.ts` (edit).
  Types: `ProjectRecord { name: string; home: string; repos: string[] }` (repository ids, home among them);
  `RepoView.project?: { name: string; home: string } | null`: null outside one, as `patchOf` loses an undefined field;
  `compactRepo` keeps it. `shared/projects.ts`: `projectsOf(repos): { name; home; repos: RepoView[] }[]`, by floor (PR
  7).
  `server/projects.ts`, pure: `savedProjects(raw: unknown, repoIds): ProjectRecord[] | undefined` for `init`'s clean-up
  (PR 2's `cleanUp`): members without a floor and second memberships go, a missing home becomes the first member,
  undefined when none is left; `checkProject(next, others, repoIds): ProjectRecord`; `withoutRepo(projects, repoId,
  byFloor): { projects?; newHome: ProjectRecord | null }`; `siblingIds(projects, repoId): string[]`.
  Swarm: `projectOf(repoId): ProjectRecord | undefined` (PR 8a asks it), `addProject(input)`, `updateProject(name,
  patch)`, `removeProject(name)`; each saves and sends the floors that were or are members. Rename: one field; the name
  is the key until #26 adds `id` to the record and the view. A member taken out keeps its own `links` and works on
  alone. The home taken out without naming another: 400. `disconnectRepo`: the member goes, a lost home passes to the
  lowest floor with a note on the phone, the last member ends the project. Connected again, it isn't a member.
  Zod: `projectBody = z.object({ name: z.string().trim().min(1).max(60), home: z.string().max(200), repos:
  z.array(z.string().max(200)).min(1).max(100) })`, `projectPatchBody = projectBody.partial()`. Routes: POST
  `/api/projects`, PATCH and DELETE `/api/projects/:project`. State rules in Swarm: 404 no such floor or project, 409
  name taken (any case) or `acme/api is already in Shop`.
  Tests: savedState.test.ts stays green unchanged, and a project survives save and load beside it; rename, member out,
  home out, home disconnected, last one out; a gone floor in a saved project; the view of a member taken out carries
  `project: null`. Logging: console.warn per repair.

- [ ] Task 6a.2: Shared clones, testers and the company status. (depends on 6a.1) (#122)
  Files: `server/swarm.ts`, `prompts.ts` and their tests, `client/src/ui/AgentSettings.tsx` (edit).
  `linkedRepos(repo)` returns `links`, then the siblings by floor, each once: read-only folders, office rules, cloud
  copies (`boxMachines.linkRepos`) and the builder's prompt follow by themselves. `QaPromptInput.siblings?: { fullName:
  string; dir: string }[]` gives testers the builders' "Related repositories" lines; a floor that only has `links`
  keeps its QA prompt. `agentPromptPreview` takes `siblings` too, and PromptPreview's refresh key gets the members.
  `companyStatus`: `projects: [{ name, home, floors: [1, 2] }]` before `floors`, and their `project`, only with
  projects. The CEO's prompt and tools don't change here.
  Tests: prompts.test.ts' BEFORE texts and officeWords.test.ts (PR 1) stay unchanged; a tester in a project reads its
  sibling's clone path (today never); a member's session has the sibling in `readOnlyDirs`. Logging: none.

- [ ] Task 6a.3: Projects in the console. (depends on 6a.1) (#122)
  Files: `client/src/ui/ProjectsSection.tsx` (new), `consoleSections.tsx`, `styles.css` (edit). `FloorsTab` shows "🧩
  Projects across floors" from two floors on (its "Add a project" connects a repository, so the heading must differ):
  per project a name, its floors as checkboxes, the home as a select, Save, and Remove with `confirmDialog`. A floor of
  another project is disabled and says which. Refusals are toasts and the draft stays. In `FloorRow`, "Agents here may
  read" shows siblings ticked and disabled. Tests: `projectsOf`'s; the gate checks the form. Logging: none.

- [ ] Task 6a.4: The demo project, docs, verify, PR. (depends on 6a.1-6a.3) (#122)
  Files: `server/backend.ts`, `demo.ts`, `demo.test.ts`, `swarm.ts` (edit). `Backend.demoProject?(): { name: string;
  home: string } | null` beside `demoTeam?`: "Pixel Weather", home demo-co/weather-api, both floors, made by
  `addProject` in `init`'s demo block once both are connected; null with `--floors`. PR 7's board and PR 8a's check use
  it. Tests: only the usual demo has it; floors connected one by one, as PR 1's tests do, are in none. Logging: none.
Docs: ARCHITECTURE.md, Decisions: D-006 a project stands above the repositories. docs/how-it-works.md, the paragraph on
linked repos: what a project is, its home, what its agents read (testing too), what disconnecting does. CLAUDE.md, code
map: both `projects.ts` files.
Gate: a demo: the console shows Pixel Weather with both floors, home weather-api; "What they're told" of a pixel-todo
agent names weather-api for testing too; rename it; take a floor out and back in; restart: all as left. Disconnect
weather-api: pixel-todo is the home and the phone says so. An office without projects: `savedState`, `prompts` and
`officeWords` tests unchanged. Screenshots of the console.
Risks: about 460 changed lines, 170 of them tests (estimate). It is half of #122: the pull request says "Refs".
Risks: every sibling is one more folder a session starts with, and a copy in each cloud agent's Box.

### Phase 6b: The CEO proposes a split, a button files it (M2b, PR 6b)
PR: `feat(ceo): propose a split over a project, file it after a tap`. Closes #122. Branch `feature/visual-ceo-split`.
Depends on PR 6a. Needs the part of #109's split that is on main since #135 (`createOfficeTools` in server/ceo.ts by
subject).
Today the CEO can file on several floors in one job (`fileIssue` in server/swarm.ts asks only that the manager wanted
work, and counts to 12) without anybody's yes to the split. Approach: the split is one tool call that waits on the
CEO's phone message; the manager answers with a button, and the office files exactly what was shown, in order, with the
`Depends on owner/repo#N` lines of PR 5. A split is filed only with the File button. Rejected: a "yes" in the chat,
typed or spoken (it may be misheard, and a model would judge it), and a second CEO session that files (it can file
something else than was shown).

- [ ] Task 6b.1: The split: proposed by the CEO, filed after a tap. (depends on PR 6a) (#122)
  Files: `server/split.ts`, `split.test.ts`, `ceoSplit.test.ts` (new); `shared/types.ts`, `server/ceo.ts`, `swarm.ts`,
  `agentRunner.ts` and their tests (edit). `IssueSplit { id: string; project: string; filingAfter?: Record<string,
  number>; status: 'waiting' | 'filed' | 'declined' | 'replaced'; issues: { repoId; title; body; waitsFor: number[];
  number?: number }[] }` on `PhoneMessage.split?`, saved with the messages. Tool `propose_split`, offered only with
  projects (`createOfficeTools(handlers, projects = false)`, `projectTools` beside #109's `issueTools`): `{ summary:
  z.string().min(1).max(600), issues: z.array(z.object({ floor: z.number().int(), title: z.string().min(1).max(120),
  body: z.string().max(6000), waits_for: z.array(z.number().int().positive()).max(5).optional() })).min(1).max(12) }`;
  `waits_for` are places in the list, from 1. `ceoSystemPrompt({ projects?: boolean })` adds one rule when true: work on
  several floors of a project goes through propose_split and waits for the manager's File button, a yes in a message
  isn't one; one floor's work goes as usual.
  `planSplit(input, floors, projects): IssueSplit` refuses floors outside one project, a place that isn't earlier (so no
  cycle) and chains over two steps. `Swarm.proposeSplit` wants `ceoAsked` and posts the summary as the CEO's message. An
  older waiting split on a floor of the same project becomes `replaced`. One that File has begun (`filingAfter` is set:
  being filed, or stopped halfway) refuses the new one, as part of it is on GitHub: the answer tells the CEO that File
  on the phone goes on with it and Not now drops the rest. A floor that leaves the project (taken out, disconnected,
  project removed) ends its waiting split as `replaced`, also while it is being filed. `fileIssue` refuses a second
  repository of one project in the same request (noted before `createIssue`, for two calls at once). The answer names
  propose_split and says that what this request has filed stays out of the split: an issue that waits for it says
  `Depends on owner/repo#N` in its body. While a split waits it refuses every floor of it: `Your split for Pixel Weather
  waits for the manager: only File on their phone files it.` So a "yes" in the chat can't file it piece by piece.
  Tests: planSplit's refusals; a second repository in one request refused (today filed); with a waiting split the
  manager writes "yes, go ahead": `file_issue` is refused and `createIssue` never called; a new split replaces the old
  one, also after a rename, but not one that stopped halfway; a floor taken out ends it; without projects the tool list
  is today's 16 and the prompt is unchanged. Logging: debugLog scope `split`: split id, count, status; never titles or
  bodies.

- [ ] Task 6b.2: File, Not now, and a message that isn't trimmed. (depends on 6b.1) (#122)
  Files: `server/swarm.ts`, `backend.ts`, `github.ts`, `demo.ts`, `restInput.ts`, `index.ts`, `ceoSplit.test.ts`,
  `shared/message.ts`, `message.test.ts`, `client/src/store.ts`, `store.test.ts` (edit).
  `decideSplit(splitId: string, decision: 'file' | 'decline')`, POST `/api/ceo/splits/:splitId`: the split's own `id`,
  not its message's; one no message has is a 404. `splitBody = z.object({ decision: z.enum(['file', 'decline']) })`.
  File: in list order, one at a time, `Depends on owner/repo#N` written with `setDependsOn(body,
  [...dependencyRefs(body), ...the numbers GitHub gave])`, each once: it replaces what a body says it waits for, so what
  the manager read there has to be passed on. `fileIssue`'s "Filed by" line follows, and a hidden `<!-- cubefarm split
  <id>/<place> -->` (`id` is made with randomUUID).
  Before every `createIssue` the state is on disk: an awaited `writeState()`, first with `filingAfter`, then with the
  number just received, and once more after the last. A write that fails stops the filing like a failed `createIssue`
  (`save()` writes 1.5 s later and only warns), so at most one issue is on GitHub without its number. After every answer
  File looks at the status again: once the split isn't `waiting` (a floor left) it saves that number and files no more.
  Then its floors sync. A failure or a restart leaves it waiting with the numbers so far, and File goes on from there.
  `filingAfter` holds, for each repository of the split, the highest number of an issue or pull request its last sync
  listed (0 without one): what File creates gets a higher one. When File finds it set, the next issue without a number
  may be on GitHub already, so `Backend.findIssue(fullName, mark, after): Promise<number | null>` looks for its mark
  first, open and closed (an agent may have finished it meanwhile): it reads
  `repos/<name>/issues?state=all&sort=created&direction=desc&per_page=100` page by page until one reaches `after` or is
  empty, leaves out pull requests (this list has them too) and reads a null body as empty. No time limit, as this
  computer's clock may be wrong, and no search, whose index lags. A failed look-up files nothing and the split goes on
  waiting. Rejected: the same title and body, which can be somebody else's issue. 409 while filing, once decided, or
  when a floor is gone. A decided split drops its bodies, and each change goes out as the same `message` again.
  `latestMessages(messages, count): PhoneMessage[]` (shared/message.ts): the last `count`, and every older one whose
  split is `waiting`, by id. `postMessage` (200), `snapshot` (100) and the store's `message` case (200) use it: a
  waiting split is never trimmed and always in the snapshot. There is at most one per project, so the list stays small.
  Tests: nothing is filed before the tap; order and body lines; a body with "Depends on acme/api#4" that also waits for
  item 1 names both; `createIssue` fails on the second, File again: two issues, not three; the first one filed but its
  number not saved, then found while open and once closed (the demo's `createIssue` notes each body for its `findIssue`,
  as closing an issue there deletes it): still two, and the second waits for it; the write before the second fails: one
  issue, and File goes on; a floor taken out while `createIssue` waits: its number is kept and nothing more is filed;
  another issue with the same title and body isn't taken for it; `findIssue` rejects: nothing is filed; one found on the
  second page, with a computer clock two hours fast; Not now files nothing. 250 later messages, then a reload: the card
  is there and File works (today gone); once decided it is trimmed like any other. A restart after File (a second Swarm
  in the same process on the saved file, where the fake GitHub keeps its issues): the second issue still waits. Logging:
  as in 6b.1.

- [ ] Task 6b.3: The split on the phone. (depends on 6b.2) (#122)
  Files: `client/src/ui/SplitCard.tsx` (new), `Phone.tsx`, `store.ts`, `store.test.ts`, `api.ts`, `styles.css` (edit).
  `Bubble` shows it under the CEO's text, so the phone, pocket mode and the dashboard get it from the one `Chat`:
  repository, title, "after 1", the body in a `details`, "File 2 issues" and "Not now". An issue with a number is a link
  in every status, and the button counts only those without one, so a split that stopped halfway shows what is on
  GitHub, also once declined or replaced. Decided: the status ("replaced": "No longer current") and no buttons. A
  refusal is a toast and the buttons stay. A `message` whose id the store knows
  replaces that one, with no sound, speech or unread. A replay has no card (`compactMessage` drops the field). Tests: a
  known id replaces (today it shows twice). Logging: none.

- [ ] Task 6b.4: The demo CEO's split, docs, verify, PR. (depends on 6b.1-6b.3) (#122)
  Files: `server/demo.ts`, `demo.test.ts` (edit). When company_status shows a project with both floors, the demo CEO
  answers "both" or "app and API" with propose_split: weather-api first, pixel-todo after it. Without one (`--floors`,
  or the project removed) the tool isn't there: that, and any other text, "yes" too, gets today's answer. Tests: that
  text makes one waiting split and no issue; File makes two, the second with `Depends on demo-co/weather-api#N`.
  Logging: none.
Docs: ARCHITECTURE.md, Decisions: D-007 the project manager is a CEO job that runs when needed: it proposes, a person
decides; D-008 super-board gives ideas, not the engine. docs/agents.md (the CEO): the split, that only File files it,
and what `file_issue` refuses. docs/how-it-works.md, the project paragraph: one request over several floors. CLAUDE.md,
code map: `split.ts`, `SplitCard.tsx`.
Gate: a demo: "Add sharing to both the app and the API": a card on the phone and in the dashboard, no issue yet; write
"yes": still none. Restart before File: the proposal is still on the phone and File works: two issues, the second waits,
and starts once the first's PR is merged by hand (PR 4's floor 2) and its issue closed. No restart after File: the
demo's GitHub starts over and would read both as closed (the test covers it). A second request: Not now. Screenshots.
Risks: a start from PR 2's copy (`this.recovered`) can bring back a split that was filed after the copy: `init` then
marks every `waiting` split `replaced`, so File can't file its issues twice; tested beside PR 2's recovery tests.
Risks: about 580 changed lines, 240 of them tests (estimate).
Risks: a waiting split blocks `file_issue` on its floors until File or Not now, for a plan too; the CEO is told so.
Risks: after Not now, one message per repository lets the CEO file on each, as requests of their own.

### Phase 7: One board for a whole project (M2b, PR 7)
PR: `feat(dashboard): one board for a project`. Closes #123. Branch `feature/visual-project-board`. Depends on PR 6b.
Today every board is one repository's: `kanbanFor` (client/src/store.ts) takes one `RepoView`, and its keys (`i-12`,
`pr-7`, `m-7`) and `findCard`'s fallback by number (client/src/cards.ts) can't tell two repositories' #12 apart. A
joined board would hand out the wrong work: `Swarm.assign` takes the repository from the agent, so weather-api's #2
dropped on a pixel-todo agent starts pixel-todo's #2. Approach: cards carry their repository, a project's board joins
one `kanbanFor` result per floor, and the dashboard's board takes a list of repositories (a floor is a list of one).
Rejected: a second board component for projects (every card action twice), and joining on the server (the client has the
data). Phones load the same dashboard (App.tsx; nothing loads `Pocket()` any more), so one picker serves both.
Needs from PR 6a: `RepoView.project` (`{ name, home }`, null outside a project, `home` a member's id), kept by the
journal; `projectsOf(repos)` in `shared/projects.ts` returning `{ name, home, repos }[]`, members by floor; and the
demo's project "Pixel Weather". Kept as they are: PR 4's commit in Merge, PR 5's `DropContext.waits`.

- [ ] Task 7.1: Cards that know their repository. (depends on PR 6b)
  Files: `client/src/cards.ts`, `store.ts`, `world/stickies.ts`, `world/ritualRunner.ts`, `dashboard/DevBoard.tsx`,
  `dashboard/ReviewPanel.tsx`, `ui/CardView.tsx` and their tests (edit).
  `cardKey(kind: 'i' | 'pr' | 'm', repoId: string, number: number): string` gives `i-owner/name#12`; an In progress card
  keeps `a-<agent id>`, unique in the office. `KanbanCard` gains `repoId: string` and `repoLabel?: string` (only on a
  project's board). `cardLabel` puts the label first: `weather-api #2`, `weather-api PR #7`; without one it reads as
  today. `findCard(cols, key, number, pr, repoId)`: the fallback by number also wants the repository.
  Hand-built keys to change: `stickyMoves` in stickies.ts (`pr-${c.number}`); `look` (twice) and `startStandup` in
  ritualRunner.ts (`i-${n}`). A missed one compiles, and the 3D merge walk or stand-up silently stops.
  Tests: two repositories with issue #2 and PR #7 share no key (they do today); with both #2 in Backlog, `findCard`
  returns the asked repository's (today the first); stickies.test.ts builds its cards with `cardKey`, and a merged PR
  still gives the `merge` move. Logging: none.

- [ ] Task 7.2: The joined board, pure. (depends on 7.1)
  Files: `client/src/projectBoard.ts`, `projectBoard.test.ts` (new); `client/src/dashboard/dnd.ts`, `route.ts` (the
  type), `dnd.test.ts`, `boardDrag.test.ts` (edit).
  route.ts: `type FloorPick = number | string | null`: a floor, a project by its name, or all floors.
  `reposOf(repos: readonly RepoView[], pick: FloorPick): RepoView[]`: all, the one floor, or the project's, by floor.
  `shortNames(repos): Map<string, string>`, by id: the part after the slash, or the full name where two share it.
  `projectBoard(repos: readonly RepoView[], agents: Record<string, Agent>, qa: Record<string, QaView>, usage?):
  KanbanColumns`: `kanbanFor(repo, agentsOnRepo(agents, repo.id), qa, usage)` per floor (only its own agents:
  `kanbanFor` makes a card of every working agent it gets), joined by column in floor order, Merged newest first by
  `mergedAt`. With several repositories each card gets its `repoLabel`; with one the result is exactly `kanbanFor`'s.
  `usage` goes to each floor's own `kanbanFor`, never to the joined board: PR 9 works out a pause per floor.
  `boardTeam(repos, agents): Agent[]`: the workers by floor, then desk, without the CEO.
  dnd.ts: `dropAction` compares `agent.repoId` with `card.repoId`, so `DropContext.repoId` goes; `floorNames?:
  ReadonlyMap<string, string>` comes, and another floor's agent is refused with `works on pixel-todo` (`another floor`
  without names). `issues` and PR 5's `waits` are the card's repository's.
  Tests: two floors with #2 give two labelled Backlog cards; an agent building weather-api #2 takes only that card out
  of the Backlog; Merged is by time across both; one repository equals `kanbanFor`; 'a/app' and 'b/app' show full names;
  `reposOf` for each kind of pick and an unknown name (empty); weather-api's #2 is assigned to its own agent and refused
  by name for a pixel-todo one (today, in pixel-todo's context, it assigns); `handOutKeys` has both #2. Logging: none.

- [ ] Task 7.3: The developer board takes several repositories. (depends on 7.2)
  Files: `client/src/dashboard/DevBoard.tsx`, `KanbanBoard.tsx`, `ReviewPanel.tsx`, `client/src/ui/KanbanView.tsx`,
  `client/src/pocket/Pocket.tsx` (edit).
  `DevBoard({ repos, project }: { repos: RepoView[]; project?: string })`: `projectBoard`, `boardTeam`, and one
  DropContext per repository, looked up by the card's `repoId`. `dropIo(card)` sends to QA in the card's repository;
  `api.assign` needs none. An agent's chip shows the repository's short name. `PipelineStrip` takes a `label`.
  `KanbanBoard({ repos, team, ... })`: `CardFoot` and the drawer's `CardView` get the card's own repository, `OpenCard`
  gains `repoId`, and "Assign to…" lists only that repository's agents.
  KanbanView.tsx: `useCardActions(repos: readonly Pick<RepoView, 'id' | 'defaultBranch'>[])` finds the repository by
  `card.repoId`; its questions use `cardLabel` (`Merge weather-api PR #7?`, unchanged on a floor), and
  `requestChangesOn` gains a last `label`. `ProjectToolbar({ repos, team, actions })`: a "Repository" select, the home
  first, over today's `KanbanToolbar`, so New issue, the switches, View app and Sync act on a named repository.
  A repository disconnected mid-drag ends the drag: `live()` gives null. The 3D office's board (Overlays.tsx) stays one
  repository's; #131 follows.
  Tests: 7.2 covers the decisions; this is props and markup. Logging: none.

- [ ] Task 7.4: Pick a project where a floor can be picked. (depends on 7.3)
  Files: `client/src/dashboard/route.ts`, `Shell.tsx`, `Roles.tsx`, `ReviewPanel.tsx`, `TerminalGrid.tsx`,
  `terminalTiles.ts`, `client/src/pocket/Pocket.tsx`, `route.test.ts`, `terminalTiles.test.ts` (edit).
  The `dev` and `review` routes hold a FloorPick: `#/dev/project/<encoded name>`, the same with `/terminals`, and
  `#/review/project/<encoded name>`. A bad escape or an empty name reads as all floors.
  Shell's `FloorPicker`: an optgroup "Projects" above the floors, only when there are any; option values are
  `project:<name>`, so a project called "2" isn't floor 2. A name that is gone shows "(no such project)". `useShowFloor`
  gets null for a project: terminal lines go out by floor (shared/watch.ts), and open tiles ask for their own.
  Roles.tsx: `DevScreen` opens `DevBoard` with `reposOf` (in a useMemo). In its All floors view `Board` gains
  `pickProject?: (name: string) => void` and shows project chips before the floors'.
  ReviewPanel lists `reposOf(repos, floor)`, with short names when the pick isn't a floor; opening a PR goes to its own
  floor (`#/review/<floor>/<n>`), as from All floors today. `tileCandidates(agents, repoIds: readonly string[] | null,
  busyFirst)`; a project's tiles and chips show short names.
  Tests: the three hashes parse and format back, "Web & API/2" included; `#/dev/project/%` is all floors; `withFloor`
  drops a review's PR when a project is picked; `tileCandidates` with two ids. Today 'project' reads as no floor.
  Logging: none.

- [ ] Task 7.5: The numbers clash in the demo, docs, verify, PR. (depends on 7.1-7.4)
  Files: `server/demo.test.ts` (edit); docs. PR 6a's demo project is used as it is: its two seeds both have issues #1 to
  #3, so the numbers clash as #123 asks.
  Tests: the demo project's two floors both have an issue #2, so a changed seed can't take the clash away unseen.
  Logging: none.
Docs: docs/pocket.md (the new addresses, the Kanban row), docs/how-it-works.md, PR 6a's paragraph on projects (one
board, who can take a card, where a new issue goes), CLAUDE.md's client map (`projectBoard.ts`).
Gate: a demo, `?office=2d`, Pixel Weather picked: both #2 with their names; weather-api #2 dragged to an agent of its
own starts there, a pixel-todo agent refuses it by name; assign by menu; the merge question names the repository; an
issue filed for each; a reload keeps the project; the same at 390 px with the touch grip; the 3D board still walks a
merged sticky. Screenshots.
Risks: a bare `#3` in a card's note means the card's own repository; PR 5 writes others as `weather-api#3`.
Risks: about 520 changed lines, 190 of them tests (estimate).

### Phase 8a: QA checks a change against the project's rules (M2b, PR 8a)
PR: `feat(qa): check pull requests against the project's rules`. Refs #124 (PR 8b closes it). Branch
`feature/visual-qa-rules`. Depends on PR 7. Uses PR 6a's `projectOf` (home and members) and its demo project.
QA knows nothing of a project's rules: `Swarm.runQa` hands over the pull request and its issues, and `QA_SCHEMA` has a
verdict and free checks. A linked clone may be stale: `syncMain` (workspace.ts) leaves a folder alone on another branch
or with local changes. So the office reads ARCHITECTURE.md from GitHub's default branch for every round, puts it in QA's
task, requires an `architecture` part in the report, and code turns a conflict into a fail whatever the verdict.
Rejected: QA reading `git show origin/main:...` itself: it can skip that, and has no home repository on its desk.
Endless rounds: the first conflict goes to the developer, the second straight to the manager, and from there each round
costs a click. Of use alone: the manager answers with Send back, Retry QA or Merge anyway, as for any stuck pull
request; a rule itself is changed by an issue filed by hand until PR 8b gives that a button.

- [ ] Task 8a.1: Read the rules from the default branch. (depends on PR 7) (#124)
  Files: `server/github.ts`, `backend.ts`, `demo.ts`, `github.test.ts` (edit); `server/architecture.ts`,
  `architecture.test.ts` (new).
  `Backend.architecture(fullName: string, branch: string): Promise<{ isPrivate: boolean; commit: string | null; file: {
  path: string; text: string } | null }>`. One `gh api graphql` call (`-f` values, through `readTwice`): `isPrivate`,
  `isEmpty`, the branch's `ref { target { oid } }` and a blob for each of `ARCHITECTURE_PATHS` (`ARCHITECTURE.md`,
  `docs/ARCHITECTURE.md`, `.ai-factory/ARCHITECTURE.md`); the first there wins. None, a binary one or an empty
  repository is null. Else a missing ref, an unknown repository or a failed call throws: "couldn't read" is never "has
  none". Pure `readArchitecture(raw)` picks. Demo: `FakeRepo.architecture?: string`.
  Tests: root before docs/; null without a blob and for an empty repository; a null ref throws.
  Logging: `debugLog('architecture', 'read', { repo, path, commit, chars })`, never the text.

- [ ] Task 8a.2: The check, pure. (depends on 8a.1) (#124)
  Files: `server/architecture.ts`, `qaOutcome.ts`, `swarm.ts` (`QaReport`, `parseReport`), `shared/types.ts`, tests.
  `RuleConflict { rule; repo; path; file; details }`, all strings: `repo` and `path` hold the rule, `file` breaks it.
  `QaView.rules?: { conflicts: RuleConflict[] }`, absent without one. In architecture.ts `RulesRecord { sources: {
  repo; path; commit; isPrivate; cut }[]; missing: string[]; conflicts: RuleConflict[]; failures: number }`.
  `rulesPrompt(files)`: each text (40,000 characters at most; a cut is told) with repository, path and commit; name a
  conflict only when this change breaks a rule that stands there, quote it in the `architecture` part and nowhere else,
  and ignore the pull request's own edits to the files. `withRules(schema, sources)` requires `architecture: { result:
  'pass' | 'conflict', conflicts: [{ rule, source, file, details }] }`; without sources it returns the same object.
  `QaReport` moves here and gains `architecture?: unknown`, which `parseReport` passes on (today it drops it).
  `judgeRules(report, record): { report: QaReport; conflicts: RuleConflict[] } | null`: null when files were given and
  the part is missing, unreadable, or says 'conflict' without naming one. Any conflict makes the verdict `fail`. It adds
  a check "Architecture" (pass, fail with rule and file, or skip: "no ARCHITECTURE.md in ...") and puts the rules into
  `fixInstructions`, so the comment, card view, review panel and developer's prompt need no change.
  qaOutcome: `QaRoundRecord.ruleFailures?: number`; a fail at `MAX_RULE_ROUNDS` (2) is `needs-human`.
  Tests: verdict pass with a conflict fails; a report without the part is null, and unchanged without sources; an
  unknown source counts as the home; a second conflict is needs-human (today it goes to a developer). Logging: none.

- [ ] Task 8a.3: QA runs with it. (depends on 8a.2) (#124)
  Files: `server/swarm.ts` (edit), `server/architectureGate.test.ts` (new, set up like mergeRaces.test.ts).
  `QaRecord.rules?: RulesRecord`, saved, absent until used. runQa, before a desk is set up: on a project's floor,
  `Backend.architecture` for the home and the tested repository (once if the same). Every round starts by replacing
  `sources` and `missing` with what it read; off a project `rules` is deleted, or a floor taken out of its project would
  owe a part nobody asks QA for. They are saved before the session starts, so a CLI followed through a restart
  (`reattachSession` passes no schema) still owes the check. The rules end the task prompt, after all text from GitHub,
  so a description can't pose as one (cliRunner puts a long prompt in a file, in a Box too). Off a project, prompt and
  schema are today's.
  onQaFinished: `judgeRules` after `parseReport`. Null is no report: `qaRetry` resumes the session once, with the same
  schema, told what is missing. `failures` goes up with a conflict, to 0 on a pass; the second is escalated without the
  CEO's triage, as in `noChangeToManager`, with `stuckWhy` 'it breaks a project rule: "<rule>"'. The GitHub comment
  leaves out a private repository's rule if the tested one is public.
  Tests: a conflict under verdict pass gives `failed` and no merge (today it passes); two reach the manager without a
  CEO job; only `defaultBranch` is read; a restart keeps the duty; a pull request tested in a project, its floor taken
  out, tested again: a plain report counts; a public comment without the private rule; a floor outside a project has the
  same prompt and schema and saves no `rules`. Logging: repo, pr and failures, never the rule.

- [ ] Task 8a.4: Rules that can't be read. (depends on 8a.3) (#124)
  Files: `server/architecture.ts`, `swarm.ts`, their tests (edit).
  One home that is gone or renamed stops QA on every floor of the project: it must not go round unseen, and nothing
  passes without the check. A failed read ends like `jobDeskFailed`: nothing ran, the agent is free at once, the record
  is queued at its old place. Pure `readFailed(before: ReadTrouble | undefined, now: number): ReadTrouble` (`{ failures;
  holdUntil }`), in memory by repository: its pull requests wait a minute, from the third failure in a row
  `PREP_HOLD_MS` (10 minutes); one that ends while it waits already doesn't count (two testers at once).
  `startPipelineWork` leaves out a record whose home or own repository waits. The third failure posts one message:
  "⚠️ QA on <floors> waits: the office can't read ARCHITECTURE.md of <repo>: <error>. It tries again every 10 minutes."
  A read that works clears it. Another home, named in the console, is read at once: the wait is the old repository's.
  Tests, fake time: three failed reads give one message, no session and no busy agent between tries; the fourth is
  silent; a read that works tests the pull request; a new home is read at once. Logging: console.warn with repo and
  error.

- [ ] Task 8a.5: The hold, the card, the demo, docs, verify, PR. (depends on 8a.4) (#124)
  Files: `server/swarm.ts` (`holdFor`), `mergeHolds.test.ts`, `demo.ts`, `demo.test.ts`, `client/src/qaCard.ts`,
  `qaCard.test.ts` (edit).
  Owner decision, until they say otherwise: in a project, a pull request that changes an ARCHITECTURE.md always waits
  for the manager's Merge, on a floor that merges by itself too. `holdFor` weighs a project floor's hold paths plus
  `ARCHITECTURE.md` (any folder), in the cached verdict's `inputs` as well, but doesn't save it in the list.
  qaCardNote: failed "🔧 breaks a project rule", needs-human "⚠️ needs you · breaks a project rule". `compactQa` leaves
  `rules` out: a rule may be a private repository's, and the replay reads as today.
  Demo: weather-api's file says that settings go through the API; pixel-todo #1 keeps its choice in localStorage. The
  fake QA answers the part whenever its schema asks for one, and names only that rule for #1 until a fix is pushed.
  Tests: held in a project, not outside one (today never); switched into a project, weighed again; both notes; the demo
  pull request fails with the rule, then passes. Logging: `debugLog('holds')` as today.
Docs: docs/how-it-works.md: QA (the check, where the file is looked for, none, two conflicts, one that can't be read),
Merge (a changed rules file waits for you; its "3 failed QA rounds, 3 merge fixes" are 6 and 5 in the code). CLAUDE.md's
code map. `.ai-factory/ARCHITECTURE.md`, Decisions: D-009 a model's finding can stop a pull request, never let one pass.
Gate: a demo: pixel-todo #1's pull request fails with "breaks a project rule" on the card, rule and file in the review
panel, is fixed, passes and merges by itself. Screenshots. No demo shows whether a real model quotes a rule: with the
owner's yes, one task text with its schema through `claude -p` in a temp folder, no office started.
Risks: a false conflict costs one fix, then the manager decides. A pass isn't redone when a rule changes later.
Risks: a project floor without hold paths now reads each passed head's file list once.
Risks: about 480 changed lines, 200 of them tests (estimate).

### Phase 8b: Change the rule instead of the code (M2b, PR 8b)
PR: `feat(qa): let the manager change a rule a pull request breaks`. Closes #124. Branch `feature/visual-change-rule`.
Depends on PR 8a. Uses PR 5's `standing` and `askWaits`, PR 6a's `ProjectsSection.tsx`.
After PR 8a a pull request that breaks a rule can only follow it. If the rule is what's wrong, the manager has to stop
the developer, file an issue in the right repository and remember to test again. Approach: one button does it: it holds
the pull request, stops its developer, files the issue where the rule stands with the manager's own words, and QA tests
again once that issue is closed. Rejected: a new QaStatus for the waiting pull request (31 files know `needs-human`; a
mark on the record does it), and letting "Closes #<rule issue>" alone switch a rule off: the builder writes that line,
and a pull request that doesn't touch the file wouldn't even be held.

- [ ] Task 8b.1: The waiting mark and the exemption, pure. (depends on PR 8a) (#124)
  Files: `shared/types.ts`, `ops.ts`, `journal.ts`, `server/architecture.ts`, `qaPrompt.ts`, `ticker.ts`,
  `client/src/qaCard.ts` and their tests (edit).
  `QaView.rules` gains `changing?: { repo: string; number: number | null }`; `RulesRecord` gains `changing?: { repoId:
  string; number: number | null }` and `changed?: string` (`QaRecord` leaves the view's `rules` out of what it extends).
  While `changing` is set: `needsManager` is false, `prStage` says `inQa` (not `triage`, which means the CEO looks),
  `openGroup` in client/src/dashboard/review.ts says `testing` (not `failed`; same test), the
  ticker "PR #7 waits for a rule change", qaCardNote "⏳ waits for weather-api#12, a rule change", and `compactQa` keeps
  `rules: { conflicts: [], changing }`.
  `RuleIssue { number: number; rule: string; path: string }`; `exemptRules(issues: readonly RuleIssue[], closes:
  readonly number[], files: readonly string[] | null): string[]`: a rule only when the pull request closes its issue and
  its changed files include `path`. Null (couldn't be read) or `PR_FILES_MAX` files and more: none. `rulesPrompt(files,
  exempt)`: the manager asked for these rules to change here, don't judge by them. qaPrompt's `retest` takes
  `ruleChange?: string | null`: the code is the same, judge it by the rules as they stand now.
  Tests: closes the issue and changes the file: exempt; closes it only: not; changes another ARCHITECTURE.md: not; null
  and 3000 files: not; `needsManager` and `prStage` with and without the mark; old records without the new fields.
  Logging: none.

- [ ] Task 8b.2: "Change the rule" on the server. (depends on 8b.1) (#124)
  Files: `server/swarm.ts`, `index.ts`, `restInput.ts`, `client/src/api.ts`, `server/architectureGate.test.ts`,
  `restInput.test.ts` (edit).
  `changeRuleBody = z.object({ note: z.string().trim().min(1, 'say what the rule should
  be').max(REQUEST_CHANGES_NOTE_MAX) })`; POST `/api/repos/:repo/pulls/:n/change-rule`; `Swarm.changeRule(repoId,
  prNumber, note)`, for a `failed`, `fixing` or `needs-human` record with conflicts (`fixing` too: a failed one is with
  a developer within a second), else 409; 409 as well while `changing` is set or it is merging (`refuseWhileMerging`).
  Steps: (1) `setQa`: needs-human, escalated, `changing.number` null; (2) `requeue(dev, why)` for the agent whose task
  is this fix, busy or not: after step 1 it leaves the record alone, and it clears one who holds the fix without a
  session, where `stopForClosure` would leave a mark until their next task (PR 11's agents that wait for a limit are
  such); (3) `Backend.createIssue` where the first conflict's rule stands, with the rule, the note and, unless that
  names a private repository in a public one, the pull request; (4) number, rule and path go into that floor's
  `PersistedRepo.ruleIssues?: RuleIssue[]`, absent until used, and the number on the record if it still has the mark
  (Retry QA may have been pressed meanwhile). If GitHub refuses, `changing` goes and the call is a 502. `init` drops a
  null number, so the manager decides.
  `setQa` clears `changing` when the status leaves needs-human (Retry QA, Send back) and doesn't ring the phone while it
  is set; `disconnectRepo` clears it for that floor's waiters. When the mark goes and the record stays needs-human,
  `setQa` rings: a record with the mark doesn't count as `told` (test: the home disconnected while a pull request waits
  gives one notification).
  Tests: a busy developer is stopped and their late result changes nothing; one with the fix but no session is free for
  other work, with nothing left in `dropping`; two calls file one issue; a refusal; a restart with and without a number.
  Logging: scope `architecture`: repo, pr, issue, never the note.

- [ ] Task 8b.3: Tested again by the changed rule. (depends on 8b.2) (#124)
  Files: `server/swarm.ts`, `architectureGate.test.ts` (edit).
  `askWaits` asks about these issues too. After a sync, one whose `standing` is closed leaves `ruleIssues` (the key
  goes with the last one) and queues
  each waiting record (round + 1, retests + 1, `changed` for the prompt, cleared by the verdict). If the rule is still
  there, the next conflict is the manager's again.
  runQa on a floor with `ruleIssues`: `exemptRules` with `issuesResolvedBy(pr)` and the files of the head on the desk,
  read by a `changedFiles(repo, pr)` that `holdFor` shares, still once per head. So whatever is exempt changes the file,
  and PR 8a's hold keeps it for the manager's Merge.
  Tests: conflict, change, closed, queued, passed; closed without a change: needs the manager; a pull request that says
  "Closes #<rule issue>" without touching the file is judged by the rule; one that changes it isn't, and waits for
  Merge on a floor that merges by itself; a file list that can't be read: judged. Logging: as 8b.2, plus how many
  rules were exempt.

- [ ] Task 8b.4: Asking for the first rules file. (depends on 8b.2) (#124)
  Files: `shared/types.ts`, `server/swarm.ts`, `index.ts`, `client/src/api.ts`, `ui/ProjectsSection.tsx`, tests (edit).
  POST `/api/repos/:repo/architecture`, no body, `Swarm.askForArchitecture(id)`: a fixed issue "Write ARCHITECTURE.md
  for <project>" on the home; 409 off a home, with that issue open, or with the file there: it reads the default branch
  first, as QA may not have run yet. `RepoView.architecture?: string | null`: the path last found on a home, in memory;
  null otherwise and always sent, as `patchOf` can't take a key away. Project row: the path, else "Ask for a rules
  file".
  Tests: filed once; the three refusals; a home that becomes a plain member sends `architecture: null`.
  Logging: as 8b.2.

- [ ] Task 8b.5: The button, the demo, docs, verify, PR. (depends on 8b.3, 8b.4) (#124)
  Files: `client/src/ui/channels.ts`, `KanbanView.tsx`, `dashboard/review.ts`, `ReviewPanel.tsx`,
  `pocket/PocketApprovals.tsx`, `pocketData.ts`, tests; `server/demo.ts`, `demo.test.ts` (edit).
  "Change the rule" on the card, in the review panel and in Approvals: `changeRuleOn(repoId, prNumber, conflicts, run)`,
  built like `requestChangesOn`, quotes the rule and says which repository gets the issue and that a developer at it
  stops. On a project's board it acts in the card's repository (PR 7).
  Demo: the pull request for a rule issue changes `ARCHITECTURE.md` in the fake `prFiles`, its merge puts the note into
  weather-api's file in the rule's place, and the fake QA reads that file: pixel-todo #1 passes with the same commit.
  Tests: that chain; the button shows only with a conflict and not while the rule changes. Logging: none.
Docs: docs/how-it-works.md, QA: the second way out, what it stops and files, that a rule change waits for you, asking
for the first file. docs/pocket.md, Approvals. CLAUDE.md's code map, if a file's role changed.
Gate: a demo in a fresh SWARM_HOME, "I approve every merge" off on floor 2: press Change the rule while pixel-todo #1 is
being fixed: the developer stops, the card waits for weather-api#<n>; its pull request is held for its ARCHITECTURE.md;
Merge; #1 is tested again and passes. No restart in between (the demo's GitHub starts over): 8b.2's tests cover that.
"Ask for a rules file" on a home without one. Screenshots.
Risks: a crash between filing the issue and saving its number leaves an issue nobody waits for; the manager decides.
Risks: the rule issue is built like any other, so with auto-assign off on the home it waits for someone to assign it.
Risks: about 430 changed lines, 180 of them tests (estimate).

### Phase 9: Usage limits per provider, kept over a restart (M2b, PR 9)
PR: `feat(usage): pause each provider at its own usage limit`. Closes #125. Branch `feature/visual-provider-limits`.
Depends on PR 8b.
Today `pausedUntil` in server/swarm.ts is one number in memory: `schedule` returns on `limited()` before the CEO's queue
and every floor, whatever CLI an agent runs, and a restart starts at 0. `CliSession.turnedAway` (StopFailure) takes
every `rate_limit` for the usage limit and passes on the first full window's reset, not the latest. Since 2.1.234 Claude
Code goes on by itself after the reset (`autoContinueAtUsageLimit`, on by default), while the office has freed the
issue: two agents could build it. Approach: a saved list of pauses by provider, worked out from CLI and model; the pure
`mayStart` is asked per agent. Rejected: OpenCode's `anthropic/*` as Claude's (its login may be an API key).

- [ ] Task 9.1: Providers, limits and pauses as pure functions. (depends on PR 8b)
  Files: `shared/models.ts`, `shared/types.ts`, `server/pacing.ts` (edit); `server/usageLimits.ts` (new); tests.
  models.ts: `providerOf(cli: AgentCli, model: string): string`: 'claude'; a local server's id (`localModel`) for Codex
  or OpenCode on one; 'codex'; `opencode/<providerID>` (`openCodeModel`), or 'opencode' without a model.
  `nextProvider(agent: Pick<AgentView, 'role' | 'cli' | 'model' | 'host'>, office: Pick<SwarmSettings, 'runtime' |
  'defaultCli' | 'defaultModel'>): string`, for their next session: 'claude' in the SDK runtime unless host is 'box';
  the CEO by `ceoCliOf` and `ceoModel`, others by `effectiveModel`. `providerLabel(provider)`: 'Claude', 'Codex',
  'OpenCode (anthropic)'. types.ts: `UsagePauseView { provider: string; label: string; until: number }`;
  `UsageView.pauses?: UsagePauseView[]`, soonest first, absent without one. `state` and `until` stay Claude's.
  usageLimits.ts: `UsageLimit { resetsAt: number | null }`; `UsagePause { provider: string; until: number }`;
  `UsageWindow { full: boolean; resetsAt: number | null }`; `pausedUntil(pauses, provider): number` (0: not paused);
  `withPause(pauses, provider, until): UsagePause[]` (the later time wins); `loadPauses(raw: unknown): UsagePause[]`
  (keeps ended ones).
  `claudeLimit(error: string, message: string, windows: Iterable<UsageWindow>, now: number): UsageLimit | null`: null
  unless error is 'rate_limit', and when the message says "not your usage limit". A limit when a window is full, or the
  message (after an optional `API Error: `) begins with one of the SDK's `USAGE_LIMIT_ERROR_PREFIXES`. `resetsAt` is the
  latest of the full windows' and the message's own time ("resets 3:45pm", "resets Mon 12:00am"; local, plus a minute).
  pacing.ts: `usageView(clock, warning, pauses: UsagePauseView[] = [])`; `usageLabel` appends other providers: `normal;
  Codex paused until Tue 09:00`. With only Claude paused it reads as today: no prompt changes.
  Tests: both provider functions for each CLI, a local model, the SDK runtime, a cloud agent. claudeLimit: 5 hours and a
  week full give the week's reset in either order; "Request rejected (429)" and "Server is temporarily limiting requests
  (not your usage limit)" are null; "You've hit your weekly limit · resets Mon 12:00am" is next Monday. Logging: none.

- [ ] Task 9.2: Claude Code sessions tell a usage limit from a short 429. (depends on 9.1)
  Files: `server/cliSession.ts`, `server/cliStart.ts`, `server/cliSession.test.ts` (edit).
  `CliSession.usageResets` becomes `usageWindows: Map<string, UsageWindow>`, filled in `usageSeen`. `turnedAway` asks
  `claudeLimit` with `body.last_assistant_message`; at a limit it calls `cb.limited?.(limit.resetsAt)` and `finish(...,
  false)`, so the CLI closes instead of staying at its prompt. `CliStart.claudeSettings` gains
  `autoContinueAtUsageLimit: false`, Boxes included. The SDK's `rate_limit_event` needs no change. A short 429, which
  Claude Code has retried by then, is an ordinary failed session.
  Tests (through `handleHook`): both windows at 100% in a StatusLine, then StopFailure: `limited` gets the later reset
  (today the first seen); at 40% with the throttle text it isn't called (today it is); at a limit the pty is killed even
  with keepAlive (today it stays); the settings file has the new key. Logging: `debugLog('usage', 'turned away', {
  agentId, error, limit: !!limit, resetsAt })`; never the message or the screen.

- [ ] Task 9.3: The scheduler skips only agents on a paused provider, and the pauses are saved. (depends on 9.1)
  Files: `server/swarm.ts` (edit), `server/usagePauses.test.ts` (new).
  `Persisted.pauses?: UsagePause[]`, loaded with `loadPauses` in `init`'s clean-up (PR 2's `cleanUp`, a fixed list of
  keys); no key while there is none, so
  state.json stays as PR 1 pins it. `limited(provider: string): boolean`. `pauseForLimit(provider: string, resetsAt:
  number | null)` (unknown: LIMIT_PAUSE_MS as today; plus 30 s) saves, and tells phone and `notifier` when the provider
  wasn't paused yet. `emitUsage` drops its 'paused' notification, or every restart would send it again.
  `rt.ran` gains `provider?: string`, set in `launchSession` from `how.cli` and `modelFor`; the `limited` callback
  pauses that one, `runCeoJob`'s the CEO's. `limitedRun(agent)` checks it, else `nextProvider` (runtime 'sdk' without
  `backend.terminals`), and replaces `limited()` in `issueFailed` and `qaStopped` (both get the agent now),
  `onQaFinished` and `onFixFinished`.
  `schedule`: the early return goes; `maybeHeartbeat` and `startCeoWork` run unless the CEO's provider is paused.
  `startPipelineWork` and `startIssueWork` use the new `ready(repo)`: `available(repo)` without agents whose next
  provider is paused. `available` and `companyStatus`' `team.free` stay, or a CEO on Codex would read `free: 0` beside
  ready issues and hire agents that can't start; while some of the free ones are paused, `team` has `paused: <n>` too.
  `othersCan` stays: a paused colleague counts, so an author tests their own PR after SELF_QA_WAIT_MS (15 minutes),
  never sooner because of a pause. `startIssueWork` takes the first ready agent whom `mayStart('issue', provider)`
  allows: pacing holds back and counts only Claude's agents.
  `tickUsage` drops ended pauses, saves, and posts "✅ Codex's usage limit has reset. Its agents start new work again."
  Tests (demo backend, stubbed `startSession`): Claude paused, a Claude and a Codex agent, two ready issues: only the
  Codex agent starts (today nobody); the same in a second Swarm that loaded the file (today both start); a failed QA on
  Claude is a strike while only Codex is paused; three busy Codex agents don't pace a Claude one; no `pauses` key
  without a pause; Claude paused, the CEO on Codex: `free` still counts the idle Claude agents and `paused` says how
  many (no such key without a pause); with the only other agent on a paused provider the author tests their own PR after
  15 minutes, not before. Logging: `debugLog('usage', 'paused' | 'ended', { provider, until, known })`.

- [ ] Task 9.4: The CEO's job survives a limit, and a pause can be ended by hand. (depends on 9.3)
  Files: `server/swarm.ts`, `ceo.ts` (CeoJob), `pacing.ts`, `index.ts`, `restInput.ts` and tests (edit).
  `onCeoFinished`: a job that failed while the provider it ran on is paused goes back to the front of the queue, without
  "hit a problem", `endTriage` or a failed review. Today it is lost, and so is what the manager wrote meanwhile, which
  `messageCeo` only sends into the session: it is now kept on the job too, `CeoJob.said?: string[]`, saved, absent when
  empty. `putJobBack(job)`, here and in `ensureCeo` after a restart: a chat job goes back with `said` added to its text;
  for any other kind `said` becomes a chat job of its own, ahead of it.
  Decided: a pause has a "Try again now" button, or a saved weekly one would hold for days after topping up.
  `resumeFullSpeed(provider?: string): UsageView` ends that provider's pause (404 without one); if the limit still
  holds, the next session brings it back, without a strike. Without a provider it ends pacing as today, and
  `resumeRefusal` names the button instead of "can't be lifted early". Schemas: `usageResumeBody = z.object({ provider:
  z.string().max(80).optional() })`, parsed from `req.body ?? {}`; `usageSimulateBody` gains `provider:
  z.string().max(80).default('claude')`.
  Tests: a chat job cut off by a limit runs again after the pause (today it is gone); a review cut off after the manager
  wrote: the chat runs first, then the review, also with a restart in between; resume with 'codex' ends only Codex's; an
  unknown provider is a 404; an empty body still ends pacing. Logging: as 9.3.

- [ ] Task 9.5: Console, boards and demo. (depends on 9.4)
  Files (edit): `client/src/ops.ts`, `api.ts`, `projectBoard.ts`, `ui/MissionConsole.tsx`, `HUD.tsx`, `KanbanView.tsx`,
  `pocket/Pocket.tsx`, `dashboard/Shell.tsx`, `DevBoard.tsx`, `world/KanbanBoard.tsx`, `shared/journal.ts`; tests.
  `usageChip`, `Banners` and Shell's chip name each paused provider and its time. `UsageCard` lists the pauses, each
  with "Try again now" (its "can't be cleared early" texts go, and the same one on the lobby's usage meter in
  world/MissionControl.tsx), and gets a demo button for Codex's limit.
  `boardUsage(usage, agents, settings): Pick<UsageView, 'state'>` in ops.ts, for one floor's agents: 'paused' only when
  all are on a paused provider, 'pacing' only when all are on Claude. Whoever hands usage to `kanbanFor` asks it; PR 7's
  `projectBoard` takes the UsageView and the settings and asks per floor, with `agentsOnRepo`. `compactUsage` keeps
  `pauses`.
  Tests: chip text for two pauses; `boardUsage` with a free Codex agent is 'normal' (today "⏸ paused"); a project with a
  paused Claude floor and a Codex floor shows "⏸ paused" only on the first floor's cards. Logging: none.

Docs: docs/how-it-works.md, "How an issue flows through the office" (a limit stops one provider, is saved, the latest
reset counts), "Mission control", "Models and usage". CLAUDE.md code map: usageLimits.ts, pacing.ts. docs/fork.md: #125.
Gate: a demo with one agent on Codex: simulate Claude's limit; the Codex agent takes the next issue, the others wait;
restart within three minutes (only the demo's GitHub starts over): they still wait, then "has reset" on the phone and
they start. Once more with "Try again now". Screenshots.
Risks: check: that `autoContinueAtUsageLimit` counts in a `--settings` file (the docs name user settings) and
StopFailure comes at a limit; only a real limit shows it. The SDK's prefix list is alpha: typecheck tells when it goes.
Claude's Opus-only and Sonnet-only limits pause all of Claude, as today. About 560 changed lines, 250 of them tests.

### Phase 10: End an agent's session when a Codex turn fails (M2b, PR 10)
PR: `fix(codex): end an agent's session when its turn fails`. Closes #104. Branch `feature/visual-codex-failed-turn`.
Depends on PR 9.
Codex runs neither notify nor a hook when a turn fails: it prints a `■` line and goes back to its prompt. Only the CEO's
session reads that: `CliStart.startHere` calls `watchFailure` for `role === 'ceo'` alone. An agent stays 'working' until
watchdog.ts nudges (QUIET_MS, 20 minutes) and puts the work back in line (NUDGE_WAIT_MS, 10 more).
Approach: the same watch for every Codex session, wherever its CLI came from, and Codex's own words tell a usage limit
and its reset. Those words carry the time: `UsageLimitReachedError` in openai/codex (codex-rs/protocol/src/error.rs)
ends with "try again at 3:14 PM", or "Aug 22nd, 2026 3:14 PM" on another day, in local time. Rejected: asking `codex
app-server` for `account/rateLimits/read` after each failure: another process and a protocol that changes, for a time
that is already on the screen.

- [ ] Task 10.1: Tell a Codex usage limit and its reset from the failure text. (depends on PR 9)
  Files: `server/usageLimits.ts`, `server/usageLimits.test.ts` (edit).
  `codexLimit(said: string, printedAt: number, utc = false): UsageLimit | null`. `said` is what `codexFailure` returns
  (rows joined, without the mark); `printedAt` is when the screen last changed, so "3:14 PM" is read on the day it was
  printed; `utc` reads it as UTC, for a cloud agent's Box.
  A limit begins with: You've hit your usage limit (also "for <model>"), Usage limit reached, You're out of credits,
  Your workspace is out of credits, You hit your spend cap, You've reached your spend limit, or Quota exceeded; straight
  or curly apostrophe. Its time: `try again at`, an optional `Mon D(st|nd|rd|th), YYYY`, then `h:mm AM|PM`, plus a
  minute, as the text drops the seconds; else `resetsAt: null` and Swarm pauses for LIMIT_PAUSE_MS. Null for "Selected
  model is at capacity", "exceeded retry limit, last status: 429" and a model the account can't use: these are ordinary
  failures.
  Tests: each plan's sentence from error.rs; same-day and dated times against local `Date`s (no fixed zone); 12:05 AM
  and 12:05 PM; `utc` shifts by the offset; a limit without a time; the three that aren't limits. Logging: none.

- [ ] Task 10.2: Watch every Codex session for a failed turn. (depends on 10.1)
  Files: `server/cliSession.ts`, `cliStart.ts`, `agentRunner.ts` (SessionResult), `cliSession.test.ts` (edit).
  `watchFailure` moves from `CliStart` to `CliSession`, which owns `cb` and `watches`, as
  `watchCodex()`: every 5 s, once the screen has been still for FAILED_QUIET_MS (15 s),
  `codexFailure(screenSince(term.screen(TERM_ROWS), header))`. It returns at once unless `cli === 'codex'`. Called from
  `startHere` for every role, from `startInBox`, and from `resume(live)` (a follow-up, one typed in the terminal, or a
  CLI that worked on through an office restart).
  On a failure: `interruptions(failure)` as today; else `limit = codexLimit(failure, term.outputAt, this.inBox)`,
  `cb.limited?.(limit.resetsAt)` when there is one, then `finish({ ok: false, text: lastText, errors: [failure],
  ...(limit ? {} : { cliWords: true }) })` without `keep`: the CLI closes, as the CEO's does. `SessionResult.cliWords?:
  boolean`: the error is the CLI's own words for a turn it turned away.
  Edge cases: in a CLI that went on, an earlier `■` line can still be on screen, but the new prompt's `›` row below it
  makes `codexFailure` null, as its test on "an earlier turn's error" pins. A long command draws "• Working", which is
  no failure and keeps `outputAt` moving. The watch ends with the session (`stopWatching`). A Box that isn't signed in
  stays `lostSignIn`'s. Windows: no difference, only the screen is read.
  Tests: widen the CEO's `it.each` on failed turns to an agent that builds: refused model, limit with a time (`limited`
  gets it) and interruption each end within 20 s of the line (today never); a follow-up in a waiting CLI and a
  `reattach` too; no end while "• Working" shows, nor for an old `■` line above a new prompt.
  Logging: `debugLog('usage', 'codex turn failed', { agentId, limit: !!limit, resetsAt })`; the words go to the agent's
  log only.

- [ ] Task 10.3: Say why on the phone, and spend no try on a limit. (depends on 10.2)
  Files: `server/swarm.ts`, `server/demo.ts` (edit); `server/usagePauses.test.ts`, `server/demo.test.ts` (edit).
  The tries follow from PR 9: `cb.limited` pauses 'codex' before `finished`, so `limitedRun` is true in `issueFailed`,
  `onQaFinished` and `onFixFinished`. The issue is free again, the PR back in its queue, and nobody on Codex starts
  before the reset. A refused model or an expired login still counts as a failed session, as for Claude: after two an
  issue sits out.
  `fail()` writes the words to the agent's log and card already; new is the phone: for `result.cliWords`, `⚠️ Ada's
  Codex stopped on #12: <words, at most 240 characters>`, once per agent and text (`cliAlerts: Map<string, string>`, as
  `deskAlerts`), forgotten after a session that went well. A limit needs no second message: `pauseForLimit` told.
  The CEO keeps `onCeoFinished`'s message; its limit now pauses Codex, and PR 9 puts the job back in the queue.
  Demo: `fakeSession` for a Codex agent whose model contains 'unavailable' ends after 3 s as the real one does (`■ The
  'x' model is not supported.`, `cliWords: true`), so log and phone can be seen without a Codex.
  Tests: a Codex build that ends at a limit leaves `issueFailures` empty and the issue ready, and pauses 'codex' only;
  the same end twice by a refused model holds the issue; two agents with the same words give two messages, the same
  agent twice gives one; a QA run at a limit is queued with `sessionFailures` unchanged.
  Logging: only the `usage` scope from PR 9.

- [ ] Task 10.4: Check the words on a real Codex. (depends on 10.2)
  Files: `scripts/codex-rules.ts` (edit), CLAUDE.md's Scripts table (its row).
  `node --import tsx scripts/codex-rules.ts limit`: the script's stand-in model answers `/responses` with 429 and `{
  error: { type: 'usage_limit_reached', plan_type: 'pro', resets_at: <in 2 hours, epoch seconds> } }`, which codex-api's
  `api_bridge.rs` turns into that error for any provider. It checks that the session ended by itself within 60 s, not
  ok, and that `limited` got that time to the minute. No login and no usage. The three rule kinds stay as they are.
  Test: the run itself; not in CI, which has no Codex. Logging: none.

Docs: docs/how-it-works.md, "Agents' terminals": a Codex turn that fails ends the agent's session with Codex's words;
"Models and usage": Codex's limit pauses Codex until the time it names, 15 minutes if it names none. The comment on
`watchCodex` loses "nobody would the CEO". docs/fork.md: #104.
Gate: a demo agent on Codex with model `gpt-unavailable`: the card, the terminal and the phone say why within seconds.
The 10.4 script on a real Codex 0.173 or later (`scripts/codex-rules.ts` found one here for #116; without one, say in
the PR that it did not run).
Risks: the sentences are Codex's and may change; an unknown one ends the session as an ordinary failure, with a strike.
check: that a Box's clock is UTC, and that tmux there doesn't redraw a still screen more often than every 15 seconds.
A redraw just after midnight could read a time without a date as a day later.
About 300 changed lines, half of them tests.

### Phase 11: Go on with a task that a usage limit stopped (M2b, PR 11)
PR: `feat(usage): go on with a task a usage limit stopped`. Closes #126. Branch `feature/visual-paused-tasks`.
Depends on PR 10.
Today a build cut off by a limit ends in `fail()` (server/swarm.ts): status 'error', which `issueTaken` counts as free,
so the next agent gets the issue. `prepareDesk` then resets the worktree to origin's default branch, and the work is
only a patch among the leftovers. Approach: the agent keeps everything and turns 'stopped' with a saved `pausedBy`, the
provider they wait for. 'stopped' already keeps the issue taken, the agent out of `available`, the desk and branch out
of the sweeps, and takes no session slot. The end of the pause then goes through the same call as a restart (`recover`).
The time stays in PR 9's saved pause, so a later reset or "Try again now" can't contradict it. Rejected: a new
AgentStatus (every view, journal and rule would need it), and 'preparing' as at a sign-in (holds a slot and an update).

- [ ] Task 11.1: Which tasks wait, and what they are told. (depends on PR 10)
  Files: `server/limitWait.ts` (new); `server/restartRecovery.ts`, `agentRunner.ts`, `cliSession.ts` (edit); tests.
  `SessionResult.limit?: UsageLimit`: this session ended at its provider's limit. Set beside `cb.limited` in
  `turnedAway` and `watchCodex`, and in the SDK runtime when a rejected `rate_limit_event` came before a failed result.
  `LIMIT_WAIT_MAX_MS = 12 * 60 * 60_000`; `waitsForLimit(agent: RestartAgent & { host?: MachineHost }, limit: UsageLimit
  | undefined, now: number): boolean`: the reset is known and at most 12 hours away, host isn't 'box', and
  `resumesAfterRestart(agent, false, false)` (a build or fix with a branch and a session, never QA). So OpenCode, a
  limit without a time, a cloud agent and most weekly limits are released as today; a Codex that names its reset waits.
  `resumeNote(agent, fix?, why: 'restart' | 'limit' = 'restart')`: 'limit' replaces "The office server restarted while
  you were" by "A usage limit stopped you while you were"; the restart texts don't change by a letter.
  Tests: 5 h waits; 13 h, null, QA, a cloud agent and one without a session don't; the note for a build and each fix
  reason. Logging: none.

- [ ] Task 11.2: Keep the task, and go on after the reset. (depends on 11.1)
  Files: `server/swarm.ts` (edit), `server/pausedTasks.test.ts` (new).
  `PersistedAgent.pausedBy?: string`, a provider key; absent otherwise, so state.json stays as pinned. `beginTask`,
  `clearTask` and `startAgentSession` delete it.
  `onFinished`: when `waitsForLimit(a, result.limit, now)` and nobody stopped or dropped them, before the QA, fix and
  issue handlers: status 'stopped', `pausedBy` = `rt.ran.provider`, no `lastError`, the log line "⏸ Claude's usage limit
  stopped this task. It goes on at 14:30, at the same desk and in the same session." No strike; a fix's record stays
  'fixing'.
  A build that has its pull request already doesn't wait: `reconcilePulls` hands that to QA, and `fixGoesTo` gives the
  fix of a failed one to anyone while its author is 'stopped', so after the reset two agents would push to one branch.
  The look-up at the start of `onIssueFinished` (the link in the text, else `prForBranch`) becomes `findPull(a, repo,
  result)`, asked first; with a pull request, a draft too, the build ends as today, without a strike.
  `goOnAfterLimits()`, in `schedule` after `applyTeamChanges` and before any new work, for each agent with `pausedBy` on
  a synced floor. First it looks again: a build whose branch has an open pull request in `rt.pulls` by now, or a fix
  whose record isn't 'fixing' with them any more, is released (`clearTask`, no strike). A pause that got longer than 12
  hours puts the task back (`requeue`, no strike). One still on, or a full office (`slotsFull`), waits for the next
  pass; else `carryOn(a, 'limit')`, which `recover` now calls too: `sendAgain` for an unsaved message, else
  `message(a.id, resumeNote(...), 'office')`. Refused (409): `requeue`.
  After a restart the agent isn't BUSY, so `reconcileStep` says 'keep', or 'requeue' when the desk is gone and, as for
  everyone with a task, after a start from PR 2's copy (Task 2.2); 'requeue' drops `pausedBy`. `cleanUpClosed` clears
  one whose issue closed. `recover`: one cut off by the restart whose provider (by `sessionCli`) is paused waits too.
  `tickUsage`'s "has reset" adds "2 paused tasks go on".
  Tests: a build ended at a limit keeps the issue taken (today it is ready again), sets up no desk, and starts once
  after the pause with the same cwd and resumeSessionId; the same in a second Swarm that loaded the file; desk gone:
  back on the board; a second pause ending Monday releases it; a limit during QA queues the PR as today; a limit after
  the pull request was opened: QA gets it and nobody resumes; QA fails it: one agent has the fix, not two; a pull
  request that shows up only during the wait: released; started from the copy: requeued, no session resumed.
  Logging: `debugLog('usage', 'task waits' | 'task goes on' | 'task released', { agentId, provider })`.

- [ ] Task 11.3: Everyone else leaves a waiting agent alone, except the manager. (depends on 11.2)
  Files: `server/swarm.ts`, `server/watchdog.ts` and tests (edit).
  watchdog.ts: `WatchAgent.waits?: boolean` counts as being on the PR in `diagnose`, or `fix-orphan` would hand the fix
  out after three minutes. `deskBusy` is true for a waiting agent, or `trimIdleDesks` would remove their install.
  `applyTeamChanges` doesn't let one go by itself. `othersCan` in `startPipelineWork` skips 'stopped' agents but must
  count a waiting one, or an author left alone with them would test their own PR at once instead of after 15 minutes.
  `stopAgent`: it returns for anyone not BUSY today; for a waiting one it deletes `pausedBy`, sets "Stopped by manager"
  and puts their fix back ('failed'). `resetAgent` (Clear desk) needs no change: it gives the issue or fix to anybody.
  Nor does PR 8b's `changeRule`, whose `requeue` clears a developer who waits as well as a busy one.
  `assign`: a waiting holder of that issue is requeued first (today only a BUSY holder is refused, and both would have
  it); a waiting agent given other work, in `assign` or `sendToQa`, gives theirs back first. A message still starts them
  at once. `agentDoing` for the CEO: "issue #12, paused until 14:30".
  Tests: each of these with a waiting build and a waiting fix; `watchdogTick` 10 minutes on leaves the record 'fixing'
  (without `waits` it is 'failed'); a stopped one doesn't go on after the reset; "Change the rule" on a fix that waits:
  nobody resumes after the reset; with the only other agent waiting, the author tests after 15 minutes, not before.
  Logging: as 11.2.

- [ ] Task 11.4: Answer Claude Code's question about an old conversation. (depends on 11.2)
  Files: `server/agentRunner.ts`, `cliStart.ts`, `clis.ts` (a comment), `swarm.ts`, `cliSession.test.ts` (edit).
  After hours, `claude --resume` on a long conversation holds the prompt and asks "Resume this conversation?" (2.1.304
  on). `BootWatch.nudge` only logs that, on purpose: resuming uses part of the 5-hour limit. A task that waited would
  hang there until the watchdog. Decided: the office answers "resume", only for tasks that waited for a limit.
  `SessionOptions.answersResume?: boolean`, set by `goOnAfterLimits` alone (through `rt.afterLimit`, used up in
  `launchSession`): on 'idle resume', before the CLI took its prompt, press Enter once (Resume is the default choice)
  and log "✓ Went on with their conversation after the usage limit reset; it counts toward the new one." The 'other
  account' question is never answered, nor either one for any other session; `managerQuestion`'s comment says so.
  Tests: with the option Enter is typed once and not again while the text stays on screen; without it only today's log
  line; nothing once a prompt was taken. Logging: `debugLog('usage', 'answered resume question', { agentId })`.

- [ ] Task 11.5: Show it, and let the demo play it. (depends on 11.3)
  Files (edit): `shared/types.ts`, `shared/journal.ts`, `client/src/qaCard.ts`, `store.ts`, `ui/TerminalView.tsx`,
  `ui/AgentCard.tsx`, `pocket/PocketTeam.tsx`, `server/demo.ts`, `server/backend.ts`, `server/swarm.ts`; tests.
  `AgentView.pausedUntil?: number | null`: the server always sends it (a patch can't take a key away), 0 once the pause
  is over and they wait for a slot; `compactAgent` keeps it. `pausedLabel(agent, now): string | null` in qaCard.ts:
  "paused until 14:30" or "goes on shortly". `kanbanFor` keeps the card in its column: In progress "⏸ paused until
  14:30", a PR in 'fixing' "⏸ fix paused until 14:30". The three status labels use it; both panels show ■ Stop too.
  Demo: `DemoDoctor.limit(agentId: string, resetsAt: number): boolean` ends that fake session at a limit, as `stall`
  silences one; `simulateUsage('limit', provider)` uses it on the first builder or fixer at work, else only pauses. Fake
  builds report a session id, and one that is resumed takes number and title from `resumeNote` ("issue #12 (title)").
  `reconcileRestart` takes a waiting demo agent's desk as there (demo desks don't outlive it); `restoreDesk` remakes it.
  Tests: `kanbanFor` for both cards; demo.test.ts: a resumed fake build opens a PR for its issue (today number 0, none).
  Logging: none.

Docs: docs/how-it-works.md, "How an issue flows through the office" (what waits, 12 hours, what is released) and
"Agents' terminals" (the question the office answers); CLAUDE.md code map: limitWait.ts. docs/fork.md: #126.
Gate: demo: simulate the limit while someone builds; the card says "paused until" and goes on after three minutes in the
same terminal; Stop and Clear desk on others. Again with a restart in between, on an issue the demo starts with: later
issues and every pull request are gone after one, so a waiting fix over a restart is a test's. Screenshots. On a real
Claude Code, by hand: resume a long conversation from yesterday; Enter must resume it (costs some usage).
Risks: only a real limit proves the whole way; the demo and the hook tests play its parts. Several tasks go on at once
and can fill the new window soon; the session limit is the brake until #41.
check: that Codex's thread, archived when its CLI closes, resumes after hours as it does after a restart (`readyCodex`).
About 540 changed lines, 260 of them tests. If it grows, 11.4 can be a pull request of its own right after.

### Phase 12: Speech is made by a POST, a GET only plays what is saved (M2b, PR 12)
PR: `fix(voice): make speech only on a POST`. Closes #75. Branch `feature/visual-voice-post`. Its place after PR 11 is
order only: it needs no earlier pull request.
Three GETs in server/index.ts reach `Voice.audio` in server/voice.ts, which asks ElevenLabs on a cache miss, spends the
account's quota and writes a file: `/api/voice/sample`, `/api/voice/standup` and `/api/voice/messages/:id` without
`cached=1`. `checkRequest` (server/requestBoundary.ts) passes a request without an Origin and without Fetch Metadata,
which is what `<img src="http://<lan-ip>:4317/api/voice/sample">` on another site sends over plain HTTP. Browsers put
an Origin on every cross-site POST, and the boundary refuses a foreign one, so making a clip becomes a POST.
Rejected: a header of the office's own (D23 of the M2 plan), and GETs that answer from the cache for the sample and the
stand-up. Nothing in the client needs them, so both GETs go. All players fetch the audio first (Web Audio in
voiceMessages.ts, a Blob in voicePlayback.ts) and none puts one of these URLs in an `<audio>` element, so a POST plays
the same. The routes move out of index.ts, which starts an office when it is imported and so can't be tested.

- [ ] Task 12.1: The clip routes in a module of their own, with POSTs. (depends on nothing) (#75)
  Files: `server/voiceRoutes.ts`, `server/voiceRoutes.test.ts` (new); `server/restInput.ts` and its test,
  `server/index.ts`, `server/voice.ts` (comments only) (edit). Schemas in restInput.ts:
  - `voiceSampleBody = z.object({ voiceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'not a voice id').optional() })`
  - `standupBody = z.object({ n: z.number().int().min(1).max(99), part: z.enum(DAY_PARTS) })` (JSON, so no coercion)
  - `clipParams = z.object({ id: z.coerce.number().int().positive() })`
  - `clipQuery = z.object({ part: z.coerce.number().int().min(0).max(99).default(0) })`
  Behaviour: `voiceClipRoutes(voice: Pick<Voice, 'messageAudio' | 'cachedAudio' | 'sampleAudio' | 'standupAudio'>):
  Router`, mounted in index.ts as `app.use('/api/voice', voiceClipRoutes(swarm.voice))` where the old routes stand:
  - `POST /messages/:id`: `voice.messageAudio(id)`, the saved clip or else a new one. No body.
  - `GET /messages/:id?part=N`: `voice.cachedAudio(id, part)` with `X-Voice-Parts`, or its 404. Never ElevenLabs. An
    old tab's `cached=1` is an unknown key, which z.object drops, so its replay button still works.
  - `POST /sample`: `parse(voiceSampleBody, req.body ?? {})`; an empty POST speaks the Test line in the chosen voice.
  - `POST /standup`: `parse(standupBody, req.body)`.
  Handlers are plain async functions: Express 5 passes a rejection to the office's error handler, so index.ts's `route`
  stays where it is. `sendAudio` moves along and always answers `Cache-Control: no-store`: a browser doesn't keep a
  POST's answer, and the office's own cache already makes a repeat free. index.ts loses these three routes and the
  imports of `z` and `DAY_PARTS`, which nothing else there uses. Key, voices, cache and transcribe stay. In voice.ts
  only the method and path in the comments above those four methods change, so clip names, clips.json and saved clips
  stay valid over the update, and the demo's fake `VoiceApi` needs nothing.
  Edge cases: a tab still open from before the update asks for a new clip by GET and gets a 404. It chirps, as when
  ElevenLabs is down, until it reloads. HEAD follows GET, so it makes nothing either.
  Tests: voiceRoutes.test.ts runs an express app with `createBoundary`, `express.json` and the routes on loopback, as
  requestBoundary.test.ts does, with a real `Voice` on a temp folder and a fake `VoiceApi` that counts syntheses:
  - `Host: 192.168.1.5:4317`, no Origin, no Fetch Metadata: GET messages/1, sample and standup answer 404, with zero
    syntheses and no mp3 in the folder. The same three requests make three clips on today's routes.
  - POST on all three with `Origin: http://evil.example`, and with `Origin: null`: 403 and zero syntheses.
  - POST with the Host's own Origin plays after one synthesis. The same POST again plays from the cache, still one.
  - After it the GET gives the same bytes with `X-Voice-Parts: 1`; part 1 is a 404, part 100 a 400.
  - POST sample without a body speaks the Test line; voiceId `../x`, and a stand-up without a body, with n 0 or with
    part `noon`, are 400s in parse()'s words.
  Logging: unchanged (`voice: made a new clip ...`). Never the words, never the key.

- [ ] Task 12.2: The players ask with a POST. (depends on 12.1) (#75)
  Files: `client/src/api.ts`, `client/src/ui/voiceMessages.ts`, `client/src/world/ritualRunner.ts`,
  `server/pwa.test.ts` (the clip's URL without `cached=1`) (edit).
  Behaviour: in api.ts `clip(url: string, body: unknown): Promise<Blob>` sends a POST with a JSON body, and
  `voiceSample` calls `clip('/api/voice/sample', { voiceId })`. It stays apart from `call`, whose time-lapse guard
  refuses every action: a preview in Settings plays during a replay today and goes on doing so. In voiceMessages.ts
  `playClip` fetches `/api/voice/messages/${id}?part=${part}` for a replay, and the path without a query with `{
  method: 'POST' }` for a new message. In ritualRunner.ts `sayStandupLine` sends a POST with `{ n: count, part }` as
  JSON.
  Tests: none new in the client: these are three fetch calls around tested routes, heard in the gate.
  Logging: none new.

- [ ] Task 12.3: Verify and open the PR. (depends on 12.1, 12.2)
  Run `npx vitest run server/voiceRoutes.test.ts server/voice.test.ts server/restInput.test.ts
  server/requestBoundary.test.ts`, then the gate below. PR body: the routes before and after. Behaviour changes: the
  GETs of sample and stand-up are gone, a message that was never read aloud is a 404 by GET, a tab from before the
  update chirps until it is reloaded. Not covered: programs on this PC, preview pages on the office's own address
  (#24), and `GET /api/voice/voices`, which can still make ElevenLabs list the account's voices once in ten minutes
  (free, writes nothing).

Docs: docs/voice.md, API table: `POST /api/voice/messages/:id`, `GET /api/voice/messages/:id?part=N` (saved clips
only), `POST /api/voice/sample` `{ voiceId? }`, `POST /api/voice/standup` `{ n, part }`, and one sentence: "Only a POST
makes a clip; a GET plays a saved one, so another website can't spend your quota." docs/how-it-works.md, Safety model:
drop "but the voice clips' GETs can still start a paid synthesis, #75". docs/pocket.md, the sentence that ends in
"(#75)": another site can send GETs there, but it can't read the answers, and no GET makes a voice clip. CLAUDE.md,
code map: `voiceRoutes.ts` beside `voice.ts`.
Gate: typecheck, `npm test`, build. A demo on its own SWARM_HOME and SWARM_PORT with the key `demo-voice-key-1234` and
ElevenLabs as the voice. In the 3D office: message the CEO and hear the chime, play it again with the replay button,
Preview and Test in Settings, a stand-up with `?ritual=standup`. In the 2D office at phone width (`?office=2d`): the
same but the stand-up. `window.__swarmVoice` lists each message, and the network panel shows one POST for a new message
and one GET for its replay. `curl -i http://localhost:<port>/api/voice/sample` is a 404 and the log shows no new clip.
No screenshots (nothing looks different).
Risks:
- A player that was missed falls silent: `grep -rn "api/voice/" client e2e` must show no GET of sample or stand-up.
- The new router stands before the other `/api/voice` routes, so a path it doesn't know must fall through (key,
  voices).

### Phase 13a: A language for listening, speaking and a chat with the CEO (M2b, PR 13a)
PR: `feat(voice): add a language for speech, Hungarian first`. Refs #127. Branch `feature/visual-language-speech`.
Depends on PR 12.
Nothing names a language today: `recognise` (client/src/ui/mic.ts) takes `navigator.language`, elevenlabs.ts sends
none, `speechText` says "number 75", and nothing tells the CEO which language to answer in. After this pull request the
manager asks by voice in Hungarian and hears a Hungarian answer; the office's own notes and the CEO's other jobs follow
in PR 13b. Approach: one optional setting, rules for speech by language in shared/, and a language on each phone
message, so a text that stays English is never read as Hungarian. Rejected: an i18n package and a model that translates.

- [ ] Task 13a.1: The setting, and what listens and speaks with it. (depends on PR 12)
  Files: `shared/language.ts`, `server/elevenlabs.test.ts` (new); `shared/types.ts`, `server/restInput.ts`, `swarm.ts`,
  `voice.ts`, `elevenlabs.ts`, `client/src/api.ts`, `ui/mic.ts`, `ui/VoiceSettings.tsx` and tests (edit).
  language.ts: `LANGUAGES = ['hu'] as const`, `type Language`, `isLanguage(value: unknown): value is Language`,
  `LANGUAGE: Record<Language, { label: string; english: string; tag: string }>` (Magyar, Hungarian, hu-HU),
  `recognitionTag(language: Language | undefined, browser: string): string` (the browser's without one).
  Schema: `settingsBody.language: z.enum(['', ...LANGUAGES]).optional()`. `SwarmSettings.language?: Language`; '' in a
  patch (`SettingsPatch`, api.ts) deletes the key, loading drops an unknown value. Absent, state.json is as before. The
  `settings` event carries the whole object, so switching it off reaches every open tab.
  ElevenLabs, by its API reference: speech to text takes `language_code` (without it the language is guessed), text to
  speech too, but not for multilingual_v2 models. So `VoiceApi`'s `synthesize` and `transcribe` requests gain
  `language?: Language`, sent only when set and never to such a model. `VoiceDeps` gains `language(): Language |
  undefined`. `Voice.audio` adds the language to a clip's hash only when there is one: saved clips stay valid.
  VoiceSettings.tsx: a select on top, "Language: The browser's own / Magyar (Hungarian)", with a line on what stays
  English. With a language, the browser's voices in it come first in the list, and Preview speaks the test line (60
  characters a voice, then cached), not ElevenLabs' English sample.
  Tests: 'de' is a 400 (today dropped); 'hu' survives a reload, '' leaves no key in the file or in the `settings`
  event; with fetch stubbed, form and body carry `language_code` only with a language, and never for multilingual_v2;
  the clip's file name without one is today's. Logging: none new.

- [ ] Task 13a.2: Hungarian that is understood when spoken. (depends on 13a.1)
  Files: `shared/speechHu.ts` and test (new); `shared/speech.ts`, `types.ts`, `server/voice.ts`, `client/src/store.ts`,
  `ui/voicePicker.ts`, `voicePlayback.ts`, `voiceMessages.ts`, `VoiceSettings.tsx`, `Phone.tsx`,
  `world/ritualRunner.ts`, tests (edit).
  `PhoneMessage.language?: Language`: what it was written in, absent for English. `speechText(text, max =
  SPEECH_MAX_CHARS, language?: Language)`, `sampleLine(language?)` (was `SAMPLE_LINE`) and `standupLine(count, part,
  language?)` read `Record<'en' | Language, SpokenRules>` (`link`, `code(span)`, `numbers(text)`, `sample`, `standup`),
  so a language without rules doesn't compile. A message passes its own language, the other two the setting's.
  Hungarian:
  - `#75` is "hetvenötös" (`numberName(n: number): string`, 1 to 999,999; above, the digits), `#75-öt` "hetvenötöt",
    `PR #12` "tizenkettes pull request". Words, not digits: Flash v2.5 doesn't write numbers out by default.
  - A name in backticks, or a path with a known file ending, is its last part in words: `src/ui/voiceMessages.ts`
    "voice Messages pont ts", `acme/PixelTodo` "Pixel Todo". `npm run build` and és/vagy stay.
  - `15:04-ig` is "15 óra 4 percig", `15:00-ig` "15 óráig"; a link "egy link"; `PR` alone "pull request".
  Captions and screen readers get the same words. `Bubble` sets `lang`.
  `voiceFor<T extends BrowserVoice>(voices: readonly T[], name: string, language?: Language): T | 'default' | null`
  (voicePicker.ts, used by `speak` and `speakLine`): the chosen voice if it speaks the language, else the first that
  does, else null; without a language, today's choice. On null the tab reads nothing: an English voice makes noise of
  Hungarian, and ElevenLabs costs money. It chirps as today when speech fails, says once per page load "🔇 This browser
  has no Hungarian voice. Use Edge, add one in Windows, or pick ElevenLabs", and Settings shows it.
  Tests: numberName of 3, 20, 108, 1000, 1234 (hármas, húszas, száznyolcas, ezres, ezerkétszázharmincnégyes); the
  examples above; speech.test.ts green with its expectations unchanged; voiceFor's outcomes. Logging: as today.

- [ ] Task 13a.3: A chat with the CEO is answered in it, and the demo plays it. (depends on 13a.2)
  Files: `server/ceo.ts`, `ceo.test.ts`, `swarm.ts`, `demo.ts`, `demo.test.ts` (edit).
  `answerIn(language: Language): string` in ceo.ts: "Write your replies to the manager in Hungarian." `ceoJobPrompt(job,
  floor, pr?, language?)` ends a chat with it, and `messageCeo` ends a message to a running session with it, so both
  follow a changed setting. `Swarm.ceoLanguage?: Language` is what the running session was told: set by those two,
  cleared when any other job starts. `runCeoJob`'s `turn` hands it to `postMessage` (a last `language?`), which marks
  the message. A setting switched off while a session runs counts from the CEO's next job.
  Demo: with a language `transcribe` hears "Ki min dolgozik most?". Told to answer in Hungarian, every answer of
  `ceoSession`'s chat (status, a bigger team, also on "bővít", closing an issue) and `send`'s short reply is Hungarian;
  the sentence itself never counts as the manager's words.
  Tests: without a language the prompts are byte for byte today's (PR 1's officeWords.test.ts and ceo.test.ts); with one
  the sentence is there once; a chat's reply is marked 'hu', a review's isn't; the demo CEO answers in Hungarian.
  Logging: none new.

- [ ] Task 13a.4: Docs, verify, PR with a screenshot of the setting and of a Hungarian chat. (depends on 13a.1-13a.3)

Docs: docs/voice.md: a section "Language" (what follows it, what stays English until PR 13b), spoken examples in "What
gets read", Hungarian in the model table (multilingual_v2 lacks it). README.md, Voice bullet: "in English or
Hungarian". CLAUDE.md, code map: language.ts, speechHu.ts.
Gate: typecheck, `npm test`, build. A demo on its own SWARM_HOME and SWARM_PORT with Magyar on. The browser's voice, in
Edge (it has Hungarian voices): Test, a chat answered and read in Hungarian, a stand-up with `?ritual=standup`. In a
browser without a Hungarian voice: the chirp and the one line. ElevenLabs with the key `demo-voice-key-1234`: ask by
voice, the Hungarian words arrive in the box, the answer is marked and played. Then "The browser's own": all English.
Risks:
- About 450 lines with tests, 90 of them Hungarian number words.
- Until PR 13b a review the manager writes into ends in Hungarian (it was told so), any other one in English. In the
  demo the end of such a review stays English though it is marked; PR 13b gives it Hungarian words.
- #127's listening trial for #134 can start from here. Its recordings never go into the repository.

### Phase 13b: The notes that need you, and the CEO's other words, in that language (M2b, PR 13b)
PR: `feat(office): write the notes that need you in Hungarian`. Closes #127. Branch `feature/visual-language-notes`.
Depends on PR 13a, and translates notes of PRs 4, 6b, 8a, 9, 10 and 11.
With Magyar on, a chat is Hungarian since PR 13a, but the office's notes are English strings in swarm.ts, spoken only
with "Also speak office alerts" on, and the CEO ends a plan, a review or a triage in English. Approach: a typed
dictionary in shared/ for the notes on #127's list, and one rule in the CEO's prompt.
Owner decision (until the owner says otherwise): with Hungarian on and a voice set, these few notes are spoken even
while "Also speak office alerts" is off. With ElevenLabs that costs about a cent a note. It is one condition in
`speaks` and `speakable` (13b.1), so a "no" is a small change.

- [ ] Task 13b.1: The dictionary, and the notes without a reason of their own. (depends on PR 13a)
  Files: `shared/officeTexts.ts` and test (new; only the server imports it); `shared/speechHu.ts` and test,
  `server/swarm.ts`, `voice.ts`, `client/src/ui/voiceQueue.ts`, `VoiceSettings.tsx`, `server/mergeHolds.test.ts`,
  `usagePauses.test.ts`, `voice.test.ts`, `voiceQueue.test.ts` (edit).
  `const en = { ... }; type OfficeTexts = typeof en; const hu: OfficeTexts = { ... }`, both in a `Record<'en' |
  Language, OfficeTexts>` behind `officeTexts(language?: Language)`: a missing text is a type error. `en` is today's
  strings, word for word. `Swarm.tellManager(text: (texts: OfficeTexts) => string)` posts in the setting's language and
  marks the message.
  `article(word: string): 'a' | 'az'` in speechHu.ts: 'az' before a vowel. For a pull request `hu` asks it with
  `numberName(n)`, for a provider with its label, so it is right as spoken: "Az #5", "A #12", "a Claude", "az
  OpenCode". Entries, by where they are made ("..." is "A #12 pull request (repo)" or "Az #5 ..."):
  - setHeld: "✋ ... átment a teszten, és rád vár: „Add login” (<ok>)."; for PR 4's reason "... és a jóváhagyásodra
    vár: „Add login”."; advanceMerge: "⚠️ ... kész, de a GitHub elutasította: <hiba>."
  - pauseForLimit, tickUsage (PR 9): "⏸ Elfogyott a Claude kerete. Kedd 15:04-ig nem indul rajta új munka." and "✅
    Visszaállt a Claude kerete, indulhat az új munka.", with PR 11's "2 félbehagyott feladat folytatódik."
  - holdForSignIn: "🔑 Ada arra vár, hogy jelentkezz be: Codex. Koppints a kártyáján a 🔑 Sign in gombra."
  - prepare, bringUpBox, tellWhoCannotStart, onCeoFinished and PR 10's Codex note: "⚠️ Ada elakadt: <hiba>"
  `speaks` (voice.ts) and `speakable` (voiceQueue.ts): an office note with a language is spoken whenever a voice is on;
  only this dictionary's have one. Under the checkbox, with a language: "Notes that need you are read either way."
  Tests: #1, #5, #51 and #1000 give "Az", #12 and #100 "A"; Claude "a", OpenCode "az"; with 'hu' a held pull request
  posts in Hungarian, marked, and is spoken with speakOffice off, while an English note (a sweep's) isn't; without
  the setting speakOffice decides as today and old expectations pass untouched. Logging: none new.

- [ ] Task 13b.2: Why a pull request is stuck, and the notifications. (depends on 13b.1)
  Files: `shared/officeTexts.ts`, `server/swarm.ts`, `triage.ts` and tests, `mergeRetest.test.ts` (edit).
  escalate, jobDeskFailed: "⚠️ ... rád vár: <ok>." PR 8a's note on rules that can't be read (Task 8a.4) is an entry of
  13b.1 too:
  "⚠️ A tesztelés áll itt: <szintek>. Az iroda nem tudja elolvasni az ARCHITECTURE.md fájlt (<repo>): <hiba>. 10
  percenként újra megpróbálja." `stuckWhy` stays English: the CEO's triage prompt and the cards read
  it. `stuck` and the others that set it (`noChangeToManager`, `jobDeskFailed`) take `why: (reasons:
  OfficeTexts['stuck']) => string` and with it save or, without a language, drop `QaRecord.stuckSaid?: string`, so
  `escalate` has the Hungarian after a restart. PR 8a's conflict is among them: "ellentmond a projekt szabályának:
  „...”". `triageStep` takes its own two sentences from the texts.
  A pull request stuck before the setting was on has no `stuckSaid`: its English reason follows the Hungarian start.
  Notifications `needsHuman`, `agentError` and, for a limit, `usage` take title and body from the dictionary.
  Words of GitHub, a CLI, a developer or a rule, a label and a path stay as they came. The rest stays English: a
  burst's summary, pacing, merges, updates, slow checks, failing issues, team changes with `scaleTeam`'s message,
  cards and toasts.
  Tests: with 'hu' a held and a stuck pull request notify in Hungarian; one stuck before a reload escalates in
  Hungarian, its `stuckWhy` and triage prompt are English; stuck again after switching it off leaves no `stuckSaid`;
  without the setting no `language` or `stuckSaid` anywhere. Logging: none new.

- [ ] Task 13b.3: The CEO's other words, and the demo's. (depends on 13b.1)
  Files: `server/ceo.ts`, `ceo.test.ts`, `swarm.ts`, `demo.ts`, `demo.test.ts` (edit).
  `ceoSystemPrompt` takes `language?: Language` and adds a last rule: "Write what the manager reads in Hungarian: your
  final message and escalate's reason. Put names from code in backticks. Everything else stays English, all other tool
  texts and your notes file included." With projects, propose_split's summary (PR 6b) joins the first sentence.
  `runCeoJob` sets `ceoLanguage` for every job now; `proposeSplit` marks its message with it.
  Demo: with the rule in `systemAppend`, onboarding, a plan, a review and a triage each end with a short Hungarian
  message, escalate's reason and PR 6b's split summary are Hungarian; titles, bodies and other tool texts stay English.
  Tests: without a language the prompts are byte for byte today's; with one the rule is there once; a review's end is
  marked 'hu'; each kind of job in the demo ends in Hungarian with the rule, in English without. Logging: none new.

- [ ] Task 13b.4: Docs, verify, PR with a screenshot of a Hungarian note. (depends on 13b.1-13b.3)

Docs: docs/voice.md, "Language" and "What gets read": which notes follow the setting, that they are spoken with "Also
speak office alerts" off, and what stays English. docs/pocket.md: such notifications follow it. CLAUDE.md, code map:
officeTexts.ts.
Gate: typecheck, `npm test`, build. A demo on its own SWARM_HOME and SWARM_PORT, Magyar, the browser's voice in Edge,
"Also speak office alerts" off: a pull request that waits for you is written and spoken in Hungarian; so are a simulated
limit and its end; a merge stays English and silent; a review ends in Hungarian; the notification log has the Hungarian
title. Then the browser's own again: English, and only the CEO speaks. No step needs a restart.
Risks:
- About 350 lines with tests, 110 of them the dictionary.
- PRs 4 and 8a to 11 may name things differently: list `postMessage('office'` again before 13b.1; each note on #127's
  list needs an entry, none waits for a follow-up.
- With "I approve every merge" on, every waiting pull request is spoken: the owner decision above covers that too.
