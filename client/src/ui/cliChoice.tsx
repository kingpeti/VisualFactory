import type { AgentCli, CliView } from '../../../shared/types';

// The coding agents to pick from, wherever one is picked: an agent's setup, a new agent, the office's default.

interface CliChoice {
  id: AgentCli;
  label: string;
  disabled: boolean;
  /** What to do about an installed one that can't run. */
  title?: string;
}

/** Those that can run first; the others say why not. */
export function cliChoices(clis: CliView[]): CliChoice[] {
  return clis
    .map(({ id, label, installed, problem }) => {
      const missing = installed ? problem && 'needs an update' : 'not installed';
      return { id, label: missing ? `${label} (${missing})` : label, disabled: !!missing, title: installed ? problem : undefined };
    })
    .sort((one, other) => Number(one.disabled) - Number(other.disabled));
}

/** The label of the choice that follows the office's default, which may be one that can't run either. */
export const defaultChoice = (clis: CliView[], defaultCli: AgentCli) => `${cliChoices(clis).find(({ id }) => id === defaultCli)?.label ?? defaultCli} (default)`;

/** `only`: the ones that can be picked at all, when that isn't every one of them (the CEO's). */
export function CliOptions({ clis, only }: { clis: CliView[]; only?: readonly AgentCli[] }) {
  return cliChoices(only ? clis.filter(({ id }) => only.includes(id)) : clis).map(({ id, label, disabled, title }) => (
    <option key={id} value={id} disabled={disabled} title={title}>
      {label}
    </option>
  ));
}
