// The line under a live terminal: whether its CLI runs, and where typing goes.

export interface TermState {
  connected: boolean;
  /** False for a tile that only shows the terminal. */
  interactive: boolean;
  /** A CLI runs in it. */
  live: boolean;
  /** That CLI takes what is typed: one from before an office update doesn't (server/agents/cliRunner.ts). */
  keys: boolean;
  focused: boolean;
}

export function termFoot({ connected, interactive, live, keys, focused }: TermState): string {
  if (!connected) return 'Reconnecting…';
  if (!live) return interactive ? 'Not running · a message below picks the session back up' : 'Not running';
  if (!keys) return 'Live · finishing a turn from before the office was updated; takes no typing or messages until it ends';
  if (!interactive) return 'Live · read-only here; open them to type';
  return focused ? 'Typing goes straight to the agent · Esc goes to them too; click outside to use the office keys' : 'Live · click the terminal to type into it';
}
