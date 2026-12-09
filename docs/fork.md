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

## Import ledger

One row per feature taken from another fork. Cherry-picks keep the source commit in their message (`-x`).

| Feature | Source | Commits | Here | Adaptations | Tests |
|---------|--------|---------|------|-------------|-------|
| 2D dashboard | [supermini/AI-2DFarm](https://github.com/supermini/AI-2DFarm) | merge of 78a4d42 (51 commits), cherry-pick 951c3af | #63 | the 3D office stays the desktop default (`pocket/mode.ts`); read-only grid terminals (`ui/termSend.ts`); copyright line in LICENSE | the fork's own, `mode.test.ts`, `termSend.test.ts`, `noWorldImports.test.ts` |
| Answer the live trust menu | [konstantinknappe-hash/cubefarm](https://github.com/konstantinknappe-hash/cubefarm) | cherry-picks 79caf97, 68a8ac6 | #64 | `debugLog('trust')` when a key is pressed; the hooks review is answered before a trust question (`startupKey`), so a stale trust question can't take Codex's "Trust all" | the fork's `clis.test.ts` cases |
| Save a desk's work before reuse | [mysteryreloaded/software-development-factory](https://github.com/mysteryreloaded/software-development-factory) | cherry-pick 4d56b71 | #64 | preview desks (`swarm-preview*`, detached too) are not saved; uncommitted files over 25 MB left out and named; `leftovers` pruned to 30 days and 500 MB, and one patch over that alone doesn't push the others out; a git without `merge-tree --write-tree` (< 2.38) tells a squash merge by the files the branch changed; a new file git won't add is left out, not the whole save; unpushed merges keep their conflict resolution; names are literal pathspecs, each change saved once, in chunks bounded by command-line length; one save at a time picks the name, writes and prunes; a cloud machine's save is not pruned | the fork's `workspace.test.ts`, plus preview, big file, pruning (`leftoversToPrune`) |
| Touch-scroll a live terminal | [mysteryreloaded/software-development-factory](https://github.com/mysteryreloaded/software-development-factory) | cherry-pick 2d5b0ea, the `LiveTerminal.tsx` hunk of 37d6148 | #64 | read-only tiles pan sideways natively, a vertical swipe moves the tile then its scrollback, locally (no keys, no resize); a pinch still zooms; the e2e spec runs on the dashboard and reads scrolling from the typed tokens on screen | `termTouch.test.ts`, `e2e/terminalTouch.spec.ts` (plus a read-only tile test) |
| 60,000-character messages | [mysteryreloaded/software-development-factory](https://github.com/mysteryreloaded/software-development-factory) | cherry-pick -n 4286dec | #64 | the console's CEO input is in `consoleSections.tsx`; no `useTouch`; over-limit text is refused with the draft kept, never clipped by `maxLength`; zod on both message routes; text typed at an agent's CLI prompt has no limit (it's already there) | `shared/message.test.ts`, `server/managerMessages.test.ts`, `e2e/longMessage.spec.ts` |
| Merge holds | [TubadoG/cubefarm](https://github.com/TubadoG/cubefarm) | cherry-picks 32b3ed8, 2698c4c | #66 | the hold-paths box lives in `ui/consoleSections.tsx` (the dashboard's console split); the review panel's auto-merge note says a PR is held (`dashboard/review.ts`); zod checks `holdPaths` at `PATCH /api/repos/:repo`; `debugLog('holds')` when a PR is held or released; a PR whose changed files can't be read warns and doesn't merge itself (nor one listing 3,000 or more paths, GitHub's cap); a passed PR whose head moved counts as held until QA re-tests it; a held PR is not updated while it waits (the manager's Merge updates and re-tests it), and its card shows the hold with the merge note; one sentence on holds in the CEO prompt; patterns match in time linear in pattern and path length (no regex backtracking), once per head, labels and hold paths, and a path with a line break matches like any other; changed files are read as JSON strings, so a name with a newline stays whole; the hold-paths box (one per floor, kept across console tab switches) keeps what's typed after a save, saves one list at a time (a newer one waits for the office's answer, so an older list can't land after it), keeps a list the office hasn't taken (on its way, waiting or refused) over saved lists until the office reports it, and saves a refused one again on the next blur (an unreachable office is toasted); the source commits' AI co-author trailers dropped | the fork's `shared/holds.test.ts` (plus a differential test against the old regex) and `qaCard.test.ts` cases, `server/mergeHolds.test.ts`, `server/github.test.ts`, `client/src/ui/holdPathsDraft.test.ts`, a `dashboard/review.test.ts` case |
| Re-QA when a passed PR's head moves | [mysteryreloaded/software-development-factory](https://github.com/mysteryreloaded/software-development-factory) | hand port of movedSincePass from d67a009 | #66 | `retestPatch` (it keeps `passedSha`, the last commit QA passed) is the one requeue for every path; the merge commit of a branch auto-merge updated goes back to QA instead of being trusted; the manager's Merge on a passed PR matches the commit QA passed and answers 409 (and re-tests) when the head moved, checking the head rather than GitHub's wording; a head is requeued once, only from `passed`; `debugLog('merge')` names the path (`advance`, `update-branch`, `sync`, `manual-merge`); a passed PR's conflict re-test also has QA review the fix's own non-merge commits since the last pass (`git log --no-merges -p <pass>..HEAD ^origin/<default>`, leaving out what the base brought in), where upstream's prompt points only at the merge commits; a re-test's review starts from `passedSha`, not the last head QA was given, since a head QA never passed (it gave up on it) is unreviewed; the manager's Merge on a PR back in QA or with a developer merges only the commit QA passed (409 without another round when the head moved), while a stuck PR's Merge anyway merges its current head | `movedSincePass` and `retestPatch` cases in `server/mergeGate.test.ts`, `server/mergeRetest.test.ts`, `server/mergeRaces.test.ts`, a conflict case in `server/qaPrompt.test.ts` |
| Request changes after QA | [rosariomoscato/droidsembly](https://github.com/rosariomoscato/droidsembly) | server part of 4ac28f4 (git apply --3way), client hand-ported | #66 | its own route, `POST /api/repos/:repo/pulls/:n/request-changes`, with a zod-checked note (trimmed, 1-4,000 characters) instead of reopening a passed PR through Send back, so Send back and the CEO's triage still refuse a passed PR; a dev fix round first (the fork's flow), then the fix's usual QA requeue, rather than `retestPatch` on the request; a CEO re-run of checks doesn't turn a pending request back into `passed`; the action lives in the shared card actions (`useCardActions`: 3D and dashboard Kanban, review panel), plain English with no i18n; `managerRequested` kept in the journal's `compactQa`; `debugLog('refine')` per request, `console.warn` and 409 for a PR that hasn't passed; no `docs/FORK_CHANGELOG.md` or `shared/i18n.ts`; a developer's NO CHANGE NEEDED on the request goes needs-human straight to the manager, never to QA or CEO triage, even when GitHub can't say whether the fix pushed; the CEO's retry-QA and re-run-checks are refused while the head is still the requested commit, and answer 502 (try again) when GitHub can't say which commit it is; a request is refused with 502 when GitHub can't say the PR's head, so a cached one is never recorded; auto-merge (hold check, check re-run, each merge method) and the CEO's check re-run look at the PR's status again after every wait on GitHub, so a request that lands meanwhile keeps its note; while GitHub merges the PR (auto-merge or the manager's Merge, one at a time), a request and a Retry QA on it are refused with 409; the note is a textarea with no maxLength (Ctrl+Enter sends), refused in the dialog when blank or over 4,000 characters with the field marked and focused, with its draft kept per floor and PR until the office accepts it (a draft edited meanwhile is kept) | the fork's `fixOutcome`, `prOwnership`, `qaPrompt`, `sendBack` and `qaCard` cases, `requestChangesBody` cases in `server/sendBack.test.ts`, a `compactQa` case in `shared/journal.test.ts`, `requestChanges` in `dashboard/review.test.ts`, `server/triage.test.ts`, `server/mergeRetest.test.ts` and `server/mergeRaces.test.ts` cases, `client/src/ui/Confirm.test.ts`, `client/src/ui/changeDrafts.test.ts`, `shared/message.test.ts` cases |

## Syncing with upstream

The `upstream` remote is local git config, so add it once per clone:

```bash
git remote add upstream https://github.com/leonvanzyl/cubefarm.git
```

To take upstream's new work:

1. `git fetch upstream`
2. Branch from `main`: `git switch -c chore/sync-upstream-<yyyy-mm-dd> main`
3. `git merge upstream/main`, then resolve conflicts. Expect them in `server/swarm.ts`, `server/cliRunner.ts`,
   `server/clis.ts`, `client/src/ui/ManagerConsole.tsx` and `client/src/ui/KanbanView.tsx`.
4. `npm run typecheck`, `npm test` and `npm run build` must pass.
5. Open a PR to `main` that lists the upstream commits taken and every conflict resolved by hand.

Fork-only behavior goes into new files with narrow hooks into the files above, so upstream merges stay small.
