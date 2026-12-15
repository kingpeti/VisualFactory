import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MESSAGE_MAX } from '../shared/message.ts';
import { HttpError } from './httpError.ts';
import { droppedFields, mergeBody, messageBody, parse } from './restInput.ts';

/** The HttpError `run` throws, or a description of what happened instead. */
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof HttpError ? { status: error.status, message: error.message } : 'not an HttpError';
  }
  return 'no error';
};

describe('parse', () => {
  it('returns what the schema outputs, defaults included', () => {
    expect(parse(z.object({ part: z.number().default(0), name: z.string() }), { name: 'Ada' })).toEqual({ part: 0, name: 'Ada' });
  });

  it('refuses a missing body as the request itself, with a 400 and not a TypeError', () => {
    expect(refusal(() => parse(z.object({ text: z.string() }), undefined))).toEqual({ status: 400, message: 'request: Invalid input: expected object, received undefined' });
  });

  it('refuses an array body', () => {
    expect(refusal(() => parse(z.object({ text: z.string() }), ['text']))).toEqual({ status: 400, message: 'request: Invalid input: expected object, received array' });
  });

  it("joins every field's problem with '; '", () => {
    expect(refusal(() => parse(z.object({ name: z.string(), count: z.number() }), {}))).toEqual({
      status: 400,
      message: 'name: Invalid input: expected string, received undefined; count: Invalid input: expected number, received undefined',
    });
  });

  it('names a nested field by its dotted path', () => {
    expect(refusal(() => parse(z.object({ outer: z.object({ inner: z.string() }) }), { outer: { inner: 1 } }))).toEqual({
      status: 400,
      message: 'outer.inner: Invalid input: expected string, received number',
    });
  });
});

describe('droppedFields', () => {
  it('lists the top-level keys a z.object dropped', () => {
    const input = { text: 'hi', extra: true };
    expect(droppedFields(input, messageBody.parse(input))).toEqual(['extra']);
  });

  it('does not report keys a default added', () => {
    const schema = z.object({ text: z.string(), part: z.number().default(0) });
    const input = { text: 'hi' };
    expect(droppedFields(input, schema.parse(input))).toEqual([]);
  });

  it('gives nothing for arrays, null and primitives', () => {
    expect(droppedFields(['a'], [])).toEqual([]);
    expect(droppedFields(null, {})).toEqual([]);
    expect(droppedFields('text', 'text')).toEqual([]);
    expect(droppedFields({ text: 'hi' }, 'hi')).toEqual([]);
  });
});

describe('messageBody', () => {
  it('lets a message just over MESSAGE_MAX through, for Swarm to refuse in its own words', () => {
    const text = 'x'.repeat(MESSAGE_MAX + 1);
    expect(parse(messageBody, { text })).toEqual({ text });
  });

  it('refuses a message over twice MESSAGE_MAX', () => {
    expect(refusal(() => parse(messageBody, { text: 'x'.repeat(MESSAGE_MAX * 2 + 1) }))).toMatchObject({ status: 400 });
  });

  it('refuses a body without text', () => {
    expect(refusal(() => parse(messageBody, {}))).toEqual({ status: 400, message: 'text: Invalid input: expected string, received undefined' });
  });
});

describe('mergeBody', () => {
  it('squashes by default', () => {
    expect(parse(mergeBody, {})).toEqual({ method: 'squash' });
  });

  it.each(['squash', 'merge', 'rebase'])('passes %s', (method) => {
    expect(parse(mergeBody, { method })).toEqual({ method });
  });

  // Each of these once reached `gh pr merge` as `--<method>`.
  it.each(['admin', 'auto', 'disable-auto', 'body-file=x', 'squash --admin', 5, null])('refuses %j', (method) => {
    expect(refusal(() => parse(mergeBody, { method }))).toEqual({ status: 400, message: 'method: Invalid option: expected one of "squash"|"merge"|"rebase"' });
  });
});
