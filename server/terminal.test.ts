import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { AgentTerminal } from './terminal.ts';

describe('AgentTerminal', () => {
  it('keeps what was printed, so a late viewer sees the same screen', async () => {
    const t = new AgentTerminal();
    t.write('\x1b[32mhello\x1b[0m world\r\n');
    await t.flush();
    expect(t.screen()).toContain('hello world');
    const again = new AgentTerminal();
    again.write(t.snapshot());
    await again.flush();
    expect(again.screen()).toContain('hello world');
    t.dispose();
    again.dispose();
  });

  it('sends keystrokes and sizes to the running CLI, within sane bounds', () => {
    const t = new AgentTerminal();
    const got: string[] = [];
    t.bind({ write: (d) => got.push(d), resize: (c, r) => got.push(`${c}x${r}`) });
    expect(got).toEqual([`${t.cols}x${t.rows}`]);
    t.resize(5000, 1);
    expect([t.cols, t.rows]).toEqual([400, 5]);
    expect(got.at(-1)).toBe('400x5');
    t.bind(null);
    expect(t.live).toBe(false);
    t.dispose();
  });

  it('tells the viewers of a CLI that takes no keys, and drops what they type', async () => {
    const terminal = new AgentTerminal();
    const told: { t: string }[] = [];
    const tab = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send: (json: string) => void told.push(JSON.parse(json)), close: () => undefined });
    terminal.attach(tab as unknown as WebSocket);
    await terminal.flush(); // the snapshot goes first
    const type = (data: string) => tab.emit('message', JSON.stringify({ t: 'input', data }));
    const sizes: string[] = [];
    const heard: string[] = [];
    terminal.onInput = (data) => void heard.push(data);
    terminal.bind({ resize: (cols, rows) => void sizes.push(`${cols}x${rows}`) });
    type('\x1b');
    expect(heard).toEqual([]); // an Esc that reached no CLI interrupts nothing
    terminal.resize(100, 30);
    expect(sizes.at(-1)).toBe('100x30');
    expect(terminal.live).toBe(true);
    terminal.bind({ write: () => undefined, resize: () => undefined });
    type('\x1b');
    expect(heard).toEqual(['\x1b']);
    terminal.bind(null);
    expect(told.filter(({ t }) => t === 'live')).toEqual([
      { t: 'live', live: true, keys: false },
      { t: 'live', live: true, keys: true },
      { t: 'live', live: false, keys: false },
    ]);
    terminal.dispose();
  });
});
