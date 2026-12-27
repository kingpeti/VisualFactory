// An office as main saves it today (state.json), taken from a real save with ids and times fixed by hand, and GitHub's
// answer about its one open pull request. savedState.test.ts and restartOffice.test.ts start offices on it: a later
// version has to load a file like this one, and to save the same one for an office that turned nothing new on.
import type { PullInfo } from '../shared/types.ts';

export type SavedRow = Record<string, unknown>;

export interface SavedOffice extends Record<string, unknown> {
  settings: SavedRow;
  repos: SavedRow[];
  agents: SavedRow[];
  qa: SavedRow[];
}

export const PIXEL_TODO = 'demo-co/pixel-todo';
export const WEATHER_API = 'demo-co/weather-api';
/** Pixel-todo's only agent: she built and tested pull request #7 for issue #1. */
export const ADA_ID = '0ada0000-1111-4222-8333-444455556666';
export const LINUS_ID = '11005000-1111-4222-8333-444455556666';
/** Ada's latest conversation, which only Claude Code can resume. */
export const ADA_SESSION = '5e550000-1111-4222-8333-444455556666';
const HEAD_SHA = '541edaf6d13e3d5c5f4005962e8c5c5c7cdf6b32';

/**
 * Minutes after the office opened, 9:00 local time on a day without a holiday theme: a theme's greeting, or a merge before
 * 5 am local time (an achievement), would be one more phone message.
 */
const openedPlus = (minutes: number) => new Date(2026, 4, 12, 9, minutes).getTime();
/** Ten minutes after its last save: nothing in the file is old enough to be pruned, and no review is due. */
export const RESTARTED_AT = openedPlus(110);

/**
 * Two floors (the first reads the second), an idle agent each, the CEO, and #7 passed and held. New on every call. The
 * office was restarted before: a start adds boxCli to agents and devSessionCli to QA records that were saved without it.
 */
