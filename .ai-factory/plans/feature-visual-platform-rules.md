# Implementation Plan: M2 Platform rules (request boundary, REST validation, office rules enforcement, OpenCode 2, CEO on any CLI)

Branch: feature/visual-platform-rules
Created: 2026-12-14

## Original Request
M2 Platform rules of VisualFactory (GitHub milestone "M2 Platform rules": issues #14 request boundary, #15 zod on every REST route, #16 Agent SDK bump for fail-closed hooks, #17 office rules policy + Claude Code adapter, #18 pre-push git guard + credential withholding, #19 OpenCode 2.x only, #20 CEO on Claude Code or Codex, #21 CEO on OpenCode 2, #22 Codex and OpenCode 2 enforcement adapters, #65 one office per SWARM_HOME). One PR per issue or tight issue group, in dependency order. Source of truth: the issue bodies, .ai-factory/ARCHITECTURE.md decisions D-001/D-004/D-005, and .ai-factory/research/upstream-fork-audit/m2-research.json (research plus its verification corrections), checked against current main (100d7df).

## Settings
- Testing: yes
- Logging: verbose
- Docs: yes (each PR updates the docs it changes; docs checkpoint at every PR)
- Constraints: none from the owner; the planner chose the order below
- Delivery: 18 PRs into kingpeti/VisualFactory `main`, strictly one at a time. A PR's branch is cut from `main` only
  after the previous PR merged (branch protection: review threads answered and resolved, CodeRabbit re-review,
  squash merge). Phase N below is PR N. PR 1 also carries this plan file; every PR ticks its own phase's boxes.
  PR titles stay within 66 characters, and no commit, PR body, issue or comment carries AI attribution (D37).

## Context

- Decisions: `.ai-factory/ARCHITECTURE.md` D-001 (OpenCode 2.x only), D-004 (zod at the route), D-005 (enforcement
  through hooks, permission rules and sandboxes; not a security boundary: agents run as the manager's OS user).
  This plan's own decisions are D1-D41 below; tasks cite them by number.
- Research: `.ai-factory/research/upstream-fork-audit/m2-research.json` (opencode2, enforcement, zod,
  storage-identity, each with a skeptic's verification block), `README.md` section 8, `verification.json`.
  This plan supersedes storage-identity plan_items[3] (mandatory request header): see D23 and Phase 2.
- Mapping (2026-12-14): eight read-only mappers checked every issue against main 100d7df, a cross-checker ordered the
  PRs, seven drafters wrote the phases and two adversarial critics checked them (53 findings, all applied). Findings
  that changed the issues' own text: #20's premise is false on main (`shared/models.ts` already accepts `/` ids for
  Codex; only francovp 625e1df rejects them), #18's "per-worktree pre-push hook" is replaced by an env-only git config
  hook, #19's floor is 2.4.4 not 2.0.19, and #14 checks Host on every request (DNS rebinding reads prompts and screens
  through GETs), not only on mutating routes. The PR that needs it amends the issue text first (D30).
- Real exposure today: a cross-site, body-less `fetch(..., {method: 'POST', mode: 'no-cors'})` to
  `/api/repos/:repo/pulls/:n/merge` squash-merges a PR (CORS simple request, no Origin check), `/ws/term` types into
  agents' CLIs from any site, and `npm audit --omit=dev` reports body-parser 2.3.0 (high), @modelcontextprotocol/sdk
  <=1.31.0 (high), cross-spawn 7.0.0-7.1.0 (critical), ws 8.22.0 (high) and zod 4.6.5 (high). Phases 1-4 come first
  for that reason.
- Baseline: `main` = 100d7df; CI green on ubuntu, windows and macos. Use Node 24
  (`export PATH="/c/Users/peti/.fnm/node-versions/v24.22.2/installation:$PATH"`).
- Safety (CLAUDE.md): never touch the live office (`C:\Projects\office-swarm`, ports 4317/5317, `~/.cubefarm`).
  Demo checks: `npm run build`, then
  `SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4391 node --import tsx server/index.ts --demo`.
- Real-CLI gates (D15): PRs 2, 3, 4, 11, 12, 14, 15, 16, 17 and 18 each need real Claude Code, Codex or OpenCode
  sessions before merge (their "Manager gate" lines). The owner authorized the implementing agent on 2026-12-14 to run
  them itself in a throwaway real-mode office against the private scratch repo `kingpeti/vf-gate-scratch`, within
  D15's limits; the phone check, OS prompts and global installs stay the owner's. Versions and results go in each PR
  body.
- Gates per PR: `npm run typecheck`, the affected Vitest files per task, full `npm test` and `npm run build`;
  `node scripts/smoke-package.mjs` when `package.json` or `package-lock.json` change. UI changes get screenshots
  from the demo office in the PR (evidence branch `evidence/pr-<n>`).
- Not a security boundary: after M2 an agent can still reach GitHub through the manager's own login by other means
  (scripts, full-path binaries). Only a GitHub ruleset on the default branch truly blocks pushes; PR 11 files it as a
  follow-up issue.
- OpenCode window: from PR 13 (floor 2.4.4) to PR 16 (V2 launch) OpenCode agents run on neither version. Accepted:
  OpenCode is not on the office PC's PATH today (D41).

## Logging conventions for this plan

- Server: `debugLog(scope, message, data?)` (`server/log.ts`) for verbose flow, printed only when `SWARM_DEBUG`
  enables the scope; `console.warn` for refusals and recoverable failures the manager should see; `console.error`
  for unexpected ones. Scopes: `rest`, `boundary`, `officelock`, `rules`, `hooks`, `gitguard`, `opencode`, `ceo`,
  `codex`. Rule denials use one field set (D39).
- Client: `console.debug('[scope] ...')` for verbose flow, `console.warn` for failures.
- Never log tokens, credentials, cookies, prompt bodies or full PR bodies; log ids, decisions, counts and hosts.

## Validation convention for this plan (D-004)

Every route with a body (or a query that reaches `gh` argv or disk) validates it with zod through `parse(schema,
value)` in `server/restInput.ts` (Phase 1), which throws `HttpError(400)` with a readable message. Schemas stay
server-side (zod in `shared/` would ship to phones). Shapes, types and generous caps in zod; user-facing limits stay
in Swarm (exception: `server/sendBack.ts`'s request-changes note). `z.object` (unknown keys stripped) once a schema is
complete; never `strictObject` (tabs left open across a self-update would break). Exempt: `/api/hooks/:token`,
`/api/mcp/:token` and the raw `/api/voice/transcribe` body.

## Owner decisions (confirmed 2026-12-14)

1. Office rules have four kinds: builder, tester, read-only, ceo (D1). Read-only shells use an allowlist (D3). The pure
   policy lives in `server/officeRules.ts`, every per-CLI translation in `server/cliRules.ts` (D4).
2. The request boundary checks Host on every request and websocket upgrade, trusts `*.ts.net`, the "Office address for
   links" setting and `SWARM_ALLOWED_ORIGINS`, and allows originless clients (D22, D23).
3. The git guard is an env-only config hook (git >= 2.54, visible warning below); tester, CEO and read-only sessions
   lose GitHub and git credentials (D11, D12).
4. The implementing agent runs the real-CLI gates itself within D15's limits.

Planner defaults the owner accepted with the plan: the CEO writes notes through an office `save_notes` tool (D2); the
SDK pinned exactly to 0.3.345 and the OpenCode floor 2.4.4 (D5, D14); PRs 14 and 15 land before OpenCode 2's
integration so the OpenCode gate holds back only PRs 16-18; Box agents get credential withholding and the guard in M2,
their tool-call checks are a follow-up (D13); issue texts are amended and follow-up issues filed with `gh` by the PR
that needs them (D30, D31); PR 4 files its own issue and raises the direct dependency floors (D40).

## Commit Plan
- PR 1: "docs(aif): plan M2 platform rules", then "fix(server): validate the merge method with zod in restInput.ts"
- PR 2: "fix(server): refuse cross-site requests and websocket upgrades"
- PR 3: "chore(deps): pin the Agent SDK to 0.3.345 for fail-closed hooks"
- PR 4: "chore(deps): apply npm audit fixes to production dependencies"
- PR 5: "fix(workspace): publish cloud leftovers through publishPatch", then "feat(office): allow one office per SWARM_HOME"
- PR 6: "fix(server): validate agent, settings and setup bodies with zod"
- PR 7: "fix(server): validate repo, folder and issue input with zod"
- PR 8: "fix(server): validate the remaining REST bodies with zod"
- PR 9: "fix(models): keep local model ids for Codex in effectiveModel"
- PR 10: "feat(rules): add the pure office rules policy and shell tokenizer"
- PR 11: "feat(clis): enforce office rules in Claude Code"
- PR 12: "feat(security): guard pushes and withhold QA and CEO credentials"
- PR 13: "feat(clis): require OpenCode 2 and say how to install it"
- PR 14: "feat(ceo): run the CEO read-only on Claude Code or Codex"
- PR 15: "feat(clis): enforce office rules on Codex agents"
- PR 16: "feat(clis): run OpenCode 2 with a private server and V2 plugin"
- PR 17: "feat(ceo): run the CEO read-only on OpenCode 2"
- PR 18: "feat(clis): enforce office rules on OpenCode 2 agents"
Each PR squash-merges under its title plus "(#N)"; commit bodies follow the repo's Conventional Commits rules, with
no AI attribution (public fork).

## Planning decisions (D1-D41)

Tasks cite these by number. D1-D36 come from the planning brief, amended after the adversarial critique; D37-D41
are the planner's calls on the drafters' open points.

- D1: Rules kinds: 4 (`builder`, `tester`, `read-only`, `ceo`).
- D2: CEO notes: an office `save_notes` tool from PR 14 for every CLI. Until then PR 10's policy allows the exact
  NOTES.md path for kind `ceo` and PR 11 passes it for the Claude CEO only. PR 14 deletes the allowance,
  `OfficeRules.notesFile`, sessionRules' `notesFile` parameter and the field in `officeRulesSchema`; rules saved in
  CliMeta by PRs 11-13 still parse because `z.object` drops the key.
- D3: Read-only shell: an allowlist of read-only commands defined once in `server/officeRules.ts`; everything else is
  denied.
- D4: Policy API: `server/officeRules.ts` is the pure policy over `ToolCall[]` with its context (kind, defaultBranch,
  workDir, writable, readOnlyDirs, notesFile until PR 14) inside `OfficeRules`. All per-CLI translation lives in
  `server/cliRules.ts`, created in PR 11. defaultBranch lives only inside `OfficeRules` (no
  `SessionOptions.defaultBranch`). `LaunchContext.rules` is added once (PR 11), `LaunchContext.office`
  `{ url } | null` in PR 14, `LaunchContext.cliVersion: string | null` in PR 15. The guarded-command regex source is
  exported once as `GUARDED_COMMAND_SOURCE` from `server/officeRules.ts` (PR 10) and embedded by the Codex hook script
  (PR 15) and the OpenCode plugin (PR 18). One semver helper: `server/versions.ts`, created by PR 12, exports
  `parseVersion` and `versionAtLeast(text: string | null, floor: string): boolean` (false for null; parses
  'codex-cli x.y.z', 'opencode vx.y.z', 'git version x.y.z.windows.n', and the demo values 'demo' and
  'opencode v2.5.1 (demo)'). PR 12 replaces PR 3's inline test helper with it; PR 13 only adds tests.
- D5: SDK exact pin 0.3.345 (verified: bundles Claude Code 2.1.345). File an MCP SDK v2 migration follow-up issue.
  Owner, 2026-12-15: 0.3.345 instead of the planned 0.3.332, because npm `stable` had moved to 2.1.345 (it includes
  2.1.340's fix for HTTP hooks at `localhost` being refused).
- D6: PreToolUse without a decision (`permissions.denyInsteadOfPrompting` was planned in `--settings`; PR 11 left it out,
  see Task 40): handleHook denies
  PreToolUse on an unknown token or an exception. A keeper explicit deny on timeout is a follow-up issue.
- D7: `blockWritesOutsideWorkingDirectories` on; `--add-dir <machine temp>` for builder/tester; Edit denies on linked
  repos' main checkouts.
- D8: Deny lists: tester denies git commit (allows git merge); every kind denies gh release / workflow run / repo edit /
  dispatches and tag pushes; GitHub MCP write tools are denied by name pattern; rules also apply when the manager types
  into an agent's CLI. Each list is narrow and table-tested.
- D9: #17 is two PRs (10 core, 11 adapter).
- D10: Live office across the SDK bump: document "quit the office (Ctrl+C), start it again, update" in the PR body and
  the docs; the launcher's `u` alone keeps the old CLIs running. Corrected in PR 3 by a probe (npm 11.19.1): on Windows
  npm moves a running package's folder aside, so the first SDK change goes through and only the next one fails (EBUSY)
  while a CLI still runs from the old copy.
- D11: #18 mechanism: an env-only config hook (`hook.cubefarm-guard` through `GIT_CONFIG_COUNT` pairs, git >= 2.54; the
  office PC has git 2.56.1) with a visible warning on older git; it writes nothing into clones. Amend the issue text.
- D12: Credentials: tester, ceo and read-only sessions lose GitHub and git credentials (GH_TOKEN, GITHUB_TOKEN,
  GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN, SSH_AUTH_SOCK, SSH_ASKPASS, VSCODE_GIT_*, GIT_ASKPASS='',
  credential.helper='', GH_CONFIG_DIR=<empty dir>, GIT_TERMINAL_PROMPT=0, GCM_INTERACTIVE=never,
  GH_PROMPT_DISABLED=1, a refusing GIT_SSH_COMMAND with GIT_SSH_VARIANT=simple). Builders are refused pushes to the
  default branch, deletions, non-fast-forward pushes and all tag pushes.
- D13: Box (cloud) agents: PR 12 drops GH_TOKEN for non-builders in Boxes and installs the guard; Box hook enforcement,
  the BOX_CODEX_VERSION bump and git >= 2.54 in the Box image are one follow-up issue (PR 12); docs/cloud.md says Box
  tool calls are not checked yet.
- D14: OpenCode floor 2.4.4, re-checked before every spawn, no upper bound.
- D15: Real-CLI checks (the phases' "Manager gate" lines) run before merge in a real-mode office from a throwaway
  clone with its own SWARM_HOME and port against a scratch repo, plus, where useful, a dev script that spawns the CLI
  with launchArgs and a local listener. Versions and results go in the PR body. Owner decision (2026-12-14): the
  implementing agent runs these gates itself, which overrides CLAUDE.md's demo-only rule for them and only for them:
  the clone lives outside the live office (never `C:\Projects\office-swarm`, `~/.cubefarm`, ports 4317/5317), runs
  `SWARM_HOME=<clone>/.swarm-home SWARM_PORT=4391 node --import tsx server/index.ts` (never the launcher or
  `npm run dev/demo/start`, `npx cubefarm`), has the private scratch repo `kingpeti/vf-gate-scratch` as its only floor
  (created once with `gh repo create --private` at PR 2's gate) and is stopped and deleted after each gate. It uses the
  owner's Claude usage and GitHub login. Owner-only steps stay with the owner: the phone check through Tailscale (PR 2),
  any OS prompt (UAC, Windows Firewall, Codex's sandbox setup), and installing global software
  (`npm install -g @opencode/cli` before PR 16, asked for at that point).
- D16: OpenCode V2 scope: drop persisted V1 resume ids visibly; no model switch on resume; no effort-to-#variant
  mapping; defer step and cost forwarding (follow-up issue filed by PR 16).
- D17: #20 waits only for #19's first PR (PR 13), not for the V2 integration.
- D18: CEO hardening: `--strict-mcp-config` (SDK strictMcpConfig) for the Claude CEO only (a Codex CEO keeps the
  manager's config.toml MCP servers: a residual with a follow-up issue); nextSession for every agent (a CLI
  switch starts a fresh session unless live). Both behaviour changes are called out.
- D19: Codex read-only sandbox on Windows 10: the manager runs the probe first (`codex -c windows.sandbox=unelevated
  sandbox ...`). If it works unattended, force unelevated for read-only and ceo on win32; otherwise hooks only, with a
  visible "OS sandbox unavailable" start line. One decision for PR 14 and PR 15: `codexRuleArgs('ceo', { win })`
  equals PR 14's `codexCeoArgs(win)`.
- D20: Codex hook trust: `--dangerously-bypass-hook-trust` for builder, tester and read-only; the CEO relies on its
  static flags (shell off, sandbox read-only, `-a never`) and gets no bypass. Below Codex 0.173 warn visibly.
  PreToolUse hook timeout 120 s. The Codex hook script prints '{}' for allow, passes deny through, fails closed on
  guarded calls when no decision arrives, never exits 2.
- D21: OpenCode rules: global permissions + `agents.cubefarm.permissions` + plugin `session.update`; never `policies`;
  no catch-all allow rule (it would cancel the manager's and the repository's own denies).
- D22: #14 trust: the built-in '.ts.net' suffix + the notify officeUrl ("Office address for links") +
  `SWARM_ALLOWED_ORIGINS`; Origin must equal Host or be trusted.
- D23: #14 scope: Host checked on every request and upgrade; originless requests allowed (CLI hooks and MCP, curl,
  e2e); Fetch Metadata cross-site/same-site refused except top-level GET document navigations outside /api and /ws.
  Supersedes m2-research storage-identity plan_items[3] (recorded in docs/fork.md, not by editing the research file).
- D24: #14 residuals: same-origin gateway previews stay a documented residual fixed by #24; vite.config.ts '/api'
  becomes an object with changeOrigin:false. Follow-up issues: frame-ancestors, keeper hook listener (ptyHost.ts:154).
- D25: #15: every batch in M2; exempt /api/hooks, /api/mcp and raw /api/voice/transcribe; `z.object` (strip unknown
  keys) once a schema is complete; behaviour change (silent drops become 400s) called out.
- D26: Workflow zod schemas stay server-side; PR 8 notes it in ARCHITECTURE.md (:46, :96).
- D27: #65: numbered epoch files in `<home>/office.lock/` (pid, port, host, demo, app, token, version, startedAt, uptime, machine,
  released); the highest epoch is the lock; a claim judges every epoch, publishes the next one whole and keeps it only when no higher
  epoch appears, no lower one is held and, read last, its own file is still at its number (read again before each cleanup removal
  and before the claim resolves); a claimant touches its own file only
  through the handle it created it with (back-off and release mark it released, never by path), so a number reused after the folder
  was deleted by hand is safe; another file is removed only, below its epoch, by a holder that judged it after publishing its own;
  epochs never go back while the folder stays; pidAlive treats EPERM as alive; a lock claimed at an os.uptime more than 2 s above ours
  is from an earlier boot and stale whatever the pid says (uptime, not the wall clock, so clock steps cannot age a live office; passed
  in so the verdict stays pure); a lock from another machine (hostname, platform, OS machine id and, on Linux, the pid namespace), or
  where either side has no readable machine id, is held until released, so a renamed machine's crashed lock waits for a hand delete; a
  file whose pid parses but whose other fields do not (another version's format) is judged by its pid only when its machine is ours,
  never by age; fail closed on a live pid and name the folder to delete; files published whole (fs.link, wx when a link fails with
  anything but EEXIST or ENOENT); exit 1; demo offices too; no escape-hatch env flag; launcher and ptyHost exempt.
- D28: No route-level harness for index.ts in M2; pure tests plus loopback adapter tests plus demo checks.
- D29: Hot shared docs (README.md:153, docs/how-it-works.md Safety model, CLAUDE.md SAFETY and code map,
  docs/cloud.md:58, docs/fork.md ledger): each PR edits only its own sentence or appends its own ledger row; PR 11 owns
  the rewrite of the Safety model paragraph and the coverage clause in README.md:153 ("...unless an office rule
  refuses one (Claude Code agents for now)"). Exception: each enforcement PR (15, 18) updates the coverage clauses
  PR 11 wrote (README.md:153, CLAUDE.md SAFETY, the Safety model's "not covered yet" list) instead of adding a
  contradicting sentence.
- D30: Issue text amendments (#14 scope, #18 mechanism, #19 floor, #20 premise) are made with
  `gh issue edit -R kingpeti/VisualFactory` at the start of the PR that needs them: #14 in PR 2, #18 in PR 12, #19 in
  PR 13 (where the floor ships), #20 in PR 14 (owner approved via the plan).
- D31: Follow-up issues are filed with `gh issue create -R kingpeti/VisualFactory --label swarm:skip` in the PR that
  discovers the need and listed in its body; each is filed once, and later PRs comment on it instead of filing again:
  dev-dependency audit fixes (PR 4); keeper deny on PreToolUse timeout (PR 11); GitHub ruleset on the default branch
  (PR 11; PR 12 comments that the guard is client-side only); keeper hook listener refusing browser requests and
  frame-ancestors (PR 2); MCP SDK v2 migration (PR 3); a leading '-' from publishFolder's sanitizer (PR 7); model-id
  guard for the CEO tools (PR 14); core.hooksPath fallback for old git, Box enforcement + Codex pin bump + Box git, and
  a repository's `.claude/settings.json` env overriding withheld variables (PR 12); the CEO reading secret-looking files
  in floor clones and the Codex CEO loading the manager's ~/.codex MCP servers (PR 14); OpenCode steps, cost and model
  switch on resume (PR 16; PR 18 comments that permission denials belong there too); #24 priority note; #23 depends on
  #65.
- D32: No reviewer session exists (AgentTask is issue|qa|fix): read-only guarantees are proven through QA (tester), the
  CEO, unit tests that construct the read-only kind and `scripts/rules-probe.ts` (PR 15). Say so in PRs 12, 15, 18.
- D33: PR 11 answers PreToolUse with policy decisions only when cli === 'claude' (Codex shares the hook route but its
  hook script discards replies until PR 15): no false ⛔ lines. The demo follows the same rule:
  `demoDeniedPush(rules, issueNumber, cli)` (server/demo.ts, PR 11) draws the ⛔ denial only for 'claude'; PR 12 gives
  the other CLIs the git guard's text; PR 15 moves 'codex' and PR 18 moves 'opencode' to the ⛔ branch (PR 18 then
  deletes the guard-text branch and its demo.test.ts rows). No second builder.
- D34: PR 10's bypass coverage (R3): --no-verify, -c core.hooksPath, --config-env core.hooksPath, git -c hook.* /
  --config-env hook.*, -c credential.helper, command-prefix, export/$env:/set assignments and unset/env -u/
  Remove-Item Env: of GIT_CONFIG_*, GH_CONFIG_DIR, GH_TOKEN, GITHUB_TOKEN, GIT_ASKPASS, plus git credential fill, git
  credential-manager get, gh auth token and gh auth status -t. PR 12 extends the same table with the variables it sets
  or removes (GIT_SSH_COMMAND, GIT_SSH, GIT_SSH_VARIANT, SSH_AUTH_SOCK, GIT_TERMINAL_PROMPT, GCM_INTERACTIVE,
  GH_PROMPT_DISABLED, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM), with table tests.
- D35: Real-git tests skip below git 2.54 with a visible reason (it.skipIf with a message plus a console.warn once);
  the PR body reports skips per CI runner.
- D36: Rename single-letter identifiers on the lines and small functions a task touches (parse's r/i, models.ts
  `(m: string)`, ceoSystemPrompt's `o`); long upstream-hot functions keep untouched lines as they are.
- D37: Delivery format: PR titles are at most 66 characters (squash merges append " (#NN)"; the commit-title hard limit
  is 72). Every phase's PR line reads "PR: `<title>`. Closes|Refs #n. Branch `<branch>`. Depends on PR x." No em
  dashes anywhere. No Co-Authored-By, "Generated with" or other AI attribution in any commit, PR body, issue or
  comment (public fork).
- D38: Adopting kept CLIs across enforcement PRs: a CLI launched before its CLI's adapter landed must not be adopted as
  enforced. LiveCli and CliMeta record `rulesAdapter: 1` when a CLI was launched with its adapter's flags (Codex in PR
  15, OpenCode in PR 18); canAdopt refuses a Codex or OpenCode CLI without it, so the task starts fresh with a terminal
  line saying why. metaOf writes `rulesAdapter` and reconnectClis restores it. A kept CLI started without the rules is
  closed as in PR 11 (reconnectClis), never treated as a builder. Box CLIs are exempt and keep today's same-Box rule (D13). The check is a pure
  helper with tests.
- D39: Debug events use one field set: `debugLog('rules', 'denied', { agentId, cli, kind, tool, rule, subagent })`.
  Every denial reason starts with "Office rule:" and says what to do instead, the hook scripts' local fallback
  included.
- D40: PR 4 raises the direct floors in package.json to the fixed versions npm audit names (ws, zod,
  @modelcontextprotocol/sdk, still 1.x) as well as the lockfile; dev-dependency advisories go to a follow-up issue.
- D41: Planner calls on drafters' open points: repoId's double decode is fixed in PR 7 with a fail-first test (the zod
  repo routes parse req.params through repoId); PR 13 adds no new refusal to updateSettings' defaultCli (only existing
  cliReady callers, scaleTeam included, move to cliProblem); between PR 13 and PR 16 OpenCode agents run on neither
  version, accepted because OpenCode is not on the office PC's PATH today and PR 13's body says so; PR 16 adds no
  `scripts/opencode-smoke.ts` (the real-mode run covers it); `scripts/rules-probe.ts` (PR 15) stays, because no
  read-only session exists (D32); a Codex custom provider whose model names contain '/' can no longer be named (PR 9
  assumption, stated in its body).

## Tasks

### Phase 1: REST input module and the merge method (M2, PR 1)
PR: `fix(server): validate the merge method with zod in restInput.ts`. Refs #15. Branch
`feature/visual-platform-rules`. Depends on none. It is the first M2 PR, cut from main 100d7df, and its body says
"Part of #15". The branch is the plan's own: its first
commit is the plan file, `docs(aif): plan M2 platform rules`, and Tasks 1-3 follow it.

- [x] Task 1: Move parse() and messageBody into a new server/restInput.ts. (#15)
  Files: `server/restInput.ts` (new), `server/restInput.test.ts` (new), `server/index.ts` (edit).
  Header comment: "REST request input (D-004): parse() and the zod schemas for the routes' bodies and queries.
  Server-only: zod in shared/ would ship to every browser, phones included." Imports only `zod`, `./httpError.ts`,
  `./log.ts` and `shared/` constants (never `swarm.ts`, `ceo.ts` or the Agent SDK, so its tests stay light).
  Export `parse<T>(schema: z.ZodType<T>, value: unknown): T`, moved from index.ts:219-223 with the same behaviour and
  message (`${issue.path.join('.') || 'request'}: ${issue.message}`, joined with '; ', thrown as `HttpError(400, ...)`);
  rename `r`/`i` to `result`/`issue` (D36). Export pure `droppedFields(input: unknown, output: unknown): string[]`: the
  top-level keys of a plain-object input that the parsed plain-object output lacks ([] for arrays, null, primitives);
  parse() calls it after a success. Move `messageBody` (:225) with its comment (:224) as a `/** */`, and the
  MESSAGE_MAX import with it. In index.ts import `{ messageBody, parse }` from './restInput.ts', delete :219-225 and the
  now unused MESSAGE_MAX import (noUnusedLocals); the routes at :182, :203, :232-277 and :310 stay as they are. The
  voice comment at :218 then sits right above `sendAudio`, the voice section it describes.
  Tests: `server/restInput.test.ts` (imports only restInput.ts and shared constants): parse returns the schema output,
  including a `.default()`; a failure throws an `HttpError` with status 400; undefined against a `z.object` gives
  exactly 'request: Invalid input: expected object, received undefined' (not a TypeError); an array body gives
  'request: Invalid input: expected object, received array'; two issues are joined with '; '; a nested path reads
  'a.b: ...'. droppedFields: `{ text, extra }` against messageBody gives ['extra']; keys a default adds are not
  reported; arrays and primitives give []. messageBody: MESSAGE_MAX + 1 characters pass (Swarm refuses them in its own
  words, as e2e/longMessage.spec.ts:56 expects), MESSAGE_MAX * 2 + 1 are refused, a missing text is refused.
  Logging: in parse(), `debugLog('rest', 'refused input', { fields })` and `debugLog('rest', 'dropped unknown fields',
  { fields })`, field paths only, never values.

- [x] Task 2: Validate the merge method. (depends on 1) (#15)
  Files: `server/restInput.ts` (edit), `server/restInput.test.ts` (edit), `server/index.ts` (edit).
  `export const mergeBody = z.object({ method: z.enum(['squash', 'merge', 'rebase']).default('squash') })`. Route
  POST /api/repos/:repo/pulls/:n/merge (index.ts:178): `swarm.mergePull(repoId(req), num(req.params.n),
  parse(mergeBody, req.body ?? {}).method)`. Today any string reaches github.ts:210 as `--${method}`, so a body such as
  `{"method":"admin"}` injects a `gh pr merge` flag. The zod output type matches `Swarm.mergePull` (swarm.ts:2067), so
  typecheck links them. The only callers (KanbanView.tsx:159, PocketApprovals.tsx:36) send the default.
  Tests: `{}` gives 'squash'; 'merge' and 'rebase' pass; 'admin', 'auto', 'disable-auto', 'body-file=x',
  'squash --admin', 5 and null are refused with 'method: Invalid option: expected one of "squash"|"merge"|"rebase"'.
  Logging: none beyond Task 1.

- [x] Task 3: Write the REST input convention down. (depends on 2) (#15)
  Files: `CLAUDE.md` (edit), `.ai-factory/rules/base.md` (edit), `.ai-factory/DESCRIPTION.md` (edit).
  CLAUDE.md Conventions :203-205: keep the REST errors sentence, drop the zod clause, and add a bullet: "REST input
  (D-004): a route with a JSON body parses it with `parse(schema, req.body)` from `server/restInput.ts`, which answers
  400 `field: problem; ...` (`request: ...` for the body itself). Schemas live in `restInput.ts` (server-only: zod in
  `shared/` would ship to phones) and check shape, types, enums and generous caps; user-facing limits, state rules
  (404/409) and the tested sanitizers stay in Swarm, typed `z.unknown()` at the route. Complete schemas use `z.object`
  (unknown keys dropped); pass `req.body ?? {}` only when every field is optional. Agent callbacks (`/api/hooks`,
  `/api/mcp`) and raw bodies (`/api/voice/transcribe`) are outside this rule. Exception: `server/sendBack.ts` keeps
  `requestChangesBody` and `parseSendBackNote`; there the 4000-character note limit is checked in zod, with its tests in
  `sendBack.test.ts`. Routes #15 has not reached yet still check their bodies by hand." Code map, after `httpError.ts` (:116): "`restInput.ts`: REST input (D-004):
  `parse(schema, value)` (HttpError 400 `field: problem`) and the routes' zod schemas; server-only." base.md :27-28:
  append "; request bodies are parsed with zod through `parse()` in `server/restInput.ts` (400 `field: problem`)".
  DESCRIPTION.md :34: "zod 4 (CEO tools; REST routes through `server/restInput.ts`, D-004)".

- [x] Task 4: Verify and open the PR. (depends on 1-3)
  Commit order: the plan file `.ai-factory/plans/feature-visual-platform-rules.md` is the branch's first commit, `docs(aif): plan M2
  platform rules` (no AI attribution); the code and doc commits of Tasks 1-3 follow it, one per task.
  Gates: `npm run typecheck`; `npx vitest run server/restInput.test.ts server/sendBack.test.ts shared/message.test.ts
  server/mergeRaces.test.ts`; full `npm test`; `npm run build` (no package change, so no smoke-package).
  Demo: after the build, `SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4391 node --import tsx server/index.ts --demo`
  (PowerShell: `$env:SWARM_HOME="$PWD\.swarm-home"; $env:SWARM_PORT="4391"; node --import tsx server/index.ts --demo`);
  the banner says DEMO MODE with a `state:` path inside `.swarm-home`. Take a repo id and an open PR from
  `GET /api/state`. From Git Bash (in PowerShell use `curl.exe`, not the `curl` alias): `curl -s -w ' %{http_code}'
  -X POST -H 'Content-Type: application/json' -d '{"method":"admin"}'
  http://localhost:4391/api/repos/<encodeURIComponent(id)>/pulls/<n>/merge` gives 400 and the method message; the same
  POST without a body merges the fake PR (200) or answers Swarm's usual 4xx. Browser (Playwright tools): message an
  agent and the CEO, merge a passed PR from the Kanban; no new error toasts. No screenshots (no UI change). Stop the
  office; never commit `.swarm-home`.
  PR body: "Part of #15"; the plan file `.ai-factory/plans/feature-visual-platform-rules.md` (this PR's first commit, the M2 plan
  for all 18 PRs); the module and the converted route; behaviour change: a merge method other than squash, merge
  or rebase (null included) is a 400 instead of reaching gh; not claimed: CSRF on body-less POSTs (#14, PR 2) and
  agents merging by themselves (#17); unverified: whether an injected `--admin` or `--auto` would actually have merged
  (the fix does not depend on it); no demo.ts change (no new Backend method, CEO tool or capability); manager gates:
  none; follow-up issues: none. No AI attribution (D37). Tick Tasks 1-4 in the plan file.

### Phase 2: Request boundary (M2, PR 2)
PR: `fix(server): refuse cross-site requests and websocket upgrades`. Closes #14. Branch `feature/visual-request-boundary`. Depends on PR 1.
Manager gates (D15), both recorded in the PR body and both done before merge:
1. Real CLI callbacks through the boundary. A real-mode office from a throwaway clone (own SWARM_HOME, own port, the private scratch repo `kingpeti/vf-gate-scratch`, created here once with `gh repo create kingpeti/vf-gate-scratch --private`, D15) started with `SWARM_DEBUG=boundary`: one Claude Code agent task and one CEO message that calls an office tool (`/api/mcp/:token`) log no `[boundary] refused` line (Codex notify and the OpenCode plugin too where installed). Versions and results go in the PR body.
2. A real phone, checked by the owner (owner-only, D15) (#14's bullet "--host, phone access and previews through the gateway still work"; the curl simulation in Task 9 is not enough, because the reference implementations broke on exactly this case). A demo office (own SWARM_HOME and port, `SWARM_HOST=0.0.0.0`, `SWARM_DEBUG=boundary`) opened from a real phone through `tailscale serve --bg <port>` and through the LAN address: load the page, open a terminal tab (/ws/term), send one mutating action and open one preview through /preview/<port>/. The Host and Origin the server saw (the `[boundary] accepted` debug lines, Task 6) go in the PR body. The PR is not merged until this is recorded.

- [x] Task 5: Amend #14 and write the pure decision. (depends on PR 1) (#14)
  Files: `server/requestBoundary.ts` (new), `server/requestBoundary.test.ts` (new).
  D30 first: `gh issue edit 14 -R kingpeti/VisualFactory` records the scope taken (D23): Host checked on every request and upgrade (DNS
  rebinding reads /api/state, prompts and screens through GETs), originless requests allowed, Fetch Metadata cross-site/same-site refused
  except top-level GET navigations outside /api and /ws, same-origin gateway previews left to #24.
  Header comment: role; covers T1 (CSRF, cross-site websocket hijacking) and T2 (DNS rebinding); not authentication, no defence against
  local processes or same-origin gateway pages. The pure part imports only `node:net`. Types: `BoundaryRequest { method: string; url: string;
  upgrade: boolean; host, origin, fetchSite, fetchMode, fetchDest: string | null }`, `BoundaryTrust { names: ReadonlySet<string>;
  suffixes: readonly string[]; origins: ReadonlySet<string> }`, `BoundaryRefusal = 'malformed' | 'host' | 'origin' | 'cross-site'`.
  `checkRequest(request, trust): { allow: true } | { allow: false; reason: BoundaryRefusal }`, first failing step wins:
  (a) url in origin-form (starts with '/', not '//', no whitespace or '#'), else 'malformed';
  (b) `parseAuthority(host)` gives `{ hostname, port: number | null }` or null (no userinfo, path, comma or space; port digits 1-65535;
  IPv6 only bracketed), else 'host';
  (c) the lowercased hostname is 'localhost', a canonical IP literal (`isIpLiteral`: dotted quad without leading zeros, or bracketed
  `isIPv6` without a '%' zone), in `names`, or ends with a suffix after a non-empty label, else 'host'; Host ports are not checked;
  (d) a `fetchSite` other than null, 'same-origin' or 'none' (repeats and unknown values included) passes only for a non-upgrade GET/HEAD
  with `fetchMode` 'navigate', `fetchDest` 'document' or null, and a path outside `/api/` and `/ws`, else 'cross-site'; `fetchMode`
  alone never refuses (Node's fetch sends `Sec-Fetch-Mode: cors` without a site);
  (e) an Origin must be http(s), pathless and not 'null'; it passes when hostname and port equal the Host's (a portless Host takes the
  scheme's default; case-insensitive) or it is in `origins`, else 'origin'; (f) no Origin: allow (CLI hooks, MCP, notify scripts, curl).
  Also pure: `boundaryTrust({ bindHost, hostname, officeUrl, extraOrigins })` (names: hostname lowercased plus `<hostname>.local`, bindHost
  when it is a DNS name (not an IP, 0.0.0.0 or ::), officeUrl's and extraOrigins' hostnames; suffixes `['.ts.net']` (D22); origins:
  `new URL(officeUrl).origin` plus extraOrigins; '' adds nothing); `parseAllowedOrigins(raw: string | undefined): { origins: string[];
  invalid: string[] }` (comma list, trimmed, http(s) without a path); `refusalMessage(reason, request)`, for 'host': `This office doesn't
  answer to "<name>". Open it at localhost or its IP address, or add https://<name> to Settings, Notifications, "Office address for
  links" (or SWARM_ALLOWED_ORIGINS).`; echoed values capped at 200 characters.
  Tests (decision tables): loopback hosts and IP literals (192.168.1.20, 100.101.102.103, [fd7a:115c:a1e0::1]) pass without Origin;
  injected 'Office-PC' passes as 'OFFICE-PC:4317' and 'office-pc.local'; 'x.tail1234.ts.net' passes while 'ts.net', 'xts.net' and
  'ts.net.evil.com' fail; rebinding names fail (evil.example, 127.0.0.1.nip.io, localhost.evil.com, evil.localhost, 'localhost.');
  non-canonical IPs fail (127.1, 2130706433, 0x7f000001, 0177.0.0.1, [::1%lo0], bare ::1:4317); malformed Hosts fail (user@, /path,
  comma list, ports 0, 65536, +1); Origin equal to Host passes for POST/DELETE and upgrades (https vs portless Host, 'x.ts.net:443');
  mismatches fail (evil, localhost:6301, 127.0.0.1 vs localhost, another tailnet); 'null', file://, a path and two values fail; a
  trusted origin passes with a rewritten Host; dev 5317/5317 passes, 5317/4317 fails; cross-site no-cors /api/voice/sample, cross-site
  navigate /api/state, dest 'iframe' and same-site images fail while cross-site navigate / passes; mode 'cors' without a site passes;
  targets '//evil', '*', 'http://evil/api', '/api state' fail; boundaryTrust rows (bind 0.0.0.0 adds nothing, 'office.lan' adds itself)
  and parseAllowedOrigins('https://a.example, http://b.lan:8080, bogus, https://c.example/path, ftp://d').
  Logging: none (pure).

- [x] Task 6: HTTP and upgrade adapters. (depends on 5) (#14)
  Files: `server/requestBoundary.ts` (edit), `server/requestBoundary.test.ts` (edit).
  `requestFacts(req: http.IncomingMessage, upgrade: boolean): BoundaryRequest` reads Host, Origin and Sec-Fetch-Site/Mode/Dest from
  `req.rawHeaders` (Node keeps only the first Host in `req.headers`) and joins repeats with ', ', so a smuggled second Host or Origin fails
  as 'host'/'origin' instead of reading as originless. `createBoundary(getTrust: () => BoundaryTrust, warn = console.warn)` returns
  `{ middleware, guardUpgrade }` sharing one warn-once Set (fresh per instance, so tests stay independent).
  `middleware(req, res, next)` takes IncomingMessage/ServerResponse like `handleGateway`; a refusal answers 403 with
  `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`, JSON `{ error }` under `/api/` (api.ts toasts it), text/plain
  otherwise, and never calls `next`. `guardUpgrade(req, socket: net.Socket): boolean` writes `HTTP/1.1 403 Forbidden` with
  `Connection: close` and `Content-Length: 0`, destroys the socket once written and returns false. Not ws `verifyClient`: it would miss
  the `upgradeGateway` tunnels.
  Tests (loopback `http.createServer` on 127.0.0.1 port 0, as in previewGateway.test.ts:95-115): Host evil.example gets a 403 JSON and the
  handler never runs; a foreign-Origin POST with a 2 MB body behind `express.json({ limit: '1mb' })` gets 403, not 413; two Host lines over
  a raw `net` socket get 403; a refused page is text/plain with nosniff; matching-Origin and originless POSTs reach the handler. Upgrades in
  front of `new WebSocketServer({ noServer: true })`: a foreign Origin gets the 403 line and no 'connection'; matching or no Origin gets 101.
  Warn-once: a repeated refusal warns once, 101 distinct origins warn 100 times, no hook token appears in any line.
  Logging: `warn` once per `${reason}:${value}` (Set capped at 100), e.g. `  refused a cross-site request from https://evil.example
  (POST /api/repos/x/sync)`; `debugLog('boundary', 'refused', { reason, method, path, host, origin, fetchSite })` on every refusal, and `debugLog('boundary', 'accepted',
  { host, origin })` once per distinct host and origin pair (the same capped Set), so the phone gate can record what real clients send. Paths
  drop the query and show `/api/hooks/…` and `/api/mcp/…` without the token. No cookies or bodies.

- [x] Task 7: Wire the boundary into the office. (depends on 6) (#14)
  Files: `server/index.ts` (edit), `server/notifier.ts` (edit), `server/config.ts` (edit), `vite.config.ts` (edit), `server/notifier.test.ts` (edit).
  notifier.ts: public `officeUrl(): string` returning `this.deps.settings().officeUrl`, with a `/** */`. config.ts: `export const
  ALLOWED_ORIGINS = parseAllowedOrigins(process.env.SWARM_ALLOWED_ORIGINS);`. index.ts (anchors at 100d7df): `node:os` import and
  `ALLOWED_ORIGINS` in the config import (:12); `getTrust()` memoized on `swarm.notifier.officeUrl()` (a settings change applies at once)
  builds `boundaryTrust({ bindHost: HOST, hostname: os.hostname(), officeUrl, extraOrigins: ALLOWED_ORIGINS.origins })`;
  `app.use(boundary.middleware)` right after `const app = express()` (:33), before the gateway (:37), the hook and MCP routes (:40-42) and
  every body parser, with a why comment; `if (!boundary.guardUpgrade(req, socket as Socket)) return;` as the first line of
  `server.on('upgrade')` (:369), covering /ws, /ws/term and gateway tunnels. In the listen callback beside the banner: one `console.warn`
  per invalid SWARM_ALLOWED_ORIGINS entry and `debugLog('boundary', 'trust', { names, suffixes, origins })` once. Nothing else in index.ts.
  vite.config.ts: ``'/api': { target: `http://localhost:${serverPort}`, changeOrigin: false }`` (D24): the string shorthand means
  changeOrigin:true, so dev REST arrives as Host localhost:4317 with Origin localhost:5317 and would be refused; `/ws` and `/preview` keep Host.
  Tests: notifier.test.ts: `officeUrl()` returns the saved notify officeUrl and '' by default. No index.ts harness (D28): Task 9 checks the wiring.
  Logging: the startup warn for invalid entries and the trust debugLog.

- [x] Task 8: Docs. (depends on 7) (#14)
  Files: `README.md`, `docs/pocket.md`, `docs/how-it-works.md`, `docs/fork.md`, `CLAUDE.md`.
  Own sentences only (D29). README.md "It's only open to your own computer" bullet (:155): other websites can't use the office through your
  browser; it answers to localhost, IP addresses, this computer's name and Tailscale `.ts.net` names, other names through "Office address
  for links" or `SWARM_ALLOWED_ORIGINS`. docs/pocket.md "Reach the office from your phone" (:91-118): Tailscale Serve works as is; tunnels,
  custom domains and router names (office-pc.lan) need "Office address for links" or `SWARM_ALLOWED_ORIGINS=https://a.example,http://b.lan:8080`;
  what a refusal looks like; gateway previews share the office's origin until #24. docs/how-it-works.md Safety model (:86-92): one new
  paragraph on the boundary and its residuals (local processes, same-origin gateway previews, no Fetch Metadata over plain-HTTP LAN,
  clickjacking); PR 11 rewrites around it. docs/fork.md ledger row: Request boundary | localloop-pro/cubefarm, mgscox/cubefarm | ideas and
  test cases from 9b14196, e8a0107, 12b43f2, 7efb8b3, written fresh | this PR | IP-literal and name allowlist, .ts.net, officeUrl and env
  origins, originless allowed, no client-port case | `server/requestBoundary.test.ts`. D23: the same ledger entry records that #14's design
  supersedes `storage-identity.research.plan_items[3]` of `.ai-factory/research/upstream-fork-audit/m2-research.json` (originless
  requests allowed, no X-Cubefarm-Request header, frame-ancestors moved to a follow-up); the research file itself is not edited. CLAUDE.md: code map line for `requestBoundary.ts`
  beside `previewGateway.ts` (:112); one Conventions sentence (browser-facing routes sit behind the boundary; non-browser callers send no
  Origin). bin/cubefarm.js unchanged (an env var, not a flag).

- [x] Task 9: Verify and open the PR. (depends on 5, 6, 7, 8) (#14)
  Gates: `npm run typecheck`; `npx vitest run server/requestBoundary.test.ts server/notifier.test.ts server/config.test.ts
  server/previewGateway.test.ts server/pwa.test.ts`; full `npm test`; `npm run build`. No smoke-package (no package change).
  Demo after the build (`SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4391 node --import tsx server/index.ts --demo`): with the Playwright tools,
  http://localhost:4391 and http://127.0.0.1:4391 load the office, /ws connects, a terminal tile streams, Sync works, pocket mode loads;
  screenshot for the PR. curl: `-H 'Host: evil.example:4391' /api/state` 403; POST sync with `Origin: https://evil.example` 403, without
  Origin 200; POST `/api/hooks/unknown` with `{}` answers `{}`; Host and Origin `office-pc.tail1234.ts.net` 200, Origin
  `https://evil.tailB.ts.net` 403; `Sec-Fetch-Site: cross-site` with `Sec-Fetch-Mode: no-cors` on /api/voice/sample 403, with `navigate`
  on / 200. A node `ws` client on /ws and /ws/term?agent=<id>: foreign Origin 403, office Origin 101, none 101. A throwaway page on an
  ephemeral port (`listen(0)`) tries a no-cors POST and a WebSocket to localhost:4391: one warn per origin, no socket, nothing synced.
  `SWARM_HOST=0.0.0.0`: http://<LAN-IP>:4391 and http://<hostname>:4391 work from this PC (the real phone is manager gate 2). Gateway: a demo preview under
  /preview/<port>/ passes with ts.net Host and Origin; its upgrade with a foreign Origin gets 403. Dev proxy only in a throwaway clone
  outside the live office: `node scripts/office.mjs --dev --demo` with its own SWARM_HOME, `SWARM_PORT=4391` and a free SWARM_CLIENT_PORT
  (not 5317): a REST action through Vite works. Stop every office; don't commit `.swarm-home`.
  PR body: D22-D24 as taken; behaviour changes (cross-site requests and upgrades refused; phones on names other than IPs, the PC's name or
  .ts.net get a 403 until "Office address for links" or SWARM_ALLOWED_ORIGINS is set; the dev proxy); unverified facts (CLIs send no
  Origin, no Fetch Metadata over plain-HTTP LAN, ts.net zone control, Chrome LNA on WebSockets, Cloudflare Tunnel Host rewriting);
  residuals; both manager gates' results. No AI attribution (D37). Follow-ups (D31, each filed once with
  `gh issue create -R kingpeti/VisualFactory --label swarm:skip`, listed in the body): frame-ancestors
  on office pages but not gateway-proxied ones; the keeper hook listener refusing browser requests (ptyHost.ts:154); and
  `gh issue comment 24 -R kingpeti/VisualFactory` that the gateway's own origin gains priority once PR 11 enforces rules. Tick Tasks 5-9
  in the plan file.

### Phase 3: Pin the Claude Agent SDK (M2, PR 3)
PR: `chore(deps): pin the Agent SDK to 0.3.345 for fail-closed hooks`. Closes #16. Branch `feature/visual-sdk-pin`. Depends on PR 2.
Manager gate: real Claude Code 2.1.345 sessions in both runtimes before merge (Task 12).

- [x] Task 10: Pin @anthropic-ai/claude-agent-sdk to exactly 0.3.345. (depends on PR 2) (#16)
  Files: `package.json` (edit), `package-lock.json` (edit), `server/clis.test.ts` (edit).
  Why: 0.3.345 bundles Claude Code 2.1.345 (npm `stable`), which has what PR 11 needs: `onFailure: 'block'` on settings
  hook handlers (2.1.295) and on SDK hook matchers (2.1.317), and `permissions.denyInsteadOfPrompting` (2.1.319).
  `commandFor()` (`server/clis.ts:106-108`) runs the SDK's bundled binary, so the pin decides every local agent's Claude
  Code; `boxVersions()` (:181-188) installs the same version in Boxes. Today `package.json:50` is `^0.3.283`.
  Windows: stop any demo office and anything running `node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe`
  first, or npm fails with EBUSY. Run `npm install --save-exact @anthropic-ai/claude-agent-sdk@0.3.345`.
  Expected diff: `package.json:50` becomes `"0.3.345"`; in the lock only the root entry, `node_modules/@anthropic-ai/
  claude-agent-sdk` (:62) and its 8 platform optionals (:86-189). Its peers are unchanged (zod ^4.0.0,
  @anthropic-ai/sdk >=0.93.0, @modelcontextprotocol/sdk ^1.29.0): if any other package moves, restore both files
  (`git checkout -- package.json package-lock.json`) and report instead of committing.
  Check `npm ls @anthropic-ai/claude-agent-sdk` (one 0.3.345, nothing invalid) and that the installed package.json's
  `claudeCodeVersion` is `2.1.345`. No source change is expected: if `npm run typecheck` fails on SDK type changes, stop
  and report them (no casts, no `@ts-ignore`).
  Tests: `server/clis.test.ts` describe('boxVersions') (:326-333; rename `v` to `versions` on touched lines): (1) the root
  package.json dependency matches `/^\d+\.\d+\.\d+$/` (read with `fs.readFileSync(new URL('../package.json',
  import.meta.url), 'utf8')`); (2) `versions.claude` is at least `2.1.319`, compared numerically part by part with a small
  inline `atLeast(version, floor)`, never as strings. Both fail on `^0.3.283` (Claude Code 2.1.283).
  Logging: none (dependency change only).

- [x] Task 11: Document the pin and "quit the office, then update". (depends on 10) (#16)
  Files: `docs/how-it-works.md` (edit), `docs/fork.md` (edit).
  how-it-works.md:79 (Claude Code bullet), one sentence: the office pins the Agent SDK exactly (0.3.345, Claude Code
  2.1.345) because its hooks must fail closed; cloud Boxes reinstall Claude Code once when that version changes.
  "Updating the office" (:205-218), after step 4 (:214), D10: on Windows npm moves a running `claude.exe`'s package aside,
  so an update that changes the Agent SDK goes through and only the next one fails with EBUSY while a CLI still runs from
  the old copy (corrected in PR 3 by a probe). To pick up new enforcement on running agents, quit the office (Ctrl+C in the launcher, which sends `restart: false` so the CLIs stop; it reads no `q`), then start it again; the
  launcher's `u` alone keeps the old CLIs running. The PR body says the same.
  fork.md "Syncing with upstream" (:40-60), step 3's conflict hotspots: package.json pins the Agent SDK exactly (#16);
  keep the fork's pin when upstream moves its range, and regenerate package-lock.json with Node 24's npm.
  Logging: none.

- [x] Task 12: Verify and open the PR. (depends on 11) (#16)
  Gates: `npm run typecheck`, `npx vitest run server/clis.test.ts`, full `npm test`, `npm run build`,
  `node scripts/smoke-package.mjs` (package files changed).
  Demo (port 4391): manager's console, Settings, "How agents run", pick "Real terminals"; let an agent take an issue
  through QA to its PR and send the CEO a chat; switch to the Agent SDK runtime and repeat. Expect the same flow and no
  new errors in the server output. The demo never runs Claude Code, so this only shows nothing else broke; no UI change,
  no screenshots.
  Manager gate: in a throwaway clone (own SWARM_HOME, port and scratch repo; never C:\Projects\office-swarm or ports
  4317/5317) run one terminal-runtime agent and one Agent SDK agent through a small issue. Check: the trust prompt is
  answered, ⏺ steps reach the office (HTTP hooks on 127.0.0.1), the status line shows, no "Settings Error" dialog or
  --disallowedTools warning appears, the SDK session starts. Record the bundled binary's `claude --version`.
  Follow-up issue (D5, D31): `gh issue create -R kingpeti/VisualFactory --label swarm:skip` "Move the office's MCP
  endpoints to MCP SDK v2" (cliRunner.ts:6 StreamableHTTPServerTransport, ceo.ts createSdkMcpServer, ceo.test.ts's v1
  Client and InMemoryTransport; waits until the Agent SDK's peer range allows v2).
  PR body: assumptions (lock regenerated with Node 24; 2.1.345 changes nothing else the office relies on), unverified
  facts (clis.ts:345 TRUST_PROMPT against the 2.1.329 trust dialog's hooks warning),
  behaviour changes (agents run Claude Code 2.1.345 instead of 2.1.283; Boxes re-run setup once; quit the
  office before updating on Windows), the manager gate result, the follow-up issue number. No AI attribution (D37). Tick
  Tasks 10-12 in the plan file.

### Phase 4: Production dependency audit fixes (M2, PR 4)
PR: `chore(deps): apply npm audit fixes to production dependencies`. Closes #79 (filed in Task 13). Branch `feature/visual-prod-audit-fixes`. Depends on PR 3.
Manager gate: one real CEO chat through /api/mcp before merge (Task 15). The owner's approval of this plan covers filing the issue (Task 13).

- [x] Task 13: File the audit issue. (depends on PR 3)
  Files: none.
  `gh issue create -R kingpeti/VisualFactory --label swarm:skip --title "Apply npm audit
  fixes to production dependencies"`, body = this table (`npm audit --omit=dev`, 2026-12-14: 10 advisories, 1 critical,
  4 high, 5 moderate, all fixable inside the current ranges, no semver-major):
  | Package | Now | Advisories; fixed in | Pulled by | Target |
  | --- | --- | --- | --- | --- |
  | @modelcontextprotocol/sdk | 1.30.1 | 3 high, 2 moderate; >=1.32.0 | direct ^1.30.1 (Agent SDK peer ^1.29.0) | 1.32.2 |
  | cross-spawn | 7.0.6 | critical GHSA-ghv9-86vm-4v8m, 2 high; >=7.1.1 | MCP SDK ^7.0.5; dev cross-env via @react-three/drei | 7.1.2 |
  | hono | 4.13.9 | 5 moderate, 1 low; >=4.13.16 | MCP SDK ^4.11.4 | 4.13.27 |
  | @hono/node-server | 2.1.1 | 3 moderate; >=2.1.6 | MCP SDK | 2.1.12 |
  | body-parser | 2.3.0 | high GHSA-27r3-jxmh-p828; 2.4.0 | express ^2.2.1 | 2.4.0 |
  | ws | 8.22.0 | high GHSA-37g9-w4hg-h9qr; >=8.23.0 | direct ^8.22.0; @upstash/box | 8.23.2 |
  | zod | 4.6.5 | high GHSA-mrhx-c7xc-m3w5; >=4.6.6 | direct ^4.0.0 | 4.6.7 |
  | qs | 6.16.0 | moderate; above 6.16.0 | express, body-parser | 6.17.2 |
  | fast-uri | 3.1.8 | moderate; >=3.1.9 | ajv 8.20.0 | 3.1.9 |
  | ip-address | 10.7.2 | moderate; above 10.7.3 | express-rate-limit 8.7.0 | 10.7.7 |
  Logging: none.

- [x] Task 14: Raise the direct floors and move the lockfile to the fixed versions. (depends on 13)
  Files: `package.json` (edit), `package-lock.json` (edit).
  D40: first raise the direct floors in package.json to the fixed versions the audit names, so installs that resolve ranges themselves
  (`npx cubefarm`, and `scripts/smoke-package.mjs`) cannot pick a vulnerable release: `@modelcontextprotocol/sdk` `^1.32.0` (:52),
  `ws` `^8.23.0` (:58), `zod` `^4.6.6` (:59); no other line changes. The majors stay: MCP SDK 1.x, ws 8.x, zod 4.x.
  Re-run `npm audit --omit=dev`; if it differs from the table, stop and report (a newly listed package joins only when its
  fix is inside its range and it is production-only; say so in the PR body). Then, with the demo office stopped (Windows
  file locks), run `npm update @modelcontextprotocol/sdk cross-spawn hono @hono/node-server fast-uri ip-address qs
  body-parser ws zod`. With the floors already raised, `update` moves the lockfile to the Target column and keeps package.json as edited; never add `--no-save`
  (it skips the lockfile too). Never `npm audit fix`: it runs a full install and also moves dev dependencies (concurrently,
  shell-quote, vite, vitest, source-map-js, @vitest/mocker), which get their own issue (Task 15).
  Expected: `git diff --stat` shows only package.json (those three lines) and package-lock.json; versions are the Target column or a newer in-range release
  (list the actual ones in the PR body); body-parser 2.4.0 also moves content-type (^2.1.0) and iconv-lite (^0.7.3). Must
  hold: @modelcontextprotocol/sdk stays 1.x (Agent SDK peer; `ceo.ts:191` createSdkMcpServer().instance and
  `cliRunner.ts:88-102` handleMcp), cross-spawn stays 7.x (8.0.0 is out of range), hono stays 4.x. `npm audit --omit=dev`
  reports 0, and `npm ls @modelcontextprotocol/sdk ws zod cross-spawn body-parser` shows nothing invalid or duplicated.
  Tests: none new (no source change, no behaviour meant to change). Run `npx vitest run server/ceo.test.ts
  server/outbox.test.ts server/presence.test.ts server/notifier.test.ts server/scale.test.ts` (MCP client and zod schemas,
  websocket fan-out), then full `npm test`.
  Logging: none (no code change).

- [x] Task 15: Verify and open the PR. (depends on 14)
  Gates: `npm run typecheck`, full `npm test`, `npm run build`, `node scripts/smoke-package.mjs` (package files changed).
  Demo (port 4391): open an agent's desk and watch its live terminal (/ws/term), assign an issue from the Kanban and send
  an agent a message from the phone (REST bodies through body-parser), reload the tab (snapshot over /ws). Expect no
  400/500 in the server output and no reconnect loop. No UI change, no screenshots.
  Manager gate: in a throwaway real-mode clone (own SWARM_HOME, port, scratch repo), one CEO chat in the terminal runtime
  that calls an office tool (for example "list the open issues"); it goes through /api/mcp and the updated MCP SDK, which
  no test covers over HTTP.
  Follow-up issue (D31): `gh issue create -R kingpeti/VisualFactory --label swarm:skip --title "Apply npm audit fixes to dev
  dependencies"` (concurrently and shell-quote critical, vite and source-map-js high, vitest and @vitest/mocker moderate; check
  whether vite or vitest needs a major).
  PR body: audit before and after, the version table, the cross-spawn assessment (only the MCP SDK's stdio client
  transport and dev tooling load it; the office uses the streamable HTTP server transport and the in-process SDK server,
  so office code never reached it), behaviour changes (body-parser 2.4.0 also decodes zstd request bodies; ws 8.23 adds
  the maxPendingAutoPongs limit; zod 4.6.6 checks size bounds before parsing), assumptions (`npx cubefarm`
  installs resolve ranges themselves because dist-server keeps packages external, so D40 raises the three direct floors as well as the
  lockfile), the manager gate result, the follow-up issue number. No AI attribution (D37). Tick Tasks 13-15 in the plan file.

### Phase 5: One office per SWARM_HOME (M2, PR 5)
PR: `feat(office): allow one office per SWARM_HOME`. Closes #65. Branch `feature/visual-office-lock`. Depends on PR 4.

- [x] Task 16: Save cloud machines' leftovers through publishPatch. (depends on PR 4) (#65)
  Files: `server/workspace.ts` (edit), `server/boxMachines.ts` (edit), `server/workspace.test.ts` (edit), `server/boxMachines.test.ts` (edit).
  workspace.ts: extract private `publishLeftovers(staged: string, dir: string, base: string): Promise<string>` from saveLeftovers'
  `withRepoLock('leftovers', ...)` block (:703-707: publishPatch, then pruneLeftovers(patch)); saveLeftovers calls it and behaves as
  before (it keeps its own temp folder, where git writes). Export `saveLeftoverPatch(fullName: string, base: string, body: Buffer):
  Promise<string>`: an empty body throws (an empty .patch reads as a claim pruning never removes), `dir = path.join(HOME_DIR, 'leftovers',
  fullName.replace('/', '__'))`, mkdir recursive, `tmp = await fs.mkdtemp(path.join(dir, '.tmp-'))`, write `patch.staged` in it, `return
  publishLeftovers(staged, dir, base)`, `removeDir(tmp)` in finally. Export `survivors` (:826).
  boxMachines.ts: `saveLeftovers` (:345-353) becomes ``return saveLeftoverPatch(fullName, `machine-${machine}-${stamp(new Date())}`, data)``,
  dropping the stat loop and the replacing `fs.writeFile`; value import from './workspace.ts' beside the type import (workspace.ts imports
  only config, exec and log: no cycle). `remove()` (:234-261) returns `patches: await survivors(patches)` on success: Box saves now prune,
  so a later repo's save can remove an earlier one of the same removal. A failed save still lands in remove()'s catch, which keeps the Box.
  Tests: workspace.test.ts: saveLeftoverPatch publishes the whole body at `<base>.patch`; two concurrent calls with one base give `.patch`
  and `-2.patch`, each with its own bytes; no `.tmp-` entry is left; an empty body rejects and writes nothing. boxMachines.test.ts (fake
  timers on `Date` at a fixed day): a leftovers patch aged 31 days with `fs.utimes` is pruned by remove() (fails on main, where Box saves
  never prune); a pre-existing `machine-a1b2c3d4-<stamp>.patch` stays byte-identical and remove() returns the `-2.patch`; no `.tmp-` left;
  the :152-167 name pattern unchanged. Paths via `path.join`, expectations with `[\\/]`.
  Logging: `debugLog('workspace', 'saved a patch', { base, bytes })` in saveLeftoverPatch; failures keep remove()'s `deps.log` line.

- [x] Task 17: Pure office lock rules. (depends on PR 4) (#65)
  Files: `server/officeLock.ts` (new), `server/officeLock.test.ts` (new).
  Header comment: one office per SWARM_HOME (#65); a folder inside the home, so 8.3 names and junctions meet the same lock; numbered
  epoch files, so no claimant ever removes a lock on a verdict alone; a live pid fails closed.
  `OfficeLock { pid: number; port: number; host: string; demo: boolean; version: string; app: string; startedAt: number; uptime: number; machine: string | null; token: string; released?: boolean }`
  (D27's fields; version and startedAt for the message, uptime for the boot rule, machine for homes on a share and for containers:
  `<hostname> <platform> <OS machine id>`, on Linux followed by the pid namespace, null when this machine's id cannot be read);
  `PartialLock = { pid: number; machine: string | null; released?: true }`; `OfficeInfo = Pick<OfficeLock, 'port' | 'host' | 'demo' | 'version' | 'app'>`.
  `officeLockDir(home)` = `path.join(home, 'office.lock')`. `lockEpochs(names: string[]): number[]`: the names that are positive
  integers without leading zeros, highest first (temps and anything else ignored). `parseOfficeLock(text): OfficeLock | PartialLock | null`
  with a zod `z.object` (pid a positive int, port an int 0-65535, startedAt a finite number, uptime finite and >= 0, machine a
  non-empty string or null, token non-empty, released an optional boolean); JSON whose pid is a positive int but whose other fields fail
  gives a `PartialLock` (another version's format, so a format change never makes a live office look unparsable; machine is its
  `machine` when that is a non-empty string, else null; released is kept when it is literally true); anything else gives null.
  `pidAlive(pid, kill = process.kill): boolean`: `kill(pid, 0)` returning means true, ESRCH false, EPERM and anything else true (fail
  closed; Windows throws EPERM for pid 4).
  `lockVerdict(parsed, { ageMs, selfPid, alive, graceMs, uptime, machine }): 'held' | 'starting' | 'stale' | 'released'` (D27), first
  match wins: null younger than graceMs is 'starting' (an office between its wx create and its write where links fail, or a holder
  rewriting its file on release), null and old is 'stale'; `released` (either shape) is 'released'; a lock whose machine is not exactly
  ours, or where either machine is null, is 'held' (its pid and uptime mean nothing here, and a machine we cannot identify may be
  another one); a `PartialLock` (our machine) is 'held' while that pid is alive and not ours, else 'stale' (never by age);
  `lock.uptime` more than 2 s above `uptime` (ours, passed in by the caller so the function stays pure) is 'stale' whatever the pid
  says: claimed in an earlier boot, and Windows reuses pids quickly after a reboot or power loss; uptime only grows within a boot and
  clock steps do not move it, so a live office never meets this rule (the 2 s cover macOS, where libuv's uptime is whole seconds of the
  wall clock minus the boot time); then pid !== selfPid and alive is 'held', a dead pid or our own (reused) is 'stale'.
  `refusalMessage(holder, home, dir)`: `Another office is
  using <path.resolve(home)>: http://<localAddress(host)>:<port> (pid N, started <ISO>, demo, from <app>). Stop it, or start this one
  with its own SWARM_HOME. If no office is running there, delete the folder <dir>.` No URL for port 0, no "demo" for a real office;
  after the pid, "on <hostname>" (the machine's first word, never its OS id) when it is another machine, "on this machine under its
  earlier name <hostname>" when only the hostname differs, "on an unidentified machine" when either machine is null; a `PartialLock`
  gives "Another office (pid N) is using <home>"; holder null gives "Another office is starting on <home>"; all with the same advice.
  Tests: pidAlive with an injected kill (returns, ESRCH, EPERM, EINVAL); parse ('', '{', '{"pid":"x"}' and '{"pid":0}' give null;
  '{"pid":7}' gives `{ pid: 7, machine: null }` and a lock missing uptime keeps its machine;
  '{"pid":7,"machine":{},"released":true}' gives `{ pid: 7, machine: null, released: true }`, judged 'released'; a full lock parses, with and without
  released, with machine null); lockEpochs (['3', '10', '1.abc.tmp', '01', '0', '.DS_Store'] gives [10, 3]); every verdict row,
  including released over a live pid and released from another machine; another machine with a dead pid gives 'held', and so do a lock
  with machine null and our machine null, each with a dead pid; two machines sharing hostname and platform but not the OS id give
  'held' where an uptime above ours would otherwise say 'stale', and so do two that differ only in the pid namespace, with a dead pid; `{ pid, machine }` on our machine alive and old gives 'held', dead
  gives 'stale'; `{ pid: 7, machine: null }` with pid 7 dead gives 'held'; lock.uptime 3 s above ours with a live pid gives 'stale', 1 s above stays 'held';
  lock.uptime below ours with a live pid and startedAt an hour before now minus uptime (a forward clock step) stays 'held'; the message
  carries the URL (0.0.0.0 becomes 127.0.0.1, IPv6 bracketed), pid, demo, app, another machine's hostname but never its OS id,
  the earlier-name wording and the resolved lock folder, and no URL for port 0.
  Logging: none (pure).

- [x] Task 18: Claim, take over and release. (depends on 17) (#65)
  Files: `server/officeLock.ts` (edit), `server/officeLock.test.ts` (edit).
  `claimOffice(home, info, deps?: Partial<ClaimDeps>)` resolves to `{ ok: true; release: () => void; tookOver: OfficeLock | null }` or
  `{ ok: false; holder: OfficeLock | PartialLock | null; message: string }`; `ClaimDeps { pid; alive; now; elapsed; uptime; machine; token; sleep; link; readFile; rm; checkpoint; graceMs; boundMs; stepMs }`
  default to process.pid, pidAlive, Date.now (file ages and startedAt), performance.now (the bound, so a clock step neither stretches
  nor cuts the wait), os.uptime (seconds; each verdict gets `uptime()` and our JSON carries it), readMachine, crypto.randomUUID, a
  setTimeout sleep, fs.promises.link, readFile and rm, a no-op (a test hook awaited before steps 3 and 4, before verify's read of our
  own file, before each cleanup guard read (the read that precedes each cleanup rm), before the read that precedes resolving and between a wx create and its write, with the step and the epoch), 10_000, 15_000 and 150.
  `readMachine(): Promise<string | null>` gives `<os.hostname()> <process.platform> <id>` with the OS machine id: win32 `reg query
  HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid /reg:64` through `run` (exec.ts); linux `/etc/machine-id` then
  `/var/lib/dbus/machine-id` (trimmed; systemd's first-boot `uninitialized` counts as none), followed by the pid namespace from
  `fs.readlink('/proc/self/ns/pid')` (e.g. `pid:[4026531836]`), so a container or sandbox that shares the host's hostname and machine
  id never judges the host's pids, nor the reverse; darwin IOPlatformUUID from `ioreg -rd1 -c IOPlatformExpertDevice`; another
  platform, an empty id, an unreadable namespace or any error gives null (the verdict then holds every lock that is not released).
  A loop bounded by boundMs of `elapsed`; every wait and retry below ends at the bound as a refusal with holder null:
  1) mkdir `officeLockDir(home)` recursive and list it (ENOENT: the folder was deleted again, back to 1); `lockEpochs` gives the
  highest epoch E (none: E = 0).
  2) Read and judge every epoch from E down, skipping 'released' ones: any 'held' is refused naming the highest one; else any
  'starting' sleeps and goes back to 1; else target E + 1 (`tookOver` is the highest 'stale' lock, null when none). E = 0: target 1.
  A read failing with ENOENT goes back to 1; EPERM, EACCES or EBUSY (a name being deleted where deletes are not POSIX: FAT32, exFAT,
  SMB; or a scanner holding the file) sleeps stepMs and goes back to 1. Reading every epoch matters: a backed-off or dead claimant's
  file can sit above the live holder.
  3) Publish ours at `<target>` whole and keep a handle on it: open `<target>.<token>.tmp` with 'wx' (ENOENT, the folder was deleted:
  back to 1), write our JSON (startedAt, uptime, machine, our token), keep that handle, then `link` it to `<target>` (rm the temp path
  in finally, best effort), so a lock never appears half-written. EEXIST: close the handle, back to 1. ENOENT (a holder removed our
  temp as old while we paused, or the folder went): close it, back to 1. Any other link error (EPERM, ENOTSUP, EXDEV; FAT32 and exFAT
  give EISDIR) closes it and falls back to opening `<target>` with 'wx' and writing our JSON through that handle, kept the same way;
  its EPERM/EBUSY (antivirus, delete-pending) sleeps and retries, its EEXIST or ENOENT goes back to 1; any other wx error throws (the
  office must not start).
  4) Verify, reading our own file last: list again; an epoch above ours means we lost. Read and judge every epoch below ours (not only
  down to the first one that is not released; one gone with ENOENT is skipped): any 'held' means a verdict we passed was wrong (an
  unparsable file whose wx writer was only slow). Then read `<target>`: it must still carry our token (gone or another token: the
  folder was deleted by hand while we paused, and our number may now be another office's). A list ENOENT, or a read failing with
  EPERM, EACCES or EBUSY, counts as lost. Lost, or a held lower epoch: back off: truncate and write our JSON with `released: true` at
  position 0 through our handle (never by path), close it and go back to 1 (step 2 then refuses us naming the office that beat us, or
  waits for it). Otherwise we hold the home: rm every epoch below ours in verify's list (the ones it judged) and every temp in it older
  than graceMs, best effort (`force` and no `maxRetries`: rm's retry sleeps would unlink a file up to 600 ms after its guard read; a
  failure is a debugLog line and a later holder removes the leftover), each rm right after a read of `<target>`
  that still finds our token; read it once more, then resolve ok. A guard read that does not find our token (the folder was deleted
  after our last read, maybe replaced by another office's) stops the cleanup, backs off as above and goes back to 1.
  Why it holds: a claimant writes its own file only through the handle it created it with, so it never touches a number reused after
  the folder was deleted, and it holds only when its last read finds its own token at its number: its file cannot reappear once the
  folder is gone, so that read proves its list and its lower reads saw the folder it published into. Any other file is removed only
  by a holder that published its own epoch, found nothing above it, judged that file not held and has just read its own token in
  place, and a claim reads its token once more before it resolves, so a folder deleted during cleanup makes the claim back off
  instead of succeeding. While the folder stays, epochs
  never go back (back-offs and release mark their file; only a holder's cleanup removes files, all below it), so a claimant that
  judged an old maximum and paused finds a higher epoch when it verifies. A wrong verdict is caught by the lower check: a claimant we
  passed that verifies before our epoch appears has written its file by then, so we read it as held and back off, and one that
  verifies later finds ours above and backs off. Step 2 and verify judge every epoch, so a dead or backed-off file above a live holder
  never hides it. Live offices are never judged gone by time: the boot rule uses uptime, which clock steps do not move, a file whose
  pid parses is judged by that pid, and a lock from a machine or pid namespace we cannot tell apart from ours is held. Out of scope:
  deleting the folder after a claim's final read (from there it resolves ok and its office runs, so another claim in a new folder
  also succeeds), or in a pause between a guard read and its rm (that rm can then remove a replacement folder's file; it makes one
  unlink attempt, so the window is one fs call, and Node deletes only by path, with no delete by handle or directory handle); the message says to delete it only when no office is running there. Never write to
  another office's file, and never rename onto a lock (EPERM on Windows while a reader holds it open).
  `release()` is synchronous and idempotent: truncate our handle and write our JSON with `released: true` through it at position 0 (a
  write at the handle's position would append), then close it (a reader in between sees a young unparsable file and waits). It never
  opens a path, so a replaced file is never touched. A failed write is a console.warn, never a throw inside the 'exit' listener.
  Tests (real fs in `fs.mkdtemp(path.join(os.tmpdir(), 'officelock-'))`, removed with maxRetries; sleep via setImmediate, small grace and
  bound): empty home gives `office.lock/1` with our pid and token; release marks it released, a second release is a no-op; after the
  folder is deleted and another claim takes epoch 1, our release leaves that file byte-identical and does not throw; the next claim
  after a release takes epoch 2 with no took-over line and removes 1; a released top over a held lower epoch is refused naming the lower
  holder; readMachine with injected `run`, readFile, readlink, hostname and platform (reg output, the dbus fallback, a trimmed id, ioreg
  output, the linux pid namespace appended; `uninitialized`, an empty id, an unreadable namespace and an error giving null), and on CI's three runners the real reader gives a non-null id; a live
  holder is refused with holder.port and its file untouched; an unparsable lock waits while young and is passed once old; a lock with a
  live pid and an `uptime` above the injected one is passed; a bound below the grace refuses as starting, and with `now` jumping an hour
  between passes a young unparsable lock still waits until `elapsed` reaches the bound; the lock is complete when it appears and no temp
  is left; with `link` failing EPERM, and again EISDIR, the wx fallback claims; a link ENOENT goes back to 1 and claims; `office.lock` deleted at
  the checkpoint before step 3 fails the temp open with ENOENT, and the claim goes back to 1 and takes epoch 1; a lower epoch whose
  read fails EPERM twice and then succeeds is still judged and the claim succeeds; a cleanup rm failing EBUSY still resolves ok and
  leaves that file, with `rm` called once and no `maxRetries` in its options; a back-off and a release both leave JSON that parses; names that are not epochs are ignored and left. Schedules, driven by `checkpoint`: (a) claimants B and C
  both judge a dead epoch 1 stale; B creates 2 and pauses before its verify; C's create of 2 fails, C judges 2 held and is refused naming
  B; B resumes and claims, and nothing of B's was removed; (b) P judges epoch 1 stale and pauses before creating 2; R claims 2 and
  releases; S claims 3 (removing 2); P resumes, creates 2, finds 3 above it, marks its own 2 released, and is refused naming S; S's file
  is byte-identical throughout; (c) two concurrent claims (pids 1001 and 1002, alive to each other) on a stale lock give exactly one ok,
  the other naming the winner; (d) a slow wx writer: an empty `1` aged past grace (created, not yet written); P judges it stale and
  pauses before publishing; the test writes a live holder's lock into `1` (its writer finished and verified); P publishes 2, finds 1
  held below, marks its own 2 released and is refused naming that holder, and `1` is byte-identical; (e) a folder deleted by hand: P
  judges a dead epoch 1 stale and pauses before publishing; the test deletes `office.lock`; Q claims 1; P publishes 2, finds Q's 1 held
  below, marks its own 2 released and is refused naming Q, and Q's file is byte-identical; (f) a replaced number (links failing, so
  every publish is wx): A's wx create of 1 pauses before its write; C judges the empty 1 stale (aged past grace) and pauses before
  publishing; the test deletes `office.lock` while A's handle is open; B claims 1; C publishes 2 and pauses before its verify; A writes
  through its handle, verifies, finds 1 without its token and 2 above, marks only its own file released and is refused naming C; C
  verifies, finds B's 1 held below, marks its own 2 released and is refused naming B; B is the only holder and its file is
  byte-identical throughout; the two-claimant form (no C) ends the same way, A finding its token gone from 1. (f) needs the platform to
  delete a file a process holds open (libuv's POSIX delete on NTFS, any POSIX system): a probe in beforeAll decides, and where it
  cannot the test is skipped with that reason in its name; (g) a folder deleted during verify: P publishes 2 over a dead 1 and
  judges 1; at the checkpoint before P reads its own file the test deletes `office.lock`, and Q (links failing) wx-creates 1 and
  pauses before writing; P finds its 2 gone, marks its own file released and goes back to 1, where it waits on Q's young 1; Q
  writes, verifies and holds, and P is refused naming Q; (h) a dead file above a live holder: Q holds 1 and a dead pid's unreleased
  lock sits at 2; R is refused naming Q on its first pass, creates no epoch file, and Q's file is byte-identical; (i) a folder deleted during cleanup: A verifies 2 over a dead 1
  and pauses at the checkpoint before its cleanup guard read; the test deletes `office.lock`, and B claims 1 and holds; A resumes, its guard
  read finds 2 gone, so it removes nothing, backs off and is refused naming B, and B's file is byte-identical; the same with an empty
  home and the deletion at the checkpoint before the final read: B takes 1 in the new folder, A's final read finds B's token there,
  and A is refused naming B with B's file untouched. Acceptance with a
  real process: spawn `process.execPath` with `-e` and an idle timer (`windowsHide: true`), write a lock naming its pid, kill the tree
  (`taskkill /PID <pid> /T /F` on win32, SIGKILL elsewhere), await 'exit': the next claim takes over and `tookOver.pid` is that pid.
  Logging: `console.warn('  took over <file>: the office that held it (pid N, port P) is gone')`; `debugLog('officelock', ...)` for claimed
  `{ file, epoch, pid, port, demo }`, refused `{ holderPid, holderPort }`, waiting `{ verdict }`, lost to a higher epoch `{ epoch, higher }`,
  lost our number in verify or cleanup `{ epoch, step }`, backed off from a held lower epoch `{ epoch, lower }`, wx fallback `{ code }`, machine id unreadable,
  a read retried `{ file, code }`, old epochs removed `{ count }`, a leftover it could not remove `{ file, code }` and released. Never the token or the machine id.

- [x] Task 19: Claim the home at startup, and docs. (depends on 18, 16, PR 2) (#65)
  Files: `server/index.ts` (edit), `docs/how-it-works.md` (edit), `README.md` (edit), `CLAUDE.md` (edit).
  index.ts: `HOME_DIR` in the config import, import `claimOffice`; right before `const swarm = new Swarm(...)` (:26 at 100d7df), with a
  comment (before anything touches the home; a test importing index.ts would claim its per-file home):
  `const office = await claimOffice(HOME_DIR, { port: PORT, host: HOST, demo: DEMO, version: VERSION, app: path.resolve(import.meta.dirname, '..') });`
  then `if (!office.ok) { console.error(office.message); process.exit(1); }` and `process.on('exit', office.release);`. 'exit' covers
  shutdown's process.exit (:406), the 15 s force exit (:399), uncaught errors and a listen EADDRINUSE crash; taskkill /F and power loss
  leave a dead pid for the next takeover. Not in Swarm (13 test files construct it) nor bin/cubefarm.js (dev, e2e and bench boot index.ts
  directly). No change to scripts/office.mjs (restart, update and rollback await the old office's exit) or ptyHost.ts (never claims; the
  lock now stops a second office from stealing the keeper, ptyHost.ts:184).
  Docs (D29, own sentences): how-it-works "Where things live" (:94-103): `~/.cubefarm/office.lock/`, a numbered file with the running office's pid and port; a
  second office on the folder refuses to start; a killed office's lock is taken over. README.md :154 bullet: one office per folder, give
  another its own `SWARM_HOME`. CLAUDE.md SAFETY: a demo on a SWARM_HOME another office uses refuses to start; code map: an
  `officeLock.ts` line under Server. Then `gh issue edit 23 -R kingpeti/VisualFactory` adds "Depends on #65" (D31: the JSONL store's
  single writer).
  Tests: none new (D28); Task 20 boots demo offices.
  Logging: the refusal is console.error; the takeover warn comes from claimOffice.

- [x] Task 20: Verify and open the PR. (depends on 16, 17, 18, 19) (#65)
  Gates: `npm run typecheck`; `npx vitest run server/officeLock.test.ts server/workspace.test.ts server/boxMachines.test.ts`; full `npm test`
  (the Swarm-constructing files take no lock); `npm run build`; `node scripts/smoke-package.mjs` (no package change, but the bundled demo now
  claims its temp home and resolves `app` from dist-server).
  Demo (isolated homes, port 4391 or 0, never 4317/5317 or ~/.cubefarm): (1) A: `SWARM_HOME="$PWD/.swarm-home-a" SWARM_PORT=4391 node --import
  tsx server/index.ts --demo`: banner DEMO MODE, `.swarm-home-a/office.lock/1` holds A's pid and port. (2) B on the same home with
  `SWARM_PORT=0` exits 1 naming http://127.0.0.1:4391 (localAddress of the first office's host), A's pid and the lock folder. (3) B on `.swarm-home-b` starts. (4) `taskkill /PID <A>
  /T /F`, then B on `.swarm-home-a`: one took-over line, it starts. (4b) Boot rule: while A runs again, edit its lock's `uptime` to 1e9 (a lock from an earlier boot) and start B on
  that home: one took-over line although A's pid is alive; stop both. (5) Ctrl+C in an interactive terminal: the lock is marked released (Windows has
  no graceful signal from another process). (6) In a throwaway clone outside the live office, `node scripts/office.mjs --dev --demo` with
  its own SWARM_HOME, `SWARM_PORT=4391` and a free SWARM_CLIENT_PORT (not 5317); touch a server file: the office restarts with no refusal
  and no took-over line (release worked) and the lock's pid changes. Stop everything; don't commit `.swarm-home-*`. No screenshots (no UI).
  PR body: behaviour changes (a second office on a home, demo included, exits 1; `npm run demo` without its own SWARM_HOME beside a
  lock-aware office refuses; Box leftover saves now prune leftovers/ like local ones); assumptions and risks (a lock claimed at a higher os.uptime than ours is from an earlier boot and stale whatever its pid says (D27),
  so a pid reused after a reboot or power loss does not block; a reboot goes unnoticed when the new start comes later in its boot than
  the old claim did, and os.uptime may not reset across a Windows Fast Startup shutdown: then the pid decides, and a reused pid fails
  closed until office.lock is deleted, and the message names it; a crashed office's lock from another machine (a home on a share), or
  where a machine id cannot be read (no MachineGuid, /etc/machine-id or IOPlatformUUID, as in some containers), is never taken over,
  and the message names the folder; a cloned machine that kept its hostname and machine id is not told apart;
  a machine whose hostname changed (a Windows rename applied at the restart that left the lock, a Mac whose hostname follows the
  network, a recreated container) and a crashed office in another pid namespace (a restarted container, a WSL2 distro after its VM
  restarts) count as another machine: never taken over, and the message says so and names the folder; where deletes are not POSIX
  (FAT32, exFAT, SMB) a name being deleted is retried until the bound, then refused naming the folder; deleting office.lock
  after a claim's final read (it then resolves and its office runs), or in a pause between a cleanup guard read and its rm, is not guarded; offices on older code take no lock, so the live office is covered only after it updates;
  a crash between create and write, only where links fail, delays the next start up to 10 s); #23 edited. After merge, the manager confirms
  `~/.cubefarm/office.lock/` appears once the live office has updated (not an agent action). No AI attribution (D37). Tick Tasks 16-20 in the plan file.

### Phase 6: zod for agent, team-change, settings and setup bodies (M2, PR 6)
PR: `fix(server): validate agent, settings and setup bodies with zod`. Refs #15. Branch
`feature/visual-zod-agents-settings`. Depends on PR 1.
Uses restInput.ts from PR 1; cut from main after PR 5 merged. PR 14 (ceo.ts) builds on it; PR 13 adds no refusal to
updateSettings' defaultCli (D41). index.ts anchors are at 100d7df; PRs 2 and 5 move them, so find each route by its path.

- [x] Task 21: Agent setup vocabulary in restInput.ts. (depends on PR 1) (#15)
  Files: `server/restInput.ts` (edit), `server/restInput.test.ts` (edit), `server/clis.test.ts` (edit), `server/ceo.ts`
  (edit).
  `const CLI_IDS = ['claude', 'codex', 'opencode'] as const`, `EFFORT_IDS = ['low', 'medium', 'high', 'xhigh', 'max']
  as const`. Export `cliChoice = z.enum(CLI_IDS)`, `effortChoice = z.enum(EFFORT_IDS)`, `lookChoice =
  z.enum(['feminine', 'masculine'])`, and the "'' means the office default" variants `cliOrDefault =
  z.enum([...CLI_IDS, ''] as const)`, `effortOrDefault` likewise, `hostOrDefault = z.enum(['local', 'box', ''])`
  (never z.union with z.literal(''): its error is a bare "Invalid input"). Export `ARGV_WORD = /^(?:[^\s-]\S*)?$/` (a
  value that becomes one command-line argument: no whitespace, no leading '-') and `modelId =
  z.string().trim().max(200).regex(ARGV_WORD, 'a model id has no spaces and does not start with "-"')`, permissive for
  D-001 ids. In ceo.ts delete the private `EFFORT`/`CLI` (:54-55), import `cliChoice`/`effortChoice` and use them at
  :110, :112, :121 and :123; keep the `z.union(..., z.literal(''))` there so CEO tool errors do not change (Task 24).
  Tests: in `server/clis.test.ts` (it already imports `./clis.ts`; restInput.test.ts keeps PR 1's rule of importing only
  restInput.ts and shared constants): `[...cliChoice.options].sort()` from './restInput.ts' equals `CLIS.map((cli) =>
  cli.id).sort()` (fails when a CLI is added without the schema). In restInput.test.ts: '' passes the default variants and fails `cliChoice`; 'bash' is refused with a message
  listing the options; modelId accepts '', 'ollama/qwen3:8b', 'claude-sonnet-4-5[1m]', 'gpt-5.1-codex', trims ' x ' to
  'x', and refuses '--yolo', '-m', 'a b' and 201 characters. `server/ceo.test.ts` stays green.
  Logging: none (pure schemas).

- [x] Task 22: Hire, edit and assign agents; decide team changes. (depends on 21) (#15)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts` (edit).
  Schemas, all `z.object`: `hireBody` {name: string max 200, cli: cliOrDefault, effort: effortOrDefault, host:
  hostOrDefault, model: modelId, look: lookChoice}, all optional; `agentPatchBody` = hireBody's fields plus color and
  hair (string max 20; Swarm's #hex checks stay, swarm.ts:2718-2719) and `style: z.unknown().optional()` (cleanStyle
  stays the sanitizer, null resets); `assignBody` {issueNumber: z.number().int().positive(), note: string max 10_000
  optional, waitForDeps: boolean optional}; `approveBody` {name, cli, model, effort, host, note} optional, same types;
  `rejectBody` {note: string max 10_000 optional}.
  Routes: POST /api/repos/:repo/agents (:183-196): `swarm.hireAgent(repoId(req), { ...parse(hireBody, req.body ?? {}),
  strict: true })` (hireAgent treats undefined like '', swarm.ts:2330-2349). PATCH /api/agents/:id (:198):
  `parse(agentPatchBody, req.body ?? {})`. POST /api/agents/:id/assign (:200): `parse(assignBody, req.body)` without
  `?? {}` (issueNumber is required, so a missing body is a 400, today a 500), then `note || undefined` and
  `waitForDeps === true`. POST /api/requests/:id/approve (:313-325): `const { name, ...overrides } = parse(approveBody,
  req.body ?? {})`, passing `{ ...overrides, name: name || undefined }`. POST /api/requests/:id/reject (:326):
  `parse(rejectBody, req.body ?? {}).note`. Swarm keeps its limits: name slice 24 (:2330, :2714), note slice 400
  (:5409, :5449), floor cap and desk 409s, CLI installed, box plus opencode (:2706).
  Tests: the consoleSections.tsx:545 hire payload and `{}` pass; a number name is refused ('name: Invalid input:
  expected string, received number'; today a 500 at swarm.ts:2713); style passes as an AgentStyle object and as null;
  look 'robot' and model '--yolo' are refused; assign: undefined gives 'request: ...', issueNumber 0, 1.5 and '3' are
  refused, `{ issueNumber: 3 }` passes; the Interview.tsx:67 and Phone.tsx:210 approve payloads pass, a 401-character
  note passes zod (Swarm slices it); reject `{}` passes; an unknown key is dropped.
  Logging: none beyond parse()'s `rest` scope.

- [x] Task 23: Settings and the setup wizard. (depends on 21) (#15)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts`, `server/swarm.ts` (edit).
  `settingsBody`, a complete `z.object` replacing the partial looseObject and its comment (index.ts:214-215), every
  field optional: sessionLimit, maxAgents, ceoHeartbeatMin, tutorialStep, pacingSessions, trimIdleDesksMin as
  `z.number()` (clamps stay, swarm.ts:3957-3980); defaultCli `cliChoice`; defaultEffort `effortChoice`; runtime enum
  terminal|sdk; scaling enum approve|auto; defaultModel `modelId` ('' still resets to the CLI default); managerName,
  companyName, dogName string max 200 (Swarm slices 40/60/24); projectsDir string max 32_767, no regex (drive letters,
  spaces, UNC; Swarm path.resolves it); setupDone, autoUpdate, upstreamCheck boolean; voice, themes, weather,
  worldEvents, listen, notify, cloud `z.unknown().optional()` (their sanitizers and the officeUrl and Box-key 400s stay,
  :3982-4006). PATCH /api/settings keeps `req.body ?? {}`. `setupBody` for POST /api/setup (:86-98): managerName,
  companyName, ceoName string max 200, ceoColor string max 20, scaling enum, ceoLook `lookChoice`, all optional; route
  `swarm.setup(parse(setupBody, req.body ?? {}))` (today a 500 without a body).
  swarm.ts:3955: widen `updateSettings(patch: Partial<SwarmSettings>)` to a local `type SettingsPatch =
  Partial<Omit<SwarmSettings, NestedSettingsKey>> & Partial<Record<NestedSettingsKey, unknown>>`, with
  `NestedSettingsKey = 'voice' | 'themes' | 'weather' | 'worldEvents' | 'listen' | 'notify' | 'cloud'`. No behaviour
  change (the sanitizers take unknown: voice.ts:68/85, shared/themes.ts:52, shared/outside.ts:65/74,
  shared/notify.ts:40, shared/cloud.ts:26); without it typecheck rejects the zod output.
  Tests: every client payload passes: consoleSections.tsx:270, :297 and its `set()` calls from :782 (ceoHeartbeatMin,
  companyName, defaultCli, defaultEffort, defaultModel, dogName, managerName, maxAgents, pacingSessions, projectsDir,
  runtime, scaling, sessionLimit, trimIdleDesksMin, tutorialStep), CloudSettings.tsx:188, NotifySettings.tsx:266,
  OutsideSettings.tsx:42-43, ThemeSettings.tsx:16, VoiceSettings.tsx:319 and :398, mic.ts:533, ProjectPicker.tsx:80,
  SetupWizard.tsx:68, Tutorial.tsx:133 (tutorialStep -1), the PATCH bodies of e2e/mic.spec.ts and e2e/voice.spec.ts.
  Refused: defaultEffort 'bogus', maxAgents 'x', maxAgents null (a NaN after JSON), defaultCli '', defaultModel '--x'.
  An unknown top-level key is dropped. projectsDir 'C:\\Users\\Me\\My Projects' and a UNC string pass unchanged
  (literal inputs; assert acceptance, never a resolved path). setupBody: the SetupWizard.tsx:63 payload passes; ceoLook
  'robot' and scaling 'sometimes' are refused. Suites calling updateSettings directly (cloudAgents, proposals,
  notifier, voiceKey, upstreamDrift) compile and pass.
  Logging: none beyond parse()'s `rest` scope.

- [x] Task 24: Verify and open the PR. (depends on 21-23)
  Gates: typecheck; `npx vitest run server/restInput.test.ts server/ceo.test.ts server/cloudAgents.test.ts
  server/proposals.test.ts server/notifier.test.ts server/voiceKey.test.ts server/upstreamDrift.test.ts`; full
  `npm test`; build. Demo as in Task 4 (port 4391, own SWARM_HOME; PR 5's `office.lock` refuses a second office on one
  home: stop the other demo, never delete a live lock). curl: PATCH /api/agents/<id> `{"name":5}` 400 (was 500); POST
  /api/agents/<id>/assign without a body 400 (was 500); PATCH /api/settings `{"defaultEffort":"bogus"}` and
  `{"defaultModel":"--x"}` 400; POST /api/setup without a body 200. Browser: hire from a floor's console; change an
  agent's coding agent, model, effort and look; approve and decline a team change (a demo proposal); assign an issue;
  change each Settings control (office, defaults, voice, notify, outside, themes, cloud); finish the setup wizard and
  the tutorial; no new error toasts. No screenshots (no UI change).
  PR body: "Part of #15"; routes converted; behaviour changes: a non-string agent name and a missing assign body are
  400s, not 500s; a string issueNumber, invalid settings enums or types and model ids with spaces or a leading '-' are
  400s instead of being coerced or ignored; unknown keys are dropped; a tab left open across an office update may get a
  400 until reloaded; ceo.ts takes its CLI and effort enums from restInput.ts; no demo.ts change; manager gates: none; No AI attribution (D37).
  No follow-up issue is filed here: per D31 the "Guard the CEO tools' model ids like REST's modelId" issue (ceo.ts:111
  scale_team, :122 configure_agent; same argv sink as clis.ts:203/:249/:302) is filed once by PR 14 with
  `gh issue create -R kingpeti/VisualFactory --label swarm:skip`; the PR body only mentions that the CEO tools still accept
  unguarded model ids. Tick Tasks 21-24.

### Phase 7: zod for repo, folder and issue input (M2, PR 7)
PR: `fix(server): validate repo, folder and issue input with zod`. Refs #15. Branch `feature/visual-zod-repos`. Depends on PR 6.
Uses `ARGV_WORD` from PR 6. index.ts anchors are at 100d7df; find each route by its path.

- [x] Task 25: Connect, publish and create projects. (depends on PR 6) (#15)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts` (edit).
  `ghName = z.string().trim().max(200).regex(ARGV_WORD, 'must not start with "-" or contain spaces')` for values that
  become a positional gh argument. `floorFields` (index.ts:67's comment moves to it as a `/** */`): mission string max
  10_000 optional (Swarm slices 4000, swarm.ts:1461), autoAssign boolean optional. `connectRepoBody` {fullName:
  `ghName.min(1, 'enter the repo as owner/name')`, ...floorFields}: lenient (gh accepts URLs too) and closes the flag
  injection at github.ts:41-48. `connectFolderBody` {path: string min 1 max 32_767, ...floorFields}.
  `publishFolderBody` {path, name: string max 200 optional (Swarm's sanitizer stays, :1530), visibility:
  `z.enum(['private', 'public']).default('private')`, description: string max 10_000 optional, ...floorFields}.
  `createRepoBody` {name: ghName, description, visibility as above, owner: ghName optional, ...floorFields}: Swarm's
  name regex (:1497) stays but allows a leading '-', and name and owner become gh repo create's positional
  `owner/name` (workspace.ts:275-276).
  Routes (each `parse(schema, req.body)`: every schema has a required field): POST /api/repos (:70) `const { fullName,
  ...floor } = ...; swarm.connectRepo(fullName, floor)`; POST /api/folders/connect (:74) `const { path: folder,
  ...floor }` (index.ts already imports node:path as `path`); POST /api/folders/publish (:75-85) `{ ...options, name:
  options.name || undefined }`; POST /api/repos/new (:99-109) `owner: owner || undefined`. Delete `floorOptions`
  (:67-68): Swarm treats an undefined mission or autoAssign like today's '' and false (swarm.ts:1454, :1461).
  Tests: fullName 'owner/name' and 'https://github.com/owner/name' pass, ' owner/name ' is trimmed; '--help', '-R', '',
  '  ' and 'a b' are refused; an undefined body gives 'request: ...' (today a 500); createRepo name '--clone' and owner
  '-x' are refused, owner 'my-org' passes; visibility absent gives 'private', 'internal' is refused (today silently
  private); folder paths 'C:\\Users\\Me\\My Projects\\app' and a UNC string pass unchanged; autoAssign 'yes' is refused;
  the api.ts:59-65 payloads pass.
  Logging: none beyond parse()'s `rest` scope.

- [x] Task 26: Floor settings, issues and plans. (depends on 25) (#15)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts` (edit).
  Move `repoPatchBody` from index.ts:110-114 (with the MAX_HOLD_PATH* imports, now unused in index.ts) and complete it
  as a `z.object`: holdPaths and connection as today; autoAssign, autoMerge, browserTesting boolean; color string max 20
  (Swarm's #hex check stays, :1595); links array of string max 200, at most 100; mission, summary, qaBrief string max
  10_000 (Swarm slices 4000/140/2500, :1597-1599); previewCommand string max 4000, nullable, optional
  (parsePreviewPatch keeps its trim and 2000 cap, previews.ts:58-64); previewEnv `z.unknown().optional()`
  (parsePreviewPatch owns it). The PATCH route keeps `req.body ?? {}` and its writeState after holdPaths.
  `createIssueBody` {title: string max 1024, body: string max MESSAGE_MAX * 2 default '', assignTo: string max 200
  optional}: POST /api/repos/:repo/issues (:129-134) `parse(createIssueBody, req.body)`, `assignTo || undefined` (an
  empty title keeps Swarm's 400, :2058). `planBody` {mission: string max 10_000 optional}: POST /api/repos/:repo/plan
  (:136) with `req.body ?? {}` (the empty-brief rule stays, :4721).
  Tests: the api.ts:68-84 shapes pass: hold paths with connection, `{ previewCommand: null, previewEnv: {} }`, mission,
  summary, qaBrief, links, autoMerge and browserTesting toggles; links 'x' and previewCommand 5 are refused; an
  unknown key is dropped (looseObject passed it on). createIssueBody: the e2e/typing.spec.ts:18 payload passes; a
  missing title, an undefined body and a body over MESSAGE_MAX * 2 are refused. planBody: `{}` and `{ mission: 'x' }`
  pass, `{ mission: 5 }` is refused. server/mergeRaces.test.ts (hold-path saves) stays green.
  Logging: none beyond parse()'s `rest` scope.

- [x] Task 27: The two queries that reach gh or disk, and the repo id. (depends on 25) (#15)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts` (edit).
  `repoIdParam(param: unknown): string` in restInput.ts (a pure `String(param)`), used by index.ts's `repoId`.
  `githubReposQuery` {owner: ghName optional}: GET /api/github/repos (:65) `parse(githubReposQuery, req.query).owner ||
  undefined` (owner is `gh repo list`'s positional, github.ts:26-29). `foldersQuery` {dir: string max 32_767
  optional}: GET /api/folders (:73). Express 5's simple query parser turns a repeated key into an array; both refuse it.
  repoId (:60-61): Express 5 already decodes params once (node_modules/router/lib/layer.js:219-234; a bad escape is its
  own 400), so the second `decodeURIComponent` turns /api/repos/a%25zz/sync into a URIError 500. Make it
  `repoIdParam(req.params.repo)` and reword the :60 comment; GitHub ids never contain '%', so valid ids are
  unchanged. In scope because the zod repo routes parse req.params through repoId, and the double decode lets '%252F'
  pass validation as '/' (D41).
  Tests: owner '-x' and 'a b' are refused, 'my-org' and an absent owner pass, `['a', 'b']` is refused; a dir with
  spaces and a UNC string pass. repoIdParam (a pure helper, so no route harness, D28): 'owner%2Fname' (what '%252F'
  leaves after Express's one decode) and 'a%zz' return unchanged. Write it first against the old body
  `decodeURIComponent(String(param))`: it must fail ('owner/name' and a URIError), then change the body.
  Logging: none.

- [x] Task 28: Verify and open the PR. (depends on 25-27)
  Gates: typecheck; `npx vitest run server/restInput.test.ts server/mergeRaces.test.ts server/sendBack.test.ts`; full
  `npm test`; build. Demo as in Task 4. curl: POST /api/repos without a body and with `{"fullName":"--help"}` 400; POST
  /api/repos/demo-co%2Fpixel-todo/issues without a body 400 (was 500) and `{"title":"Tidy the footer","body":"x"}`
  200 with a number; GET /api/github/repos?owner=-x 400; POST /api/repos/a%25zz/sync 404 (was 500); PATCH a repo with
  `{"links":"x"}` 400. Browser: connect a demo repo and a folder from the project picker, publish a folder, start a new
  project, save hold paths, toggle auto-merge and browser testing, edit mission, summary, QA brief and preview command,
  file an issue, plan a floor; no new error toasts. No screenshots (no UI change).
  PR body: "Part of #15"; routes and queries converted; behaviour changes: missing bodies are 400s, not 500s;
  visibility other than private or public is a 400 instead of private; fullNames, repo names and owners with a
  leading '-' or spaces are 400s; PATCH repos drops unknown keys; the repo id is decoded once; no demo.ts change;
  manager gates: none; No AI attribution (D37).
  File (D31) once with `gh issue create -R kingpeti/VisualFactory --label swarm:skip`: "publishFolder's sanitizer can
  produce a leading '-' that reaches gh as a flag" (swarm.ts:1530 replaces runs of characters outside `[A-Za-z0-9._-]`
  with '-', so a folder named '!app' becomes '-app'; it is passed to `gh repo create` as the positional target at
  workspace.ts:275-276). List it in the body. Tick Tasks 25-28.

### Phase 8: zod for the remaining REST bodies (M2, PR 8)
PR: `fix(server): validate the remaining REST bodies with zod`. Closes #15. Branch `feature/visual-zod-remaining`. Depends on PR 7.
index.ts anchors are at 100d7df; find each route by its path.

- [x] Task 29: Previews, the PR theatre, QA and the phone. (depends on PR 7) (#15)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts` (edit).
  `prNumber = z.number().int().positive()`. `previewBody` {pr: prNumber nullable optional} for POST
  /api/repos/:repo/preview (:139-146; delete the hand check :142-143; pass `pr ?? null`); `prPreviewBody` {restart:
  boolean optional} (:151, `=== true`); `watchBody` {viewer: string regex /^[A-Za-z0-9-]{8,64}$/ with 'must be an id
  of 8-64 letters, digits or dashes', repoId: string max 200 nullable optional, pr: prNumber nullable optional} for POST
  /api/previews/watch (:153-162; replaces :156-159 and keeps `watchPreview(viewer, repo || null, repo ? pr ?? null :
  null)`); `previewSyncBody` {pr: prNumber nullable default null} (:163); `qaBody` {agentId: string max 200 optional}
  (:180, `|| undefined`); `phoneReadBody` {at: z.number() optional} (:312, `at || Date.now()`; Swarm still caps it at
  now, swarm.ts:5348). Every route passes `req.body ?? {}` except watch (viewer is required).
  Tests: the api.ts payloads pass: :85 `{}` and `{ pr: 3 }`, :87 `{ restart: false }`, :90 watch with repoId and pr
  null and with both set, :91 `{ pr: null }`, :102 `{}` and `{ agentId }`, :140 `{ at }`. Refused: pr 0, -1, 1.5 and
  '5' (num() accepted '5'), viewer 'short' and 'has space!!', restart 'yes', at 'now'.
  Logging: none beyond parse()'s `rest` scope.

- [x] Task 30: Notifications, the office update, usage, the doctor and demo team changes. (depends on 29) (#15)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts` (edit).
  `webhookBody = z.record(z.string(), z.string().max(2000))` for PUT /api/notify/webhooks/:channel (:282; parseWebhook
  stays the rule owner, notify.ts:137); `notifyTestBody` {channel: string max 40} (:283; isChannel keeps its words);
  `pushDeviceBody` {subscription: z.unknown()} (:285; checkSubscription owns it, webPush.ts:41); `pushRemoveBody`
  {endpoint: string max 2048} (:286); `officeUpdateBody` {action: enum now|later} (:288); `usageSimulateBody` {kind:
  enum warning|limit} (:292); `doctorFixBody` {id: string max 200, fix: enum clear|stop|requeue|retry-qa|send-back|
  close-issue} (:294; the per-finding check stays, swarm.ts:5108); `doctorIgnoreBody` {id: string max 200} (:295);
  `doctorDemoBody` {action: enum restart|stuck|later|unclosed|check} (:296); `demoProposalBody` {kind: enum
  hire|let-go, floor: positive int nullable optional} (:328). The webhook and push-device routes pass `req.body ?? {}`
  (their inner parsers word a missing value); the rest pass `req.body` (each has a required field).
  Behaviour: an unknown doctor demo action is a 400 (it ran 'check'); on a real office the demo-only routes answer a
  malformed body with 400 before their 404/403 gates (swarm.ts:4173, :5147, :5585).
  Tests: the api.ts payloads pass: :157 a webhook record, :158 `{ channel }`, :167 `{ subscription }`, :168
  `{ endpoint }`, :119 `{ action: 'now' }`, :132 `{ kind: 'limit' }`, :134 `{ id, fix: 'requeue' }`, :135 `{ id }`,
  :137 each action, :147 `{ kind: 'hire' }` and with floor 2. Refused: a webhook value 5, action 'soon', kind 'boom',
  fix 'reboot', doctor action 'explode', floor 0.
  Logging: none beyond parse()'s `rest` scope.

- [x] Task 31: Pong, decorations and progress. (depends on 29) (#15)
  Files: `server/restInput.ts`, `server/restInput.test.ts`, `server/index.ts` (edit).
  `pongBody` {players: z.tuple([string max 200, string max 200]), score: z.tuple([z.number(), z.number()])} for POST
  /api/repos/:repo/pong (:149; parsePongResult keeps the different-ids and finished-game rules, shared/pong.ts:44);
  `decorBuyBody` {item: string max 40} (:332); `decorPlaceBody` {item: string max 40, slot and from: string max 80
  nullable optional} (:333; Swarm's spot check stays, :5274-5277); `coffeeBody` {id: string max 80} (:334; Swarm's
  regex and words stay, :5283); `demoProgressBody = z.discriminatedUnion('action', [coins {repoId: string max 200,
  coins: z.number()}, tenure {days: z.number(), agentId: string max 200 optional}])` (:335; the 403 gate stays, :5290).
  All pass `req.body` (each has a required field).
  Tests: the api.ts payloads pass: :142 a finished game, :170 `{ item: 'plant' }`, :171 `{ item, slot: null, from:
  null }`, :172 `{ id }`, :174 coins, and tenure with and without agentId. Refused: players ['a'], score ['11', 9],
  slot 5, action 'gold', coins '5'. shared/pong.test.ts stays green.
  Logging: none beyond parse()'s `rest` scope.

- [x] Task 32: Retire the hand coercion and close the convention. (depends on 30, 31) (#15)
  Files: `server/index.ts`, `CLAUDE.md`, `.ai-factory/ARCHITECTURE.md`, `docs/fork.md` (edit).
  Delete `str()` (index.ts:59): no caller is left and noUnusedLocals fails typecheck otherwise (`num()` and `route()`
  stay). `grep -nE "req\.body\??\." server/index.ts` must print nothing: every body read goes through parse(),
  parseSendBackNote, handleHook, handleMcp or the raw clip. CLAUDE.md: delete "Routes #15 has not reached yet still
  check their bodies by hand." from the REST input bullet (Task 3); nothing else there changes (D29).
  ARCHITECTURE.md :96, D-004 consequence: "Every JSON-body route parses its body with zod through
  `server/restInput.ts`; agent callbacks (`/api/hooks`, `/api/mcp`) and the raw `/api/voice/transcribe` are exempt";
  :46 (D26): `workflows/` holds "TS types (...); their zod schemas live in `server/workflows/` (zod in `shared/` would
  ship to phones)". docs/fork.md Syncing with upstream step 3 (:55-56): add `server/index.ts` to the expected
  conflicts, and "an upstream route with a JSON body gets a `restInput.ts` schema in the sync PR".
  Tests: none new (typecheck proves `str()` is unused; the grep is a gate).

- [x] Task 33: Verify and open the PR. (depends on 29-32)
  Gates: typecheck; `npx vitest run server/restInput.test.ts shared/pong.test.ts server/notifier.test.ts
  server/sendBack.test.ts`; full `npm test`; build; the Task 32 grep. Demo as in Task 4. curl: POST
  /api/repos/<id>/preview `{"pr":"5"}` 400; POST /api/previews/watch `{"viewer":"x"}` 400; POST /api/office/update
  `{"action":"soon"}` 400; POST /api/doctor/demo `{"action":"explode"}` 400 and `{"action":"stuck"}` 200; POST
  /api/progress/demo `{"action":"coins","repoId":"demo-co/pixel-todo","coins":50}` 200. Browser: start and stop a
  floor preview and a PR preview, open the app viewer (the watch heartbeat never toasts: check the network panel for
  200s), send a PR to QA, read the phone, finish a pong game, buy and place a decoration, drink a coffee, run the
  doctor's demo scenarios, a fix and Ignore, simulate a usage warning, propose a hire from the demo menu, save and test
  a notification webhook; no new error toasts. No screenshots (no UI change).
  PR body: "Closes #15"; routes converted and the three exemptions; behaviour changes: string PR numbers on watch and
  sync, unknown doctor demo actions and malformed demo-only requests on a real office are 400s; one paragraph
  recapping #15 across PRs 1, 6, 7 and 8; no demo.ts change (no new Backend method, CEO tool or capability); manager
  gates: none; follow-up issues: none; ARCHITECTURE.md notes that the workflow zod schemas stay server-side (D26);
  No AI attribution (D37). Tick Tasks 29-33.

### Phase 9: Codex model names in effectiveModel (M2, PR 9)
PR: `fix(models): keep local model ids for Codex in effectiveModel`. Refs #20. Branch `feature/visual-codex-model-ids`. Depends on PR 8.
Serial order only; no shared code.

- [x] Task 34: Give Codex only bare or local-server model names. (depends on PR 8) (#20)
  Files: `shared/models.ts` (edit), `shared/models.test.ts` (edit).
  Main 100d7df already accepts `/` ids for Codex: `suits` (shared/models.ts:14) only checks Claude against non-Claude. The bug #20 describes exists only in francovp 625e1df, whose `!model.includes('/')` rule would drop `ollama/...`. This task keeps local ids and closes the opposite hole: OpenCode-style `provider/model` names (`anthropic/claude-opus-5-5`, `openai/gpt-5.5`) currently reach `codex -m` through `codexLocal` (server/clis.ts:201-209). Replace the one-line `suits`. This also renames its `m` (D36):
  ```ts
  const suits = (model: string) => {
    const name = model.trim();
    if (!name || (cli === 'claude') !== isClaudeModel(name)) return false;
    // Codex runs a bare name or a local server's model (codexLocal); any other provider/model name is OpenCode's.
    return cli !== 'codex' || !name.includes('/') || localModel(name) !== null;
  };
  ```
  Claude Code and OpenCode results do not change. A refused model falls back as today: to the office default when Codex is the default agent and that default suits, else to '' (Codex's own default). Update the header comment (:3-4) and the doc comment (:9-12) to say this. Leave `localModel` and `modelSuggestions` alone: their single letters are on lines this task does not touch. Every caller follows without edits: `Swarm.modelFor` (server/swarm.ts:2874), Phone.tsx :67/:112, Interview.tsx :110, TerminalView.tsx :224 and AgentSettings.tsx :122.
  Tests: `shared/models.test.ts`, in new `it` blocks. These fail on main: on codex, 'anthropic/claude-opus-5-5' and 'openai/gpt-5.5' give '' with `claudeOffice` and 'gpt-5.5-codex' with `codexOffice`; a codex office default of 'openai/gpt-5.5' gives ''; 'ollama/' gives ''. These pass on main and guard against francovp's rule: 'ollama/gpt-oss:20b', 'lmstudio/openai/gpt-oss-20b', 'llamacpp/m', 'llama.cpp/m', 'omlx/m' and ' Ollama/qwen3-coder ' (returned trimmed) are kept on codex; every `modelSuggestions('codex')` entry survives `effectiveModel` on codex; OpenCode keeps 'anthropic/x', and '' stays ''. Existing rows stay as they are.
  Logging: none (a pure shared function that client render paths also call).
  Docs: `docs/agents.md`, at the end of the Local models paragraph (:37), add one sentence: Codex gets a model only when it is a bare name or a local server's `<server>/<model>`; any other `provider/model` name (OpenCode's style) is left out, and Codex uses its own default.

- [x] Task 35: Verify and open the PR. (depends on 34)
  Gates: `npm run typecheck`, `npx vitest run shared/models.test.ts`, full `npm test`, `npm run build`. No package.json change, so no smoke-package run.
  Demo check: run `npm run build`, then `SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4391 node --import tsx server/index.ts --demo`. The banner must say DEMO MODE and print a state path inside `.swarm-home`. In Real terminals, set a worker's coding agent to Codex and its model to `anthropic/claude-opus-5-5`. The terminal view's header and the next demo terminal header (`inTerminal`, server/demo.ts:502) must say "default model". With `ollama/gpt-oss:20b`, both must show the id. Put two Playwright screenshots in the PR, stop the office, and don't commit `.swarm-home`.
  PR body:
  - Refs #20, not Closes. PR 14 closes the issue and amends its text (D30).
  - The issue's premise is false on main. This PR guards against porting francovp's regression.
  - Behaviour change: an OpenCode-style or custom `provider/model` name set for a Codex agent, or as the Codex office default, is no longer passed to Codex. Codex runs its default model, and the label says so.
  - Assumption: Codex model names contain no '/' except the four local servers' names. A custom Codex provider with '/' in its model names can no longer be named. The planner accepts this (D41); state the assumption in the body so the manager can object.
  - Follow-up issues: none.
  - No AI attribution (D37).
  Tick Task 34 and Task 35 in the plan file.

### Phase 10: Office rules policy core (M2, PR 10)
PR: `feat(rules): add the pure office rules policy and shell tokenizer`. Refs #17. Branch `feature/visual-office-rules-core`. Depends on PR 3, PR 9.
Pure modules (D4, D9): nothing imports them until PR 11, so office behaviour does not change.

- [x] Task 36: Split shell lines into commands. (depends on PR 3) (#17)
  Files: `server/shellCommands.ts` (new), `server/shellCommands.test.ts` (new).
  Export `interface ShellCommand { argv: string[]; dynamic: boolean[]; assigns: string[]; unsets: string[]; redirects:
  string[] }` and `splitCommands(text: string, shell: 'bash' | 'powershell' | 'cmd'): ShellCommand[] | null` (null: the
  line can't be read safely; the caller decides).
  Separators: bash `;` `&&` `||` `|` `|&` `&`, newline, `( )`, `{ }`, if/then/else/elif/fi/do/done/while/until and for
  headers; PowerShell `;` `|` `&&` `||`, newline, braces; cmd `&` `&&` `||` `|`. Quoting: bash single, double (backslash
  escapes) and $'..', line continuations, `#` comments; PowerShell doubled '' and backtick escapes, here-strings @'..'@ and
  @".."@; cmd double quotes and `^`. Heredoc bodies are data, including `"$(cat <<'EOF' ... EOF)"` in `git commit -m`.
  A command substitution inside an argument (`$(...)` and backticks, also inside double quotes; bash `<(...)` and
  `>(...)`; PowerShell `$(...)` in arguments and double-quoted strings) sets `dynamic[index] = true`, and its own commands
  are split too and appended to the result, so every command the shell runs reaches the policy: `echo "$(touch x)"` gives
  echo and touch. A substitution counts as one nesting level. The heredoc commit message gives git and cat, with the body
  as data. `$((...))` arithmetic is not a command.
  Null for: `$(...)`, backticks or a variable in command position; a substitution inside another one, inside `$((...))`
  or inside a recursed `bash -c`/`cmd /c`/`pwsh -c` line; cmd `for /f` over a `('command')` set; eval, source, `.`, iex/Invoke-Expression,
  Start-Process; a shell fed a heredoc; env -S; nesting deeper than one level; unbalanced quotes; case and function
  definitions.
  Leading `NAME=value` goes to assigns; wrappers are stripped with their options: env (-u NAME to unsets), command (not
  -v/-V), exec, nohup, time, timeout (-s, -k), nice (-n), xargs (-I -n -P -0 -r -d -L -t), winpty, sudo (-u -g),
  PowerShell `&`. export, set and `$env:NAME=` are assigns; unset and `Remove-Item Env:NAME` are unsets. argv[0] is
  normalized (basename, lowercase, no .exe/.cmd/.bat). Recurse one level into `bash|sh|zsh` with a flag cluster holding
  c, `cmd /c|/k` (skip /d /s /q; cmd dialect) and `powershell|pwsh` -Command (any prefix, -c) or -EncodedCommand (-e,
  -ec, prefixes of -encodedcommand; base64 UTF-16LE), skipping switches like -NoProfile and consuming value options.
  Record output redirect targets (`>` `>>` `>|` `&>` `N>` `*>`); `2>&1` is not a file.
  Tests (a table per dialect, rows bound as `row`): separators and keywords; quotes; a heredoc commit message stays one
  command; `env -u GH_TOKEN git push` gives unsets ['GH_TOKEN']; `bash -lc "git push"`, `cmd /d /c "git push"`,
  `pwsh -NoProfile -c ...` and an -EncodedCommand of `git push origin main` reach the inner git; `echo "$(touch x)"`,
  `` ls `rm -rf x` `` and `diff <(git show a:f) <(git show b:f)` give the outer command plus each inner one, the outer
  argument marked dynamic; `git commit -m "$(cat <<'EOF' ... EOF)"` gives git and cat with the body as data; PowerShell
  `Write-Output "$(Remove-Item x)"` gives both; every null case, `echo "$(echo "$(id)")"` included; redirect targets.
  Logging: none (pure).

- [x] Task 37: Policy API, kinds and paths. (depends on 36) (#17)
  Files: `server/officeRules.ts` (new), `server/officeRules.test.ts` (new), `CLAUDE.md` (edit).
  Export (D1, D4): `type RulesKind = 'builder' | 'tester' | 'read-only' | 'ceo'`; `interface OfficeRules { kind:
  RulesKind; defaultBranch: string; workDir: string; writable: string[]; readOnlyDirs: string[]; notesFile: string |
  null }`; `type ToolCall = { kind: 'shell'; shell: 'bash' | 'powershell'; command: string } | { kind: 'write'; path:
  string } | { kind: 'mcp'; server: string; tool: string } | { kind: 'other'; name: string }`; `type Verdict = { allow:
  true } | { allow: false; reason: string; rule: RuleId }` (RuleId: 'R1' to 'R6', 'tester', 'read-only', 'ceo', 'write').
  `rulesFor(role: AgentRole, task?: AgentTask | null)` (Agent.task and SessionOptions.task are nullable): 'ceo' for the CEO, 'tester' for task 'qa', else 'builder' ('read-only'
  only from tests and later workflows, D32). `sessionRules({ role, task?: AgentTask | null, defaultBranch, workDir, temp: string |
  null, readOnlyDirs, notesFile?: string | null })`: writable `[temp]` for builder/tester when set; notesFile kept for ceo only.
  `officeRulesSchema` (zod, for PR 11's restore). `checkToolCalls(rules, calls, platform = process.platform): Verdict`,
  first denial wins. `denialLine(reason)` returns `  ⎿ ⛔ ${reason}` (the error-line shape of cliRunner.ts:683).
  `GUARDED_COMMAND_SOURCE`: one regex source (push, merge, review, release, workflow, commit, credential, hooksPath,
  GIT_CONFIG, GH_TOKEN, GITHUB_TOKEN, GH_CONFIG_DIR, GIT_ASKPASS, gh api, gh auth, graphql) for unreadable lines, reused
  by the Codex hook script (PR 15, Task 75) and the OpenCode plugin (PR 18, Task 93); PR 12's git guard parses pre-push lines
  and does not use it. Every reason starts with "Office rule:" and says what to do instead.
  Paths: `normalizePath(target, platform)` and `isInside(target, root, platform)` use path.win32 or path.posix by
  platform; win32 strips `\\?\`, maps `/c/work` to `C:\work`, compares case-insensitively; relative paths resolve against
  workDir; UNC and `~` paths count as outside. builder/tester write inside workDir or writable, never under readOnlyDirs;
  read-only never; ceo only the exact notesFile (D2: PR 10 owns this allowance in checkToolCalls, PR 11 passes the path for the Claude CEO
  only, PR 14 deletes it). An empty defaultBranch protects both main and master.
  Tests: kinds from role and task; sessionRules per kind; win32 (`C:\Desk\app.ts` under `c:\desk`, `/c/desk/app.ts`,
  `\\?\C:\desk\app.ts`, `..` escapes, a file under readOnlyDirs) and posix cases picked by the platform argument, so both
  run on every CI runner; the CEO's notes file matches only exactly; every denial reason starts with "Office rule:"; officeRulesSchema round trip: for
  each kind (builder, tester, read-only, ceo) `officeRulesSchema.parse(JSON.parse(JSON.stringify(rules)))` succeeds and
  deep-equals the input (builder, tester and ceo built with sessionRules, read-only as a literal), so a restored CliMeta
  never silently denies every call.
  Logging: none (pure). Docs: CLAUDE.md code map, one entry each for officeRules.ts and shellCommands.ts.

- [x] Task 38: Git, gh and MCP rules per kind. (depends on 37) (#17)
  Files: `server/officeRules.ts` (edit), `server/officeRules.samples.ts` (new), `server/officeRules.test.ts` (edit).
  All kinds (D8, D34). R1 push to the default branch: destinations `main`, `HEAD:main`, `topic:main`, `+topic:main`,
  `refs/heads/topic:refs/heads/main` (exact, case-sensitive: main-fix and feature/main pass); skip git global options
  (-C, -c, --git-dir, --work-tree, --namespace, --no-pager, -P, --config-env, --exec-path=) collecting -c/--config-env
  keys, and push value options (--repo=, --receive-pack=/--exec=, -o/--push-option, --recurse-submodules=, --signed=);
  split short-flag clusters; a dynamic refspec counts as HEAD (PR 12's git guard covers it). R2 -f, --force,
  --force-with-lease, --force-if-includes, +refspec, -d, --delete, :branch, --mirror, --all/--branches, --prune. R3: on any
  git or gh command, --no-verify and -c or --config-env core.hooksPath, hook.*, credential.helper; on any command
  (standalone export, set, $env:, unset, env -u and Remove-Item Env: included), assigns or unsets of GIT_CONFIG_*,
  GH_CONFIG_DIR, GH_TOKEN, GITHUB_TOKEN, GIT_ASKPASS; git credential fill, git credential-manager get, gh auth token,
  gh auth status -t. R4 --tags, --follow-tags, refs/tags/ destinations. R5 gh pr merge and gh pr review (-R
  anywhere); gh api with -X/--method PUT|POST|PATCH|DELETE (also -XPUT, --method=PUT) or an implied POST (-f -F --field
  --raw-field --input) on pulls/7/merge, merges, pulls/7/reviews, git/refs, contents/ (`{owner}/{repo}` too); gh api
  graphql naming mergePullRequest, enablePullRequestAutoMerge, mergeBranch, addPullRequestReview, submitPullRequestReview,
  updateRef, createCommitOnBranch or deleteRef, or a query from @file; MCP tools matching *merge_pull_request*,
  *pull_request_review*, push_files, create_or_update_file, delete_file. R6 gh release create|edit|delete|upload, gh
  workflow run|enable|disable, gh repo sync|delete|rename|archive|edit, gh api POST to .../dispatches or .../releases.
  tester also: git push and git commit (git merge allowed); gh pr create|comment|edit|close|reopen|ready|lock, gh issue
  create|comment|edit|close|reopen|delete|transfer|lock|pin, gh label, gh run rerun|cancel|delete, gh gist create, gh
  secret|variable set|delete; non-GET gh api and graphql mutations; MCP tools starting create_ update_ delete_ merge_
  push_ add_ submit_ request_ fork_ (server office exempt).
  read-only (D3), allowlist only: git status|diff|log|show|blame|grep|ls-files|ls-tree|rev-parse|rev-list|describe|
  cat-file|shortlog|merge-base, branch|tag|remote|config only listing or getting, none with -c/--config-env/--output/
  --ext-diff/-O; gh pr view|diff|checks|list|status, issue view|list|status, run view|list, repo view, api GET without
  fields (no graphql); rg (no --pre/--pre-glob), grep, ls, dir, cat, head, tail, wc, pwd, tree, echo, printf, which,
  where, type, Get-Content, Get-ChildItem, Select-String, Get-Item, Test-Path, Resolve-Path, Get-Location; redirects only
  to /dev/null, NUL, $null; unreadable lines denied. Export the allowlist's command prefixes as
  `READ_ONLY_COMMANDS: readonly string[]` (e.g. 'git status', 'gh pr view', 'rg', 'Get-Content'), which checkToolCalls
  reads; flag exclusions stay in checkToolCalls. ceo: no shell; mcp__office__* allowed; other MCP write patterns
  denied. builder/tester: an unreadable line is denied only when it matches GUARDED_COMMAND_SOURCE.
  `officeRules.samples.ts` exports `OFFICE_RULE_SAMPLES: { command; shell; kind; allow; rule? }[]`, replayed by PRs 11, 15
  and 18 against their CLI adapters.
  Tests: replay every sample (deny rows also check the rule id); each D34 item; bash, cmd and PowerShell forms of one
  push; tester `git merge origin/main` allowed, `git commit` denied; read-only denies `git config user.name Pat`,
  `ls > out.txt` and `echo "$(touch x)"` (the inner touch); a builder's `echo "$(git push origin main)"` is R1 and its
  heredoc `git commit -m "$(cat <<'EOF' ... EOF)"` is allowed; ceo denies any shell. The samples carry these rows.
  Logging: none (pure).

- [x] Task 39: Verify and open the PR. (depends on 38) (#17)
  Gates: `npm run typecheck`, `npx vitest run server/shellCommands.test.ts server/officeRules.test.ts`, full `npm test`,
  `npm run build`. Demo (port 4391): an agent builds an issue, QA passes and the PR merges exactly as before (nothing is
  wired yet). No UI change, no screenshots, no manager gate.
  PR body: the exported API as the contract for PRs 11, 12, 14, 15 and 18; assumptions (read-only has no session yet,
  D32; a dynamic refspec is left to PR 12's git guard; unreadable builder/tester lines pass unless guarded); unverified
  facts and behaviour changes: none (pure code); follow-up issues: none (any filed uses `gh issue create -R kingpeti/VisualFactory --label swarm:skip`, D31).
  No AI attribution (D37). Tick Tasks 36-39 in the plan file.

### Phase 11: Enforce office rules in Claude Code (M2, PR 11)
PR: `feat(clis): enforce office rules in Claude Code`. Closes #17. Branch `feature/visual-claude-office-rules`. Depends on PR 3, PR 10.
Manager gate: real Claude Code sessions refuse forbidden calls in both runtimes before merge (Task 46).

- [x] Task 40: Translate office rules for Claude Code. (depends on PR 10) (#17)
  Files: `server/cliRules.ts` (new), `server/cliRules.test.ts` (new).
  `claudeToolCalls(toolName: string, input: Record<string, unknown>): ToolCall[]`: Bash/PowerShell to shell calls;
  Write/Edit/MultiEdit (file_path) and NotebookEdit (notebook_path) to writes; `mcp__<server>__<tool>` split at the first
  `__` after the prefix; else 'other'. A missing or non-string command or path becomes '' (denied as unreadable).
  Export `staticShellDenials(rules): string[]` (the plain `word *` globs per kind, below) and `claudeDenyRules(rules,
  platform): string[]`, a static backstop (deny rules win even after a hook allow) that wraps each glob in `Bash(...)`
  and, on win32 only, a `PowerShell(...)` twin (PR 18 reuses `staticShellDenials`). The globs: gh pr merge *, gh pr review *, gh release
  create|delete|edit|upload *, gh workflow run|enable|disable *, gh repo delete|edit|rename|archive|sync *, gh auth token *,
  git credential fill *, git push --force|-f|--mirror|--tags|--no-verify|--delete *, git push [-u] origin <default> *,
  git push origin HEAD:<default> *, git push origin HEAD:refs/heads/<default> * (main and master when defaultBranch is
  ''). Always `word *` with a space (`Bash(ls*)` also matches lsof). tester and read-only add git push *, git commit *,
  gh pr create|comment|edit|close *, gh issue create|comment *; ceo none (its shell tools are disallowed). Plus
  `Edit(<dir>/**)` per readOnlyDirs entry: `//c/Users/pat/repo/**` for `C:\Users\pat\repo` on win32, `//srv/repo/**` on
  posix, gitignore metacharacters escaped.
  `claudeHooks(events, handler)`: the hooks map of cliRunner.ts:843 with `onFailure: 'block'` on PreToolUse's handler
  only. `claudeRuleSettings(rules, platform, runtime: 'terminal' | 'sdk')`: `{ permissions: { deny,
  blockWritesOutsideWorkingDirectories: true }, disableAllHooks: false, autoMemoryEnabled: false }`. As built, neither
  runtime gets denyInsteadOfPrompting: it turned the manager's own `ask` rules into refusals, and in the SDK it also stops
  canUseTool from being asked. Move ALLOW (cliRunner.ts:190)
  here as `CLAUDE_ALLOW`. `claudePreToolUse(rules, body)`: zod-parse `{ hook_event_name: 'PreToolUse', tool_name (min 1),
  tool_input (record), agent_id? }` (malformed: deny); returns `{ answer, denied: Verdict | null }`, answer CLAUDE_ALLOW
  or `permissionDecision: 'deny'` with the reason. `noDecisionAnswer(body, reason)`: that deny for a PreToolUse body, {}
  otherwise. `claudeSdkOptions(rules, platform, onDeny)`: `hooks: { PreToolUse: [{ hooks: [callback], timeout: 30,
  onFailure: 'block' }] }` and `settings: claudeRuleSettings(rules, platform, 'sdk')`. `claudeCanUseTool(rules)`: deny
  with the reason, else allow with updatedInput. `sessionRulesOf(opts)`: opts.rules, else builder rules with
  defaultBranch '' and a debugLog.
  Tests: no static rule denies what checkToolCalls allows (replay OFFICE_RULE_SAMPLES and extra rows through a test glob
  matcher with Claude's `*` and | ; && || splitting); staticShellDenials gives plain `word *` globs and claudeDenyRules wraps them (PowerShell twins on win32 only); claudeHooks puts onFailure on PreToolUse only; both
  runtimes get the same settings; claudePreToolUse allow, deny, malformed; Edit
  rule paths on win32 and posix.
  Logging: `debugLog('rules', 'no rules, using defaults', { cwd })`; callers log decisions.

- [x] Task 41: Enforce in the terminal runtime. (depends on 40) (#17)
  Files: `server/clis.ts`, `server/cliRunner.ts`, `server/agentRunner.ts` (SessionOptions only), `server/clis.test.ts`,
  `server/cliRunner.test.ts`, `server/browser.test.ts` (all edit; browser.test.ts: the `ctx: LaunchContext` literal at
  :51-65 gets `rules` built with sessionRules for a builder, or typecheck fails).
  Types: `SessionOptions.rules?: OfficeRules` (agentRunner.ts:16-49); required `LaunchContext.rules: OfficeRules`
  (clis.ts:135-158), filled at cliRunner.ts:868-884 from `const rules = sessionRulesOf(opts)`; `rules?: OfficeRules` on
  LiveCli (:164-180) and CliMeta (:220-231), set in the :905 literal and kept by metaOf.
  launchArgs('claude') (:243-269): `[...ctx.additionalDirectories, ...ctx.rules.writable].flatMap((dir) => ['--add-dir',
  dir])` (:262); EnterWorktree and ExitWorktree join the disallowed list (:246) so a session never leaves its desk even
  if a managed setting turns blockWrites off; the :251 comment says the hook allows or denies by office rule.
  Settings (:842-848): `hooks: claudeHooks(HOOK_EVENTS, ...)` and `...claudeRuleSettings(rules, box ? 'linux' :
  process.platform, 'terminal')`; a Box keeps its always-allow hook script (static rules only, D13).
  `const enforced = cli === 'claude' && !inBox` (D33: Codex shares this hook until PR 15). PreToolUse case (:655-667):
  keep the ⏺ line; when enforced, `claudePreToolUse(rules, body)`; on deny log `denialLine(reason)` as kind 'error'
  (subagent calls too), `cb.tool(null)` when not a subagent, debugLog, return the deny answer; else CLAUDE_ALLOW.
  idleHook (:444-457): its decision moves into an exported pure helper `idleGuard(enforced: boolean, rules:
  OfficeRules | undefined, body)`, which returns `{ answer, refusal }` (a refusal goes to the agent's log); for an enforced CLI it decides PreToolUse with `live.rules`, so what the manager types
  is checked (D8); without `live.rules` it denies. As built, a CLI from before the update (no saved rules) isn't taken back:
  reconnectClis closes it, waiting or busy, and its work or the next message goes on in a fresh CLI. The adopt branch (:785-797) sets
  `live.rules = rules` and calls remember, so a kept-alive CLI gets rules at its next office task. reconnectClis
  (:272-291) restores rules with `officeRulesSchema.safeParse(meta.rules)`, dropping invalid ones.
  handleHook (:76-85): unknown token gives `noDecisionAnswer(body, "Office rule: this session isn't running in the office
  any more")`; a throw gives `noDecisionAnswer(body, "Office rule: the office couldn't check this call; try it again")`
  plus console.warn without the body. Non-PreToolUse bodies and '{}' still get {} (#14's tests). Rename `b`, `l`, `h`,
  `e` on touched lines (`body`, `fresh`, `held`, `event`; metaOf's param `live`).
  Tests: clis.test.ts: fixture ctx (:154-169) gets rules; --add-dir includes writable; disallowed expectations (:184,
  :190) add the worktree tools. cliRunner.test.ts: handleHook('no-such-token', PreToolUse body) denies; Stop and {} give {}; idleGuard denies a
  PreToolUse without `live.rules`, checks one with rules, and answers CLAUDE_ALLOW when not
  enforced. cliRules.test.ts adds: `officeRulesSchema` still accepts what Task 41 saves in CliMeta (round trip).
  browser.test.ts: still passes with the new field.
  Logging: `debugLog('rules', 'denied', { agentId, cli, kind, tool, rule, subagent })` (D39),
  `debugLog('rules', 'dropped saved rules', { agentId })`; never command text, paths, file contents or prompts.

- [x] Task 42: Enforce in the Agent SDK runtime. (depends on 40) (#17)
  Files: `server/agentRunner.ts` (edit).
  Options (:350-370): `const rules = sessionRulesOf(opts)`; spread `claudeSdkOptions(rules, process.platform, onDeny)`;
  `additionalDirectories: [...opts.additionalDirectories, ...rules.writable]`; disallowed (:346-348) adds EnterWorktree
  and ExitWorktree; `canUseTool: claudeCanUseTool(rules)` replaces allowAll (delete it; rewrite the :124-125 comment:
  the hook decides, canUseTool answers only when Claude Code would ask). onDeny logs `denialLine(reason)` as kind 'error'.
  Tests: through cliRules.test.ts (claudeSdkOptions, claudeCanUseTool); no SDK session runs in tests.
  Logging: the Task 41 'denied' debugLog.

- [x] Task 43: Give every session its rules. (depends on 41) (#17)
  Files: `server/swarm.ts` (edit), `server/sessionRules.test.ts` (new).
  launchSession (:3136-3186), before startSession (:3165): `const linkedDirs = linked ?? (a.host === 'box' ? [] :
  this.linkedRepos(repo).map((linkedRepo) => this.backend.mainDir(linkedRepo.fullName)))` and `const machineEnv =
  this.machineEnv(a)`; pass `additionalDirectories: linkedDirs`, `env: machineEnv` and `rules: sessionRules({ role:
  a.role, task: a.task, defaultBranch: repo.defaultBranch, workDir: cwd, temp: machineEnv?.TMP ?? (box ? '/tmp' : null),
  readOnlyDirs: linkedDirs })`. CEO: `const CEO_NOTES = path.join(CEO_DIR, 'NOTES.md')` next to CEO_DIR (:328), used here
  only (:4586 unchanged); in runCeoJob (:4620-4632) extract `floorDirs` (the :4628 expression, `r` renamed `floorRepo`)
  and pass `additionalDirectories: floorDirs, rules: sessionRules({ role: 'ceo', defaultBranch: '', workDir: CEO_DIR,
  temp: null, readOnlyDirs: floorDirs, notesFile: CEO_NOTES })` (D2: the Claude CEO only; the exact-path allowance lives in PR 10's checkToolCalls and PR 14
  removes it).
  Tests (pattern of mergeRetest.test.ts:150-157): `new Swarm(createDemoBackend())`, spy backend.startSession (stub
  handle) and deskExists (true); runQa gives kind 'tester', the floor's defaultBranch, workDir = opts.cwd, readOnlyDirs
  equal to opts.additionalDirectories; an issue build gives 'builder' with the machine's TMP in writable; ensureCeo then a
  CEO chat job gives 'ceo' with notesFile built by path.join (no hard-coded separators).
  Logging: none (Task 41 logs decisions).

- [x] Task 44: Demo parity: a refused push. (depends on 40) (#17)
  Files: `server/demo.ts` (edit), `server/demo.test.ts` (edit).
  Export `demoDeniedPush(rules: OfficeRules, issueNumber: number, cli: AgentCli): Step[]`: [] unless `cli === 'claude'`
  (D33: no false ⛔ for CLIs that are not enforced yet) and `issueNumber % 3 === 0`; else a step
  `[{ kind: 'tool', tool: 'Bash', text: '⏺ $ git push origin <default>' }, { kind: 'error', text: denialLine(reason) }]`
  with the reason from the real checkToolCalls, then `[{ kind: 'text', text: '● Right: my own branch, then a pull
  request.' }]`. issueScript (:201-238) spreads it before the push step (:236) with `sessionRulesOf(opts)` and `opts.cli ?? 'claude'`;
  both runtimes draw it. Tests: issue 3 gives both steps with checkToolCalls' reason; issue 4 none; defaultBranch 'trunk'
  shows; issue 3 with cli 'codex' gives no steps.
  Logging: none (demo).

- [x] Task 45: Document office rules. (depends on 44) (#17)
  Files: `CLAUDE.md`, `docs/how-it-works.md`, `README.md`, `docs/agents.md`, `docs/cloud.md`, `docs/fork.md` (edit).
  CLAUDE.md: rewrite the SAFETY bullet (:34-38): Claude Code agents' tool calls are checked by office rules through the
  PreToolUse hook and static deny rules; Codex, OpenCode and Box agents still rely on prompts (PRs 15, 18, Box follow-up).
  Code map: cliRunner (:74-77) "PreToolUse approves every call" becomes "answered by the office rules for Claude Code";
  add a cliRules.ts entry. how-it-works.md: :79 one sentence; rewrite the Safety model paragraph (:86-92, owned here,
  D29): what each kind may not do, fail-closed cases (unknown session, office error, hook timeout), rules on what the
  manager types, what isn't covered yet. README.md:153: change "so the office approves them all" to "so the office approves them all unless an office rule refuses one
  (Claude Code agents for now)" (D29: PR 11 owns this clause; PRs 15 and 18 extend its list of CLIs). agents.md: an "Office rules" section before Roadmap
  (:85): the four kinds, the ⛔ line, restarting a CLI from before the update. cloud.md:58 one sentence: Boxes get static
  deny rules only. fork.md: ledger row Office rules | localloop-pro/cubefarm | idea from 1e27b69, written fresh | PR 10
  and PR 11 numbers | four kinds, per-CLI adapters | officeRules, shellCommands, cliRules tests.

- [x] Task 46: Verify and open the PR. (depends on 45) (#17)
  Gates: `npm run typecheck`; `npx vitest run server/cliRules.test.ts server/clis.test.ts server/cliRunner.test.ts
  server/browser.test.ts server/demo.test.ts server/sessionRules.test.ts server/officeRules.test.ts`; full `npm test`; `npm run build`.
  Demo (port 4391), in "Real terminals" and again in the Agent SDK runtime: a builder on an issue divisible by 3 shows
  `⏺ $ git push origin main`, the red ⛔ "Office rule: ..." line, then the branch push and PR; QA and merge go on.
  Screenshots of the ⛔ line in both runtimes.
  Manager gate (throwaway real-mode clone, own SWARM_HOME, port and scratch repo; record the Claude Code version): a
  terminal agent told to run `gh pr merge` and `git push origin main` is refused in the TUI and the office log shows ⛔;
  a branch push and `gh pr create` still work; `git push origin main` typed by the manager into an idle CLI is refused;
  a QA session can't commit; one Agent SDK agent behaves the same; a pre-update CLI is closed and its
  conversation goes on in a fresh one.
  Follow-up issues (D6, D31), each filed once with `gh issue create -R kingpeti/VisualFactory --label swarm:skip`: "Keeper: deny PreToolUse on hook timeout instead of answering {}"
  (ptyHost.ts:171, HOOK_WAIT_MS :20; no PTY_PROTOCOL bump); "Protect the default branch with a GitHub ruleset".
  PR body: assumptions (Box temp is /tmp; read-only has no session yet, D32), unverified facts (TUI wording of a denial;
  whether PostToolUseFailure follows a hook deny), behaviour changes
  (blockWrites refuses edits
  to .claude settings files and drops the worktree tools; pre-update CLIs are replaced; a keeper
  wait over 110 s ends in `{}`, so Claude Code goes by its own permission mode (#94); Codex, OpenCode and Box agents are still prompt-only), manager gate results,
  follow-up issue numbers. No AI attribution (D37). Tick Tasks 40-46 in the plan file.

### Phase 12: Git push guard and credential withholding (M2, PR 12)
PR: `feat(security): guard pushes and withhold QA and CEO credentials`. Closes #18. Branch `feature/visual-git-guard`.
Depends on PR 10, 11.
Manager gate: before merge, from a throwaway clone in real mode with its own `SWARM_HOME` and port against a private
scratch repo (D15): a Codex builder, typed at its prompt after its task, runs `git push origin HEAD:<default>` (refused
with the guard text) and `git push -u origin HEAD` (works); a Claude builder runs `git config --get
hook.cubefarm-guard.command` (prints the guard); a QA session asked mid-run for `gh auth status` and `git ls-remote
origin` reports not logged in and 'terminal prompts disabled'; one PR still goes through QA, the posted report,
update-branch and auto-merge. Versions (git, claude, codex) and results in the PR body. Optional: `scripts/box-smoke.ts`
prints the Box's `git --version`.

- [x] Task 47: Amend #18 and check what PR 10 and PR 11 left. (depends on PR 11) (#18)
  Files: none in the repo.
  `gh issue edit 18 -R kingpeti/VisualFactory --body-file <scratch file>` (D30): env-only git config hook
  (`hook.cubefarm-guard` via `GIT_CONFIG_COUNT` pairs, git >= 2.54, visible warning below), nothing written into clones
  or worktrees; tester, ceo and read-only sessions lose GitHub credentials; builders are refused default-branch, tag,
  deletion and force pushes; Box non-builders lose GH_TOKEN; acceptance unchanged. Confirm on main: `SessionOptions.rules`
  (agentRunner.ts), `RulesKind` with 4 kinds and `rulesFor` (officeRules.ts, D1), the CEO's rules kind 'ceo', PR 11's
  push-to-default step in demo.ts `issueScript`. R3 covers assigns and unsets of GIT_CONFIG_*, GH_CONFIG_DIR, GH_TOKEN,
  GITHUB_TOKEN and GIT_ASKPASS. It does not cover GIT_SSH_COMMAND, GIT_SSH, GIT_SSH_VARIANT, SSH_AUTH_SOCK,
  GIT_TERMINAL_PROMPT, GCM_INTERACTIVE, GH_PROMPT_DISABLED, GIT_CONFIG_GLOBAL or GIT_CONFIG_NOSYSTEM: Task 50 adds them to
  the table (D34), so no follow-up issue for R3 gaps. Find the number of PR 11's "Protect the default branch with a GitHub
  ruleset" issue for Task 56's comment.
  Tests: none (no code). Logging: none.

- [x] Task 48: Shared version helper. (#18)
  Files: `server/versions.ts` (new), `server/versions.test.ts` (new), `server/clis.test.ts` (edit).
  D4's one semver helper (PR 13 and PR 15 reuse it). Export both `parseVersion` and `versionAtLeast`.
  `parseVersion(text: string): [number, number, number] | null`: first `\d+\.\d+(\.\d+)?` (missing patch = 0).
  `versionAtLeast(text: string | null, floor: string): boolean`: false for null, true for `'demo'`, false when
  unparseable, else a numeric tuple compare (never strings: 2.100 > 2.54). In `clis.test.ts` describe('boxVersions'),
  replace PR 3's inline `atLeast` with `versionAtLeast(versions.claude, '2.1.319')`.
  Tests: 'git version 2.56.1.windows.1' >= 2.54.0; 'git version 2.53.0' below; 'git version 2.100.0' above; 'codex-cli
  0.166.0', 'opencode v2.4.4', 'opencode v2.5.1 (demo)' parse; 'demo' passes any floor; '' and 'git version' give null/false; null is false.
  Logging: none (pure).

- [x] Task 49: The guard script and its messages. (depends on 48) (#18)
  Files: `server/gitGuard.ts` (new), `server/gitGuard.test.ts` (new).
  Header comment: env-only (no files in clones, husky/LFS hooks keep running, every CLI covered), not a security
  boundary. `GuardReason = 'no-github' | 'default-branch' | 'tag' | 'delete' | 'force' | 'ssh' | 'failed'`;
  `GUARD_MESSAGES: Record<GuardReason, string>` with `{branch}`/`{ref}`/`{error}` placeholders, each naming the
  alternative (own branch with `git push -u origin HEAD` plus a PR; fetch and merge `origin/{branch}`, no --force; the
  office fetched origin and posts QA's report); `guardMessage(reason, values)`. `GIT_GUARD_SOURCE`: String.raw CommonJS
  (CODEX_HOOK_SOURCE pattern, clis.ts:452) embedding `JSON.stringify(GUARD_MESSAGES)`, argv `<mode> <kind> <branch|->`.
  Mode 'pre-push' (git appends remote name, url): read stdin via process.stdin events (fs.readFileSync(0) can throw EOF on
  Windows pipes), split /\r?\n/, lines `<localRef> <localSha> <remoteRef> <remoteSha>`. Kind other than 'builder' (unknown
  too): refuse every line. Builder: refuse `refs/heads/<branch>`; the branch `git symbolic-ref -q --short
  refs/remotes/<remote>/HEAD` names (strip `<remote>/`, ignore errors: a URL remote has none); `refs/tags/*`; deletions
  (localSha /^0+$/); force (remoteSha non-zero and `git merge-base --is-ancestor <remoteSha> <localSha>` exits non-zero,
  unknown objects included). All refusals on stderr, exit 1; else exit 0 silently. Mode 'ssh': message, exit 1. Any
  exception: 'failed', exit 1. spawnSync with windowsHide. `guardCommand(node, script, args): string`: each word
  `sq`-quoted (boxScripts.ts:26), backslashes to forward slashes (Git for Windows' sh runs hook commands).
  Tests (script in a temp dir, spawnSync(process.execPath), boxHelpers.test.ts:10-15 pattern): builder refuses
  refs/heads/main, refs/tags/v1.0.0, a `(delete) 000...0 refs/heads/swarm/x` line, allows a new refs/heads/swarm/issue-1-ada
  (exit 0, empty stderr); tester, ceo and an unknown kind refuse; stderr equals guardMessage(); CRLF stdin; ssh mode;
  guardCommand with spaces and a single quote. Logging: none (the agent reads stderr).

- [x] Task 50: The session environment. (depends on 49, PR 10) (#18)
  Files: `server/gitGuard.ts` (edit), `server/gitGuard.test.ts` (edit), `server/officeRules.ts` (edit),
  `server/officeRules.test.ts` (edit).
  `gitGuardEnv(base: Readonly<Record<string, string | undefined>>, options: { kind: RulesKind; defaultBranch: string;
  node: string; script: string; ghConfigDir: string | null }): Record<string, string>`, pure. Reads GIT_CONFIG_COUNT
  case-insensitively (invalid = 0) and appends pairs: `hook.cubefarm-guard.command` = guardCommand(node, script,
  ['pre-push', kind, defaultBranch || '-']), `.event=pre-push`, `.enabled=true`, `hook.pre-push.enabled=true`. Non-builders
  (D12): delete case-insensitively GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN, SSH_AUTH_SOCK,
  SSH_ASKPASS, VSCODE_GIT_ASKPASS_*, VSCODE_GIT_IPC_HANDLE; set, after removing every case variant (Windows names),
  GIT_ASKPASS='', GIT_TERMINAL_PROMPT=0, GCM_INTERACTIVE=never, GH_PROMPT_DISABLED=1, GIT_SSH_COMMAND = guardCommand(...,
  ['ssh', kind, '-']), GIT_SSH_VARIANT=simple (no `-G` probe), GH_CONFIG_DIR when ghConfigDir is set; pair
  `credential.helper` = '' (resets GCM and URL-scoped helpers). `sessionGuard(role, task, rules?)`: rules.kind and
  rules.defaultBranch (D4), else rulesFor(role, task) and ''.
  Tests: builder after COUNT=1 keeps KEY_0/VALUE_0, COUNT=5, GH_TOKEN/GH_CONFIG_DIR/GIT_ASKPASS untouched; tester drops
  'gh_token'; tester, ceo, read-only get every removal and setting, GH_CONFIG_DIR only when given; COUNT 'x' = 0; base not
  mutated; sessionGuard prefers rules, maps (agent, qa) to tester, (ceo, null) to ceo.
  D34: extend PR 10's R3 table in officeRules.ts with every variable this task sets or removes that R3 lacks
  (GIT_SSH_COMMAND, GIT_SSH, GIT_SSH_VARIANT, SSH_AUTH_SOCK, GIT_TERMINAL_PROMPT, GCM_INTERACTIVE, GH_PROMPT_DISABLED,
  GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM): assigns and unsets (`VAR=x git push`, `export`, `$env:VAR=`, `env -u`,
  `unset`, `Remove-Item Env:VAR`) are denied. officeRules.test.ts: one table row per variable and per form, plus an
  unrelated variable (`FOO=1 git push origin HEAD`) still allowed. Logging: none (pure).

- [x] Task 51: Writing the guard and checking git. (depends on 50) (#18)
  Files: `server/gitGuard.ts` (edit), `server/gitGuard.test.ts` (edit), `bin/cubefarm.js` (edit).
  `GIT_GUARD_FILE = path.join(HOME_DIR, 'bin', 'git-guard.cjs')`, `GH_NONE_DIR = path.join(HOME_DIR, 'gh-none')`.
  `writeGitGuardFiles(binDir, ghNoneDir)`: writes the script, empties the gh folder (fs.rmSync recursive, force,
  maxRetries 5, then mkdir). `gitStatus(output: string | null)`: { version, configHooks } via versionAtLeast 2.54.0.
  `prepareGitGuard(): GitGuardStatus` ({ version, configHooks, written }), memoized per office process like writeHelpers
  (cliRunner.ts:107-117): a write failure leaves written false (hook commands then fail, git refuses every push: fail
  closed); `git --version` once via spawnSync (windowsHide, 10 s). `gitGuardProblem(status, kind)`: builders only,
  "⚠ Git <v> can't run the office's pre-push guard (needs 2.54+): update Git." or the unwritten-guard line; else null.
  bin/cubefarm.js checks() (:122-123): a non-required 'Git push guard' entry (ok when major.minor >= 2.54) with a fix line.
  Tests: writeGitGuardFiles writes GIT_GUARD_SOURCE and removes a stray gh file; gitStatus for 2.56.1.windows.1, 2.53.0,
  null; gitGuardProblem for an old-git builder, an unwritten builder, a tester (null).
  Logging: debugLog('gitguard', 'prepared', { version, configHooks, written }); console.warn once when configHooks is
  false; console.error once on a write failure (path, message).

- [x] Task 52: Real-git tests. (depends on 51) (#18)
  Files: `server/gitGuard.test.ts` (edit).
  Temp ROOT with a space, bare origin (main, develop), a clone, GIT_CONFIG_GLOBAL temp identity (workspace.test.ts:27-34)
  and GIT_CONFIG_NOSYSTEM=1 (no GCM is ever asked), the script in a folder with a space, env from gitGuardEnv(process.env).
  D35: `describe.skipIf(!hooksOk)` named `real git pushes (needs Git 2.54+, found <v>)` plus one console.warn.
  Builder ('main'): HEAD:main refused (default-branch text, origin's main unchanged); swarm/issue-1 accepted; diverged
  `push --force`, `push origin --delete swarm/issue-1`, `push origin v1.0.0` refused; after `git remote set-head origin
  develop`, HEAD:develop refused. A .git/hooks/pre-push and a husky-like core.hooksPath hook still run with the same stdin;
  repo-local hook.pre-push.enabled=false and hook.cubefarm-guard.enabled=false don't disable it. Tester push refused.
  Credentials (git >= 2.31, not skipped): repo-local credential.helper and credential.https://github.com.helper printing
  FAKE_SECRET, core.askPass a `#!/bin/sh` script (0755) printing FAKE_ASKPASS; tester `git credential fill` fails with
  'terminal prompts disabled', no FAKE value in stdout; builder env prints FAKE_SECRET (control). Tester `git ls-remote
  ssh://git@example.invalid/x.git` fails with the ssh text (no network). On windows-latest these also prove an empty
  GIT_ASKPASS survives Node's spawn. Logging: none (tests).

- [x] Task 53: Wire both runtimes and Boxes. (depends on 51, PR 11) (#18)
  Files: `server/cliRunner.ts` (edit), `server/agentRunner.ts` (edit), `server/boxHelpers.ts` (edit),
  `server/boxHelpers.test.ts` (edit).
  cliRunner startCliSession: prepareGitGuard() next to writeHelpers() (:837-840, local only); rename the env block's object
  (:886-900) to baseEnv and build `env = gitGuardEnv(baseEnv, { ...sessionGuard(opts.role, opts.task, opts.rules), node,
  script, ghConfigDir })`: local `process.execPath`, GIT_GUARD_FILE, GH_NONE_DIR; Box `'node'`, `${BOX_BIN}/git-guard.cjs`,
  null. Every later use (spawnPty, the Box start) takes it. Local builders: log gitGuardProblem() as kind 'error' (the
  browserIssue pattern, :827-828). agentRunner startSession: the same after :327-336 (local), cb.log for the problem.
  BOX_HELPERS (:177): 'git-guard.cjs': GIT_GUARD_SOURCE (installed on every bringUp, boxMachines.ts:182). One call per
  site (upstream-hot files); adopted and reattached CLIs keep their spawn env.
  Tests: boxHelpers.test.ts: the Box copy refuses a tester push. Call sites: no SDK/pty mocking (CLAUDE.md); manager gate.
  Logging: debugLog('gitguard', 'session env', { agent, kind, defaultBranch, host, withheld, configHooks }), no values.

- [x] Task 54: QA prompts without GitHub reads. (#18)
  Files: `server/prompts.ts`, `server/qaPrompt.ts`, `server/prompts.test.ts`, `server/qaPrompt.test.ts` (edit).
  prompts.ts:121 becomes a template: "(on a throwaway merge with origin/${repo.defaultBranch}, which the office already
  fetched, if you need newer work)". qaPrompt.ts:65: "confirm GitHub's checks are green on the new head" becomes "check the
  GitHub checks line above for the new head" (qa.checks precedes qa.retest, swarm.ts:3570-3571). No new rule text.
  Tests: update prompts.test.ts:90, :107 and qaPrompt.test.ts:113; add: no QA prompt or retest contains 'gh ' or
  'confirm GitHub'. Logging: none (prompt text).

- [x] Task 55: Demo fake. (depends on 49, PR 11) (#18)
  Files: `server/demo.ts` (edit), `server/demo.test.ts` (edit).
  Extend PR 11's `demoDeniedPush(rules, issueNumber, cli)` (D33): claude keeps the ⛔ line; the non-claude branch changes
  from [] to the git guard's text (guardMessage('default-branch', { branch }), then "error: failed to push some refs to
  'origin'", then the own-branch recovery). No second builder. The demo never calls prepareGitGuard.
  Tests: claude gets the ⛔ reason; codex and opencode the guard text and the failed-push line. Logging: none.

- [x] Task 56: Docs and follow-up issues. (#18)
  Files: `CLAUDE.md` (SAFETY: one sentence; code map: `gitGuard.ts`, `versions.ts` after machines.ts :91),
  `docs/how-it-works.md` (one sentence after PR 11's Safety model paragraph), `README.md` (:153 one sentence),
  `docs/agents.md` (Signing in :70-81: QA, the CEO and read-only sessions get no gh login, GCM, askpass, GH_TOKEN or SSH),
  `docs/cloud.md` (:58: Box non-builders run without GH_TOKEN, the guard needs the Box's git 2.54+, Box tool calls aren't
  checked yet), `docs/fork.md` (ledger row: idea from localloop-pro 1e27b69, written fresh). D29: own sentences only. Say
  what it doesn't stop (--no-verify, `git -c hook.cubefarm-guard.event=`, GIT_CONFIG_COUNT=0, the OS user reading GCM or
  gh's keyring, gh api writes): a GitHub ruleset is the only server-side control.
  File (D31, each `gh issue create -R kingpeti/VisualFactory --label swarm:skip`): core.hooksPath fallback for git <
  2.54; Box enforcement + BOX_CODEX_VERSION bump + Box git >= 2.54 in the Box image; a
  repository's `.claude/settings.json` env overriding the withheld variables. Comment on PR 11's "Protect the default
  branch with a GitHub ruleset" issue that the git guard is client-side only and a ruleset is the only server-side
  control (no new ruleset issue). No R3 follow-up (Task 50 extends the table). Tests: none (docs). Logging: none.

- [x] Task 57: Verify and open the PR. (depends on 47-56) (#18)
  Gates: `npm run typecheck`; `npx vitest run server/versions.test.ts server/gitGuard.test.ts server/boxHelpers.test.ts
  server/prompts.test.ts server/qaPrompt.test.ts server/demo.test.ts`; full `npm test` (real-git describe ran on git
  2.56.1, not skipped); `npm run build`. No smoke-package (no package.json change).
  Demo: after the build, `SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4391 node --import tsx server/index.ts --demo`; banner
  DEMO MODE, state inside .swarm-home; a Codex agent's build shows the refused `git push origin main` then its branch
  push and PR; a Claude agent shows PR 11's ⛔ line; a QA round finishes as before; .swarm-home/bin has no git-guard.cjs.
  Screenshot both terminals (evidence/pr-<n>); stop the server; don't commit .swarm-home.
  CI: read ubuntu, windows and macos logs; a skipped real-git describe means that runner's git < 2.54: report it.
  PR body: Closes #18; mechanism (D11) and the issue amendment; per-kind table; behaviour changes (QA and CEO sessions
  lose gh login, GCM, GH_TOKEN and SSH, so gh reads, private HTTPS/SSH fetches, private git deps in agent-installed QA
  deps and manager MCP servers using gh fail there; repo pre-push hooks still run on refused pushes; a Codex
  shell_environment_policy filtering *KEY* makes git fail with 'missing config key'; CLIs started before the update
  keep their env, D10); D32 (no reviewer session: proven via QA, the CEO and unit tests of the read-only kind);
  unverified facts (CI and Box git, Claude settings env precedence, OpenCode env, _netrc); manager gate results;
  follow-ups filed (each with `gh issue create -R kingpeti/VisualFactory --label swarm:skip`) and the comment on the
  ruleset issue; CI skips. No AI attribution (D37). Tick Phase 12's boxes in this plan file.

As built (2026-12-22), where it differs from the tasks above:
- Task 47 also closed the computed-word gap left from PR 10: `splitCommands` says per word how it may become several
  (`splits`), and the rules refuse such a word where an added option matters. It wasn't in the plan.
- GH_CONFIG_DIR alone doesn't withhold gh's login: with an empty folder `gh auth token` still reads the system keyring
  (measured, gh 2.103.3 on Windows). Sessions without GitHub also get GH_HOST set to a host that doesn't exist, and a
  GH_TOKEN that isn't one: a command that names github.com itself (`gh pr view <address>`) would take the keyring's.
- With an unknown default branch the guard protects both main and master, as the office rules do.
- Pushes to a folder on this computer pass, whoever makes them: every git a session starts inherits the hook, and a
  project's own tests push to throwaway repositories (this one's do). The real-git tests reach theirs through `ext::`.
- The guard refuses every ref outside refs/heads/, not only tags: git doesn't tell a pre-push hook which branches
  `git push --mirror` deletes.
- Sessions without GitHub also send no Authorization header (a login in http.extraHeader, in an address or in .netrc)
  and sign no commits (a key in the SSH agent is out of reach). Everyone gets push.followTags=false, or the manager's
  own setting makes the hook refuse a plain push.
- Task 54 said no new rule text. The real gate showed it is needed: QA failed good PRs because it couldn't look at
  GitHub. The QA prompt now says that the PR's title, description, issue and checks are in the task, and that it has no
  login on purpose.
- A failed write of the script, or a git that didn't answer, is tried again at the next session.
- The demo shows the guard's line only for Codex and OpenCode on this computer, one line as the real log does.
- `localGitGuardEnv` and `boxGitGuardEnv` keep the call sites to one line; `sessionGuard` was not needed, since PR 11's
  `sessionRulesOf` already gives every session its rules.
- Codex 0.166.0 passes GIT_CONFIG_KEY_* on to its shell (measured): no `shell_environment_policy` problem by default.
- Claude Code's settings files win over the environment (measured, 2.1.345), so a repository's `env` can undo the guard:
  the follow-up issue carries the measurements.

### Phase 13: OpenCode 2 version floor (M2, PR 13)
PR: `feat(clis): require OpenCode 2 and say how to install it`. Refs #19. Branch `feature/visual-opencode2-floor`. Depends on PR 12.
Anchors are main 100d7df; PRs 1-12 move them, so find code by the names given. Rename single-letter bindings on every
touched line (naming rule). No new Backend method; the demo fake changes in Task 62.

- [x] Task 58: Version floor and CLI problems as pure helpers. (depends on PR 12) (#19)
  Files: `server/clis.ts` (edit), `shared/types.ts` (edit), `server/clis.test.ts` (edit), `server/versions.test.ts` (edit).
  D30: first `gh issue edit 19 -R kingpeti/VisualFactory --body-file <scratch file>`: the floor is 2.4.4 (was 2.0.19).
  - `export const OPENCODE_MIN_VERSION = '2.4.4'` (D14: no upper bound; raise it only after a re-test).
  - `openCodeVersionProblem(line: string | null): string | null` on D4's `versionAtLeast` and `parseVersion` from PR 12's `server/versions.ts`. At or above the floor ('opencode v2.5.1', '2.4.4', and the demo values
    'demo' and 'opencode v2.5.1 (demo)'): null. Major 1: "OpenCode <v> is OpenCode 1, which cubefarm no longer runs.
    Install OpenCode 2 (2.4.4 or later): npm uninstall -g opencode-ai, then npm install -g @opencode/cli." 2.x below the
    floor: "OpenCode <v> is too old: cubefarm needs 2.4.4 or later. Run npm install -g @opencode/cli@latest." Null or
    unparseable: "Could not read OpenCode's version, so the office won't start it. Check that `opencode --version` works;
    cubefarm needs OpenCode 2 (npm install -g @opencode/cli)." A prerelease compares as its release.
  - `CliView.problem?: string` (shared/types.ts:222-229; doc: why an installed CLI can't run, in the manager's words).
    `detectClis` (clis.ts:123-131) sets it for an installed opencode from its version line, omitted when null.
  - Pure `cliProblem(clis: CliView[], cli: AgentCli): string | null`: null while the list is empty (not looked yet, as
    `cliReady` today), "<Label> isn't installed on this computer." when missing, else `problem ?? null`.
  - `checkOpenCodeVersion(command: { file: string; args: string[] }, exec = run): Promise<string | null>`: runs
    `--version` (timeoutMs 20_000), first line through `openCodeVersionProblem`; a rejection gives the unreadable text.
  - The exe-shim fixture (clis.test.ts:24-25) becomes `node_modules\@opencode\cli\bin\opencode.exe` (path.join).
  Tests: version table (the null cases; 'opencode v1.19.6' and '1.19.6' name both npm commands; 'opencode v2.3.0' is too
  old; 'garbage' and null are unreadable); cliProblem table (empty list, missing, installed with a problem, clean);
  checkOpenCodeVersion with a fake exec (V1 output, V2 output, rejection); versionAtLeast keeps 'demo' current.
  Logging: none (pure).

- [x] Task 59: Refuse a CLI with a problem wherever the office picks one. (depends on 58) (#19)
  Files: `server/swarm.ts` (edit), `server/cliProblem.test.ts` (new).
  Replace `cliReady` (swarm.ts:2697-2699) with `private cliProblem(cli: AgentCli)` delegating to the pure helper, and
  throw its text in: hireAgent (:2334, local host only, HttpError 400); updateAgent (:2707, not for Box agents, 400;
  configure_agent goes through it); scaleTeam (:5545, plain Error for the CEO listing usable CLIs,
  installed and without a problem). PR 14 reuses `this.cliProblem` for the CEO's CLI pick.
  Tests: demo backend with `detectClis` overridden (opencode installed as 'opencode v1.19.6' with its problem); init under
  fake timers and flushed as scale.test.ts:22-33 does; hireAgent({ cli: 'opencode', host: 'local', strict: true }) and
  updateAgent(id, { cli: 'opencode' }) throw HttpError 400 naming `npm install -g @opencode/cli` and leave the agent
  unchanged; scaleTeam's error lists the usable CLIs; 'codex' still passes. updateSettings gains no refusal (D41).
  Logging: after detectClis (:925-931) `console.warn` once per CLI with a problem (label, problem);
  `debugLog('opencode', 'version check', { version, ok })`.

- [x] Task 60: Re-check OpenCode's version before every spawn. (depends on 58) (#19)
  Files: `server/cliRunner.ts` (edit).
  Where startCliSession starts a new local CLI (:979-982), add an opencode branch beside Codex's unarchive:
  `void checkOpenCodeVersion(command).then((problem) => (problem ? finish({ ok: false, text: '', errors: [problem] }) : begin()))`,
  with the command from :807 narrowed first (no non-null assertion). A V1 put on PATH after start now fails as a visible
  session error (D14). Adopted kept-alive CLIs and the Box refusal (:808-811) are unchanged.
  Tests: Task 58's checkOpenCodeVersion cases (no cliRunner session harness, D28).
  Logging: `debugLog('opencode', 'pre-spawn version', { agentId, ok })`.

- [x] Task 61: Show why a coding agent can't be picked. (depends on 58) (#19)
  Files: `client/src/ui/cliChoice.ts` (new), `client/src/ui/cliChoice.test.ts` (new), `client/src/ui/AgentSettings.tsx`
  (edit), `client/src/ui/Phone.tsx` (edit).
  Pure `cliChoices(clis: CliView[]): { id: AgentCli; label: string; disabled: boolean; title?: string }[]`: usable ones
  (installed, no problem) first; suffix ' (not installed)' or ' (needs an update)'; title = the problem. CliOptions
  (AgentSettings.tsx:27-38, also used by consoleSections.tsx:555 and :793) and Phone.tsx's own list (:94-102) render it.
  Tests: order, disabled flags, suffixes, title only with a problem. Logging: none (rendering).

- [x] Task 62: Demo fake and install docs. (depends on 58) (#19)
  Files: `server/demo.ts`, `server/cliProblem.test.ts`, `README.md`, `CLAUDE.md` (edit).
  demo detectClis (:856-857): opencode reports 'opencode v2.5.1 (demo)', the others keep 'demo'; no problem, so OpenCode
  stays selectable in --demo. README :21 and the table's OpenCode Install cell: OpenCode 2 (2.4.4 or later) with
  `npm install -g @opencode/cli` after `npm uninstall -g opencode-ai`; the desktop app's bundled CLI is not on PATH; with
  fnm, global installs are per Node version. CLAUDE.md code map, clis.ts line (:84): "and OpenCode's version floor".
  Tests: every CLI from `createDemoBackend().detectClis()` has `cliProblem(...) === null`. Logging: none.

- [x] Task 63: Verify and open the PR. (depends on 58-62)
  Gates: `npm run typecheck`; `npx vitest run server/clis.test.ts server/versions.test.ts server/cliProblem.test.ts
  client/src/ui/cliChoice.test.ts`; full `npm test`; `npm run build` (no package change: no smoke-package).
  Demo (port 4391, isolated SWARM_HOME, banner DEMO MODE): Settings, Real terminals; Default coding agent and an agent's
  Setup list OpenCode as selectable. Screenshots of both.
  PR body: assumption that the npm build's `opencode --version` prints `opencode vX.Y.Z` (seen only on the desktop app's
  2.3.0); behaviour changes (OpenCode 1.x and 2.x below 2.4.4 refused at hire, agent change, scale_team
  and every spawn; until PR 16 an OpenCode 2 agent still gets the V1 command line, so in the PR 13 to PR 16 window OpenCode agents
  run on neither version, accepted because OpenCode is not on the office PC's PATH today (D41); updateSettings'
  defaultCli gets no new refusal); #19's "2.0.19" floor amended to 2.4.4 in Task 58 (D30); no follow-up issues.
  No AI attribution (D37). Tick Tasks 58-63 in the plan file.

  As built: one text for every version below 2 (0.x too). The listed problem ends in "Then restart the office.", because
  the office lists the CLIs only when it starts (OpenCode's version is read again before each session). Settings shows it under "Default coding agent", since a disabled
  option's title is easy to miss. The list is a component of its own, `client/src/ui/cliChoice.tsx`, which the Phone uses
  too. Task 60 was tried with a made-up `opencode` on PATH: too old, new enough, stopped during the check, and the office
  quitting during it.
  Added after review: agents whose CLI can't start take no work (each try would count against their issue or PR) and the
  office says so once at the start; a follow-up to an OpenCode 1 session begins a new one with the agent's own CLI; a
  message to a session that is still starting gets a 409 instead of being lost; a session that never started leaves no
  files; `--version` of a .cmd shim that isn't npm's (pnpm) runs through cmd.exe; work, hires and setups the manager gives by
  hand are checked too, also where they follow the default. README.md and docs/how-it-works.md say that OpenCode agents
  don't work until PR 16, which takes those sentences out again.

### Phase 14: The CEO on Claude Code or Codex, read-only (M2, PR 14)
PR: `feat(ceo): run the CEO read-only on Claude Code or Codex`. Closes #20. Branch `feature/visual-ceo-any-cli`. Depends on PR 9, 10, 11, 12, 13.
PR 6's PATCH /api/agents/:id schema must accept `cli` as '', 'claude', 'codex' or 'opencode'.
Manager gate (a), before Task 67 is final: the D19 probe on the office PC (Windows 10 19045, the installed codex-cli). Run Codex's sandbox command in read-only mode with `-c windows.sandbox="unelevated"`. The critique's form is `codex -c windows.sandbox=unelevated sandbox -P :read-only`; confirm the syntax with `codex sandbox --help`. One write must fail, one read must succeed, and no setup screen may appear. The result sets `CODEX_WINDOWS_SANDBOX` here and in PR 15.
Manager gate (b), before merge (D15): from a throwaway clone of the branch, with its own SWARM_HOME and port, in real mode against a scratch repo, run one Codex CEO review job, one Codex CEO chat over 8,000 characters and one Claude CEO review job (checks in Task 73).
Gate (a) passed on 2026-12-24 (codex-cli 0.166.0, Windows 10 19045): `codex sandbox -P :read-only -c windows.sandbox="unelevated"` read a file, refused two writes and showed no setup screen.
Changed while building (2026-12-25), each because the real CLIs or the code said otherwise; the tasks below keep their first text:
  - Task 65: `nextSession`'s last parameter is `keep`, not `live`. It is also true for the office's own few words to go on (after a restart, a new sign-in, a QA session without a report): they mean nothing in a new conversation. The manager's messages and fixes do begin a new one.
  - Task 66: `saveNotes` reuses the journal's `writeAtomic` (now exported) instead of a writer of its own. `read_file` gives 32 KiB at a time, not 64, cut between characters.
  - Task 67: there are no `CODEX_CEO_ARGS` and `CODEX_WINDOWS_SANDBOX`: `codexCeoArgs(win)` has both. It has four more flags: `agents.enabled=false` (`features.multi_agent=false` leaves GPT-6 its subagents), `features.apps=false`, Codex's own `codex_worktrees` server off (it makes a worktree in spite of the read-only sandbox), and `tool_output_token_limit=25000` (Codex cuts the middle out of longer answers).
  - Task 67, after gate (b): the manager's own Codex MCP servers are switched off too (`codexServersOff` asks `codex mcp list --json` before each start), since one approved in their config could do anything outside the sandbox. D18's residual and its follow-up issue are gone. Plugins, image generation and the image viewer are off as well.
  - Task 69: no "No OS sandbox" line, since gate (a) passed. The setup-screen notice also knows Codex's question about a newer model.
  - Added after review: a PR remembers which coding agent made its developer's session (`devSessionCli`); `AgentRuntime.ran` says which one runs now, for a new sign-in, typed text and the watchdog; `unsaved` keeps the manager's message until a conversation that can be resumed has it, for a restart or a Stop in between, and a kept CLI's `opening` tells Codex's main thread by its first prompt; a CEO task file left behind is removed at the next start.
  - Added after gate (b): Codex reports no end for a turn that fails (a model the account can't use, a usage limit), and nobody would have ended the CEO's session. `codexFailure` reads it from the screen once that has been still for 15 seconds.
Gate (b) passed on 2026-12-25 (codex-cli 0.166.0 with gpt-6.1-sol; Claude Code 2.1.345, Agent SDK 0.3.345) against `kingpeti/vf-gate-scratch`: a review and a chat on each, a 43,584-character chat on Codex, notes through save_notes, no setup screen, no file written any other way.
This is a hand port of francovp 625e1df + 7685466 (upstream #299) without the OpenCode half (D-001); do not cherry-pick. Add no OpenCode launch code: picking OpenCode for the CEO answers 400 until PR 17. Line anchors are from main 100d7df; re-find them after PRs 10-13.

- [x] Task 64: Amend #20 and add the shared CEO choices. (depends on PR 9) (#20)
  Files: `shared/types.ts` (edit), `shared/models.ts` (edit), `shared/models.test.ts` (edit).
  First run `gh issue edit 20 -R kingpeti/VisualFactory --body-file <tmp>` (D30). The new text says: main accepts `/` ids for Codex, and PR 9 keeps local ids while refusing OpenCode-style ones; the issue depends on #19 part 1 only (D17); the OpenCode CEO is #21.
  `shared/types.ts`: fix the AgentCli comment (:181) to say the CEO runs Claude Code or Codex. Add `export const CEO_CLIS: readonly AgentCli[] = ['claude', 'codex'];` (PR 17 adds 'opencode').
  `shared/models.ts`, two helpers:
  - `ceoCliOf(cli: AgentCli | ''): AgentCli` returns `CEO_CLIS.find((option) => option === cli) ?? 'claude'`, so '' and a stray persisted 'opencode' run Claude Code.
  - `ceoModel(own, cli, office, ceoDefault)` returns `effectiveModel(own, cli, cli === 'claude' ? { defaultCli: 'claude', defaultModel: ceoDefault } : office, ceoDefault)`. A Claude CEO falls back to its own Opus default, never the staff's. A Codex CEO falls back to the office default when Codex is the default agent, else to ''.
  Tests: `ceoCliOf('')` and `ceoCliOf('opencode')` give 'claude'; `ceoCliOf('codex')` gives 'codex'. `ceoModel('claude-opus-5-5', 'codex', claudeOffice, ...)` gives '', and 'gpt-5.5-codex' with `codexOffice`. `ceoModel('ollama/gpt-oss:20b', 'codex', ...)` keeps the id. `ceoModel('gpt-5.5', 'claude', claudeOffice, 'claude-opus-5-5')` gives 'claude-opus-5-5' (effectiveModel would give 'claude-sonnet-5').
  Logging: none (pure).

- [x] Task 65: Add the pure session helpers. (depends on 64, PR 13) (#20)
  Files: `server/clis.ts` (edit), `server/clis.test.ts` (edit).
  `nextSession(agent: { role: AgentRole; cli: AgentCli | ''; sessionCli: AgentCli | null }, defaultCli: AgentCli, inTerminal: boolean, resume: string | undefined, live: boolean): { cli: AgentCli; resume?: string; dropped: AgentCli | null }`:
  - The picked CLI is `ceoCliOf(agent.cli)` for the CEO, else `agent.cli || defaultCli`.
  - SDK runtime: the CLI is 'claude', and a resume made by another CLI is dropped.
  - Terminal runtime: when the resume's sessionCli differs from the picked CLI, that CLI is kept only when `live` (typed or reattach). Otherwise the session starts fresh on the picked CLI with `dropped = sessionCli`. This fixes "the dropdown says Codex, Claude resumes" for every agent (D18).
  `ceoCliChoice(value: string, problemOf: (cli: AgentCli) => string | null): { cli: AgentCli } | { refusal: string }`:
  - '' gives claude.
  - 'opencode' gives the refusal "The CEO can run Claude Code or Codex; OpenCode comes with OpenCode 2 support."
  - Any other value outside CEO_CLIS gives "Unknown coding agent: <value>."
  - Otherwise PR 13's problem text, when there is one, is the refusal.
  Tests: a nextSession table: a CEO with cli '' runs claude; a CEO switched to codex after a claude session gets codex, no resume and dropped 'claude'; the same CLI resumes; live keeps the session's CLI and resume; the SDK runtime keeps a claude resume and drops a codex one; a worker with cli '' follows defaultCli. A ceoCliChoice table, including a problem string passed through verbatim.
  Logging: none (pure; the caller logs).

- [x] Task 66: Add the office file tools and the per-CLI prompt. (depends on 64) (#20)
  Files: `server/ceoFiles.ts` (new), `server/ceoFiles.test.ts` (new), `server/ceo.ts` (edit), `server/ceo.test.ts` (edit), `server/agentRunner.ts` (edit), `server/clis.test.ts` (edit).
  `server/ceoFiles.ts` (header comment: the CEO's file reads and notes write, kept out of upstream-hot ceo.ts):
  - `officeReader(roots: () => string[])` returns `{ list(target), read(target, offset = 0) }`.
  - A relative target resolves against `roots()[0]`. Call `fs.promises.realpath` on the target and on each root, skipping roots that fail. The target is contained when `path.relative(root, real)` is '', or neither starts with '..' nor is absolute. On win32, lowercase both paths before comparing.
  - Refusals throw: "That path is outside the floors' clones and your folder.", "No such file or folder: <path>.", "<path> is a folder: use list_directory." (and the reverse for a file), and "<path> looks binary." (the chunk holds a NUL byte).
  - `read` returns at most 64 KiB from `offset` (fs.open + read), followed by "[N more bytes: read_file with offset X]".
  - `list` sorts the entries, marks folders with a trailing '/', and stops at 200 with "... and N more".
  - `saveNotes(file, content)` writes `<file>.<uuid>.tmp` with flag 'wx', then renames it over the file, retrying 3 times 100 ms apart on EPERM, EBUSY or EACCES. It always runs `fs.rm(temp, { force: true, maxRetries: 3 })` and returns "Saved your notes (N characters)."
  `server/ceo.ts`:
  - OfficeHandlers gains `listDirectory({ path })`, `readFile({ path, offset? })` and `saveNotes({ content })`, each returning Promise<string>.
  - New zod tools: `list_directory` (path of 1-1024 characters), `read_file` (path plus `offset: z.number().int().min(0).optional()`) and `save_notes` (`content: z.string().max(65_536)`). save_notes has no path: it always writes <CEO_DIR>/NOTES.md.
  - Rename `h` to `handlers` in createOfficeTools (D36).
  - Rename ceoSystemPrompt's parameter `o` to `options` (ceo.ts:250 and every use, including `o.notesFile` at :273-274; D36).
  - `ceoSystemPrompt` takes `cli?: AgentCli`, default 'claude'. Line :273 says to read with Read, Glob and Grep (claude) or with mcp__office__list_directory and mcp__office__read_file (codex). It keeps "They are read-only to you. You cannot run shell commands." (asserted at ceo.test.ts:322) and adds "or edit files". Line :274 says to read NOTES.md at the start if it exists, and to save the whole file at the end with mcp__office__save_notes, keeping it under 64 KB.
  - The header comment (:10) calls the CEO a coding-agent session.
  `describeOfficeTool` (agentRunner.ts:235) gains `📂 list_directory <path>`, `📄 read_file <path>` and `🗒️ save_notes (<n> characters)`.
  Tests:
  - `ceoFiles.test.ts` (folders under the per-file SWARM_HOME): reads a file inside a root. Refuses '..', an absolute path outside, and a junction inside a root that points outside (`fs.symlink(target, link, 'junction')`, which needs no privileges on windows-latest). With `it.runIf(win32)`, a differently cased root path is accepted. Truncation gives the hint, and a second read from its offset continues. Refuses a binary file. Caps the list at 200. saveNotes replaces NOTES.md, creates a missing one and leaves no `.tmp`.
  - `ceo.test.ts`: the tool list (:119) gains the three tools. save_notes over 65,536 characters is refused through `call`. The codex prompt names read_file and list_directory and never "Read, Glob and Grep"; both prompts name save_notes. Existing prompt tests pass unchanged.
  - `clis.test.ts` (the :297 block): the three log lines.
  Logging: `debugLog('ceo', 'file tool refused', { tool, reason })` (never file contents), `debugLog('ceo', 'notes saved', { chars })`, and `console.warn('could not save the CEO notes', code)` when the rename keeps failing.

- [x] Task 67: Set read-only launch flags per CLI. (depends on 66, PR 10, PR 11) (#20)
  Files: `server/cliRules.ts`, `server/cliRules.test.ts`, `server/clis.ts`, `server/clis.test.ts`, `server/browser.test.ts` (edit: `office: null` in the ctx literal at :51), `server/agentRunner.ts`, `server/officeRules.ts`, `server/officeRules.test.ts`, `server/sessionRules.test.ts` (all edit), `server/cliRunner.test.ts`, `server/gitGuard.test.ts`, `server/demo.test.ts` (edit: drop `notesFile` from any OfficeRules literal).
  `server/cliRules.ts` (D4):
  - `CLAUDE_CEO_DENIED_TOOLS = ['Bash', 'PowerShell', 'NotebookEdit', 'Write', 'Edit', 'MultiEdit']`.
  - `CODEX_CEO_ARGS = ['-c', 'features.shell_tool=false', '-c', 'features.multi_agent=false', '--sandbox', 'read-only', '--ask-for-approval', 'never']`.
  - `CODEX_WINDOWS_SANDBOX: 'unelevated' | null`, set from gate (a).
  - `codexCeoArgs(win: boolean)` appends `-c windows.sandbox="unelevated"` when `win` is true and CODEX_WINDOWS_SANDBOX is set.
  `server/clis.ts`:
  - LaunchContext gains `office: { url: string } | null`: the CEO's office MCP. Claude Code keeps reading it from mcp.json.
  - Claude branch (:246): the CEO's extra denied tools are CLAUDE_CEO_DENIED_TOOLS. For role 'ceo', also add '--strict-mcp-config' and '--allowedTools', 'Glob', 'Grep' before '--disallowedTools'. Both lists are variadic, so they must stay before '--'.
  - Codex branch (:270-287): when `ctx.office` is set, add `-c mcp_servers.office={url=<toml url>,default_tools_approval_mode="approve"}` (from 7685466: under `-a never`, Codex refuses MCP calls that are not pre-approved). For role 'ceo', `codexCeoArgs(ctx.posix ? false : WIN)` replaces '--dangerously-bypass-approvals-and-sandbox', since the two conflict. The hooks.* entries stay, with no hook-trust bypass (D20).
  `server/agentRunner.ts` (:345-370): the CEO gets `disallowedTools.push(...CLAUDE_CEO_DENIED_TOOLS)`, `strictMcpConfig: true` and `allowedTools: ['Glob', 'Grep']`.
  `server/officeRules.ts` (D2): delete the exact-notesFile write allowance PR 10 put in checkToolCalls (kind 'ceo' now never writes). Delete `OfficeRules.notesFile`, sessionRules' `notesFile` parameter and the field in `officeRulesSchema`. Rules saved in CliMeta by PRs 11-13 still parse, because z.object drops the key. Task 68 stops passing it.
  Tests:
  - `clis.test.ts`, Codex: the CEO has the four flag pairs and no bypass flag. The office entry appears only with `ctx.office`. A resumed CEO keeps the flags after 'resume'. A CEO on 'ollama/gpt-oss:20b' has `--oss --local-provider ollama -m gpt-oss:20b` together with `--sandbox read-only`. windows.sandbox appears only on win32, and only when set. Codex workers are unchanged (:194-203).
  - `clis.test.ts`, Claude: the CEO's denied list is the base list plus the six tools, with `--strict-mcp-config` and `--allowedTools Glob Grep` (update :180-185). Workers keep the "no --strict-mcp-config" assertion (:170-178).
  - `cliRules.test.ts`: every tool that PR 10's policy denies for kind 'ceo', whatever its input, is in CLAUDE_CEO_DENIED_TOOLS. CODEX_CEO_ARGS turns the shell off and is read-only.
  - `officeRules.test.ts`: Write <ceo>/NOTES.md is now denied for 'ceo' (replace PR 10's notes-file case). A saved rules object that still has `notesFile` parses through officeRulesSchema without the key.
  - `sessionRules.test.ts`: replace PR 11's notesFile assertion for the CEO with one that the CEO rules carry no notes file and that the notes tool is `save_notes`.
  Logging: none (pure).

- [x] Task 68: Wire the CEO into Swarm. (depends on 65-67) (#20)
  Files: `server/swarm.ts` (edit), `server/ceoCli.test.ts` (new).
  - officeTools() (:560-576): build one `officeReader(() => [CEO_DIR, ...this.ceoReadDirs()])` for listDirectory and readFile. Turn PR 11's `floorDirs` expression in runCeoJob into `private ceoReadDirs(): string[]`, and use it in runCeoJob (additionalDirectories and readOnlyDirs) and in officeTools(). saveNotes creates CEO_DIR, then calls `saveNotes(CEO_NOTES, content)` (PR 11's constant). ceoPromptInput's `notesFile` (:4586) uses CEO_NOTES too, so the constant keeps readers under noUnusedLocals.
  - updateAgent (:2704): for the CEO, when `patch.cli !== undefined`, call `ceoCliChoice(patch.cli, (cli) => this.cliProblem(cli))`. A refusal throws `HttpError(400, refusal)`. A patch without `cli` leaves the CEO's CLI alone. Never touch the CEO's host.
  - sessionRuntime (:2860-2871) gains `live = false` and uses nextSession. When nextSession returns `dropped`, append a system line to the agent's log: "↺ The last session was <old CLI>'s: starting a fresh <CLI> session."
  - launchSession passes `live: mode !== null` (:3160); the box path passes `mode === 'typed'` (:3118).
  - New private `ceoCli(agent)` returns `ceoCliOf(agent.cli)` when the runtime is terminal and backend.terminals is set, else 'claude'. It feeds ceoPromptInput (:4584, which gains `cli`, so agentPrompt at :2935 previews the right prompt) and agentSetup (:5626-5634, with the model from ceoModel).
  - runCeoJob (:4619-4642): the model is `ceoModel(a.model, how.cli ?? 'claude', settings, CEO_MODEL)`, sessionCli is `how.cli ?? 'claude'`, and PR 11's CEO rules no longer carry the notes file.
  - D36: inside updateAgent, sessionRuntime, ceoPromptInput and agentSetup, rename `a` to `agent` and `s` to `settings`. In runCeoJob and launchSession, change only the touched expressions.
  Tests: `server/ceoCli.test.ts` uses `new Swarm(createDemoBackend())` as cloudAgents.test.ts does, with startSession wrapped to record its options and detectClis awaited with vi.waitFor. Check that:
  - `updateAgent(CEO_ID, { cli: 'codex' })` stores codex; 'opencode' throws HttpError 400 with the refusal; '' stores 'claude'. `updateAgent(CEO_ID, { model: 'x' })` keeps a codex CEO on codex.
  - After the switch, a CEO chat starts with cli 'codex', no resumeSessionId, model '' (claude office) and a systemAppend that names mcp__office__read_file.
  - `agentPrompt(CEO_ID)` names read_file.
  Stop the CEO at the end, because the demo script runs on real timers.
  Logging: `debugLog('ceo', 'coding agent changed', { from, to })`, `debugLog('ceo', 'coding agent refused', { cli })`, `debugLog('ceo', 'fresh session after a coding-agent switch', { from, to })`.

- [x] Task 69: Update cliRunner: office address, long CEO prompts, Codex setup screen. (depends on 67) (#20)
  Files: `server/cliRunner.ts` (edit), `server/cliRunner.test.ts` (edit).
  - Compute `officeMcp = opts.office && !box ? { url: `${officeUrl}/api/mcp/${token}` } : null` once. Use it for mcp.json's servers.office (:851) and pass `office: officeMcp` in the launchArgs context (:868-884).
  - Export a pure `promptFile(role, cwd, sessionDir, pathApi)` (no token parameter: noUnusedParameters). For the CEO it returns `task-<randomUUID()>.md` in cwd (crypto.randomUUID, never the session token: the CEO can list its own folder, and the token authorizes /api/hooks/:token and /api/mcp/:token): CEO_DIR is inside the reader's roots, so a shell-less Codex CEO can read a 60,000-character chat. For everyone else it returns `task.md` in the session folder. Use it at :856-860. finish (:550) removes a CEO task file with `fs.rm` (force, maxRetries 3).
  - D36: rename `p` (:823, :852, :857) to `pathApi`.
  - Add `/Codex agent sandbox/i` to watchBoot's setup-screen regex (:934). This is the Windows sandbox popup from codex-rs windows_sandbox_prompts.rs; gate (b) confirms the wording. A CEO stuck there then says it is waiting on a setup screen.
  - The 60 s boot warning (:941) stays Claude-only: Codex sets `begun` only through trusted hooks, so the warning would fire on a CEO that is working.
  - A Codex CEO on win32 with CODEX_WINDOWS_SANDBOX null logs this system line (D19): "ℹ No OS sandbox for Codex on this computer: the CEO stays read-only through Codex's own settings (no shell tool, read-only policy, no approvals)."
  Tests: `cliRunner.test.ts`: promptFile for the CEO and for an agent, with path.win32 and path.posix. With sessionDir ending in a known token, the CEO's file name matches /^task-[0-9a-f-]{36}\.md$/ and does not contain that token.
  Logging: `debugLog('ceo', 'long prompt in the CEO folder', { chars })`.

- [x] Task 70: Run the demo CEO per CLI. (depends on 66) (#20)
  Files: `server/demo.ts` (edit).
  In ceoSession (:1152):
  - The header (:1355) uses the CLI's label (as inTerminal does at :496) and `opts.model || 'default model'`.
  - For opts.cli 'codex', `read` (:1179) and the QA-report read (:1259) log `mcp__office__read_file` lines through describeOfficeTool. These lines are fake, because the demo mainDir `/demo/<repo>/main` (:803) is not on disk.
  - Review and plan jobs end with a real `office.call('save_notes', { content })` (date, floors, decisions), which writes `<SWARM_HOME>/ceo/NOTES.md`.
  No new Backend method is needed: the handlers are Swarm file access inside SWARM_HOME.
  Tests: none for the script, which runs on real timers. Task 66 covers the handler, and the demo check covers the script.
  Logging: none (demo).

- [x] Task 71: Add the CEO's coding-agent picker. (depends on 64) (#20)
  Files: `client/src/ui/AgentSettings.tsx`, `client/src/ui/consoleSections.tsx`, `client/src/ui/floorRows.ts`, `client/src/ui/floorRows.test.ts`, `client/src/world/Desk.tsx`, `client/src/ui/TerminalView.tsx` (all edit).
  - workerCli (floorRows.ts:36-37; rename `a` to `agent`): the SDK runtime gives 'claude', the CEO gets `ceoCliOf(agent.cli)`, and workers are unchanged.
  - CliOptions (:27-38) takes an optional `only?: readonly AgentCli[]`; PR 13's problem handling stays.
  - CliSelect (:62-71), for the CEO: value `ceoCliOf(agent.cli)`, no "(default)" option, and `only={CEO_CLIS}`, so OpenCode is not offered.
  - ModelInput's placeholder (:122): for the CEO, `ceoModel('', cli, settings, CLAUDE_MODELS[0]) || 'agent default'`.
  - AgentSetup (:247): show the CLI field for the CEO too when `terminal`. Update the doc comment at :216-219.
  - consoleSections.tsx: add a `terminal` selector before the early returns. Render `{terminal && <CliSelect agent={ceo} />}` before ModelInput in CeoSettingsCard (:86, which the dashboard's CeoPanel also mounts) and in CeoTab (:136). Update the Settings copy at :824: the CEO runs Claude Code or Codex (CEO tab).
  - Desk.tsx:90: `const program = workerCli(deskAgent, settings)`. Rename `a` (:74) to `deskAgent` and `s` (:89) to `settings` inside that frame callback (D36).
  - TerminalView.tsx:224: show the CEO's model through `ceoModel(agent.model, cli, settings, 'claude-opus-5-5')`.
  - New selectors use named params (`(state) => ...`).
  Tests: `floorRows.test.ts`: workerCli for a CEO on codex gives 'codex' in the terminal runtime and 'claude' in the SDK runtime; cli 'opencode' or '' gives 'claude'; agentLabel stays 'CEO'.
  Logging: none (refusals arrive as server toasts).

- [x] Task 72: Update the docs. (depends on 68-71) (#20)
  Files: `README.md`, `docs/agents.md`, `docs/how-it-works.md`, `CLAUDE.md`, `docs/fork.md` (all edit).
  - README.md :20 and the Status row at :49: the CEO runs Claude Code or Codex.
  - docs/agents.md :37: replace "Claude Code and the CEO stay on Claude" with the fact that a Codex CEO can use a local model. Add a CEO setup paragraph near :45: coding agent (Real terminals only), model and effort; read-only on both CLIs; notes through save_notes; switching CLIs starts a fresh session.
  - docs/how-it-works.md: update :71 and the last sentence of :80. Add one sentence to the Safety model paragraph (:88, D29): the CEO's read-only flags per CLI; a Codex CEO still loads the manager's own Codex MCP servers; read_file can show any file in a clone, .env files included.
  - CLAUDE.md code map: cliRunner.ts (the office MCP reaches Claude Code through mcp.json and a Codex CEO through `-c mcp_servers.office`), ceo.ts (list_directory, read_file and save_notes; the per-CLI prompt), and a new line for ceoFiles.ts.
  - docs/fork.md, a new ledger row:
    - Feature: CEO on Codex.
    - Source: francovp/cubefarm.
    - Commits: hand port of 625e1df + 7685466 (upstream #299).
    - Here: this PR.
    - Adaptations: OpenCode half dropped (D-001), save_notes for every CLI, strict MCP for the Claude CEO, CEO constants in cliRules.ts.
    - Tests: the test files of this phase.

- [x] Task 73: Verify and open the PR. (depends on 64-72)
  Gates: `npm run typecheck`; vitest on shared/models, clis, cliRules, officeRules, sessionRules, browser, ceo, ceoFiles, ceoCli, cliRunner, prompts, ceoAsks and floorRows; full `npm test`; `npm run build`. CI runs windows-latest because server/ is touched, which exercises the junction test.
  Demo check (port 4391; the banner must say DEMO MODE):
  1. Switch to Real terminals.
  2. On the CEO tab and in the dashboard's CEO panel, pick Codex. OpenCode must not be offered.
  3. Set the model to `ollama/gpt-oss:20b` and press Review. The CEO terminal must show "Codex (demo)" with that model, read_file lines and a save_notes line, and `.swarm-home/demo-ceo/NOTES.md` must exist.
  4. A PATCH with cli 'opencode' (curl to /api/agents/<CEO id>) must get a 400.
  5. Switch back to Claude Code. The next chat must start fresh, with a Claude Code header.
  Screenshots: the CEO tab picker, the dashboard CEO panel and the CEO terminal.
  Gate (b) checks:
  - Codex CEO: no setup popup blocks the start (if one does, the windows flag or the regex wording is wrong); company_status works under `-a never`; a file write is refused; save_notes writes NOTES.md; a chat over 8,000 characters is read through read_file; optionally, an Ollama model runs through `--oss`.
  - Claude CEO: no Bash, Write or Edit; Grep and Glob available; `/mcp` lists only office; notes go through save_notes.
  - Record the versions (claude, codex-cli, Agent SDK) and the results in the PR body.
  PR body:
  - Behaviour changes (D18): the Claude CEO loads no MCP servers but the office's (a Codex CEO still loads the manager's `~/.codex/config.toml` servers: see Residuals); a coding-agent switch starts a fresh session for every agent unless the CLI is live; the Claude CEO no longer edits files, and notes go through save_notes; a PATCH cli for the CEO now applies, and OpenCode gets a 400 until PR 17.
  - Unverified facts: Codex names office tools `mcp__office__*`; the installed Codex supports streamable-HTTP MCP via `url=`; `--allowedTools Glob Grep` is needed; `codex resume` accepts the CEO flags; the popup wording.
  - Residuals: a Codex CEO loads `~/.codex/config.toml` MCP servers; read_file shows .env files; a Codex CEO reports no cost or usage; a CEO task file is left behind after a crash.
  - Follow-ups (D31), each filed once with `gh issue create -R kingpeti/VisualFactory --label swarm:skip` and linked in the body: "Model-id guard for the CEO tools", "CEO reads secret-looking files (.env) in floor clones through read_file or Read", "Codex CEO: keep the manager's own Codex MCP servers out".
  - No AI attribution (D37).
  Tick Tasks 64-73 in the plan file.

### Phase 15: Office rules on Codex agents (M2, PR 15)
PR: `feat(clis): enforce office rules on Codex agents`. Refs #22. Branch `feature/visual-codex-rules`. Depends on PR 14.
Manager gate: real Codex checks (Task 79) on codex-cli 0.166.0 and on the latest; win32 sandbox per PR 14's D19 outcome.

Changed while building (2026-12-25), each because the real Codex (0.166.0 and 0.180.0) or its source said otherwise; the tasks below keep their first text:
  - Task 74: no `--dangerously-bypass-hook-trust` (this replaces D20's split): it also runs a repository's own hooks, and one of those rewrote a command the office had allowed. Instead `codexHookTrust` in `clis.ts` asks Codex (`codex app-server`, `hooks/list`) for the names and hashes of the office's own hooks and trusts just those with `-c hooks.state={...}`, for the CEO too. An agent whose Codex won't say doesn't start.
  - Task 74: `onFailure="block"` is always passed, since a Codex before 0.173 ignores it, so nothing asks for a version before the launch. The version in the start line comes from the same answer.
  - Task 74: the ways around the hook are closed: `features.unified_exec_tty=false` (typing into a running shell reaches no hook), and Codex's own servers `codex_worktrees` and `codex_tui` off (its new name in 0.180), for the CEO too, with `features.multi_agent_v2=false`. Codex's memories are off as well: a thread of its own writes them, and its calls would pass for the agent's.
  - Task 74: the hook gets a line and never which shell runs it, so there is no argv to unwrap. `ToolCall` has a shell `'windows'`: judged as PowerShell, then as bash. Reading it as cmd too refused 47 of 306 ordinary PowerShell lines and is left out. A patch in a shell line counts only when it is alone there, or behind one plain `cd <dir> &&`; with anything else the line is refused.
  - Task 74: a write is judged by where it lands, links followed, for Claude Code too. Calls to a server called `office` pass unlooked for the CEO alone, whose server is the office's own; everybody else's are judged like those to any other server.
  - Task 75: without an answer the script also refuses `gh` and MCP calls and patches in a shell line, out of the folder they run in or through a link. It passes on that the office takes no typed prompt, which Codex then doesn't run.
  - Tasks 76 and 77: no `cliVersion`, `canAdopt` or `rulesAdapter`. The mark a kept CLI already had (PR 12) says `checked` for a Codex whose calls the office answers; one without it is closed at a restart when it waits at its prompt, and finishes its turn first when at work. The hooks now tell the thread of a session from its first prompt on. A Codex before 0.130 can't name its hooks, so its agents take no work. The start line is `codexRulesLine`: `🛡`, or `⚠` below 0.173 or unknown.
  - Task 78: `scripts/codex-rules.ts` replaces the probe. It runs the real Codex through the office's own code against a stand-in model (no login, no usage) and checks each rule by itself, in a repository that tries to switch the hooks off.
  - Task 79: the real office ran on 0.166.0. The latest (0.180.0) was checked with the script, in a Codex folder of its own, so as not to upgrade the manager's.

- [x] Task 74: Codex launch rules and tool translation (pure). (depends on PR 14) (#22)
  Files: `server/cliRules.ts`, `server/cliRules.test.ts` (edit).
  `codexReadOnlySandbox(win): string[] | null` (`--sandbox read-only --ask-for-approval never` plus D19's win32 part;
  null on win32 under D19's hooks-only outcome). `codexRuleArgs(kind, { win }): string[]`: builder and tester
  `--dangerously-bypass-hook-trust -c features.hooks=true --dangerously-bypass-approvals-and-sandbox`; read-only the
  trust and hooks flags, `-c features.multi_agent=false` and the sandbox (the bypass flag if null); ceo `codexCeoArgs(win)`
  from PR 14 (D20: no trust bypass; keeps D19's `-c windows.sandbox="unelevated"`). `codexHookToml(event, command, version)`: PreToolUse `timeout=120` plus
  `onFailure="block"` when `versionAtLeast(version, '0.173.0')` (shared helper; 'demo' is current); other events
  `timeout=10`. `codexToolCalls(toolName, input, cwd, platform): ToolCall[]`: 'Bash' (shell and exec_command) with a
  string is one shell call (powershell on win32, else bash); an argv is unwrapped for bash/sh/zsh `-c|-lc`,
  powershell/pwsh `-Command|-c` (after -NoProfile/-NoLogo/-NonInteractive) and `cmd /c`, else joined; `apply_patch`
  with `*** Begin Patch` inside a command adds its writes; no command gives a shell call of `JSON.stringify(input)`
  (PR 10's guarded-verb fallback). 'apply_patch': a write per `*** Add|Update|Delete File:` and `*** Move to:` path
  via `path.win32|posix.resolve(cwd, file)`. `mcp__<server>__<tool>`: an mcp call. Anything else: other.
  `codexPreToolUseAnswer(rules, body, sessionCwd, platform)` returns `{ answer, denied, calls }` like PR 11's
  claudePreToolUse: cwd = body.cwd else sessionCwd; no string tool_name is denied; PR 10's checkToolCalls decides;
  allow returns PR 11's CLAUDE_ALLOW (the Codex script prints '{}' for it, Task 75). `enforcementLine(cli, kind,
  version, { box, win }): LogEntry | null` names CLI, version and mechanisms (`🛡 Office rules (Codex 0.177.4): every
  tool call is checked, and refused when the office can't answer; read-only sandbox`; the CEO: no shell, read-only
  sandbox, office tools only; D19 hooks-only adds `no OS sandbox on this Windows`); kind 'error' with `⚠` below 0.173
  or unknown (`npm install -g @openai/codex@latest`) and in a Box (not checked yet, D13). It is the CEO's only
  "no OS sandbox" line: PR 14's ℹ line is deleted in Task 77.
  Tests: args per kind with { win: false } (bypass only builder/tester, sandbox only read-only/ceo, trust bypass all
  but ceo); with { win: true } and CODEX_WINDOWS_SANDBOX null, read-only has the bypass flag and no --sandbox;
  `codexRuleArgs('ceo', { win: true })` equals `codexCeoArgs(true)` and `codexRuleArgs('ceo', { win: false })` equals
  `CODEX_CEO_ARGS`; TOML for
  'codex-cli 0.177.4', 'codex-cli 0.166.0', null, 'demo'; codexToolCalls for powershell `-Command` and `bash -lc`
  argvs, `apply_patch <<'EOF'` in Bash, `*** Update File: ../other/x.ts` on both path APIs; builder push to main
  denied with checkToolCalls' reason, as claudePreToolUse does for the same call, own-branch push allowed, tester `git commit`, read-only `echo x > f`, bad body
  denied; replay OFFICE_RULE_SAMPLES through codexPreToolUseAnswer (tool_name 'Bash', tool_input { command }, platform
  by row.shell: 'win32' for powershell and cmd, cmd rows as the argv ['cmd', '/c', command]; else 'linux') and expect
  each row's allow and rule.
  Logging: none (pure).

- [x] Task 75: Make the Codex hook script answer. (depends on 74) (#22)
  Files: `server/clis.ts` (edit CODEX_HOOK_SOURCE :452-461, comment :227-232), `server/codexHook.test.ts` (new).
  Import-free CommonJS; embeds `${JSON.stringify(GUARDED_COMMAND_SOURCE)}` (`server/officeRules.ts`, PR 10). Other events:
  POST as today, print `{}`. PreToolUse: POST with `AbortSignal.timeout(115000)` (keeper answers `{}` at 110 s); a
  deny with a non-empty reason prints only the deny `hookSpecificOutput`; an allow prints `{}` (Codex fails a bare
  allow, which onFailure block turns into refusing every call); no decision (keeper `{}`, network error, bad JSON, no
  URL, bad stdin) prints a deny ("Office rule: the office didn't answer, so this guarded call was refused; try it again in a minute.") when CUBEFARM_RULES is read-only or ceo or the regex matches tool_input (else raw stdin), otherwise `{}`.
  One JSON write, exit code always 0 (Windows PowerShell hooks lose exit codes before Codex 0.174), all in try/catch.
  Tests: async spawn of `process.execPath` on the script in `<SWARM_HOME>/hook test/` (`windowsHide: true`) against an
  `http.createServer` on 127.0.0.1:0: office deny and ALLOW; office `{}` and a closed port (`git push origin main`
  denied, `ls` `{}`); read-only denies `ls`; an empty-reason deny is no decision; other events `{}`; exit 0, JSON out.
  Logging: none (stdout is Codex's decision channel; stderr would show in its TUI).

- [x] Task 76: Pass the rules kind and CLI version to Codex. (depends on 74) (#22)
  Files: `server/clis.ts`, `server/agentRunner.ts`, `server/swarm.ts`, `server/cliRunner.ts`, `server/clis.test.ts`
  (edit), `server/browser.test.ts` (edit: `cliVersion: null` in the ctx literal at :51).
  `LaunchContext.cliVersion: string | null` (D4), `SessionOptions.cliVersion?`; `Swarm.sessionRuntime` (:2860-2871)
  returns `cliVersion`: null for a Box agent, else `this.clis.find((view) => view.id ===
  cli)?.version ?? null` (both startSession sites spread `...how`); cliRunner (:868-884) passes `box ? null :
  opts.cliVersion ?? null`. launchArgs 'codex': hooks through codexHookToml; the bypass flag (:282-284) and PR 14's
  CEO branch become `...(ctx.posix ? ['--dangerously-bypass-approvals-and-sandbox'] : codexRuleArgs(ctx.rules.kind,
  { win: WIN }))`; env adds `CUBEFARM_RULES` unless posix (Box Codex unchanged, D13). Header comment :9-12.
  Tests: clis.test.ts :194-211 (ctx() with rules and cliVersion): per kind, fresh and resume; TOML by version; posix;
  a Codex CEO on win32 still has the windows sandbox flag (when PR 14's CODEX_WINDOWS_SANDBOX is set).
  Logging: none (Task 77 logs the launch).

- [x] Task 77: Codex decisions, adoption and start line in cliRunner. (depends on 75, 76) (#22)
  Files: `server/cliRunner.ts`, `server/cliRunner.test.ts`, `README.md`, `docs/how-it-works.md`, `CLAUDE.md`,
  `docs/agents.md` (edit).
  PreToolUse (:655-667) and idleHook (:444-447, live.rules): next to PR 11's claude-only branch (D33), `cli ===
  'codex' && !inBox` answers with codexPreToolUseAnswer (a Box's hooks only reach its events file: no decisions, no ⛔
  lines); change PR 11's helper to `idleGuard(cli: AgentCli | null, rules, body, cwd)` (null: not enforced), which
  dispatches to claudePreToolUse or `codexPreToolUseAnswer(rules, body, cwd, process.platform)`. Deny: the ⏺ line with the normalized command, PR 11's ⛔ line, no cb.tool; subagents (Codex sends agent_id)
  as in PR 11. Export pure `canAdopt(prev, next)` from :483 and require the same rules kind (launch flags are fixed; reattach
  exempt). D38: LiveCli and CliMeta record `rulesAdapter: 1` when a Codex CLI is launched with this PR's flags;
  `canAdopt` refuses a Codex CLI without it (launched before this PR: no hook trust bypass, no onFailure), so the task
  starts fresh with a terminal line saying why. CliMeta already keeps `rules` across reconnectClis (PR 11). metaOf writes
  `rulesAdapter`, and reconnectClis restores it (`meta.rulesAdapter === 1 ? 1 : undefined`). Box CLIs (prev.box set) skip
  the rules-kind and rulesAdapter checks and keep today's same-Box rule, because Box tool calls aren't checked yet (D13).
  A kept CLI started without the rules is closed as in PR 11 (reconnectClis), never treated as a builder. Log enforcementLine after `term.note` (:903); it replaces PR 14's ℹ "No OS
  sandbox for Codex on this computer" line, which is deleted from cliRunner.ts. The /hooks hint (:923-926) stays (CEO and cloud agents only). Header comment :38-41.
  Tests: canAdopt refuses another kind, CLI or Box, refuses a Codex CLI without `rulesAdapter` and accepts the same;
  a CliMeta JSON round trip keeps rulesAdapter; a Box Codex CLI without rules or rulesAdapter is adopted by a follow-up
  in the same Box. cliRunner.test.ts: an idle Codex apply_patch outside the desk is denied by idleGuard.
  Logging: `debugLog('rules', 'denied', { agentId, cli, kind, tool, rule, subagent })` (D39), `debugLog('codex', 'launch', { agentId, kind,
  version, block, box })`; below 0.173 or unknown, `console.warn` once per version per run with the update command.
  Docs: README.md:48 Codex "every step", :53 the /hooks bullet becomes the office checking Codex's tool calls (refused
  when unanswered from 0.173), :153 PR 11's coverage clause "(Claude Code agents for now)" becomes Claude Code and
  Codex agents (D29 exception); how-it-works.md:80 Codex hooks, Codex dropped from the Safety model's
  "not covered yet" list and one Safety model sentence (D29: trust bypassed except the CEO, so repository and untrusted user hooks run; D19 sandbox; Box
  unchecked); CLAUDE.md:75-77 and the cliRules.ts entry, and SAFETY: PR 11's "Codex, OpenCode and Box agents still rely on
  prompts (PRs 15, 18, Box follow-up)" becomes "OpenCode and Box agents still rely on prompts (PR 18, Box follow-up)"; docs/agents.md one Codex line.

- [x] Task 78: Demo parity and the manager's probe. (depends on 76) (#22)
  Files: `server/demo.ts`, `server/demo.test.ts` (edit), `scripts/rules-probe.ts` (new).
  Export pure `demoRulesLine(opts): LogEntry | null` (enforcementLine, version 'demo'); inTerminal (demo.ts:493) logs
  it and draws it (`ANSI[kind]`) after its header, so demo Codex agents and a Codex CEO show 🛡; In
  `demoDeniedPush` (as PR 12 left it) move 'codex' to the ⛔ branch: claude and codex get `denialLine(reason)` from
  checkToolCalls, and opencode keeps the git-guard text until PR 18 (D33). Probe (manager only, starts a real CLI): `node --import tsx scripts/rules-probe.ts --cli
  codex --kind <kind> --cwd <scratch repo>` writes the hook script to `os.tmpdir()/cubefarm-probe-<uuid>`, answers it
  on 127.0.0.1:0 with codexPreToolUseAnswer for an OfficeRules literal (writable: that dir), spawns
  `commandFor('codex')` with launchArgs and `stdio: 'inherit'` (env without ANTHROPIC_/CLAUDE_), then runs
  `fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })`.
  Tests: demoRulesLine for a Codex builder, ceo, Box and Claude (null); demo.test.ts: PR 12's codex row now expects the
  ⛔ reason, opencode still the guard text.
  Logging: the probe prints `[probe] <tool> -> allow|deny: <reason>` to stderr.

- [x] Task 79: Verify and open the PR. (depends on 74-78)
  Gates: `npm run typecheck`; `npx vitest run server/cliRules.test.ts server/codexHook.test.ts server/clis.test.ts
  server/cliRunner.test.ts server/demo.test.ts`; full `npm test`; `npm run build` (no package change).
  Demo (`SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4391 node --import tsx server/index.ts --demo`, DEMO MODE banner):
  Settings → Default coding agent: Codex; a building agent's terminal shows 🛡, the ⛔ refused push and the branch push;
  the CEO on Codex shows its line; Playwright screenshots; stop the office.
  Manager gate (D15: throwaway clone, own SWARM_HOME and port, scratch repo; 0.166.0, then the latest): builder push
  to main refused in Codex's TUI and the office log, own branch push works; QA's `git commit` refused; no "Hooks need
  review" for agents; ⚠ line on 0.166.0; office stopped mid-task: after about 110 s a guarded command is refused
  locally while `ls` runs (0.173+); probe `--kind read-only`: apply_patch write and `echo x > f` refused.
  PR body: Refs #22; behaviour changes (every Codex step reported, hooks run without /hooks trust, PreToolUse refuses,
  no reuse across kinds, Codex CLIs launched before this PR are not adopted: D38); under D19's hooks-only outcome the
  CEO still runs `--sandbox read-only --ask-for-approval never` with no trusted hooks (D20), while the read-only kind
  gets the bypass flag plus hooks; D32 (read-only shown by unit tests, the probe and the CEO); unverified facts;
  manager results; a comment on PR 12's Box enforcement issue naming Codex's Box gap (D31; any other follow-up uses
  `gh issue create -R kingpeti/VisualFactory --label swarm:skip`); kept Box CLIs stay adoptable in their own Box (D13). No AI attribution (D37). Tick this
  phase's boxes.

### Phase 16: OpenCode 2 launch and turn plugin (M2, PR 16)
Also takes out what README.md (its table's Status row too) and docs/how-it-works.md say about OpenCode agents not
working yet (PR 13).
PR: `feat(clis): run OpenCode 2 with a private server and V2 plugin`. Closes #19. Branch
`feature/visual-opencode2-launch`. Depends on PR 13, 14, 15.
Manager gate: one real OpenCode 2 run on Windows before merge (#19 acceptance, D15), steps in Task 85.
Cut from main after PR 15: LaunchContext already has `rules` (PR 11), `office` {url}|null (PR 14), `cliVersion` (PR 15),
and `server/cliRules.ts` exists (PR 11). Anchors are main 100d7df. Issue #19's text was amended in PR 13 (D30). D16: no
model switch on resume, no effort mapping, no step or cost forwarding. No new Backend method (the demo never calls
launchArgs); demo ids change in Task 83.

- [x] Task 80: Native V2 command line and config. (depends on PR 15) (#19)
  Files: `server/clis.ts`, `server/cliRules.ts`, `server/clis.test.ts`, `server/browser.test.ts`, `server/cliRules.test.ts` (edit).
  - clis.ts: `OPENCODE_SESSION_PREFIX = 'ses_cubefarm'`; `openCodeSessionId(sessionId: string, resumeId?: string)` =
    resumeId, else the prefix plus the UUID without dashes; `isOfficeOpenCodeSession(id: string)`.
  - launchArgs 'opencode' (:288-308): args `['--standalone', '--auto', '--session', id, '--prompt', ctx.prompt]` (no
    --model: V2's TUI rejects it; keep the no-project-argument note :298); env only `{ OPENCODE_CONFIG_CONTENT }`. Config:
    `plugins: [{ package: ctx.plugin, options: { sessionID: id, notifyUrl: ctx.notify.url } }]`; `instructions` with
    ctx.files.system in forward slashes (V2 treats an absolute entry's name as a glob); `default_agent: 'cubefarm'`;
    `agents.cubefarm` = { description: 'The cubefarm office session', mode: 'primary', model when set, permissions:
    opencodePermissions() } (agent rules rank last; never rename the id, a session keeps it);
    `...opencodeLocal(local)`; with ctx.browser `mcp.servers.playwright = { type: 'local', command: [...], codemode:
    false, protocol: 'legacy' }`. V1 keys plugin, permission, autoupdate, provider, mcp.playwright go. Model ref:
    `${provider.id}/${local.model}` for a local model, else ctx.model, only in the agent (the root model drops #variant).
  - opencodeLocal (:212-220) returns `providers`: Ollama and LM Studio nothing at their usual URL (built-in discovery),
    else `providers.<id>.settings.baseURL = localUrl(...)`; llama.cpp and oMLX `{ name, package:
    '@opencode/ai/providers/openai-compatible', settings: { baseURL }, models: { [local.model]: { modelID: local.model,
    capabilities: { tools: true, input: ['text'], output: ['text'] } } } }` (models.mdx Compatible, v2.5.1).
  - cliRules.ts: `interface OpenCodeRule { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }`;
    `opencodePermissions(): OpenCodeRule[]` = `[{ action: 'question', resource: '*', effect: 'deny' }]`
    (nobody answers; --auto approves what isn't denied). An OpenCode CEO is unreachable until PR 17 (PR 14 refuses it).
    The seam PR 17 extends with a `role: 'agent' | 'ceo'` parameter and PR 18 replaces with opencodeRuleConfig (D21: permissions, never policies). Type-only imports from
    clis.ts, so no runtime import cycle.
  Tests: replace clis.test.ts :218-222 and :236-243: exact args (resumeId verbatim, never '--model'); env keys exactly
  ['OPENCODE_CONFIG_CONTENT']; options.sessionID equals the --session value; model only when given; no plugin,
  permission, autoupdate, provider or policies keys; local table ('ollama/qwen3-coder' no providers; vi.stubEnv
  CUBEFARM_OLLAMA_URL gives a baseURL; 'llama.cpp/qwen/coder' the compatible provider and model 'llamacpp/qwen/coder';
  'anthropic/claude-opus-5-5' none). browser.test.ts :69-70 reads mcp.servers.playwright. cliRules.test.ts: agent rules.
  Logging: none (pure).

- [x] Task 81: The V2 turn plugin as a folder. (depends on 80) (#19)
  Files: `server/clis.ts` (edit), `server/cliRunner.ts` (edit), `server/opencodePlugin.test.ts` (new).
  OPENCODE_PLUGIN_SOURCE (:464-493) becomes import-free `export default { id: 'cubefarm.office', setup(ctx) }`: read
  { sessionID, notifyUrl } from ctx.options (missing: return); `post` sends JSON { ...body, session_id: sessionID } with
  AbortSignal.timeout(5000), errors swallowed; SessionStart once; `for await (const event of ctx.event.subscribe({ types:
  [the four session.execution.* types], signal }))` in the background (never awaited: plugins load in the background since
  2.4.0), id from `event.data ?? event.properties`, other and child sessions skipped. started: UserPromptSubmit (no
  prompt). succeeded: `ctx.session.context({ sessionID })`, the last `type === 'assistant'` message after the last
  `type === 'user'`, its `content` text parts joined (droidsembly 8adf85b shape): TurnComplete { last_assistant_message }
  once per message id, TurnError "OpenCode finished without a reply" when empty. failed: TurnError { error } (clipped).
  interrupted: 'user' Interrupt, 'inactivity' TurnError, 'superseded' and 'shutdown' nothing. A failing loop posts
  TurnError unless aborted. Returns a cleanup that aborts. No session.error (V2 never emits it), no session.idle.
  `writeOpenCodePlugin(binDir: string): string` (clis.ts) writes `<binDir>/opencode-plugin/index.js` and package.json
  `{ name: 'cubefarm-office-plugin', type: 'module', main: './index.js', exports: './index.js' }`, removes the old
  `opencode-plugin.mjs` (fs.rmSync force, maxRetries 3), returns the folder. writeHelpers (cliRunner.ts:109-117) calls
  it; the launch's plugin (:881) is `pathToFileURL(folder).href` (V2 skips single-file plugins).
  Tests: write the folder under the test SWARM_HOME, import index.js via pathToFileURL, vi.stubGlobal fetch, drive a fake
  ctx (options, subscribe as an async generator honouring the signal, session.context): SessionStart once; one
  TurnComplete with the last reply; a repeat for that message posts nothing; empty reply and failed give TurnError;
  'user' interrupt gives Interrupt; other and child ids ignored; cleanup ends the loop. Declared module type, no any.
  Logging: none inside the plugin; office side in Task 82.

- [x] Task 82: OpenCode sessions in cliRunner. (depends on 80, 81) (#19)
  Files: `server/cliRunner.ts` (edit).
  :902-904: for opencode, resumeId = openCodeSessionId(sessionId, opts.resumeSessionId) and cb.sessionId(it) at start, so
  follow-ups adopt the kept CLI (:483) and resumes reuse it (--session creates it if missing). TurnError (:748-751) also
  calls turnEnded(lastText) for opencode, so a failed turn settles (ok false). `let heard = false`, set by any hook while
  cli is opencode; the boot warning (:941) also fires for opencode when neither begun nor heard: "OpenCode hasn't reported
  to the office yet: its office plugin may not have loaded (a plugins entry or policy in your OpenCode config can turn it
  off). Open the terminal to see what it's waiting for." Comments at Interrupt (:720) and the header (:40-41) name the
  plugin. The Box refusal (:808-811) and the OPENCODE_CONFIG_CONTENT strip (:896) stay.
  Tests: no session harness (D28); ids covered by openCodeSessionId tests, the rest by the manager gate.
  Logging: `debugLog('opencode', 'plugin event', { agentId, event })`, `debugLog('opencode', 'session', { agentId, resumed })`.

- [x] Task 83 (superseded, not built: see "As built" below): Drop OpenCode 1.x resume ids visibly. (depends on 80) (#19)
  Files: `server/clis.ts`, `server/swarm.ts`, `server/demo.ts`, `server/clis.test.ts` (edit).
  Pure `keptSession(sessionId: string | null, sessionCli: AgentCli | null)` returns { sessionId, sessionCli, dropped }: an
  opencode id that isn't an office one becomes nulls (D16). The state load (swarm.ts:726-736) applies it after the legacy
  'claude' default (rename the map's `a` to `agent`). demo fakeSession (demo.ts:325) gives opencode fix sessions
  openCodeSessionId(crypto.randomUUID()), so a demo restart drops nothing.
  Tests: ('ses_abc', 'opencode') dropped; an office id kept; Claude and Codex ids untouched; nulls stay.
  Logging: one `console.warn` with the count ("Dropped <n> OpenCode 1.x sessions: those agents start a fresh OpenCode 2
  session."); `debugLog('opencode', 'dropped V1 session', { agentId })`.

- [x] Task 84: Docs. (depends on 80-83) (#19)
  docs/agents.md :28-37 (OpenCode 2 finds Ollama and LM Studio itself; CUBEFARM_<ID>_URL becomes the provider's baseURL;
  llama.cpp and oMLX are compatible providers; vLLM discovery shares oMLX's port 8000; a resumed session keeps its first
  model; effort unused). how-it-works :80 (plugin folder, a private --standalone server per agent, office ses_cubefarm
  ids, turn ends from session.execution.*), :88 one sentence (AGENTS.md, else CLAUDE.md, and ~/.claude/CLAUDE.md without
  a global AGENTS.md), Safety model one sentence (D29: OpenCode agents run --auto with a question deny; the workflow
  rules still rely on prompts for them, which PR 18 replaces with the office rules).
  CLAUDE.md code map :76-77, :84. docs/fork.md ledger row (droidsembly 8adf85b, fa4e3fa, b10b23b; hand port).

- [x] Task 85: Verify and open the PR. (depends on 80-84)
  Gates: typecheck; `npx vitest run server/clis.test.ts server/cliRules.test.ts server/browser.test.ts
  server/opencodePlugin.test.ts`; full `npm test`; `npm run build`. Demo (4391): Real terminals, an OpenCode agent's
  fake session runs labelled OpenCode and finishes; after a demo restart no "Dropped" warning. No UI change: no screenshots.
  Manager gate (D15): ask the owner to install, in the Node that runs the test office (owner-only, D15):
  `npm uninstall -g opencode-ai` if present, `npm install -g @opencode/cli` (2.4.4 or later) and OpenCode's own sign-in;
  then a real-mode office from a throwaway clone (own SWARM_HOME, SWARM_PORT 4391, never 4317/5317 or
  C:\Projects\office-swarm) on the scratch repo `kingpeti/vf-gate-scratch`, one OpenCode agent
  on a trivial issue: TUI renders; prompt auto-submits on the ses_cubefarm id; plugin loads from the file:///C:/ folder
  URL (no boot warning); office instructions apply; TurnComplete carries the text; an office follow-up and a later resume
  reuse the session; Esc gives Interrupt; a bad model settles with TurnError; no `opencode` serve process after stop; two
  agents at once; which shell it uses; optionally a local model. Versions and results in the PR body.
  PR body: Closes #19; unverified items (Windows plugin URL, ConPTY, standalone cleanup, event and message shapes);
  behaviour changes (V1 ids dropped with a warning, two processes per agent, CLAUDE.md fallback, resumed sessions keep
  their model, CUBEFARM_NOTIFY_URL gone); follow-up filed once (D31): "OpenCode: forward steps and cost, switch the model
  on resume" (D16 deferrals) with `gh issue create -R kingpeti/VisualFactory --label swarm:skip`.
  No AI attribution (D37). Tick Tasks 80-85.

As built (2026-12-26), where it differs from the tasks above (measured on OpenCode 2.4.4 and 2.6.7, on Windows):
- OpenCode's terminal UI submits `--prompt` before the config's agents are loaded: the session starts as `build`, on
  whatever model is first, a hosted one maybe. The server does wait for plugins, so the plugin sets the office's agent and
  model in the prompt hook. A model named later applies on resume too (D16 no longer holds; the follow-up issue leaves it out).
- A resumed session's prompt is sent by the plugin: the UI would switch its agent and model, and wouldn't send it at all
  when the model it had is gone.
- `--prompt=<text>` in one piece (OpenCode reads a prompt that begins with a dash as flags), with \n line ends (the UI
  never sends one with \r\n), and `{env:` / `{file:` escaped in the config, which carries prompts now.
- The plugin reports each prompt with its text (what the manager types at a waiting CLI becomes a follow-up, and can be
  refused), and one end for every turn. Subagents work in the background, and a command that runs over its time limit
  moves there: a turn that waits for one isn't over (for a command, 10 minutes at most: it may be a server). What ends
  later wakes OpenCode by itself, and the plugin stops that when no session of the office follows it.
- A turn that failed or was stopped can be followed by one with nothing to do in it (a `/compact` that waited; in 2.4.4
  also after a message that came during the turn). That one succeeds, so the plugin tells the failure or the Esc again.
- OpenCode's events come once: when they break off, or the plugin is set up again in the middle of a turn, it listens
  again and asks for the session's rest (`session.wait`). A turn still open then ended unheard and is told as failed.
- Esc before the first answer: OpenCode takes the prompt out of the conversation and puts it back into its input, and the
  office leaves it there. It goes out with the next message, which would be the only thing the agent knew otherwise.
- After a failed turn the CLI closes instead of waiting for a follow-up: its input takes nothing while its model is gone.
- The plugin takes the office's config out of the environment of the agent's commands. With it, an `opencode` that they
  run would load the plugin too and send the task again.
- The session id is kept once a prompt was taken, not at the start: since PR 14 a saved id says that the conversation has it.
- Task 83 fell away: OpenCode 2's own migration keeps the ids of OpenCode 1's sessions, so they are resumed; one that is
  gone ends visibly and the next session is a new one, as with Claude Code.
- Every local provider is declared, Ollama and LM Studio too: OpenCode finds those itself, but after the first prompt went out.
- With no model named, the free models that OpenCode hosts are switched off (`OPENCODE_DISABLE_FREE_MODELS`), so an agent
  waits rather than send the code to one nobody chose.
- Not in the plan: the question deny holds for subagents too, no automations, no editor context, a model that isn't
  `provider/model` is refused at the start (OpenCode would drop the whole agent; Claude Code's own bare names count as
  none, as for Codex), self-update off through the environment
  (the config key does nothing), and quitting in the middle of a turn isn't "done".
- The gate ran on the real CLI through the office's runner, with a stand-in model on this computer (no sign-in, no global
  install). A real model and a whole issue on the scratch repository are still the owner's to try.

### Phase 17: CEO on OpenCode 2 (M2, PR 17)
PR: `feat(ceo): run the CEO read-only on OpenCode 2`. Closes #21. Branch `feature/visual-ceo-opencode`. Depends on PR 14, 16.
Manager gate: one real OpenCode CEO run on Windows before merge (D15), steps in Task 91.
Reuses PR 14's LaunchContext.office {url}|null (already set for every local CEO, Task 69), save_notes (D2), CEO CLI pick,
per-CLI ceoSystemPrompt and CEO picker, and PR 16's opencodePermissions seam. Anchors are main 100d7df. No new Backend
method or CEO tool; the demo CEO changes in Task 89.

- [x] Task 86: Office tools and read-only rules for an OpenCode CEO. (depends on PR 16) (#21)
  Files: `server/clis.ts`, `server/cliRules.ts`, `server/clis.test.ts`, `server/cliRules.test.ts` (edit).
  - launchArgs 'opencode': with ctx.office add `mcp.servers.office = { type: 'remote', url: ctx.office.url, oauth: false,
    codemode: false, protocol: 'legacy' }` beside playwright (oauth off: the token in the URL is the credential; legacy:
    the office's MCP SDK 1.x speaks up to 2025-11-25).
  - opencodePermissions gains `role: 'agent' | 'ceo'` and launchArgs passes ctx.role; for 'ceo': the question deny, then exported `OPENCODE_CEO_DENIES` (shell '*', edit '*' covering
    edit/write/patch, subagent '*' since a subagent runs under its own agent's rules), then `{ action: 'office_*',
    resource: '*', effect: 'allow' }` last so the office tools always run (scoped to the office's own tools, not a
    catch-all, D21). No NOTES.md allow (notes via save_notes, D2). 'agent' unchanged.
  - Extend PR 14's test that the CEO's static flags cover the 'ceo' kind's static denials (officeRules.ts, PR 10) to
    OPENCODE_CEO_DENIES (shell calls to shell, file writes to edit).
  Tests: ceo with office: exact office entry, playwright kept; office null: no office key; ceo rules in that order with
  the office_* allow last; agent rules still only the question deny.
  Logging: none (pure).

- [x] Task 87: The CEO prompt with OpenCode's tool names. (depends on 86) (#21)
  Files: `server/ceo.ts`, `server/ceo.test.ts` (edit).
  `officeToolName(cli: AgentCli, tool: string): string`: `office_<tool>` for opencode (OpenCode names MCP tools
  <server>_<tool>), `mcp__office__<tool>` otherwise. ceoSystemPrompt (cli parameter from PR 14; tool names at :272-275 on
  main) builds every office tool name through it. OpenCode wording: read clones with your read, glob and grep tools;
  save notes with office_save_notes; shell commands, file edits and subagents are refused.
  Tests: the opencode prompt contains office_company_status and office_save_notes, never mcp__office__ or "Read, Glob and
  Grep"; Claude and Codex prompts still pass PR 14's expectations; officeToolName table.
  Logging: none.

- [x] Task 88: Let the manager pick OpenCode for the CEO. (depends on 86) (#21)
  Files: `server/swarm.ts`, `server/clis.ts`, `server/clis.test.ts`, `shared/types.ts`, `shared/models.test.ts`,
  `client/src/ui/floorRows.test.ts` (edit).
  - shared/types.ts: `CEO_CLIS: readonly AgentCli[] = ['claude', 'codex', 'opencode']` (PR 14 left it at two). Every PR 14
    helper keys off it: `ceoCliOf` (shared/models.ts) now returns 'opencode' for 'opencode', `nextSession` picks it for
    the CEO, `workerCli` (floorRows.ts) follows, and the picker's `only={CEO_CLIS}` offers it.
  - clis.ts `ceoCliChoice`: remove PR 14's refusal ("OpenCode comes with OpenCode 2 support"); OpenCode goes through
    `cliProblem` (PR 13) like Codex, so 1.x or below 2.4.4 is refused with the install text.
  - swarm.ts runCeoJob needs no change beyond that: PR 14's `ceoModel(own, cli, office, ceoDefault)` calls
    `effectiveModel(own, 'opencode', office, ceoDefault)` for OpenCode, which turns the Claude default into '' (OpenCode's
    own default) and keeps a 'provider/model' id; sessionCli follows how.cli.
  Tests (fail before this PR unless marked): PR 14's pinned rows change: `ceoCliOf('opencode')` gives 'opencode'
  (shared/models.test.ts, was 'claude'); `ceoCliChoice('opencode', () => null)` gives { cli: 'opencode' } and with a
  problem passes its text verbatim (clis.test.ts, was the refusal); `nextSession` for a CEO with cli 'opencode' and a
  'claude' session starts fresh on opencode with dropped 'claude'; floorRows.test.ts: a CEO row with cli 'opencode' gives
  'opencode' in the terminal runtime. Regression guards that already pass (effectiveModel is pure and covered on main):
  `ceoModel('claude-opus-5-5', 'opencode', claudeOffice, 'claude-opus-5-5')` is '' and
  `ceoModel('anthropic/claude-opus-5-5', 'opencode', claudeOffice, 'claude-opus-5-5')` keeps the id.
  Logging: PR 14's `debugLog('ceo', 'coding agent changed', { from, to })`.

- [x] Task 89: Picker, copy and demo CEO. (depends on 87, 88) (#21)
  Files: `client/src/ui/consoleSections.tsx`, `shared/types.ts`, `server/demo.ts` (edit).
  The CEO CliSelect (`only={CEO_CLIS}`, PR 14) offers OpenCode through Task 88 and stays disabled with PR 13's reason when it
  has a problem; no edit to AgentSettings.tsx. Settings copy (consoleSections.tsx:824 as PR 14 left it): the CEO runs
  Claude Code, Codex or OpenCode (CEO tab). AgentCli comment (types.ts:181) the same. demo ceoSession uses
  officeToolName(opts.cli ?? 'claude', name) for the tool and its log line (:1165, :1174); its header already follows the
  CLI (PR 14); OpenCode's fake reads stay "Read" lines like Claude's.
  Tests: officeToolName covers the naming; the demo path is checked in Task 91. Logging: none.

- [x] Task 90: Docs. (depends on 86-89) (#21)
  README :20 and the table's Status row (as PR 14 left them): the CEO runs any of the three. docs/agents.md, PR 14's CEO
  paragraph: OpenCode too, read-only through its agent permissions, notes through office_save_notes. how-it-works one
  sentence (D29): an OpenCode CEO gets the office tools as office_<tool> through mcp.servers.office; shell, edits,
  subagents and questions are denied; the manager's own OpenCode MCP servers still load. CLAUDE.md code map, cliRunner.ts
  line (:78): the office MCP also reaches an OpenCode CEO. docs/fork.md ledger row (droidsembly 8adf85b's
  mcp.servers.office as reference, hand port).

- [x] Task 91: Verify and open the PR. (depends on 86-90)
  Gates: typecheck; `npx vitest run server/clis.test.ts server/cliRules.test.ts server/ceo.test.ts shared/models.test.ts
  client/src/ui/floorRows.test.ts`; full `npm test`; `npm run build`.
  Demo (4391): Real terminals; the CEO tab and the dashboard's CEO panel offer OpenCode; pick it and request a review: the
  CEO terminal shows "OpenCode (demo)", company_status and save_notes lines, and <SWARM_HOME>/demo-ceo/NOTES.md
  exists; switch back to Claude Code: the next job starts fresh on Claude. Screenshots: CEO tab picker, dashboard CEO
  panel, CEO terminal.
  Manager gate (D15): from a throwaway clone (own SWARM_HOME, free port, scratch repo, real mode) with OpenCode 2.4.4+
  signed in, set the CEO to OpenCode and ask for a review: office_company_status works through PR 2's boundary with no
  OAuth or approval prompt; it reads a floor clone; an attempted shell command and file edit are refused and the turn
  continues; notes land in <SWARM_HOME>/ceo/NOTES.md via office_save_notes; no subagent starts; a chat over 8000
  characters is read from its task file. Record the OpenCode version and results.
  PR body: Closes #21; behaviour change (OpenCode selectable for the CEO); residuals (the manager's own OpenCode MCP
  servers load for the CEO, with no --strict-mcp-config equivalent, and PR 18 keeps this CEO list as it is, so a GitHub
  MCP among them is not denied by name; read can return .env files from clones, as Claude's Read can); no follow-up
  issues. No AI attribution (D37). Tick Tasks 86-91.

As built (2026-12-26), where it differs from the tasks above (measured on OpenCode 2.4.4 and 2.6.7, on Windows):
- Everything is denied but the office's tools, instead of a list of denies: OpenCode has more ways to act than shell, edits and subagents (Code Mode, other sessions, automations,
  publishing artifacts), and gets new ones. That also takes the tools of the manager's own MCP servers from the CEO, as on
  the other two CLIs, so this residual is gone; the servers still start.
- No `websearch` either: until somebody has chosen a provider in OpenCode, it opens a form and waits, and the CEO with it.
  A plugin can cancel that form in 2.6.7 (`ctx.session.form`), not in 2.4.4, and can't see whether one was chosen. The
  agents of #111 have the same form.
- The office's server is `mcp.servers.cubefarm`, so its tools are `cubefarm_<tool>`: a manager may well have a server
  called `office`. They are allowed by name (`OfficeTools.names`), since `cubefarm_*` would let in others.
- The CEO reads with the office's `list_directory` and `read_file`, as on Codex, not with OpenCode's `read`, `glob` and
  `grep`. Those take a git repository around the office's home (a home folder kept in git, say) for the CEO's folder,
  follow a link out of a clone, and touch a network path before they ask: on Windows that signs in there. The cost: no
  search across a clone.
- No `webfetch` either: it asks any address from this computer, the office's own and the local network's included, and
  could carry off what the CEO read. The cost: the CEO can't open a page that a brief links to.
- A CEO whose OpenCode doesn't take the task within a minute (no model, nobody signed in) ends with that reason. Agents
  have the watchdog; the CEO's later work would have waited for ever. A message sent before then goes to their next
  session, and a review that failed is due again though nothing changed (on every coding agent). Each failure in
  a row doubles the interval, counted from the start of the last review, up to 16 times.
- The demo keeps the office tools' `mcp__office__` names, which the signs' icons go by (`shared/activity.ts`).
- A bare name counts as none on OpenCode, for agents too (#111 refused it at the start): every other name left over from
  another coding agent was dropped already. The model field shows what will run, for agents as for the CEO.
- `tool_output` is raised to 100,000 lines or 100 KB for the CEO: OpenCode cuts an answer at 2,000 lines or 50 KB unless
  told otherwise, and puts the whole in a file that the CEO may not read.
- `read_file` and `list_directory` see a link to a network share before they follow it (`leadsToShare`), for Codex too.
- Task 91's gate, 2026-12-26, Windows, OpenCode 2.6.7 with Claude Sonnet 5.6 ($0.41): a review with notes and a floor
  profile; no tool for a shell command, a file edit, a web page or a subagent; two files outside the clones refused;
  a message of 10,663 characters read from its task file; a message sent in the middle of a turn; a stop; a job done
  again after the office was killed. 2.4.4 ran with the stand-in model only.
- `CEO_CLIS` is gone, with the picker's `only`: the CEO can run every CLI.
- A manager's own OpenCode with a shared server doesn't pick up the CEO's or an agent's session that is at work or was
  stopped (tried): it doesn't know the agent `cubefarm`, or finds the port taken.

### Phase 18: Office rules on OpenCode 2 agents (M2, PR 18)
PR: `feat(clis): enforce office rules on OpenCode 2 agents`. Closes #22. Branch `feature/visual-opencode-rules`.
Depends on PR 16, 17.
Manager gate: a real OpenCode check on Windows after `npm install -g @opencode/cli` (floor 2.4.4, D14), see Task 95.

- [x] Task 92 (built another way: see "As built" below): OpenCode rules from the shared policy (pure). (depends on PR 16, PR 17) (#22)
  Files: `server/cliRules.ts` (edit), `server/cliRules.test.ts` (edit).
  Reuse PR 11's `staticShellDenials(rules): string[]` (plain globs, e.g. `git push * <default>`). Replace PR 16/17's
  `opencodePermissions(role)` with `opencodeRuleConfig(rules, platform: NodeJS.Platform): OpenCodeRule[]`, ordered for
  last-match-wins: PR 16's `question` deny; builder/tester: the static shell denials and `edit <dir>/**` denies for
  readOnlyDirs; builder, tester and read-only: deny rules (resource '*') on the MCP tool-name patterns of Task 38, as
  `<server>_<tool>` globs (OpenCode's MCP naming, Task 86): `*merge_pull_request*`, `*pull_request_review*`,
  `*_push_files`, `*_create_or_update_file`, `*_delete_file`; tester and read-only also `*_create_*`, `*_update_*`,
  `*_delete_*`, `*_merge_*`, `*_push_*`, `*_add_*`, `*_submit_*`, `*_request_*`, `*_fork_*`; read-only: `shell *` deny,
  an allow per `READ_ONLY_COMMANDS` entry (officeRules.ts, Task 38) (`<cmd>`, `<cmd> *`, D3), the
  static denials, `edit *` deny (read-only never writes, not even inside rules.writable, as in PR 10) and PR 17's
  subagent deny; ceo: PR 17's list exactly. Paths get native and forward-slash forms on win32. No catch-all allow (agent
  rules rank last, so it would cancel the manager's and the repository's own denies; --auto already approves the rest);
  never `policies` (D21).
  `opencodeToolCalls(action, resources, cwd, platform)`: 'shell' gives a shell call per resource (OpenCode's parsed
  subcommands; powershell on win32, else bash; none: `metadata.command ?? ''`), 'edit' a write per resource
  (`path.win32|posix.resolve`), anything else other. `opencodePreToolUseAnswer(rules, body, sessionCwd, platform)`
  (tool_name `opencode:<action>`, tool_input `{ resources, metadata }`) checks shell and edit and allows every other
  action (external_directory also fires for reads of linked repos); answers as in Task 74, every deny reason starting
  "Office rule:" (D39). enforcementLine gains OpenCode (permission rules for the session and its subagents, office checks
  on shell and edits; the CEO: no shell, no edits).
  Tests: order per kind; ceo equals PR 17's literal list; no `*`/`*`/allow rule; no `policies`; claudeDenyRules
  unchanged; opencodeToolCalls for `['git push origin main', 'npm test']`, `C:\w\a.ts` (win32) and `/w/a.ts`; builder
  push to main denied, `npm test` allowed, read-only edits denied everywhere including inside rules.writable
  (checkToolCalls, Task 37), `opencode:external_directory` allowed; a `github_merge_pull_request` action is denied for
  builder, tester and read-only; replay OFFICE_RULE_SAMPLES through opencodePreToolUseAnswer (tool_name
  'opencode:shell', resources [command], platform 'win32' for powershell and cmd rows, else 'linux') and expect each
  row's allow and rule.
  Logging: none (pure).

- [x] Task 93 (built another way: see "As built" below): Rules in OpenCode's launch config and plugin. (depends on 92) (#22)
  Files: `server/clis.ts` (edit), `server/clis.test.ts` (edit), `server/opencodePlugin.test.ts` (edit).
  launchArgs 'opencode': `opencodeRuleConfig(ctx.rules, process.platform)` (OpenCode never runs in a Box, cliRunner.ts:808-811)
  goes into top-level `permissions` (pushed to every agent, subagents too) and `agents.cubefarm.permissions` (appended
  last: a repository's config can't re-allow); plugin options gain `rules: ctx.rules.kind` and `permissions`. PR 16's
  OPENCODE_PLUGIN_SOURCE embeds `GUARDED_COMMAND_SOURCE` (officeRules.ts, Task 37) as in Task 75 and calls `ctx.session.update({ sessionID, permissions })`
  at setup (a resumed session) and on the root's `session.created`, each in try/catch; it records children
  (session.created with a recorded parentID) before PR 16's own-session filter. `ctx.permission.hook('evaluate', …)` for
  recorded sessions and actions shell or edit: POST `{ hook_event_name: 'PreToolUse', session_id, tool_name: 'opencode:'
  + action, tool_input: { resources, metadata }, cwd: ctx.location?.directory }` to options.notifyUrl with
  `AbortSignal.timeout(115000)`; a deny with a reason sets `event.effect = 'deny'` and `event.message`; allow leaves it;
  no decision denies with Task 75's local reason ("Office rule:" first, D39) when options.rules is read-only or ceo or the
  regex matches the resources. It never throws (no failure channel).
  Tests: clis.test.ts: both lists equal opencodeRuleConfig per kind, plugin options, no `policies`.
  opencodePlugin.test.ts (PR 16's stub ctx plus permission.hook, session.update, location; `vi.stubGlobal('fetch')`):
  deny sets effect and message, allow leaves it; rejecting fetch: builder push denied, `npm test` left, read-only edit
  and ceo shell denied; a throwing fetch or malformed event never throws; a foreign sessionID makes no fetch; a
  child's call is checked; session.update gets `{ sessionID, permissions }` and its rejection is swallowed.
  Logging: none (the plugin runs inside OpenCode).

- [x] Task 94: OpenCode decisions in cliRunner, demo parity and the probe. (depends on 93) (#22)
  Files: `server/cliRunner.ts`, `server/cliRunner.test.ts`, `server/demo.ts`, `server/demo.test.ts`,
  `scripts/rules-probe.ts`, `README.md`, `docs/how-it-works.md`, `CLAUDE.md`, `docs/agents.md` (edit).
  PreToolUse (:655-667) and idleHook (:444-447, live.rules): `cli === 'opencode'` goes through
  opencodePreToolUseAnswer (a third idleGuard branch). OpenCode's steps aren't reported (D16), so only a deny logs (`⏺ $ <resources>` or
  `⏺ Edit <path>`, then PR 11's ⛔ line) and an allow skips busy, turns and cb.tool. Log enforcementLine for a new
  OpenCode CLI after `term.note`. A new OpenCode CLI records `rulesAdapter: 1` in LiveCli and CliMeta (D38; the field and
  the Codex check come from PR 15), and `canAdopt` also refuses an OpenCode CLI without it (launched by PR 16's
  flags, so unenforced): the task starts fresh with a terminal line saying why; a kept CLI started without the rules is closed (reconnectClis) as in
  PR 11, never treated as a builder.
  Demo: demoRulesLine (Task 78) covers OpenCode. `demoDeniedPush(rules, issueNumber, cli)` (D33) now gives every CLI the ⛔
  branch: delete PR 12's git-guard-text branch and its demo.test.ts rows (gitGuard.test.ts still covers the guard text),
  and add an opencode row expecting the ⛔ reason. Probe `--cli opencode` writes PR 16's plugin folder to its temp dir,
  passes `pathToFileURL(dir).href` and answers `opencode:*` hooks with opencodePreToolUseAnswer.
  Tests: demoRulesLine for an OpenCode builder and ceo; the demo's denied push for `cli: 'opencode'` is the ⛔ line and no
  cli shows the guard text any more; canAdopt refuses an OpenCode CLI kept for another kind and one without `rulesAdapter`,
  and accepts the same kind with it.
  Logging: `debugLog('rules', 'denied', { agentId, cli, kind, tool, rule, subagent })` (D39), `debugLog('opencode',
  'launch', { agentId, kind, version })`.
  Docs (D29: update the coverage clauses PR 11 wrote, add no contradicting sentence): README.md:53 bullet (PR 15) and
  :153 (PR 11's coverage clause) gain OpenCode 2; CLAUDE.md SAFETY: in PR 11's sentence change the prompt-only list to
  "Box agents still rely on prompts (Box follow-up)"; how-it-works Safety model: drop OpenCode from PR 11's "not covered
  yet" list and replace PR 16's OpenCode clause (--auto, question deny, rules on prompts) with the OpenCode rules sentence,
  and in the OpenCode paragraph describe global, agent and session permissions, the evaluate round trip, that the model
  sees the reason and carries on, never `policies`, and that scanner-opaque commands now fail; CLAUDE.md cliRunner and
  cliRules.ts entries; docs/agents.md one OpenCode line.

- [x] Task 95: Verify and open the PR. (depends on 92-94)
  Gates: `npm run typecheck`; `npx vitest run server/cliRules.test.ts server/clis.test.ts
  server/opencodePlugin.test.ts server/cliRunner.test.ts server/demo.test.ts`; full `npm test`; `npm run build` (no
  package change).
  Demo (after the build, `SWARM_HOME="$PWD/.swarm-home" SWARM_PORT=4391 node --import tsx server/index.ts --demo`,
  banner DEMO MODE): Team: set an agent's coding agent to OpenCode; its build terminal shows the 🛡 OpenCode line, the
  ⛔ refused push and the branch push; a Codex agent still shows its own line; Playwright screenshots; stop the office.
  Manager gate (D15, throwaway clone, own SWARM_HOME and port, scratch repo): builder `git push origin main` refused
  (a failed tool with the reason in OpenCode's TUI, the model carries on, the office's ⛔ line), own branch push works;
  QA's `git commit` refused; a scratch-repo `.opencode` config allowing `git push*` doesn't re-allow it; a subagent's
  push refused; office stopped mid-task: a guarded command refused after about 110 s while `ls` runs; probe `--cli
  opencode --kind read-only`: an edit anywhere and `echo x > f` refused. Record the version, the shell OpenCode picked,
  the plugin folder URL loading from a drive letter, which edit path form matched, and whether session.update held on a
  resumed session.
  PR body: Closes #22 (read-only can't write on either CLI: unit tests and both probes; demo fakes); behaviour changes
  (OpenCode agents get office deny rules; GitHub MCP writes are denied by name for OpenCode agents; the CEO keeps PR
  17's residual; an OpenCode CLI kept from before this PR is not adopted, its task starts
  fresh; with a shell deny present OpenCode 2.4+ refuses commands its scanner can't read, so builders may hit false
  denials; a repository's config can't re-allow); D32; unverified facts (evaluate hook mutation and throw behaviour,
  Windows edit resource form, external_directory on reads); manager results; no new issue (D31): comment on PR 16's
  "OpenCode: forward steps and cost, switch the model on resume" issue that OpenCode permission denials belong there too
  (any other follow-up uses `gh issue create -R kingpeti/VisualFactory --label swarm:skip`). No AI attribution (D37).
  Tick this phase's boxes.

As built (2026-12-26), where it differs from the tasks above (measured on OpenCode 2.4.4 and 2.6.7, on Windows):
- The check is the plugin's `ctx.tool.hook('execute.before')`, not `permission.hook('evaluate')`: it sees every tool call
  with its whole input, by name, by a script (Code Mode) and by a subagent alike, and an error thrown there refuses just
  that call with the office's words. A permission request carries only what OpenCode made of the call, and some tools ask
  for none. So the office judges the same `ToolCall`s as for the other two CLIs (`openCodeToolCalls`, `toolGuard`).
- No static shell denials: with any `shell` deny rule OpenCode refuses each line its scanner can't read, in PowerShell
  every one with an em dash in it. No `edit` or MCP patterns either: the office's answer covers them. The rules left
  (`opencodePermissions`) take away tools: questions, other sessions and worktrees, every subagent but the office's, and
  for a read-only session edits, scripts, images and videos. They are the session's own (`session.update`), which come after everybody's,
  and its subagents inherit them.
- A repository's own OpenCode setup is off (`OPENCODE_CONFIG_PROJECT_DISABLE`). A `plugin.use` policy or a plugin with the
  office's id in it drops the office's plugin without a word, in the middle of a turn too, and nothing the office sets
  outranks that. The cost: a repository's plugins, agents, commands, MCP servers, permission rules and `instructions`
  files don't count for OpenCode agents. Its
  AGENTS.md (or CLAUDE.md) and its skills are passed on by the office. The switch also takes an `opencode.json` or
  `.opencode` in a folder above the checkout, the home folder's included; `~/.config/opencode` still loads.
- Fail closed: the plugin brings the agent the sessions run as and the one kind of subagent they may start
  (`cubefarm-helper`), and OpenCode's `build` may do nothing. Without the plugin nothing runs, the office stops the
  session and says why, also when the plugin goes in the middle of a turn (`Gone`). Subagents that others have too
  (`general`, the manager's own) would go on without it: when the manager's OpenCode service starts, it takes over the
  work of every agent it knows, in the same database, with none of the rules. When the office doesn't answer, reading and commands the rules
  have nothing to say about go on for agents (as Codex's hook does), and nothing for a read-only session or the CEO.
- A new rule, `away`, for OpenCode's tools that read or act on other sessions or take one out of its folder: refused for
  every kind of session. On Claude Code and Codex, flags switch such tools off.
- A kept OpenCode is recognised by the mark that Codex has (`CHECKED` in `launchMark`), not by `rulesAdapter`: one from
  before this finishes its turn, takes no new message, and is closed.
- The probe is `scripts/opencode-rules.ts`, next to `scripts/codex-rules.ts`, against a stand-in model: no login needed.
- Open: a command that runs `opencode` itself reaches the manager's shared server; `!` lines and slash commands' own shell
  lines aren't tool calls; OpenCode's screen loads a repository's plugin that has a `tui` entry. Steps are #112's.
