import { describe, expect, it } from 'vitest';
import type { SessionHandle } from '#agents/agentRunner.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { HttpError } from '#core/httpError.ts';
import { Swarm } from './swarm.ts';
import { MESSAGE_MAX } from '#shared/message.ts';
import { CEO_ID } from '#shared/types.ts';

// The manager's messages to the CEO and to agents (shared/message.ts): up to MESSAGE_MAX characters, sent whole; an
// empty or longer one is a 400 in the same words the client shows, never cut short.

type Internals = {
  ensureCeo(interrupted: unknown[]): void;
  state: { messages: { from: string; text: string }[]; ceo: { queue: { kind: string; text?: string }[] } };
  agentRt: Map<string, { session: SessionHandle | null; log: { text: string }[] }>;
};

async function office() {
  const swarm = new Swarm(createDemoBackend());
  const repo = await swarm.connectRepo('demo-co/pixel-todo'); // with its first agent
  const internals = swarm as unknown as Internals;
  internals.ensureCeo([]);
  const agent = swarm.snapshot().agents.find((a) => a.repoId === repo.id);
  if (!agent) throw new Error('the demo floor has no agent');
  return { swarm, internals, agent };
}

/** The HttpError a refused call throws. */
async function refusal(call: Promise<unknown>): Promise<HttpError> {
  const error = await call.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof HttpError)) throw new Error(`expected an HttpError, got ${String(error)}`);
  return error;
}

describe("the manager's messages", () => {
  it('reach the CEO whole at exactly the limit', async () => {
    const { swarm, internals } = await office();
    const text = 'x'.repeat(MESSAGE_MAX);
    await swarm.messageCeo(`  ${text}  `);
    expect(internals.state.messages.filter((m) => m.from === 'manager').at(-1)?.text).toBe(text);
  });

  it('are refused with a 400 one character over the limit, to the CEO or an agent', async () => {
    const { swarm, agent } = await office();
    const long = 'x'.repeat(MESSAGE_MAX + 1);
    for (const error of [await refusal(swarm.messageCeo(long)), await refusal(swarm.message(agent.id, long))]) {
      expect(error.status).toBe(400);
      expect(error.message).toBe('Message too long: 60,001 characters, the limit is 60,000');
    }
  });

  it('are refused with a 400 when empty', async () => {
    const { swarm, agent } = await office();
    expect((await refusal(swarm.messageCeo('   '))).message).toBe('Empty message');
    expect((await refusal(swarm.message(agent.id, ''))).status).toBe(400);
  });

  it("aren't lost on a session that takes no more: an agent's is refused, the CEO's waits for the next session", async () => {
    const { swarm, internals, agent } = await office();
    const send = () => {
      throw new HttpError(409, 'takes no new message');
    };
    for (const id of [agent.id, CEO_ID]) Object.assign(internals.agentRt.get(id) ?? {}, { session: { send, stop: () => undefined } });
    expect((await refusal(swarm.message(agent.id, 'Use three columns'))).status).toBe(409);
    expect(internals.agentRt.get(agent.id)?.log.some(({ text }) => text.includes('Use three columns'))).toBe(false);
    await swarm.messageCeo('How is it going?');
    expect(internals.state.ceo.queue).toContainEqual(expect.objectContaining({ kind: 'chat', text: 'How is it going?' }));
  });
});