export function savedOffice(): SavedOffice {
  return {
    settings: {
      sessionLimit: 0, defaultModel: 'claude-opus-5-5', defaultEffort: 'medium', runtime: 'terminal', defaultCli: 'claude',
      scaling: 'approve', maxAgents: 10, ceoHeartbeatMin: 60, managerName: 'Demo Manager', companyName: 'Demo Co.', dogName: 'Biscuit',
      projectsDir: '/demo/projects', setupDone: true, tutorialStep: -1, autoUpdate: true, upstreamCheck: false, pacingSessions: 3,
      trimIdleDesksMin: 120,
      voice: {
        provider: 'off', voiceId: 'OZ0L6eISlOejga3XjDFt', voiceName: 'Talia', model: 'eleven_flash_v2_5', speakOffice: false, keepDays: 7,
      },
      themes: { mode: 'auto', disabled: [], birthday: null },
      weather: { mode: 'cycle', city: '' },
      worldEvents: { frequency: 'normal', calm: false },
      listen: { provider: 'browser', autoSend: false, handsFree: false },
      notify: {
        events: { needsHuman: true, ceoMessage: true, hire: true, agentError: true, usage: true, merge: false },
        channels: { desktop: true, push: true, ntfy: true },
        officeUrl: '',
      },
      cloud: { machineKind: 'local', boxSize: 'small', boxLimit: 10 },
    },
    repos: [
      {
        id: PIXEL_TODO, fullName: PIXEL_TODO, description: 'A cheerful todo app', url: 'https://github.com/demo-co/pixel-todo',
        defaultBranch: 'main', floor: 1, color: '#ff8a5b', autoAssign: true, autoMerge: true, holdPaths: ['db/migrations/**'],
        holdPathsAt: openedPlus(2), browserTesting: true, links: [WEATHER_API], localPath: '/demo/projects/pixel-todo',
        mission: 'Todos people enjoy.', summary: 'Todo web app · React + Vite + TypeScript', qaBrief: '- Todos survive a reload',
        preview: { command: 'npm run dev', env: { VITE_THEME: 'light' } }, addedAt: openedPlus(0),
        connection: 'c0110000-1111-4222-8333-444455556666',
      },
      {
        id: WEATHER_API, fullName: WEATHER_API, description: 'Tiny weather REST API', url: 'https://github.com/demo-co/weather-api',
        defaultBranch: 'main', floor: 2, color: '#4fb3e8', autoAssign: false, autoMerge: true, holdPaths: [],
        holdPathsAt: openedPlus(0), browserTesting: true, links: [], localPath: '/demo/projects/weather-api',
        mission: '', summary: 'REST API · Node + Express', qaBrief: '- Bad input answers 400',
        preview: { command: null, env: {} }, addedAt: openedPlus(0),
        connection: 'c0220000-1111-4222-8333-444455556666',
      },
    ],
    agents: [
      {
        id: ADA_ID, name: 'Ada', repoId: PIXEL_TODO, role: 'agent', look: 'feminine', task: null, desk: 0,
        color: '#06d6a0', hair: '#8e8e8e', skin: '#8d5524', style: null, model: '', effort: '', cli: '', machine: '0ada0000', boxCli: null,
        status: 'idle', issueNumber: null, issueTitle: null, branch: null, prNumber: null, prUrl: null,
        startedAt: openedPlus(40), endedAt: openedPlus(45), costUsd: 2.7, turns: 81, sessionId: ADA_SESSION, sessionCli: 'claude',
        lastError: null,
        logTail: [
          { id: 1, t: openedPlus(0), kind: 'system', text: '👋 Ada joined floor 1 (demo-co/pixel-todo).' },
          { id: 5, t: openedPlus(41), kind: 'tool', text: '⏺ Bash(npm test)', tool: 'Bash' },
        ],
        unsaved: null, // saved from an agent's first task on
      },
      {
        id: LINUS_ID, name: 'Linus', repoId: WEATHER_API, role: 'agent', look: 'masculine', task: null, desk: 0,
        color: '#457b9d', hair: '#2b2118', skin: '#f1c27d', style: null, model: '', effort: '', cli: '', machine: '11005000', boxCli: null,
        status: 'idle', issueNumber: null, issueTitle: null, branch: null, prNumber: null, prUrl: null,
        startedAt: null, endedAt: null, costUsd: 0, turns: 0, sessionId: null, sessionCli: null,
        lastError: null,
        logTail: [{ id: 2, t: openedPlus(0), kind: 'system', text: '👋 Linus joined floor 2 (demo-co/weather-api).' }],
      },
      {
        id: 'ceo', name: 'Morgan', repoId: '', role: 'ceo', look: 'masculine', task: null, desk: 0,
        color: '#e63946', hair: '#2b2118', skin: '#8d5524', style: null, model: 'claude-opus-5-5', effort: 'xhigh', cli: 'claude',
        machine: null, boxCli: null,
        status: 'done', issueNumber: null, issueTitle: 'Onboarding floor 2 · weather-api', branch: null, prNumber: null, prUrl: null,
        startedAt: openedPlus(3), endedAt: openedPlus(5), costUsd: 1, turns: 12, sessionId: null, sessionCli: null,
        lastError: null,
        logTail: [{ id: 3, t: openedPlus(5), kind: 'done', text: '✔ Done in 2m.' }],
      },
    ],
    qa: [
      {
        // QA passed it, its check went red, the fix passed QA again, and the check is red once more: re-run at minute 48.
        repoId: PIXEL_TODO, prNumber: 7, status: 'passed', round: 2, devAgentId: ADA_ID, qaAgentId: ADA_ID,
        summary: 'The dark theme works and survives a reload.', checks: [{ name: 'Unit tests', result: 'pass', details: '41 passed, 0 failed' }],
        commentUrl: 'https://github.com/demo-co/pixel-todo/pull/7#issuecomment-1', updatedAt: openedPlus(48), issueNumber: 1,
        devSessionId: ADA_SESSION, devSessionCli: 'claude', fixInstructions: '', sessionFailures: 0, mergeNote: 're-running a failed check',
        testedSha: HEAD_SHA, passedSha: HEAD_SHA, fixReason: null, mergeFixes: 1, retests: 1, pendingSince: null, mergeRetryAt: null,
        alerted: false, preQa: null, noChangeSha: null, rerunSha: HEAD_SHA, rerunAt: openedPlus(48), qaChecks: null, stuckWhy: null,
        triages: 0, escalated: false, heldFor: 'label swarm:hold',
        shots: [{ caption: 'The dark theme', page: 'http://localhost:5607/', mime: 'image/png' }],
      },
    ],
    requests: [
      {
        id: 'ae900000-1111-4222-8333-444455556666', kind: 'hire', repoId: PIXEL_TODO, agentId: null, name: 'Grace',
        reason: '6 issues are ready to start on floor 1.', cli: '', model: '', effort: '', look: 'feminine',
        color: '#9b5de5', hair: '#8e8e8e', skin: '#8d5524', status: 'rejected', note: 'Not yet.',
        createdAt: openedPlus(4), decidedAt: openedPlus(6), decidedBy: 'manager',
      },
    ],
    ceo: { queue: [], job: null, lastReviewAt: openedPlus(100), lastFingerprint: null, failedReviews: 0 },
    messages: [
      {
        id: 9, from: 'office', at: openedPlus(46),
        text: '✋ PR #7 on demo-co/pixel-todo passed QA and is held for you: Add dark mode toggle (label swarm:hold).',
      },
    ],
    phoneReadAt: openedPlus(47),
    prLimits: 2,
    ops: {
      merges: [[openedPlus(-1200), WEATHER_API, 5, 3_600_000]],
      qa: [[openedPlus(25), PIXEL_TODO, true, 200], [openedPlus(45), PIXEL_TODO, true, null]],
      checks: [[openedPlus(30), PIXEL_TODO, '0ld5ha00', false, 330_000]],
      cost: [[openedPlus(5), '', 1], [openedPlus(20), PIXEL_TODO, 0.9]],
    },
    held: [{ repoId: PIXEL_TODO, issue: 3, pr: 8 }],
    progress: {
      seen: ['open:demo-co/weather-api#5', 'merge:demo-co/weather-api#5', 'open:demo-co/pixel-todo#7', 'qa:demo-co/pixel-todo#7:1'],
      prs: {
        'demo-co/pixel-todo#7': {
          author: ADA_ID, title: 'Add dark mode toggle', qaPass: 2, qaFail: 0, first: 'pass', ci: 'failed', fixRounds: 1, needsHuman: false,
          since: openedPlus(20),
        },
      },
      floors: {
        [WEATHER_API]: {
          coins: 0, earned: 20, merges: 1, owned: { plant: 1 }, placed: {}, firstPr: { n: 5, title: 'Health check' }, streak: [openedPlus(-1200)],
        },
      },
      careers: {
        [ADA_ID]: {
          since: openedPlus(0), opened: 1, merged: 0, firstPass: 1, qaPass: 2, qaFail: 0, fixRounds: 1, run: 1, best: 1, reviews: 2,
          costUsd: 2.7, turns: 81, recent: [], week: [],
        },
        [LINUS_ID]: {
          since: openedPlus(-2000), opened: 1, merged: 1, firstPass: 1, qaPass: 1, qaFail: 0, fixRounds: 0, run: 1, best: 1, reviews: 0,
          costUsd: 0, turns: 0, recent: [{ n: 5, title: 'Health check', at: openedPlus(-1200) }], week: [openedPlus(-1200)],
        },
      },
      achievements: [{ id: 'first-merge', at: openedPlus(-1200), detail: 'PR #5 on demo-co/weather-api' }],
      coffees: 1,
      merges: 1,
      clean: 1,
      day: { date: '2026-05-12', merges: 0, qaFails: 0 },
    },
    pong: {
      [PIXEL_TODO]: [
        { id: 'player', name: 'Demo Manager', wins: 1, losses: 0, pointsFor: 11, pointsAgainst: 7, lastAt: openedPlus(50) },
        { id: ADA_ID, name: 'Ada', wins: 0, losses: 1, pointsFor: 7, pointsAgainst: 11, lastAt: openedPlus(50) },
      ],
    },
    officeId: 'a1b2c3',
  };
}

/** Pull request #7 as GitHub lists it after the restart: still open and labelled, its re-run check green by now. */
export function heldPull(patch: Partial<PullInfo> = {}): PullInfo {
  return {
    number: 7,
    title: 'Add dark mode toggle',
    url: 'https://github.com/demo-co/pixel-todo/pull/7',
    headRefName: 'swarm/issue-1-ada',
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    closesIssues: [1],
    createdAt: new Date(openedPlus(20)).toISOString(),
    mergedAt: null,
    additions: 40,
    deletions: 2,
    checks: 'passing',
    headSha: HEAD_SHA,
    mergeState: 'CLEAN',
    failedChecks: [],
    pendingChecks: [],
    labels: ['swarm:hold'],
    ...patch,
  };
}
