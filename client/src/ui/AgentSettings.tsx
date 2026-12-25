import { Fragment, useEffect, useId, useState, type CSSProperties, type ReactNode } from 'react';
import { api } from '../api';
import { isBusy, useStore, type Agent } from '../store';
import { CEO_CLIS, type AgentCli, type AgentPromptView, type CliView, type CloudMachineState, type EffortLevel, type MachineHost } from '../../../shared/types';
import { ceoCliOf, ceoModel, CLAUDE_MODELS, effectiveModel, modelSuggestions } from '../../../shared/models';
import { CliOptions, defaultChoice } from './cliChoice';
import { workerCli } from './floorRows';
import { confirmDialog } from './Confirm';

// One agent's setup (name, look, coding agent, model, effort), edited in place: the Team tab's row cells and the
// ⚙️ Setup section of their panel share these. Every change is a PATCH; the `agent` event updates all views.

export const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export const cliName = (clis: CliView[], id: AgentCli) => clis.find((c) => c.id === id)?.label ?? id;

type Patch = Parameters<typeof api.updateAgent>[1];

export async function save(id: string, patch: Patch) {
  try {
    await api.updateAgent(id, patch);
  } catch {
    // api() already toasted the error
  }
}

interface FieldProps {
  agent: Agent;
  id?: string;
  className?: string;
  style?: CSSProperties;
}

export function NameInput({ agent, id, className = 'inline', style }: FieldProps) {
  return (
    <input
      id={id}
      key={`n-${agent.name}`}
      className={className}
      style={style}
      defaultValue={agent.name}
      maxLength={24}
      aria-label={id ? undefined : 'Name'}
      onBlur={(e) => e.target.value.trim() && e.target.value !== agent.name && void save(agent.id, { name: e.target.value })}
    />
  );
}

export function CliSelect({ agent, id, style }: FieldProps) {
  const settings = useStore((state) => state.settings);
  const clis = useStore((state) => state.clis);
  const ceo = agent.role === 'ceo';
  return (
    <select id={id} value={ceo ? ceoCliOf(agent.cli) : agent.cli} title={ceo ? "The CEO's coding agent" : 'Their coding agent'} aria-label={id ? undefined : 'Coding agent'} style={style} onChange={(event) => void save(agent.id, { cli: event.target.value as AgentCli | '' })}>
      {!ceo && <option value="">{defaultChoice(clis, settings.defaultCli)}</option>}
      <CliOptions clis={clis} only={ceo ? CEO_CLIS : undefined} />
    </select>
  );
}

/** A cloud agent's Box, in words. */
export const CLOUD_STATE: Record<CloudMachineState, string> = {
  none: 'no Box yet',
  creating: 'creating their Box…',
  'setting-up': 'setting up their Box…',
  ready: 'Box ready',
  paused: 'Box paused (wakes for their next task)',
  disconnected: 'reconnecting to their Box…',
  error: "their Box couldn't be set up",
};

/** Where they work: this computer or an Upstash Box of their own (docs/cloud.md). A move waits until they have no task. */
export function HostSelect({ agent, id, style }: FieldProps) {
  const settings = useStore((s) => s.settings);
  const keySet = useStore((s) => s.cloud.keySet);
  const box = agent.host === 'box';
  const opencode = workerCli(agent, settings) === 'opencode';
  const busy = !!agent.task || isBusy(agent);
  const move = async (to: MachineHost) => {
    const ok = await confirmDialog({
      title: to === 'box' ? `Move ${agent.name} to the cloud?` : `Move ${agent.name} back to this computer?`,
      body: `Their machine ${to === 'box' ? 'here' : 'in the cloud'} is removed (work that isn't on GitHub is saved to leftovers first), and their next session starts fresh${to === 'box' ? ' in an Upstash Box of their own' : ''}.`,
      confirm: 'Move',
    });
    if (ok) await save(agent.id, { host: to });
  };
  return (
    <select id={id} value={box ? 'box' : 'local'} disabled={busy} style={style} title={busy ? 'Move them once their task is done' : 'Where they work'} aria-label={id ? undefined : 'Works on'} onChange={(e) => void move(e.target.value as MachineHost)}>
      <option value="local">🖥️ This computer</option>
      <option value="box" disabled={!box && (!keySet || opencode)}>
        ☁️ Upstash Box{!box && !keySet ? ' (connect Upstash in Settings first)' : !box && opencode ? " (OpenCode can't run there)" : ''}
      </option>
    </select>
  );
}

