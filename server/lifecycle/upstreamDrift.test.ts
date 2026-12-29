import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { createDemoBackend } from '#backend/demo.ts';
import { HttpError } from '#core/httpError.ts';
import { Swarm } from '#office/swarm.ts';
import { compareArgs, driftText, upstreamDrift } from './upstreamDrift.ts';
import type { UpstreamDrift } from '#shared/types.ts';

// The manager's upstream drift check (#2): off unless turned on, GitHub asked only on Check now, nothing fetched.

afterEach(() => vi.restoreAllMocks());

describe('compareArgs', () => {
  it('compares the fork as the base with upstream as the head, so ahead_by is how far the fork is behind', () => {
    expect(compareArgs('kingpeti/VisualFactory', 'main', 'leonvanzyl/cubefarm', 'main')).toEqual([
      'api',
      'repos/leonvanzyl/cubefarm/compare/kingpeti:VisualFactory:main...main',
      '--jq',
      '{behind: .ahead_by, url: .html_url}',
    ]);
  });

  it('encodes branch names, so a # or ? in one cannot cut the compare short', () => {
    expect(compareArgs('kingpeti/VisualFactory', 'release#1', 'leonvanzyl/cubefarm', 'dev/next?')[1]).toBe(
      'repos/leonvanzyl/cubefarm/compare/kingpeti:VisualFactory:release%231...dev%2Fnext%3F',
    );
  });
});

describe('driftText', () => {
  it('counts the commits the fork lacks', () => {
    expect(driftText('kingpeti/VisualFactory', 'main', 'leonvanzyl/cubefarm', 'main', 3)).toBe('kingpeti/VisualFactory main is 3 commits behind leonvanzyl/cubefarm main');
    expect(driftText('kingpeti/VisualFactory', 'main', 'leonvanzyl/cubefarm', 'master', 1)).toBe('kingpeti/VisualFactory main is 1 commit behind leonvanzyl/cubefarm master');
  });

  it('says when the fork has everything upstream has', () => {
    expect(driftText('kingpeti/VisualFactory', 'main', 'leonvanzyl/cubefarm', 'main', 0)).toBe('kingpeti/VisualFactory main has everything in leonvanzyl/cubefarm main');
  });
});

describe('upstreamDrift', () => {
  it('refuses a folder with no GitHub origin before asking GitHub anything', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubefarm-drift-'));
    try {
      await expect(upstreamDrift(dir)).rejects.toThrow("the office's folder has no GitHub origin");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe("the manager's Check now", () => {
  const DRIFT: UpstreamDrift = { checkedAt: 1, ok: true, behind: 3, text: 'demo-co/office main is 3 commits behind upstream-co/office main', url: 'https://github.com/upstream-co/office/compare/demo-co:office:main...main' };

  /** A demo office running from a git checkout, with a tab listening to its broadcasts. */
  function office() {
    const backend = createDemoBackend();
    const swarm = new Swarm(backend);
    (swarm as unknown as { officeHead: string | null }).officeHead = `0ff1ce5${'0'.repeat(33)}`;
    const sent: { type: string; officeUpdate?: { upstream?: UpstreamDrift } }[] = [];
    const ws = { OPEN: 1, readyState: 1, send: (message: string) => sent.push(JSON.parse(message)), on: () => undefined } as unknown as WebSocket;
    swarm.addClient(ws);
    const ask = vi.spyOn(backend.office, 'upstreamDrift').mockResolvedValue(DRIFT);
    return { swarm, sent, ask };
  }

  async function refusal(call: Promise<unknown>): Promise<HttpError> {
    const error = await call.then(
      () => null,
      (reason: unknown) => reason,
    );
    if (!(error instanceof HttpError)) throw new Error(`expected an HttpError, got ${String(error)}`);
    return error;
  }

  it('is off by default, and refused without asking GitHub', async () => {
    const { swarm, ask } = office();
    expect(swarm.snapshot().settings.upstreamCheck).toBe(false);
    const error = await refusal(swarm.checkUpstream());
    expect(error.status).toBe(409);
    expect(error.message).toBe('Turn on the upstream check first.');
    expect(ask).not.toHaveBeenCalled();
    expect(swarm.snapshot().officeUpdate?.upstream).toBeUndefined();
  });

  it('asks once per Check now when turned on, and tells every tab', async () => {
    const { swarm, sent, ask } = office();
    swarm.updateSettings({ upstreamCheck: true });
    expect(ask).not.toHaveBeenCalled(); // turning it on asks nothing by itself

    const view = await swarm.checkUpstream();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(view.upstream).toEqual(DRIFT);
    expect(swarm.snapshot().officeUpdate?.upstream).toEqual(DRIFT);
    expect(sent.some((event) => event.type === 'officeUpdate' && event.officeUpdate?.upstream?.behind === 3)).toBe(true);
  });

  it('shows why a check failed, in one line, instead of throwing', async () => {
    const { swarm, ask } = office();
    swarm.updateSettings({ upstreamCheck: true });
    ask.mockRejectedValue(new Error('gh: Not Found (HTTP 404)\nsee https://docs.github.com'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const view = await swarm.checkUpstream();
    expect(view.upstream).toMatchObject({ ok: false, behind: 0, url: null, text: "Couldn't check upstream: gh: Not Found (HTTP 404)" });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('is refused for an office that runs from no git checkout', async () => {
    const { swarm, ask } = office();
    (swarm as unknown as { officeHead: string | null }).officeHead = null;
    swarm.updateSettings({ upstreamCheck: true });
    expect((await refusal(swarm.checkUpstream())).status).toBe(409);
    expect(ask).not.toHaveBeenCalled();
  });
});