export function ModelInput({ agent, id, className = 'inline', style }: FieldProps) {
  const settings = useStore((s) => s.settings);
  const listId = useId();
  const cli = workerCli(agent, settings);
  // The CEO starts with a Claude model of their own, which Codex never gets: the field shows what will run.
  const shown = agent.role === 'ceo' && ceoModel(agent.model, cli, settings, CLAUDE_MODELS[0]) !== agent.model ? '' : agent.model;
  return (
    <>
      <input
        id={id}
        key={`m-${agent.model}-${cli}`}
        className={className}
        style={style}
        list={listId}
        defaultValue={shown}
        placeholder={(agent.role === 'ceo' ? ceoModel : effectiveModel)('', cli, settings, CLAUDE_MODELS[0]) || 'agent default'}
        title={agent.role === 'ceo' ? "The CEO's model" : "Their model ('' = the default for their coding agent)"}
        aria-label={id ? undefined : 'Model'}
        onBlur={(event) => {
          if (event.target.value === agent.model) event.target.value = shown; // saved already, so nothing would redraw it
          else if (event.target.value !== shown) void save(agent.id, { model: event.target.value });
        }}
      />
      <datalist id={listId}>
        {modelSuggestions(cli).map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
    </>
  );
}

export function EffortSelect({ agent, id, style }: FieldProps) {
  const defaultEffort = useStore((s) => s.settings.defaultEffort);
  return (
    <select id={id} value={agent.effort} title={agent.role === 'ceo' ? "The CEO's effort" : 'Their effort'} aria-label={id ? undefined : 'Effort'} style={style} onChange={(e) => void save(agent.id, { effort: e.target.value as EffortLevel | '' })}>
      {(agent.role !== 'ceo' || !agent.effort) && <option value="">default ({defaultEffort})</option>}
      {EFFORTS.map((x) => (
        <option key={x} value={x}>
          {x}
        </option>
      ))}
    </select>
  );
}

export function LookSelect({ agent, id }: FieldProps) {
  return (
    <select id={id} value={agent.look} title="Character look" aria-label={id ? undefined : 'Drawn as'} style={{ width: 'auto' }} onChange={(e) => void save(agent.id, { look: e.target.value as 'feminine' | 'masculine' })}>
      <option value="feminine">👩 She</option>
      <option value="masculine">👨 He</option>
    </select>
  );
}

/**
 * "What they're told": what the office gives them on each kind of task (the CEO: its one prompt), read-only, with
 * <placeholders> for each task's details. Fetched when opened and again whenever something in it changes.
 */
export function PromptPreview({ agent }: { agent: Agent }) {
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState<AgentPromptView | null>(null);
  const [failed, setFailed] = useState(false);
  // The floor's (or, for the CEO, the office's) settings that appear in the prompt: changing one refreshes it.
  const context = useStore((s) => {
    const r = s.repos.find((x) => x.id === agent.repoId);
    const o = s.settings;
    return JSON.stringify(r ? [r.fullName, r.defaultBranch, r.autoMerge, r.browserTesting, r.links, r.mission, r.summary, r.qaBrief] : [o.companyName, o.managerName, o.sessionLimit, o.maxAgents, o.scaling, workerCli(agent, o)]);
  });
  useEffect(() => {
    if (!open) return;
    let live = true;
    api.agentPrompt(agent.id).then(
      (p) => {
        if (!live) return;
        setPrompt(p);
        setFailed(false);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [open, agent.id, agent.name, context]);
  return (
    <details className="prompt-preview" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>What they're told</summary>
      {failed && !prompt && <p className="muted small">Couldn't load their prompt.</p>}
      {!prompt && !failed && <p className="muted small">Loading…</p>}
      {prompt && (
        <>
          <p className="muted small">
            {prompt.kind === 'ceo'
              ? "The CEO's instructions for every job. They're all the office's own."
              : "The office's workflow and safety rules for each kind of task, the same for every agent and sent with every session; <placeholders> are filled in per task."}
          </p>
          {prompt.parts.map((p) => (
            <Fragment key={p.label}>
              <p className="small">
                <b>{p.label}</b> <span className="muted">· {p.text.length.toLocaleString()} characters</span>
              </p>
              <pre className="prompt-text" tabIndex={0} aria-label={`${agent.name}'s prompt: ${p.label}`}>
                {p.text}
              </pre>
            </Fragment>
          ))}
        </>
      )}
    </details>
  );
}

/**
 * The ⚙️ Setup section of an agent's panel. The CEO's name and look are elsewhere, and they work here: they only get coding agent, model and effort.
 * `lookEditor` is the look editor (ui/LookEditor.tsx, which needs the 3D preview), passed in by whoever has it.
 */
export function AgentSetup({ agent, lookEditor }: { agent: Agent; lookEditor?: ReactNode }) {
  const terminal = useStore((s) => s.settings.runtime === 'terminal');
  const id = useId();
  const ceo = agent.role === 'ceo';
  return (
    <section className="card agent-setup" aria-label={`${agent.name}'s setup`}>
      <div className="row wrap">
        <h3 className="grow">⚙️ Setup</h3>
        {isBusy(agent) && (
          <span className="chip chip-warn" role="status">
            Applies from their next task
          </span>
        )}
      </div>
      <div className="setup-grid">
        {!ceo && (
          <label className="field" htmlFor={`${id}-name`}>
            <span>Name</span>
            <NameInput agent={agent} id={`${id}-name`} className="" />
          </label>
        )}
        {!ceo && (
          <label className="field" htmlFor={`${id}-look`}>
            <span>Drawn as</span>
            <LookSelect agent={agent} id={`${id}-look`} />
          </label>
        )}
        {(terminal || agent.host === 'box') && (
          <label className="field" htmlFor={`${id}-cli`}>
            <span>Coding agent</span>
            <CliSelect agent={agent} id={`${id}-cli`} />
          </label>
        )}
        {!ceo && (
          <label className="field" htmlFor={`${id}-host`}>
            <span>
              Works on{agent.host === 'box' && agent.cloud && <span className="muted"> · {CLOUD_STATE[agent.cloud]}</span>}
            </span>
            <HostSelect agent={agent} id={`${id}-host`} />
          </label>
        )}
        <label className="field" htmlFor={`${id}-model`}>
          <span>Model</span>
          <ModelInput agent={agent} id={`${id}-model`} className="" />
        </label>
        <label className="field" htmlFor={`${id}-effort`}>
          <span>Effort</span>
          <EffortSelect agent={agent} id={`${id}-effort`} />
        </label>
      </div>
      {lookEditor}
      <PromptPreview agent={agent} />
      <p className="muted small">Name and model save when you leave them; the rest, and looks, as you pick them. Running sessions aren't restarted.</p>
    </section>
  );
}
