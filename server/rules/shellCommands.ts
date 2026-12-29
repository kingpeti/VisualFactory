// Splits a shell line (bash, PowerShell or cmd) into the commands it runs, for the office rules (officeRules.ts).
// Command substitutions, `bash -c`-style inner lines and wrappers (env, sudo, nohup, ...) are opened, so every command
// the shell would run reaches the policy. A line that can't be read with certainty gives null: the caller decides.
// Pure: no fs, no env, no logging.
import { Buffer } from 'node:buffer';

/**
 * How a computed word may become several when it runs. unquoted: bash splits the value at its blanks. array: PowerShell
 * passes an array's elements as words. Quotes keep both whole, and so does a variable the line sets to one word only
 * (`D=/x; git -C $D status`). several: quotes don't help ("$@", a splat, xargs' input, cmd's %i and !X!, which are
 * pasted into the line). A glob isn't counted: its words are file names. option: it stays one word, but the line sets it
 * to an option in a string (PowerShell's `$o = '--no-verify'; git commit $o`), as good as written out.
 */
export type WordSplit = 'unquoted' | 'array' | 'several' | 'option';

/** One command a shell line runs. */
export interface ShellCommand {
  /** Its words, quotes removed and wrappers stripped; argv[0] normalized (basename, lowercase, no .exe/.cmd/.bat). */
  argv: string[];
  /** dynamic[index]: argv[index] holds a substitution or a variable, so its value is only known when it runs. */
  dynamic: boolean[];
  /**
   * splits[index]: how argv[index] may become several words; null when it stays one. splits[0] is a wrapper's word
   * before the command, which could hold assignments or another command (`env A=$X git commit`, `timeout $T git x`).
   */
  splits: (WordSplit | null)[];
  /** parts[index]: the values in argv[index] that may split and quotes would keep whole, as written. */
  parts: string[][];
  /** What stands in its words for the input that xargs puts there: its replace string, or '' for a word added at the end. */
  inputs: string[];
  /** Names of the environment variables it sets (NAME=value for OFFICE_SETTINGS). */
  assigns: string[];
  /** Names of the environment variables it removes; '*' when it clears the environment or names it by wildcard. */
  unsets: string[];
  /** Files its output is redirected to. */
  redirects: string[];
}

type Dialect = 'bash' | 'powershell' | 'cmd';

/** A word as read: quotes removed, plus its source text. */
interface Word {
  text: string;
  raw: string;
  /** Holds a substitution or a variable. */
  dynamic: boolean;
  splits: WordSplit | null;
  /** The values that make it split and quotes would keep whole, as written. */
  parts: string[];
  /** Some part of it was quoted or escaped (so it is never a keyword). */
  quoted: boolean;
  /** xargs' replace string in it, or '' for a word that is all its input. */
  input?: string;
  /** PowerShell: raw without the insides of its (...), @(...) and $(...) groups. */
  bare?: string;
  /** PowerShell: part of a list with a blank at only some commas (`a,b, c`), which a command gets as separate words. */
  mixed?: boolean;
}

type Token =
  | { kind: 'word'; word: Word }
  | { kind: 'op'; op: string }
  | { kind: 'redirect'; op: string; fd: string }
  | { kind: 'end' };

class Unreadable extends Error {}

function unreadable(): never {
  throw new Unreadable('shell line not readable with certainty');
}

/** The commands a shell line runs, or null when the line can't be read safely. */
export function splitCommands(text: string, shell: 'bash' | 'powershell' | 'cmd'): ShellCommand[] | null {
  try {
    return splitDialect(text, shell, 0);
  } catch (error) {
    if (error instanceof Unreadable) return null;
    throw error;
  }
}

/**
 * depth 1: inside a substitution or a recursed shell line, where neither may open again. bound: variables the outer
 * line set for a recursed bash line, whose values may hold code (see ArithmeticScope).
 */
function splitDialect(text: string, dialect: Dialect, depth: number, bound: string[] = []): ShellCommand[] {
  if (dialect === 'cmd') return new CmdParser(text, depth).parseAll();
  // Whether $NAME stays one word depends on every value the line gives it, later ones too (a loop's body): a line where
  // that matters is read a second time, with the first reading's names.
  const mayMatter = (commands: ShellCommand[]): boolean => commands.some(({ splits }) => splits.some((split) => split === 'unquoted' || split === 'array'));
  if (dialect === 'powershell') {
    const lists = new Map<string, WordSplit>(POWERSHELL_LISTS.map((name) => [name, 'array']));
    const commands = new PowerShellParser(text, depth, lists, null).parseAll();
    return mayMatter(commands) ? new PowerShellParser(text, depth, new Map(), lists).parseAll() : commands;
  }
  const source = bashText(text);
  const outer = [...bound, ...LINE_SET_VARIABLES];
  const read = (settled: ReadonlySet<string> | null): { commands: ShellCommand[]; oneWord: string[] } => {
    const scope: BashScope = { read: new Set(), bound: new Set(outer), references: new Set(), loops: new Set(), oneWord: [], settled };
    return { commands: new BashParser(source, depth, scope, true).parseAll(), oneWord: scope.oneWord };
  };
  const first = read(null);
  return mayMatter(first.commands) ? read(settledNames(first.commands, first.oneWord, outer)).commands : first.commands;
}

/**
 * The names a bash line sets to one word each time (oneWord, a name per such setting) and in no other way: the commands
 * hold every setting and removal. Null, so nothing is sure to stay one word, when the line sets IFS or a computed name;
 * outer names have values from outside.
 */
function settledNames(commands: ShellCommand[], oneWord: string[], outer: string[]): Set<string> | null {
  // In front of read (`while IFS= read -r line`) IFS changes for that command only.
  const own = ({ argv }: ShellCommand): boolean => argv[0] === 'read' && !argv.some((arg) => arg.includes('IFS'));
  const settings = countEach(commands.flatMap((command) => [...command.assigns, ...command.unsets].filter((name) => name !== 'IFS' || !own(command))));
  if (settings.has('*') || settings.has('IFS')) return null;
  const settled = [...countEach(oneWord)].filter(([name, count]) => settings.get(name) === count && !outer.includes(name));
  return new Set(settled.map(([name]) => name));
}

/**
 * A literal bash keeps whole unquoted: no blank, no glob, not empty, no option on its own (`X=--no-verify`), and no ~+,
 * ~- or ~1, which are folders cd and pushd went to.
 */
const ONE_WORD_VALUE = /^(?!-|(?:.*:)?~[-+\d])[^\s*?[\]]+$/;
/** Substitutions that print one branch name, which git lets neither hold a blank nor start with a dash. */
const ONE_WORD_OUTPUT = /^(?:\$\(|`)git (?:branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short HEAD)[)`]$/;

function isOneWord(word: Word, value: string): boolean {
  return (word.dynamic ? ONE_WORD_OUTPUT : ONE_WORD_VALUE).test(value);
}

/**
 * Git for Windows' bash drops every carriage return, even quoted, while Linux bash keeps it as a character. A CR ending a
 * line (CRLF) is dropped here; one anywhere else is read apart by the two shells (`g\rh` runs gh on Windows), so the
 * line isn't read.
 */
function bashText(text: string): string {
  const trimmed = text.replace(/\r+(?=\n|$)/g, '');
  if (trimmed.includes('\r')) unreadable();
  return trimmed;
}

/**
 * Variables bash's arithmetic reads and variables the line binds. Arithmetic evaluates a variable's value as an
 * expression, and an array subscript in it runs substitutions (`X='a[$(id)]'; echo $((X))` runs id), so a line where
 * both meet isn't read.
 */
interface ArithmeticScope {
  /** Names in $((..)), $[..], let, declare -i values and names, [[ X -eq 1 ]], ${a[X]}, ${X:offset} and ${!X}. */
  read: Set<string>;
  /** Names given a value that may hold code: anything but an integer literal or $((..)), and every for, read, mapfile or printf -v target. */
  bound: Set<string>;
  /** Names declared -n, and names for loops set: a for loop over a nameref points it at each word (`for r in GH_TOKEN`). */
  references: Set<string>;
  loops: Set<string>;
}

/** A bash line's bookkeeping: arithmetic's, and which unquoted variables stay one word (settledNames). */
interface BashScope extends ArithmeticScope {
  /** The name of each variable set to one word so far, once per setting. */
  oneWord: string[];
  /** Names the whole line only sets that way (settledNames); null the first time it is read. */
  settled: ReadonlySet<string> | null;
}

/** Variables the shell sets from the line's own text ($_, [[ =~ ]], cd, pushd, getopts, the -c line): always bound. */
const LINE_SET_VARIABLES = ['_', 'BASH_REMATCH', 'PWD', 'OLDPWD', 'DIRSTACK', 'OPTARG', 'BASH_ARGV', 'BASH_ARGV0', 'BASH_COMMAND', 'BASH_EXECUTION_STRING'];

function identifiers(text: string): string[] {
  return text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
}

/**
 * The variables an arithmetic text reads, into scope. Positional and special parameters ($1, $@, $_) hold the line's
 * text, which arithmetic would evaluate; a line continuation (\ newline) bash removes first: neither is read.
 */
function arithmeticReads(expression: string, scope: ArithmeticScope | null): void {
  if (/\\\n|\$\{?(?:[0-9@*-]|_(?![A-Za-z0-9_]))/.test(expression)) unreadable();
  for (const name of identifiers(expression)) scope?.read.add(name);
}

/** An integer literal, empty, or arithmetic: a value arithmetic can read without running anything. */
const INTEGER_VALUE = /^(-?\d+|\$\(\([^`]*\)\))?$/s;

/** `name[subscript]...`: the subscript is arithmetic, and a substitution written in it runs; what it assigns goes to assigns and safe. */
function readSubscript(text: string, scope: ArithmeticScope | null, assigns: string[], safe: string[]): void {
  const match = /^[A-Za-z_][A-Za-z0-9_]*\[([^\]]*)\]/.exec(text);
  if (!match) return;
  if (/\$\(|`/.test(match[1])) unreadable();
  arithmeticReads(match[1], scope);
  const targets = arithmeticAssigns(match[1]);
  assigns.push(...targets);
  safe.push(...targets);
}

/** After a name in arithmetic: an assignment to it (`X=1`, `X+=1`, `X[i]=1`, `X++`). */
const ARITHMETIC_ASSIGNMENT = /\}?(?:\[[^\][]*\])?\s*(?:(?:<<|>>|[-+*/%&^|])?=(?!=)|\+\+|--)/y;

/**
 * The variables an arithmetic expression assigns (`X=1`, `X+=1`, `X++`, `--X`, in a subscript too), which bash exports
 * when they were. `$Y=1` assigns the variable Y names, which could be any: '*'.
 */
function arithmeticAssigns(expression: string): string[] {
  const targets: string[] = [];
  for (const match of expression.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    const start = match.index;
    if (/[0-9]/.test(expression[start - 1] ?? '')) continue; // 0x1f
    const sigil = expression[start - 1] === '$' ? 1 : start >= 2 && expression.startsWith('${', start - 2) ? 2 : 0;
    let before = start - sigil;
    while (before > 0 && /\s/.test(expression[before - 1])) before -= 1;
    const prefix = before >= 2 ? expression.slice(before - 2, before) : '';
    ARITHMETIC_ASSIGNMENT.lastIndex = start + match[0].length;
    if (prefix !== '++' && prefix !== '--' && !ARITHMETIC_ASSIGNMENT.test(expression)) continue;
    targets.push(sigil > 0 ? '*' : match[0]);
  }
  if (targets.some((name) => CODE_VARIABLES.test(name))) unreadable();
  return targets;
}

/** The variable a word names (`NAME`, `NAME[sub]`, `NAME=value`): '*' when the name is computed, null when it names none. */
function variableName(word: Word): string | null {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?(?:\+?=|$)/.exec(word.text);
  if (match) return match[1];
  // export "$X"=1, unset "$X", declare "$F" (which may be -n): a computed name can be any variable.
  return computedName(word.dynamic, word.text.split('=')[0]) ? '*' : null;
}

/** Settings the office itself makes: these alone are reported with their value, so the rules can let them pass. */
const OFFICE_SETTINGS = new Set(['GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE=never', 'GH_PROMPT_DISABLED=1']);

function settingName(setting: string, name: string): string {
  return OFFICE_SETTINGS.has(setting) ? setting : name;
}

function computedName(dynamic: boolean, name: string): boolean {
  return dynamic && /[$`*?[]/.test(name);
}

// ---------- commands ----------

const NAME_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/;
/**
 * Commands that run text the policy can't see (start: cmd's launcher and PowerShell's Start-Process alias; busybox's
 * applets include its shells), or rename commands so a later one isn't what it says (aliases, doskey macros).
 */
const UNREADABLE_COMMANDS = new Set([
  'eval', 'source', '.', 'trap', 'iex', 'invoke-expression', 'start-process', 'saps', 'start', 'busybox',
  'alias', 'set-alias', 'new-alias', 'sal', 'nal', 'import-alias', 'ipal', 'doskey',
]);

function commandName(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? word;
  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

function onlyEnvironment(assigns: string[], unsets: string[], redirects: string[]): ShellCommand[] {
  if (assigns.length === 0 && unsets.length === 0 && redirects.length === 0) return [];
  return [{ argv: [], dynamic: [], splits: [], parts: [], inputs: [], assigns, unsets, redirects }];
}

/**
 * Variables whose values bash runs as code: prompts (PS4 under set -x, ${X@P}), startup files, the command hash
 * (BASH_CMDS[cat]=/usr/bin/gh makes cat run gh, like hash -p) and exported functions.
 */
const CODE_VARIABLES = /^(PS[0-4]|PROMPT_COMMAND|BASH_ENV|ENV|BASH_CMDS|BASH_ALIASES|BASH_FUNC_.*)$/i;
/** CODE_VARIABLES as bash itself names them, case and all. */
const BASH_CODE_VARIABLES = new RegExp(CODE_VARIABLES.source);

function countEach(names: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

/**
 * One simple command's words as the commands it runs: wrappers stripped, inner shell lines opened. scope: bash's
 * bookkeeping (BashScope), null for the other dialects.
 */
function buildCommands(source: Word[], redirects: string[], dialect: Dialect, depth: number, scope: BashScope | null = null): ShellCommand[] {
  const safe: string[] = [];
  const commands = simpleCommands(source, redirects, dialect, depth, scope, safe);
  const safeCounts = countEach(safe);
  for (const command of commands) {
    if (command.assigns.some((name) => CODE_VARIABLES.test(name))) unreadable();
    if (!scope) continue;
    for (const [name, count] of countEach(command.assigns)) {
      if (count > (safeCounts.get(name) ?? 0)) scope.bound.add(name);
    }
    if (command.argv[0] === 'let') {
      for (const expression of command.argv.slice(1)) {
        if (/\$\(|`/.test(expression)) unreadable();
        arithmeticReads(expression, scope);
        command.assigns.push(...arithmeticAssigns(expression));
      }
    }
    // test -v NAME[subscript] evaluates the subscript.
    if (['test', '[', '[['].includes(command.argv[0] ?? '')) {
      command.argv.forEach((arg, index) => {
        if (command.argv[index - 1] === '-v') readSubscript(arg, scope, command.assigns, safe);
      });
    }
  }
  return commands;
}

/** buildCommands' work; safe collects the assigns given an integer value (INTEGER_VALUE). */
function simpleCommands(
  source: Word[],
  redirects: string[],
  dialect: Dialect,
  depth: number,
  scope: BashScope | null,
  safe: string[],
): ShellCommand[] {
  let words = source;
  const oneWord: string[] = [];
  const assigns: string[] = [];
  const unsets: string[] = [];
  if (dialect === 'cmd' && words.length > 0) {
    // cmd skips a leading @ and delimiters (`,git push` runs git), and ends a command name at / , ; = + [ ]
    // (`cmd/c git push` runs cmd), so a name holding one isn't read.
    const prefix = /^[@,;=]+/.exec(words[0].raw)?.[0] ?? '';
    if (/[/,;=+[\]]/.test(words[0].raw.slice(prefix.length).replace(/"[^"]*"/g, ''))) unreadable();
    const text = words[0].text.slice(prefix.length);
    words = text ? [{ ...words[0], text }, ...words.slice(1)] : words.slice(1);
  }
  if (dialect === 'bash') {
    while (words.length > 0) {
      const match = NAME_ASSIGNMENT.exec(words[0].raw);
      if (!match) break;
      assigns.push(settingName(words[0].text, match[1]));
      readSubscript(words[0].text, scope, assigns, safe);
      const value = words[0].text.slice(words[0].text.indexOf('=') + 1);
      if (INTEGER_VALUE.test(value)) safe.push(match[1]);
      if (match[0] === `${match[1]}=` && isOneWord(words[0], value)) oneWord.push(match[1]);
      words = words.slice(1);
    }
  }
  const unwrapped = words;
  words = stripWrappers(words, dialect, assigns, unsets);
  if (words.length === 0) {
    scope?.oneWord.push(...oneWord); // in front of a command, they are only that command's
    return onlyEnvironment(assigns, unsets, redirects);
  }
  const head = words[0];
  if (head.dynamic) unreadable();
  if (dialect === 'powershell' && head.raw.startsWith('[')) unreadable();
  const name = commandName(head.text);
  const args = words.slice(1);
  if (UNREADABLE_COMMANDS.has(name)) unreadable();
  if (name === 'hash' && args.some((arg) => /^-[a-z]*p/.test(arg.text))) unreadable(); // hash -p path ls: ls runs path
  if (name === 'find' && args.some((arg) => /^-(exec|execdir|ok|okdir)$/.test(arg.text))) unreadable(); // runs a command per file
  environmentChanges(name, args, dialect, assigns, unsets, scope, safe);
  // Bash splits a declaration's values like any argument's unless both it and the name are written plain (export X=$E).
  if (dialect === 'bash' && BASH_DECLARATIONS.has(name)) {
    const plain = !head.quoted && words === unwrapped;
    if (args.some((arg) => arg.splits !== null && !(plain && NAME_ASSIGNMENT.test(arg.raw)))) assigns.push('*');
  }
  const invocation = innerLine(name, args);
  if (invocation) {
    if (depth >= 1) unreadable();
    // Counted like buildCommands' bound: `X=1 env X='a[$(cmd)]' bash -c ...` gives X one value that isn't an integer.
    const safeCounts = countEach(safe);
    const bound = [...countEach(assigns)].filter(([variable, count]) => count > (safeCounts.get(variable) ?? 0)).map(([variable]) => variable);
    const inner = splitDialect(invocation.text, invocation.dialect, depth + 1, bound);
    if (inner.length === 0) return onlyEnvironment(assigns, unsets, redirects);
    return inner.map((command) => ({
      ...command,
      splits: command.splits.map((splits, index) => (index === 0 ? splits ?? head.splits : splits)),
      parts: command.parts.map((parts, index) => (index === 0 ? [...head.parts, ...parts] : parts)),
      assigns: [...assigns, ...command.assigns],
      unsets: [...unsets, ...command.unsets],
      redirects: [...command.redirects, ...redirects],
    }));
  }
  return [{
    argv: [name, ...args.map((word) => word.text)],
    dynamic: words.map((word) => word.dynamic),
    splits: words.map((word) => word.splits),
    parts: words.map((word) => word.parts),
    inputs: words.flatMap((word) => word.input ?? []),
    assigns,
    unsets,
    redirects,
  }];
}

const BASH_DECLARATIONS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
/** Remove-Item, Clear-Item and Clear-Content with their aliases: on Env:, unsets. */
const POWERSHELL_ENV_UNSETS = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'clear-item', 'cli', 'clear-content', 'clc']);
/** Set-Item, New-Item, Set-Content, Add-Content and Copy-Item with their aliases: on Env:, assigns. */
const POWERSHELL_ENV_ASSIGNS = new Set(['set-item', 'si', 'new-item', 'ni', 'set-content', 'sc', 'add-content', 'ac', 'copy-item', 'copy', 'cp', 'cpi']);
/** Rename-Item and Move-Item with their aliases: the old name goes, the new one comes. */
const POWERSHELL_ENV_RENAMES = new Set(['rename-item', 'ren', 'rni', 'move-item', 'move', 'mv', 'mi']);
/** Set-Location and Push-Location: on Env:, later relative names are variables. */
const POWERSHELL_LOCATIONS = new Set(['set-location', 'sl', 'cd', 'chdir', 'push-location', 'pushd']);
/** Commands that change items, for a pipeline that started at Env: (`Get-ChildItem Env: | Remove-Item`). */
const POWERSHELL_ITEM_CHANGES = new Set([...POWERSHELL_ENV_UNSETS, ...POWERSHELL_ENV_ASSIGNS, ...POWERSHELL_ENV_RENAMES]);
/** New-PSDrive and its aliases. */
const POWERSHELL_DRIVES = new Set(['new-psdrive', 'ndr', 'mount']);
/** The Env: drive, or the Environment provider by name (`Environment::GH_TOKEN`, `Microsoft.PowerShell.Core\Environment::`). */
const POWERSHELL_ENV_PATH = /^(?:[-\u2013\u2014\u2015][a-z]+:)?(?:env:|(?:[\w.]+[\\/])?environment::)[\\/]*(.*)$/is;
/** Alias:, Function: and Variable: items: setting one renames a command or sets a variable unseen (Set-Item function:git). */
const POWERSHELL_CODE_PATH = /^(?:[-\u2013\u2014\u2015][a-z]+:)?(?:(?:alias|function|variable):|(?:[\w.]+[\\/])?(?:alias|function|variable)::)/i;
/**
 * read, mapfile, printf -v, wait -p and compgen -V store values in variables: [options taking a value, the option
 * naming the target, positional targets, default target].
 */
const BASH_READERS: Record<string, [string, string, boolean, string]> = {
  read: ['adinNptu', 'a', true, 'REPLY'],
  mapfile: ['dnOsuCc', '', true, 'MAPFILE'],
  readarray: ['dnOsuCc', '', true, 'MAPFILE'],
  printf: ['v', 'v', false, ''],
  wait: ['p', 'p', false, ''],
  compgen: ['oAGWFCXPSV', 'V', false, ''],
};

/** export/unset (bash), set (cmd) and Env: items (PowerShell) change the environment as commands. */
function environmentChanges(
  name: string,
  args: Word[],
  dialect: Dialect,
  assigns: string[],
  unsets: string[],
  scope: BashScope | null,
  safe: string[],
): void {
  if (dialect === 'bash') {
    if (BASH_DECLARATIONS.has(name)) {
      const target = name === 'export' && args.some((arg) => /^-[a-z]*n/.test(arg.text)) ? unsets : assigns;
      // declare, typeset and local -p only print (`declare -p HOME`); export -p and readonly -p still set the attribute.
      // Options end at the first name, --, or a lone - or +: `declare HOME=x -p` and `declare - -p HOME=x` assign HOME.
      const firstOperand = args.findIndex((arg) => arg.dynamic || arg.text === '--' || !/^[-+]./.test(arg.text));
      const options = firstOperand < 0 ? args : args.slice(0, firstOperand);
      const printOnly = name !== 'export' && name !== 'readonly' && options.some((arg) => /^-[a-zA-Z]*p/.test(arg.text));
      const integer = args.some((arg) => /^-[a-zA-Z]*i/.test(arg.text));
      // declare -n makes a name a reference: assigning or unsetting it changes the variable it names.
      const reference = name !== 'export' && args.some((arg) => /^-[a-zA-Z]*n/.test(arg.text));
      for (const arg of args) {
        if (/^[-+]/.test(arg.text)) continue;
        readSubscript(arg.text, scope, assigns, safe);
        const variable = variableName(arg);
        if (variable === null || printOnly) continue;
        target.push(settingName(arg.text, variable));
        const value = /^[^=[]*(?:\[[^\]]*\])?\+?=(.*)$/s.exec(arg.text)?.[1] ?? '';
        if (reference) {
          assigns.push(!arg.dynamic && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : '*');
          scope?.references.add(variable);
        }
        if (integer) {
          // declare -i evaluates this value as arithmetic, and every later one: the name counts as read by arithmetic.
          if (/\[|`|\$\(/.test(value)) unreadable();
          arithmeticReads(value, scope);
          scope?.read.add(variable);
          const targets = arithmeticAssigns(value);
          assigns.push(...targets);
          safe.push(...targets, variable);
        }
        if (target === assigns && INTEGER_VALUE.test(value)) safe.push(variable);
        if (target === assigns && !reference && !integer && arg.text === `${variable}=${value}` && isOneWord(arg, value)) scope?.oneWord.push(variable);
      }
    } else if (name === 'unset' && !args.some((arg) => /^-[a-z]*f/.test(arg.text))) {
      for (const arg of args) {
        if (arg.text.startsWith('-')) continue;
        readSubscript(arg.text, scope, assigns, safe);
        const variable = variableName(arg);
        if (variable !== null) unsets.push(variable);
      }
    } else if (name === 'getopts' && args.length > 1) {
      // getopts OPTSTRING NAME [ARG...] stores each option it reads in NAME.
      readSubscript(args[1].text, scope, assigns, safe);
      assigns.push(variableName(args[1]) ?? unreadable());
    } else if (Object.hasOwn(BASH_READERS, name)) {
      assigns.push(...readerTargets(args, BASH_READERS[name]));
    }
    return;
  }
  if (dialect === 'cmd') {
    if (name !== 'set') return;
    // set skips blanks first (space, tab, VT, FF, a caret-escaped space; not ""), and only there reads a /a or /p switch,
    // which may carry what follows it: set /aHOME=5 is set /a HOME=5, while the /a in set X=1 /a is value text.
    const start = args.findIndex((arg) => !/^[ \t\v\f]*$/.test(arg.text) || arg.raw.includes('"'));
    const rest = start < 0 ? [] : [{ ...args[start], text: args[start].text.replace(/^[ \t\v\f]+/, '') }, ...args.slice(start + 1)];
    const switchWord = rest.length > 0 ? /^\/([ap])(.*)$/is.exec(rest[0].text) : null;
    const words = switchWord ? [...(switchWord[2] ? [{ ...rest[0], text: switchWord[2] }] : []), ...rest.slice(1)] : rest;
    const values = words.map((word) => word.text);
    // A computed word may expand to blanks, a switch or NAME=value (set !E! /a HOME=5, set !X! with X=HOME=5).
    if ((rest[0]?.dynamic && !rest[0].text.includes('=')) || (words[0]?.dynamic && !values[0].includes('='))) {
      assigns.push('*');
      return;
    }
    // set /a evaluates arithmetic, which can assign several variables (set /a X=1,Y+=2), any of them through a computed word.
    if (switchWord?.[1].toLowerCase() === 'a') {
      assigns.push(...(words.some((word) => word.dynamic) ? ['*'] : arithmeticAssigns(values.join(' '))));
      return;
    }
    const equals = values[0]?.indexOf('=') ?? -1;
    if (equals <= 0) return;
    const variable = values[0].slice(0, equals).trim();
    const value = [values[0].slice(equals + 1), ...values.slice(1)].join(' ').trim();
    // set !X!=1 under delayed expansion names the variable X holds.
    // Only quotes show where the value ends: `set X=0 && ...` sets "0 ".
    const setting = words[0].raw.startsWith('"') ? settingName(`${variable}=${value}`, variable) : variable;
    (value === '' && !switchWord ? unsets : assigns).push(words[0].dynamic && /[%!]/.test(variable) ? '*' : setting);
    return;
  }
  if (POWERSHELL_DRIVES.has(name)) unreadable(); // a drive of its own on the Environment provider
  const renames = POWERSHELL_ENV_RENAMES.has(name);
  const target = POWERSHELL_ENV_UNSETS.has(name) || renames || POWERSHELL_LOCATIONS.has(name) ? unsets
    : POWERSHELL_ENV_ASSIGNS.has(name) ? assigns
      : null;
  if (!target) return;
  // A computed path could be an Env: one ($p = 'Env:GH_TOKEN'; Remove-Item $p); a computed -Value can't, nor a
  // wildcard (drive names aren't matched). A computed location only matters to the item commands after it (parseList).
  if (!POWERSHELL_LOCATIONS.has(name) && args.some((arg, index) => powerShellComputed(arg) && !/^-va(?:l(?:ue?)?)?$/i.test(args[index - 1]?.text ?? ''))) {
    unreadable();
  }
  if (args.some((arg) => arg.text.split(',').some((part) => POWERSHELL_CODE_PATH.test(part)))) unreadable();
  let touched = false;
  for (const arg of args) {
    for (const part of arg.text.split(',')) {
      const match = POWERSHELL_ENV_PATH.exec(part);
      if (!match) continue;
      touched = true;
      // A wildcard, a computed name or the bare drive (New-Item -Path Env: -Name X, cd Env:) can name any variable.
      const variable = match[1];
      target.push(arg.dynamic || variable === '' || /[*?[\]`$]/.test(variable) || POWERSHELL_LOCATIONS.has(name) ? '*' : variable);
    }
  }
  if (renames && touched) {
    for (const arg of args) if (!arg.text.startsWith('-') && !POWERSHELL_ENV_PATH.test(arg.text)) assigns.push(arg.dynamic ? '*' : arg.text);
  }
}

/** A PowerShell word holding a variable or a substitution, not only a wildcard. */
function powerShellComputed(word: Word): boolean {
  return word.dynamic && /[$(@]/.test(word.raw);
}

/** The variables read, mapfile or printf -v store into; a subscripted or computed one isn't read (its subscript runs). */
function readerTargets(args: Word[], [valued, targetOption, positional, fallback]: [string, string, boolean, string]): string[] {
  const targets: string[] = [];
  let index = 0;
  for (; index < args.length; index += 1) {
    const text = args[index].text;
    if (text === '--') {
      index += 1;
      break;
    }
    if (!text.startsWith('-') || text === '-') break;
    for (let letterIndex = 1; letterIndex < text.length; letterIndex += 1) {
      const letter = text[letterIndex];
      if (!valued.includes(letter)) continue;
      let value = text.slice(letterIndex + 1);
      if (!value) {
        index += 1;
        value = args[index]?.text ?? '';
      }
      if (letter === targetOption) targets.push(value);
      break;
    }
  }
  if (positional) {
    const rest = args.slice(index).map((arg) => arg.text);
    targets.push(...(rest.length > 0 ? rest : [fallback]));
  } else if (targetOption === 'v' && args[index]?.splits) {
    unreadable(); // printf $O NAME: O may be -v
  }
  if (targets.some((target) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(target))) unreadable();
  return targets;
}

// ---------- wrappers ----------

interface OptionSpec {
  /** Short options without a value. */
  flags: string;
  /** Short options taking a value (attached or the next word). */
  valued: string;
  /** Long options, true when they take a value. */
  long?: Record<string, boolean>;
}

/** The index of the first word after a wrapper's options. Fails on an option it doesn't know. */
function skipOptions(
  args: Word[],
  spec: OptionSpec,
  onValue: (option: string, value: string, dynamic: boolean) => void = () => {},
  onFlag: (option: string) => void = () => {},
): number {
  let index = 0;
  while (index < args.length) {
    const arg = args[index].text;
    if (arg === '--') return index + 1;
    if (!arg.startsWith('-') || arg === '-') return index;
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const equals = body.indexOf('=');
      const option = equals < 0 ? body : body.slice(0, equals);
      const long = spec.long ?? {};
      if (!Object.hasOwn(long, option)) unreadable();
      if (!long[option]) {
        if (equals >= 0) unreadable();
        onFlag(option);
        index += 1;
      } else if (equals >= 0) {
        onValue(option, body.slice(equals + 1), args[index].dynamic);
        index += 1;
      } else {
        if (index + 1 >= args.length) unreadable();
        onValue(option, args[index + 1].text, args[index + 1].dynamic);
        index += 2;
      }
      continue;
    }
    index += 1;
    for (let letterIndex = 1; letterIndex < arg.length; letterIndex += 1) {
      const letter = arg[letterIndex];
      if (spec.flags.includes(letter)) {
        onFlag(letter);
        continue;
      }
      if (!spec.valued.includes(letter)) unreadable();
      const attached = arg.slice(letterIndex + 1);
      if (attached) {
        onValue(letter, attached, args[index - 1].dynamic);
      } else {
        if (index >= args.length) unreadable();
        onValue(letter, args[index].text, args[index].dynamic);
        index += 1;
      }
      break;
    }
  }
  return index;
}

/** The words a wrapper runs, or null when the command isn't a wrapper. */
function unwrap(name: string, args: Word[], dialect: Dialect, assigns: string[], unsets: string[]): Word[] | null {
  switch (name) {
    case 'env': {
      const flags: string[] = [];
      let index = skipOptions(args, {
        flags: 'i0v',
        valued: 'uCS',
        long: { 'ignore-environment': false, null: false, debug: false, unset: true, chdir: true, 'split-string': true },
      }, (option, value, dynamic) => {
        if (option === 'S' || option === 'split-string') unreadable();
        if (option === 'u' || option === 'unset') unsets.push(computedName(dynamic, value) ? '*' : value);
      }, (flag) => flags.push(flag));
      if (args[index]?.text === '-') {
        flags.push('-');
        index += 1;
      }
      // env -i, env - and --ignore-environment start the command with an empty environment.
      if (flags.some((flag) => flag === 'i' || flag === '-' || flag === 'ignore-environment')) unsets.push('*');
      for (; index < args.length; index += 1) {
        const match = /^([^=]+)=/.exec(args[index].text);
        if (!match) break;
        assigns.push(computedName(args[index].dynamic, match[1]) ? '*' : settingName(args[index].text, match[1]));
      }
      return args.slice(index);
    }
    case 'command':
      for (const arg of args) {
        if (arg.text === '--' || !arg.text.startsWith('-')) break;
        if (/[vV]/.test(arg.text)) return null; // command -v looks a name up, it runs nothing
      }
      return args.slice(skipOptions(args, { flags: 'p', valued: '' }));
    case 'builtin':
    case 'nohup':
      return args.slice(skipOptions(args, { flags: '', valued: '' }));
    case 'exec':
      // exec -c runs the command with an empty environment.
      return args.slice(skipOptions(args, { flags: 'cl', valued: 'a' }, undefined, (flag) => {
        if (flag === 'c') unsets.push('*');
      }));
    case 'time':
      return args.slice(skipOptions(args, {
        flags: 'pqva',
        valued: 'fo',
        long: { format: true, output: true, append: false, verbose: false, portability: false, quiet: false },
      }));
    case 'timeout': {
      const index = skipOptions(args, {
        flags: 'v',
        valued: 'sk',
        long: { signal: true, 'kill-after': true, 'preserve-status': false, foreground: false, verbose: false },
      });
      if (index >= args.length) unreadable();
      return args.slice(index + 1); // after the duration
    }
    case 'nice':
      if (/^-\d+$/.test(args[0]?.text ?? '')) return args.slice(1);
      return args.slice(skipOptions(args, { flags: '', valued: 'n', long: { adjustment: true } }));
    case 'xargs': {
      const markers: string[] = [];
      const rest = args.slice(skipOptions(args, {
        flags: '0rti',
        valued: 'InPdL',
        long: {
          null: false, 'no-run-if-empty': false, verbose: false,
          delimiter: true, 'max-args': true, 'max-procs': true, 'max-lines': true,
        },
      }, (option, value) => {
        if (option === 'I') markers.push(value);
      }, (flag) => {
        if (flag === 'i') markers.push('{}');
      }));
      if (rest.length === 0) return rest;
      // The words xargs reads from stdin go where the replace string is, or after the command: values known only when it runs.
      if (markers.length > 0) {
        return rest.map((word) => {
          const input = markers.find((marker) => word.text.includes(marker));
          return input === undefined ? word : { ...word, dynamic: true, input };
        });
      }
      return [...rest, { text: '', raw: '', dynamic: true, splits: 'several', parts: [], quoted: true, input: '' }];
    }
    case 'winpty': {
      let index = 0;
      while (index < args.length && args[index].text.startsWith('-')) {
        const option = args[index].text;
        if (option === '--') {
          index += 1;
          break;
        }
        if (option.startsWith('-X') || option === '--mouse') index += 1;
        else if (option === '--title') index += 2;
        else unreadable();
      }
      return args.slice(index);
    }
    case 'sudo': {
      const flags: string[] = [];
      let index = skipOptions(args, {
        flags: 'EHnkS',
        valued: 'ug',
        long: { user: true, group: true, 'non-interactive': false, 'set-home': false, stdin: false, 'preserve-env': false },
      }, undefined, (flag) => flags.push(flag));
      // Without -E, sudo resets the environment (env_reset) before it runs the command.
      if (!flags.includes('E') && !flags.includes('preserve-env') && index < args.length) unsets.push('*');
      for (; index < args.length; index += 1) {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(args[index].text);
        if (!match) break;
        assigns.push(match[1]);
      }
      return args.slice(index);
    }
    case 'setsid':
      return args.slice(skipOptions(args, { flags: 'cfw', valued: '' }));
    case 'stdbuf':
      return args.slice(skipOptions(args, { flags: '', valued: 'ioe', long: { input: true, output: true, error: true } }));
    case 'ionice':
      return args.slice(skipOptions(args, { flags: 't', valued: 'cn' }));
    case 'doas':
      return args.slice(skipOptions(args, { flags: 'ns', valued: 'u' }));
    case 'call':
      if (dialect !== 'cmd') return null;
      // call runs its words as a new command, whose name ends at the same delimiters (`call set/a HOME=5` is set).
      if (args.length > 0 && /[/,;=+[\]]/.test(args[0].raw.replace(/"[^"]*"/g, ''))) unreadable();
      return args;
    default:
      return null;
  }
}

function stripWrappers(source: Word[], dialect: Dialect, assigns: string[], unsets: string[]): Word[] {
  let words = source;
  for (;;) {
    if (words.length === 0 || words[0].dynamic) return words;
    const inner = unwrap(commandName(words[0].text), words.slice(1), dialect, assigns, unsets);
    // A wrapper with nothing to run (`env`, `exec >log`) is the command itself.
    if (inner === null || inner.length === 0) return words;
    // A value that splits among the wrapper's own words (or an outer wrapper's) is kept on the command's name.
    const before = words.slice(0, words.indexOf(inner[0]));
    const splits = before.find((word) => word.splits !== null)?.splits ?? null;
    words = splits === null ? inner : [{ ...inner[0], splits, parts: before.flatMap((word) => word.parts) }, ...inner.slice(1)];
  }
}

// ---------- inner shell lines ----------

interface InnerLine {
  dialect: Dialect;
  text: string;
}

const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash']);
const POSIX_LONG_FLAGS = new Set([
  '--login', '--norc', '--noprofile', '--posix', '--restricted', '--verbose', '--noediting', '--debugger',
]);

/** The line a shell runs from its arguments; null when it runs a script file (then it stays as it is). */
function innerLine(name: string, args: Word[]): InnerLine | null {
  if (POSIX_SHELLS.has(name)) return posixShellLine(args);
  if (name === 'cmd') return cmdLine(args);
  if (name === 'powershell' || name === 'pwsh') return powerShellLine(name, args);
  return null;
}

function posixShellLine(args: Word[]): InnerLine | null {
  let index = 0;
  let command = false;
  while (index < args.length) {
    const arg = args[index];
    if (arg.dynamic) unreadable();
    const option = arg.text;
    if (option === '--' || option === '-') {
      index += 1;
      break;
    }
    if (option.startsWith('--')) {
      if (option === '--version' || option === '--help') return null;
      if (option === '--rcfile' || option === '--init-file') index += 2;
      else if (POSIX_LONG_FLAGS.has(option)) index += 1;
      else unreadable();
      continue;
    }
    if (!/^[-+][A-Za-z]+$/.test(option)) break;
    index += 1;
    for (const letter of option.slice(1)) {
      if (letter === 'c') command = true;
      else if (letter === 's') unreadable(); // commands from stdin
      else if (letter === 'o' || letter === 'O') index += 1;
    }
  }
  const operands = args.slice(index);
  if (command) {
    if (operands.length === 0 || operands[0].dynamic) unreadable();
    return { dialect: 'bash', text: operands[0].text };
  }
  // No script either: it reads commands from stdin (a heredoc, a pipe) or the terminal.
  if (operands.length === 0) unreadable();
  // A script named /dev/stdin (or a computed one, like <(...)'s /dev/fd/63) is a line the policy can't see.
  if (operands[0].dynamic || STDIN_SCRIPT.test(operands[0].text)) unreadable();
  return null;
}

/** Script paths that are a descriptor, stdin included: the shell reads a heredoc or a pipe through them. */
const STDIN_SCRIPT = /^(-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/[^/]+\/fd\/\d+)$/;

const CMD_SWITCH = /^\/([dsqau]|[efvt]:\S*)$/i;

function cmdLine(args: Word[]): InnerLine {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.dynamic) unreadable();
    // Git Bash users write //c so MSYS doesn't turn /c into a path.
    const option = arg.text.startsWith('//') ? arg.text.slice(1) : arg.text;
    if (CMD_SWITCH.test(option)) continue;
    const match = /^\/[ck](.*)$/is.exec(option);
    if (!match) unreadable();
    const rest = args.slice(index + 1);
    if (rest.some((word) => word.dynamic)) unreadable();
    const text = rest.length === 1 && !match[1]
      ? rest[0].text
      : [match[1], ...rest.map((word) => (/\s/.test(word.text) ? `"${word.text}"` : word.text))]
        .filter((part) => part !== '')
        .join(' ');
    if (text.trim() === '') unreadable();
    return { dialect: 'cmd', text };
  }
  return unreadable(); // no /c or /k: commands from stdin or the terminal
}

type PowerShellParameterKind = 'switch' | 'value' | 'command' | 'encoded' | 'file';

/** [name, shortest accepted prefix length, kind], matched in order like PowerShell's own parser. */
const POWERSHELL_PARAMETERS: [string, number, PowerShellParameterKind][] = [
  ['help', 1, 'switch'], ['login', 1, 'switch'], ['version', 1, 'switch'], ['nologo', 3, 'switch'],
  ['noexit', 3, 'switch'], ['noprofile', 3, 'switch'], ['noninteractive', 4, 'switch'],
  ['noprofileloadtime', 17, 'switch'], ['interactive', 1, 'switch'], ['sta', 3, 'switch'], ['mta', 3, 'switch'],
  ['configurationfile', 17, 'value'], ['configurationname', 6, 'value'], ['custompipename', 3, 'value'],
  ['command', 1, 'command'], ['windowstyle', 1, 'value'], ['file', 1, 'file'],
  ['executionpolicy', 2, 'value'], ['ep', 2, 'value'], ['encodedcommand', 1, 'encoded'], ['ec', 2, 'encoded'],
  ['encodedarguments', 8, 'value'], ['ea', 2, 'value'], ['settingsfile', 8, 'value'],
  ['workingdirectory', 2, 'value'], ['wd', 2, 'value'], ['inputformat', 3, 'value'], ['if', 2, 'value'],
  ['outputformat', 1, 'value'], ['of', 2, 'value'], ['psconsolefile', 13, 'value'],
];

function powerShellLine(name: string, args: Word[]): InnerLine | null {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg.dynamic) unreadable();
    // PowerShell also takes en and em dashes and the horizontal bar as parameter dashes.
    const prefix = /^(--|[-\u2013\u2014\u2015]|\/)/.exec(arg.text);
    if (!prefix) {
      // pwsh's first positional argument is -File, Windows PowerShell's is -Command.
      if (name === 'pwsh') {
        if (STDIN_SCRIPT.test(arg.text)) unreadable();
        return null;
      }
      return { dialect: 'powershell', text: joinWords(args.slice(index)) };
    }
    const key = arg.text.slice(prefix[0].length).toLowerCase();
    const parameter = POWERSHELL_PARAMETERS.find(([full, shortest]) => key.length >= shortest && full.startsWith(key));
    if (!parameter) unreadable();
    const kind = parameter[0] === 'version' && name === 'powershell' ? 'value' : parameter[2];
    if (kind === 'switch') {
      index += 1;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.dynamic) unreadable();
    if (kind === 'value') {
      index += 2;
      continue;
    }
    if (kind === 'file') {
      if (STDIN_SCRIPT.test(value.text)) unreadable();
      return null;
    }
    if (kind === 'encoded') return { dialect: 'powershell', text: decodeEncodedCommand(value.text) };
    const text = joinWords(args.slice(index + 1));
    if (text.trim() === '-') unreadable();
    return { dialect: 'powershell', text };
  }
  return unreadable(); // no command: it reads stdin or the terminal
}

function joinWords(words: Word[]): string {
  if (words.some((word) => word.dynamic)) unreadable();
  return words.map((word) => word.text).join(' ');
}

/** -EncodedCommand: base64 of UTF-16LE text. */
function decodeEncodedCommand(value: string): string {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) unreadable();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length % 2 !== 0) unreadable();
  return bytes.toString('utf16le');
}

// ---------- bash ----------

const BASH_SEPARATOR_WORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '{', '}', '!']);
/** After bash's time keyword: -p and --. Any other option means a program named time. */
const TIME_OPTIONS = /(?:[ \t]+-p)?(?:[ \t]+--)?(?=[\s;&|()<>]|$)(?![ \t]+-)/y;
const BASH_UNREADABLE_WORDS = new Set(['case', 'esac', 'function', 'select', 'coproc']);
const BASH_REDIRECTS = ['<<<', '<<-', '<<', '<>', '<&', '>>', '>|', '>&', '<', '>'];
const ANSI_C_ESCAPES: Record<string, string> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '?': '?',
};

/** {a,b} and {1..3} turn one word into several, `{git,push}` and nested ones (`{git,push,{}}`) included. */
function expandsBraces(shape: string): boolean {
  const close = shape.lastIndexOf('}');
  let level = 0;
  for (let index = 0; index < close; index += 1) {
    if (shape[index] === '{') level += 1;
    else if (shape[index] === '}') level = Math.max(0, level - 1);
    else if (level > 0 && (shape[index] === ',' || shape.startsWith('..', index))) return true;
  }
  return false;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  /** Unquoted delimiter: substitutions in the body run. */
  expand: boolean;
}

class BashParser {
  private pos = 0;
  /** Commands from substitutions in the command being read. */
  private found: ShellCommand[] = [];
  private heredocs: PendingHeredoc[] = [];

  /** scope: shared with the backtick and heredoc parsers of the same line; owner: the line's own parser, which checks it. */
  constructor(
    private readonly text: string,
    private depth: number,
    private readonly scope: BashScope,
    private readonly owner: boolean,
  ) {}

  parseAll(): ShellCommand[] {
    const commands = this.parseList(false);
    const { read, bound, references, loops } = this.scope;
    if (this.owner && ([...read].some((name) => bound.has(name)) || [...references].some((name) => loops.has(name)))) unreadable();
    return commands;
  }

  /** The substitutions' commands in a heredoc body or other expanded text. */
  scanExpansions(): ShellCommand[] {
    while (this.pos < this.text.length) {
      const char = this.text[this.pos];
      if (char === '\\') this.pos += 2;
      else if (char === '`') this.backtick();
      else if (char === '$') this.dollar();
      else this.pos += 1;
    }
    return this.found;
  }

  /** Commands up to the end, or up to the `)` closing a substitution. */
  private parseList(inSubstitution: boolean): ShellCommand[] {
    const outerFound = this.found;
    const outerHeredocs = this.heredocs;
    this.found = [];
    this.heredocs = [];
    const out: ShellCommand[] = [];
    let words: Word[] = [];
    let redirects: string[] = [];
    let groups = 0;
    const finish = (): void => {
      out.push(...buildCommands(words, redirects, 'bash', this.depth, this.scope), ...this.found);
      this.found = [];
      words = [];
      redirects = [];
    };
    for (;;) {
      const token = this.next();
      if (token.kind === 'end') {
        if (inSubstitution || groups > 0 || this.heredocs.length > 0) unreadable();
        finish();
        break;
      }
      if (token.kind === 'op') {
        if (token.op === '(') {
          // After a word: a function definition or an array; `((`: arithmetic.
          if (words.length > 0 || this.text[this.pos] === '(') unreadable();
          finish();
          groups += 1;
          continue;
        }
        finish();
        if (token.op === ')') {
          if (groups > 0) {
            groups -= 1;
            continue;
          }
          if (!inSubstitution || this.heredocs.length > 0) unreadable();
          break;
        }
        continue;
      }
      if (token.kind === 'redirect') {
        this.redirect(token.op, redirects);
        continue;
      }
      const word = token.word;
      if (words.length === 0 && !word.quoted) {
        if (BASH_SEPARATOR_WORDS.has(word.text)) {
          finish();
          continue;
        }
        if (BASH_UNREADABLE_WORDS.has(word.text)) unreadable();
        if (word.text === 'for') {
          this.forHeader();
          continue;
        }
        if (word.text === 'time') {
          // The keyword and its options: what follows is a command of its own (`time CI=1 git push`, `time { ...; }`).
          TIME_OPTIONS.lastIndex = this.pos;
          if (TIME_OPTIONS.test(this.text)) {
            this.pos = TIME_OPTIONS.lastIndex;
            continue;
          }
        }
        if (word.text === '[[') {
          words = this.testWords(word);
          continue;
        }
      }
      words.push(word);
    }
    this.found = outerFound;
    this.heredocs = outerHeredocs;
    return out;
  }

  private redirect(op: string, redirects: string[]): void {
    const target = this.next();
    if (target.kind !== 'word') unreadable();
    const word = target.word;
    if (op === '<<' || op === '<<-') {
      if (word.dynamic) unreadable();
      this.heredocs.push({ delimiter: word.text, stripTabs: op === '<<-', expand: !word.quoted });
    } else if (op === '>&' || op === '<&') {
      // >&file is &>file; >&2 and >&- only duplicate or close a descriptor.
      if (op === '>&' && !/^(\d+|-)$/.test(word.text)) redirects.push(word.text);
    } else if (op !== '<' && op !== '<<<') {
      redirects.push(word.text);
    }
  }

  /**
   * `for NAME in WORDS;` up to its `do`. The words' substitutions run, so they are kept. NAME is assigned like `NAME=x`
   * (`for HOME in /tmp/x` changes what git reads). Bash reads its code variables by exact name: `for env in` is no ENV.
   */
  private forHeader(): void {
    const name = this.next();
    if (name.kind !== 'word' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name.word.raw)) unreadable();
    if (BASH_CODE_VARIABLES.test(name.word.raw)) unreadable();
    this.found.push(...onlyEnvironment([name.word.raw], [], []));
    this.scope.loops.add(name.word.raw);
    let token = this.next();
    if (token.kind === 'word' && token.word.raw === 'do') {
      this.scope.bound.add(name.word.raw); // over "$@"
      return;
    }
    if (token.kind === 'word' && token.word.raw === 'in') {
      const values: Word[] = [];
      for (;;) {
        token = this.next();
        if (token.kind !== 'word') break;
        values.push(token.word);
      }
      if (values.some((value) => value.dynamic || !/^-?\d+$/.test(value.text))) this.scope.bound.add(name.word.raw);
      if (values.length > 0 && values.every((value) => isOneWord(value, value.text))) this.scope.oneWord.push(name.word.raw);
    }
    if (token.kind !== 'op' || (token.op !== ';' && token.op !== '\n')) unreadable();
  }

  /** `[[ ... ]]`: its operators are words, not separators. -eq and the like read their operands as arithmetic. */
  private testWords(first: Word): Word[] {
    const words = [first];
    for (;;) {
      const token = this.next();
      if (token.kind === 'end') unreadable();
      if (token.kind === 'word') {
        words.push(token.word);
        if (token.word.raw !== ']]') continue;
        words.forEach((word, index) => {
          if (!/^-(eq|ne|lt|le|gt|ge)$/.test(word.raw)) return;
          for (const operand of [words[index - 1], words[index + 1]]) {
            if (/\$\(|`/.test(operand?.text ?? '')) unreadable();
            arithmeticReads(operand?.text ?? '', this.scope);
            this.assigned(operand?.text ?? '');
          }
        });
        return words;
      }
      const op = token.kind === 'op' ? token.op : token.fd + token.op;
      if (op === '\n') unreadable();
      words.push({ text: op, raw: op, dynamic: false, splits: null, parts: [], quoted: false });
    }
  }

  private next(): Token {
    const text = this.text;
    for (;;) {
      const char = text[this.pos];
      if (char === ' ' || char === '\t') this.pos += 1;
      else if (char === '\\' && text[this.pos + 1] === '\n') this.pos += 2;
      else if (char === '#') {
        while (this.pos < text.length && text[this.pos] !== '\n') this.pos += 1;
      } else break;
    }
    if (this.pos >= text.length) return { kind: 'end' };
    const char = text[this.pos];
    if (char === '\n') {
      this.pos += 1;
      this.readHeredocs();
      return { kind: 'op', op: '\n' };
    }
    if (char === ';') {
      if (text[this.pos + 1] === ';' || text[this.pos + 1] === '&') unreadable(); // case arms
      this.pos += 1;
      return { kind: 'op', op: ';' };
    }
    if (char === '&') {
      if (text.startsWith('&>', this.pos)) {
        const op = text.startsWith('&>>', this.pos) ? '&>>' : '&>';
        this.pos += op.length;
        return { kind: 'redirect', op, fd: '' };
      }
      const op = text.startsWith('&&', this.pos) ? '&&' : '&';
      this.pos += op.length;
      return { kind: 'op', op };
    }
    if (char === '|') {
      const op = text.startsWith('||', this.pos) ? '||' : text.startsWith('|&', this.pos) ? '|&' : '|';
      this.pos += op.length;
      return { kind: 'op', op };
    }
    if (char === '(' || char === ')') {
      this.pos += 1;
      return { kind: 'op', op: char };
    }
    if ((char === '<' || char === '>') && text[this.pos + 1] !== '(') return this.redirectOperator('');
    const word = this.readWord();
    if (word.raw === '') unreadable();
    // 2>file, and {name}>file, which opens a descriptor stored in name.
    const descriptor = /^(\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(word.raw);
    if (descriptor && (text[this.pos] === '<' || text[this.pos] === '>') && text[this.pos + 1] !== '(') {
      return this.redirectOperator(word.raw);
    }
    return { kind: 'word', word };
  }

  private redirectOperator(fd: string): Token {
    const op = BASH_REDIRECTS.find((candidate) => this.text.startsWith(candidate, this.pos));
    if (!op) return unreadable();
    this.pos += op.length;
    return { kind: 'redirect', op, fd };
  }

  private readWord(): Word {
    const text = this.text;
    const start = this.pos;
    let value = '';
    let dynamic = false;
    let splits: WordSplit | null = null;
    const parts: string[] = [];
    let quoted = false;
    // The word's unquoted characters, every other part as one \0: what brace expansion and globbing see.
    let shape = '';
    while (this.pos < text.length) {
      const char = text[this.pos];
      if (' \t\n;&|)'.includes(char)) break;
      if (char === '(') unreadable(); // `name(`, `a=(`, extglob
      if (/[^\\'"$`<>]/.test(char)) {
        value += char;
        shape += char;
        this.pos += 1;
        continue;
      }
      shape += '\0';
      if (char === '<' || char === '>') {
        if (text[this.pos + 1] !== '(') break;
        const begin = this.pos;
        this.pos += 2;
        this.found.push(...this.nested());
        value += text.slice(begin, this.pos);
        dynamic = true;
        continue;
      }
      if (char === '\\') {
        if (text[this.pos + 1] === '\n') {
          this.pos += 2;
          // Inside a word bash joins the lines first (GIT_CONFIG_\<newline>COUNT=0 is an assignment): not read.
          if (this.pos < text.length && !' \t\n;&|)<>'.includes(text[this.pos])) unreadable();
          continue;
        }
        if (this.pos + 1 >= text.length) unreadable();
        value += text[this.pos + 1];
        quoted = true;
        this.pos += 2;
        continue;
      }
      if (char === "'") {
        const close = text.indexOf("'", this.pos + 1);
        if (close < 0) unreadable();
        value += text.slice(this.pos + 1, close);
        this.pos = close + 1;
        quoted = true;
        continue;
      }
      if (char === '"' || (char === '$' && text[this.pos + 1] === '"')) {
        if (char === '$') this.pos += 1;
        const part = this.readDoubleQuoted();
        value += part.text;
        dynamic ||= part.dynamic;
        splits = part.splits ?? splits;
        quoted = true;
        continue;
      }
      if (char === '$' && text[this.pos + 1] === "'") {
        value += this.ansiC();
        quoted = true;
        continue;
      }
      if (char === '`') {
        const substitution = this.backtick();
        value += substitution;
        dynamic = true;
        if (!this.scope.settled || !ONE_WORD_OUTPUT.test(substitution)) {
          splits ??= 'unquoted';
          parts.push(substitution);
        }
        continue;
      }
      const part = this.dollar();
      value += part.text;
      dynamic ||= part.dynamic;
      if (splits !== 'several') splits = part.splits ?? splits;
      if (part.splits === 'unquoted') parts.push(part.text);
    }
    if (expandsBraces(shape)) unreadable();
    // A glob's value depends on the files there: /usr/bin/g?t is git.
    if (/[*?]|\[[^\]]+\]/.test(shape)) dynamic = true;
    return { text: value, raw: text.slice(start, this.pos), dynamic, splits, parts, quoted };
  }

  private readDoubleQuoted(): { text: string; dynamic: boolean; splits: WordSplit | null } {
    const text = this.text;
    let value = '';
    let dynamic = false;
    let splits: WordSplit | null = null;
    this.pos += 1;
    for (;;) {
      if (this.pos >= text.length) unreadable();
      const char = text[this.pos];
      if (char === '"') {
        this.pos += 1;
        return { text: value, dynamic, splits };
      }
      if (char === '\\') {
        const escaped = text[this.pos + 1];
        if (escaped === '\n') {
          this.pos += 2;
        } else if (escaped !== undefined && '$`"\\'.includes(escaped)) {
          value += escaped;
          this.pos += 2;
        } else {
          value += char;
          this.pos += 1;
        }
        continue;
      }
      if (char === '`') {
        value += this.backtick();
        dynamic = true;
        continue;
      }
      if (char === '$') {
        const part = this.dollar();
        value += part.text;
        dynamic ||= part.dynamic;
        if (part.splits === 'several') splits = 'several';
        continue;
      }
      value += char;
      this.pos += 1;
    }
  }

  /** $'...'. Numeric and control escapes (\x2d, \055, \u, \c) could spell anything: not read. */
  private ansiC(): string {
    const text = this.text;
    let value = '';
    let index = this.pos + 2;
    for (;;) {
      if (index >= text.length) unreadable();
      const char = text[index];
      if (char === "'") break;
      if (char === '\\') {
        const escaped = text[index + 1] ?? '';
        if (!Object.hasOwn(ANSI_C_ESCAPES, escaped)) unreadable();
        value += ANSI_C_ESCAPES[escaped];
        index += 2;
        continue;
      }
      value += char;
      index += 1;
    }
    this.pos = index + 1;
    return value;
  }

  /** A `$` expansion; its text stays in the word as written. splits: outside quotes; in them, only 'several' holds. */
  private dollar(): { text: string; dynamic: boolean; splits: WordSplit | null } {
    const text = this.text;
    const begin = this.pos;
    const after = text[this.pos + 1] ?? '';
    let splits: WordSplit | null = 'unquoted';
    if (text.startsWith('$((', this.pos)) {
      this.arithmetic();
      splits = null; // a number
    } else if (after === '(') {
      this.pos += 2;
      this.found.push(...this.nested());
      if (this.scope.settled && ONE_WORD_OUTPUT.test(text.slice(begin, this.pos))) splits = null;
    } else if (after === '[') {
      const close = text.indexOf(']', this.pos + 2);
      if (close < 0 || /\$\(|`/.test(text.slice(this.pos, close))) unreadable();
      arithmeticReads(text.slice(this.pos + 2, close), this.scope);
      this.assigned(text.slice(this.pos + 2, close));
      this.pos = close + 1;
      splits = null;
    } else if (after === '{') {
      this.braced();
      const body = text.slice(begin + 2, this.pos - 1);
      if (/^#[\w@*[\]]*$/.test(body)) splits = null; // a length
      else if (/^[@!]|\$@|\$\{[@!]|\[@\]/.test(body)) splits = 'several'; // ${!R} too: R may hold A[@]
      else if (this.isSettled(body)) splits = null;
    } else if (/[A-Za-z_]/.test(after)) {
      this.pos += 2;
      while (/[A-Za-z0-9_]/.test(text[this.pos] ?? '')) this.pos += 1;
      if (this.isSettled(text.slice(begin + 1, this.pos))) splits = null;
    } else if (/[0-9@*#?$!-]/.test(after)) {
      this.pos += 2;
      if (after === '@') splits = 'several';
      else if (/[#?$!-]/.test(after)) splits = null; // a number, or the shell's flags
    } else {
      this.pos += 1;
      return { text: '$', dynamic: false, splits: null };
    }
    return { text: text.slice(begin, this.pos), dynamic: true, splits };
  }

  /** Whether a variable holds one word here: it was set to one before, and the line sets it to nothing else. */
  private isSettled(name: string): boolean {
    return Boolean(this.scope.settled?.has(name)) && this.scope.oneWord.includes(name);
  }

  /** $((...)): not a command, and a substitution inside it isn't read. */
  private arithmetic(): void {
    const text = this.text;
    let level = 0;
    for (let index = this.pos + 3; index < text.length; index += 1) {
      const char = text[index];
      if (char === '`' || (char === '$' && text[index + 1] === '(')) unreadable();
      if (char === '(') {
        level += 1;
      } else if (char === ')') {
        if (level > 0) {
          level -= 1;
        } else if (text[index + 1] === ')') {
          arithmeticReads(text.slice(this.pos + 3, index), this.scope);
          this.assigned(text.slice(this.pos + 3, index));
          this.pos = index + 2;
          return;
        } else {
          unreadable();
        }
      }
    }
    unreadable();
  }

  /** ${...}: a variable; a substitution inside it isn't read. */
  private braced(): void {
    const text = this.text;
    if (/[\s|]/.test(text[this.pos + 2] ?? '')) unreadable(); // bash 5.3 runs ${ command; } and ${| command; }
    let level = 0;
    for (let index = this.pos + 2; index < text.length; index += 1) {
      const char = text[index];
      if (char === '\\') {
        if (text[index + 1] === '\n') unreadable(); // bash joins the lines first: ${GIT_CONFIG_\<newline>COUNT:=0}
        index += 1;
      } else if (char === '`' || (char === '$' && text[index + 1] === '(')) {
        unreadable();
      } else if (char === "'" || char === '"') {
        const close = text.indexOf(char, index + 1);
        if (close < 0 || /\$\(|`/.test(text.slice(index, close))) unreadable();
        index = close;
      } else if (char === '$' && text[index + 1] === '{') {
        level += 1;
        index += 1;
      } else if (char === '}') {
        if (level === 0) {
          this.parameter(text.slice(this.pos + 2, index));
          this.pos = index + 1;
          return;
        }
        level -= 1;
      }
    }
    unreadable();
  }

  /**
   * A ${...} body: @P runs the value as a prompt; subscripts, offsets and ${!X} read variables as arithmetic, which
   * can assign; ${X:=word} and ${X=word} assign X.
   */
  private parameter(body: string): void {
    if (/@P$/.test(body)) unreadable();
    // Special and positional parameters ($@, $1) take offsets too: ${@:GIT_CONFIG_COUNT=0}.
    const match = /^([!#]?)([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])(.*)$/s.exec(body);
    if (!match) return;
    const named = /^[A-Za-z_]/.test(match[2]);
    if (match[1] === '!') {
      if (!named) unreadable(); // ${!1}: the variable a positional parameter names
      this.scope.read.add(match[2]);
    }
    const subscript = /^\[([^\]]*)\]/.exec(match[3]);
    const rest = match[3].slice(subscript?.[0].length ?? 0);
    const offset = /^:(?![-=?+])(.*)$/s.exec(rest)?.[1];
    for (const expression of [subscript?.[1] ?? '', offset ?? '']) {
      arithmeticReads(expression, this.scope);
      this.assigned(expression);
    }
    if (named && match[1] !== '#' && /^:?=/.test(rest)) {
      const name = match[1] === '!' ? '*' : match[2];
      if (CODE_VARIABLES.test(name)) unreadable();
      this.scope.bound.add(match[2]);
      this.found.push(...onlyEnvironment([name], [], []));
    }
  }

  /** What an arithmetic expression assigns, as a command of its own. */
  private assigned(expression: string): void {
    this.found.push(...onlyEnvironment(arithmeticAssigns(expression), [], []));
  }

  /** `...`: its commands are read as one nesting level. */
  private backtick(): string {
    if (this.depth >= 1) unreadable();
    const text = this.text;
    let inner = '';
    let index = this.pos + 1;
    for (;;) {
      if (index >= text.length) unreadable();
      const char = text[index];
      if (char === '\\' && '`$\\'.includes(text[index + 1] ?? 'none')) {
        inner += text[index + 1];
        index += 2;
        continue;
      }
      if (char === '`') break;
      inner += char;
      index += 1;
    }
    const raw = text.slice(this.pos, index + 1);
    this.pos = index + 1;
    this.found.push(...new BashParser(inner, this.depth + 1, this.scope, false).parseAll());
    return raw;
  }

  /** $( ... ), <( ... ), >( ... ): read in place up to the closing `)`. */
  private nested(): ShellCommand[] {
    if (this.depth >= 1) unreadable();
    this.depth += 1;
    const inner = this.parseList(true);
    this.depth -= 1;
    return inner;
  }

  /** After a newline: the bodies of the heredocs started on that line, as data. */
  private readHeredocs(): void {
    const text = this.text;
    for (const heredoc of this.heredocs) {
      for (;;) {
        if (this.pos >= text.length) unreadable();
        let end = text.indexOf('\n', this.pos);
        if (end < 0) end = text.length;
        const line = text.slice(this.pos, end);
        this.pos = Math.min(end + 1, text.length);
        const bare = (heredoc.stripTabs ? line.replace(/^\t+/, '') : line).replace(/\r$/, '');
        if (bare === heredoc.delimiter) break;
        if (bare.startsWith(`${heredoc.delimiter})`)) unreadable(); // bash ends both the heredoc and its $( here
        if (heredoc.expand) this.found.push(...new BashParser(line, this.depth, this.scope, false).scanExpansions());
      }
    }
    this.heredocs = [];
  }
}

// ---------- PowerShell ----------

/** Statements that aren't commands; only a block's contents could be read, so the line isn't. */
const POWERSHELL_KEYWORDS = new Set([
  'if', 'elseif', 'else', 'switch', 'foreach', 'for', 'while', 'do', 'until', 'try', 'catch', 'finally', 'trap',
  'function', 'filter', 'workflow', 'class', 'enum', 'data', 'param', 'begin', 'process', 'end', 'dynamicparam',
  'configuration',
]);
const POWERSHELL_OPS = ['&&', '||', '\n', ';', '|', '&', '{', '}', ')'];
const POWERSHELL_ESCAPES: Record<string, string> = {
  '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
};

// What can start a statement before its pipeline, read by PowerShellParser.statementHead.
const POWERSHELL_ASSIGNMENT = /(?:\$\{([^}`]*)\}|\$((?:[A-Za-z_]\w*:)?\w+))[^\S\r\n]*(?:[-+*/%]|\?\?)?=(?!=)/y;
const POWERSHELL_CONDITION = /(?:if|elseif|while|until)[^\S\r\n]*\(/iy;
const POWERSHELL_FOREACH = /foreach[^\S\r\n]*\([^\S\r\n]*\$(\w+)\s+in(?=[\s(@$'"])/iy;
const POWERSHELL_BLOCK_WORDS = /(?:else|try|finally|do|catch(?:\s*(?:,\s*)?\[[\w.]+\])*)(?=[\s{]|$)/iy;
/** return, throw and exit run the pipeline after them (`return git push`). */
const POWERSHELL_FLOW_WORDS = /(?:return|throw|exit)(?=[\s;(){},|&]|$)/iy;
/** $i++, $i--, ++$i or --$i as a whole statement. */
const POWERSHELL_STEP = /(?:(?:\+\+|--)(?:\$\{([^}`]*)\}|\$((?:[A-Za-z_]\w*:)?\w+))|(?:\$\{([^}`]*)\}|\$((?:[A-Za-z_]\w*:)?\w+))(?:\+\+|--))[^\S\r\n]*(?=[;\r\n})]|$)/y;

/** Variable scopes; any other drive (env:, function:, alias:, C:) is a provider's item. */
const POWERSHELL_SCOPES = new Set(['global', 'script', 'local', 'private', 'variable']);
/** Preference variables that change how commands run: cmdlets' default arguments, how native arguments are quoted. */
const POWERSHELL_RUN_VARIABLES = /^(?:PSDefaultParameterValues|PSNativeCommandArgumentPassing)$/i;

/** An assignment's target (`env:NAME`, `script:x`, `x`): the environment variable it sets, null for the shell's own. */
function powerShellTarget(target: string): string | null {
  const colon = target.indexOf(':');
  const scope = colon < 0 ? '' : target.slice(0, colon).toLowerCase();
  const name = target.slice(colon + 1);
  if (scope === 'env') {
    if (CODE_VARIABLES.test(name)) unreadable();
    return /[*?[]/.test(name) ? '*' : name;
  }
  if (scope !== '' && !POWERSHELL_SCOPES.has(scope)) unreadable();
  if (POWERSHELL_RUN_VARIABLES.test(name)) unreadable();
  return null;
}

/**
 * A word (as Word.bare gives it) whose value can be an array passed as several words: a variable or group on its own,
 * with members and indexes, or after `-Name:`. Text around it makes it one string, and $env: values are strings.
 */
const POWERSHELL_ARRAY = /^(?:-[A-Za-z_?][^\s:]*:)?(?!\$\{?env:)(?:\$?\(\)|\$(?:\{[^}]*\}|[\w:?^$]+))(?:$|[.[])/i;

/** Variables that may hold several values though no line sets them; PowerShellParser.lists starts with them. */
const POWERSHELL_LISTS = ['_', 'psitem', 'args', 'input', 'error', 'foreach', 'switch', 'psboundparameters'];
/** A string or number, one word: not one starting as an option does, or holding a " Windows PowerShell won't escape. */
const POWERSHELL_ITEM = String.raw`(?:'(?!-)[^'"]*'|"(?!-)[^"]*"|\d[\d.]*)`;
const POWERSHELL_ONE_WORD = new RegExp(`^${POWERSHELL_ITEM}$`);
/** What foreach goes over when each value is one word: `'a', 'b'` or `@('a', 'b')`. */
const POWERSHELL_ONE_WORD_LIST = new RegExp(String.raw`^\s*(?:@\(\s*)?${POWERSHELL_ITEM}(?:\s*,\s*${POWERSHELL_ITEM})*(?:\s*\))?\s*$`);
/** A list written out: strings, numbers and variables between commas, or in @(...), empty too. */
const POWERSHELL_LIST_ITEM = String.raw`(?:'[^']*'|"[^"]*"|\$[\w:]+|\d[\d.]*)`;
const POWERSHELL_LIST_ITEMS = String.raw`${POWERSHELL_LIST_ITEM}(?:\s*,\s*${POWERSHELL_LIST_ITEM})`;
const POWERSHELL_LITERAL_LIST = new RegExp(String.raw`^\s*(?:@\(\s*(?:${POWERSHELL_LIST_ITEMS}*)?\s*\)|\(?\s*${POWERSHELL_LIST_ITEMS}+(?:\s*\))?)\s*$`);
/** An argument glued to a member or an index (`$pwd.Path--no-verify`): PowerShell starts a new one there. */
const POWERSHELL_GLUED = /^(?:'[^']*'|"[^"]*"|[@$]?\(\)|\$(?:\{[^}]*\}|[\w:?^$]+))(?:\.\w+|\[[^\]]*\])+(?=--?[A-Za-z]|["'$@])/;
const POWERSHELL_LIST_GOES_ON = /[^\S\r\n]*,/y;
/** What sets a variable by name, to any value: Set-Variable, Tee-Object, -OutVariable and the like, shortened too. */
const POWERSHELL_VARIABLE_SETTER = /^(?:(?:set|new)-variable|[sn]v|tee(?:-object)?|[-\u2013\u2014\u2015](?:[oewip]v|[a-z]{3,}v(?:a(?:r[a-z]*)?)?|pi[a-z]*)(?::.*)?)$/i;

/** What starts an expression: a variable or subexpression, a string, a number, a unary operator. */
const POWERSHELL_VALUE = /^(?:[$@(!,+'"\-\u2013\u2014\u2015]|(?:\d[\d.]*|0x[0-9a-f]+)(?:[kmgtp]b)?$)/i;
const POWERSHELL_STRING = /^(?:'(?:[^']|'')*'|"(?:[^"`]|`[\s\S]|"")*"|@'[\s\S]*'@|@"[\s\S]*"@)$/;

/**
 * Whether a statement is an expression ($LASTEXITCODE -eq 0), which runs no command of its own: its substitutions
 * were read with its words. Unreadable when it could still change state or run code: an assignment statementHead
 * didn't read (typed, member, index), ++ or --, or a type literal ([IO.StreamWriter]'x' calls a constructor).
 */
function powerShellExpression(words: Word[]): boolean {
  if (words.length === 0 || !POWERSHELL_VALUE.test(words[0].raw)) return false;
  // A bare word after a value ("git" push) is a parse error; read as a command, the line is guarded all the same.
  if (words.slice(1).some((word) => /^[A-Za-z_]/.test(word.raw))) return false;
  for (const word of words) {
    // The statements inside its groups were checked on their own: `(git diff --stat)` holds no decrement.
    const outer = word.bare ?? word.raw;
    if (!POWERSHELL_STRING.test(outer) && /=|\+\+|--|(?:^|[^\w\])}])\[/.test(outer)) unreadable();
  }
  return true;
}

/** A variable that gets values of two kinds may be an option in one run and a list in the next. */
const eitherSplit = (one: WordSplit | undefined, other: WordSplit | undefined): WordSplit | null =>
  one && other && one !== other ? 'several' : one ?? other ?? null;

class PowerShellParser {
  private pos = 0;
  private found: ShellCommand[] = [];
  private sawDynamic = false;
  private inCondition = false;
  /** The insides of the (...) groups read so far, as [start, end) offsets. */
  private groups: [number, number][] = [];
  /** A location was set to a computed path: Set-Location $p. */
  private unknownLocation = false;

  /**
   * lists: gathers the variables (lowercased) that may hold several values, '*' for any of them: 'several' for a list
   * the line writes out, else 'array'. settled: the same from the line's first reading, null while that is under way.
   * A variable the line never sets holds no list: a call's shell starts fresh.
   */
  constructor(
    private readonly text: string,
    private depth: number,
    private readonly lists: Map<string, WordSplit>,
    private readonly settled: ReadonlyMap<string, WordSplit> | null,
  ) {}

  parseAll(): ShellCommand[] {
    // PowerShell also reads typographic quotes as quotes.
    if (/[\u2018-\u201e]/.test(this.text)) unreadable();
    return this.parseList(false);
  }

  /** A double-quoted here-string's body: the commands of its substitutions. */
  scanExpansions(): { found: ShellCommand[]; dynamic: boolean } {
    while (this.pos < this.text.length) {
      const char = this.text[this.pos];
      if (char === '`') this.pos += 2;
      else if (char === '$') this.sawDynamic = this.dollar().dynamic || this.sawDynamic;
      else this.pos += 1;
    }
    return { found: this.found, dynamic: this.sawDynamic };
  }

  private parseList(inSubstitution: boolean): ShellCommand[] {
    const outerFound = this.found;
    this.found = [];
    const out: ShellCommand[] = [];
    let words: Word[] = [];
    let redirects: string[] = [];
    let statementStart = true;
    // A pipeline that read Env: (Get-ChildItem Env: | Remove-Item) hands its variables to the commands after it.
    let envPipeline = false;
    // One that held a computed word ($p | Remove-Item) or an Alias: or Function: item could hand on any path.
    let unknownPipeline = false;
    // & before the first word: a command, even when its name is a value.
    let called = false;
    let assigned: string[] = [];
    let targets: string[] = [];
    let begin = this.pos; // of the statement's pipeline
    const finish = (startsStatement: boolean, op = ''): void => {
      // The variables get what the whole pipeline gives: one word only when that is a string or a number alone.
      const alone = !called && ['', '\n', ';', ')', '}'].includes(op);
      const oneWord = alone && words.length === 1 && POWERSHELL_ONE_WORD.test(words[0].raw);
      if (!oneWord && targets.length > 0) {
        const listed = alone && POWERSHELL_LITERAL_LIST.test(this.text.slice(begin, this.pos - op.length));
        const option = alone && words.length === 1 && /^['"]--?[A-Za-z]/.test(words[0].raw);
        for (const target of targets) this.hold(target, listed ? 'several' : option ? 'option' : 'array');
      }
      if (oneWord) assigned = assigned.map((name) => settingName(`${name}=${words[0].text}`, name));
      targets = [];
      const expression = statementStart && !called && powerShellExpression(words);
      if (!expression && words.some((word) => word.mixed)) unreadable();
      const built = expression ? onlyEnvironment([], [], redirects) : buildCommands(words, redirects, 'powershell', this.depth);
      if (envPipeline) {
        for (const command of built) if (POWERSHELL_ITEM_CHANGES.has(command.argv[0])) command.unsets.push('*');
      }
      if (built.some((command) => command.argv.some((arg) => POWERSHELL_VARIABLE_SETTER.test(arg)))) this.hold('*', 'array');
      const changesItems = built.some((command) => POWERSHELL_ITEM_CHANGES.has(command.argv[0]));
      if ((unknownPipeline || this.unknownLocation) && changesItems) unreadable();
      if (unknownPipeline && built.some((command) => POWERSHELL_LOCATIONS.has(command.argv[0]))) unreadable();
      // After cd $p every relative item path could be in Env: ($p = 'Env:'; cd $p; Remove-Item GH_TOKEN).
      if (built.some((command) => POWERSHELL_LOCATIONS.has(command.argv[0])) && words.slice(1).some(powerShellComputed)) {
        this.unknownLocation = true;
      }
      if (words.some((word) => POWERSHELL_ENV_PATH.test(word.text))) envPipeline = true;
      if (words.some((word) => powerShellComputed(word) || POWERSHELL_CODE_PATH.test(word.text))) unknownPipeline = true;
      if (!['|', '{', '}'].includes(op)) {
        envPipeline = false;
        unknownPipeline = false;
      }
      out.push(...onlyEnvironment(assigned, [], []), ...built, ...this.found);
      this.found = [];
      words = [];
      redirects = [];
      statementStart = startsStatement;
      called = false;
      assigned = [];
    };
    for (;;) {
      if (words.length === 0 && statementStart && !called) {
        this.statementHead(assigned, targets);
        begin = this.pos;
      }
      const token = this.next();
      if (token.kind === 'end') {
        if (inSubstitution) unreadable();
        finish(true);
        break;
      }
      if (token.kind === 'op') {
        if (token.op === '&' && words.length === 0) {
          called = true; // the call operator
          continue;
        }
        // After a pipe, foreach and the like are cmdlet aliases, not keywords.
        finish(token.op !== '|', token.op);
        if (token.op === ')') {
          if (!inSubstitution) unreadable();
          break;
        }
        continue;
      }
      if (token.kind === 'redirect') {
        if (token.op === '>&') continue;
        const target = this.next();
        if (target.kind !== 'word') unreadable();
        redirects.push(target.word.text);
        continue;
      }
      const word = token.word;
      if (words.length === 0 && statementStart && !word.quoted && POWERSHELL_KEYWORDS.has(word.text.toLowerCase())) {
        unreadable();
      }
      words.push(word);
    }
    this.found = outerFound;
    return out;
  }

  /**
   * What starts a statement before its pipeline: assignments ($x = ...; targets in Env: go to assigned, the shell's own
   * variables to targets), $i++ and the like, return, throw and exit, and control flow (if (...), foreach ($x in ...),
   * else, try, ...), whose conditions' commands go to found.
   */
  private statementHead(assigned: string[], targets: string[]): void {
    for (;;) {
      this.skipBlanks();
      const assignment = this.sticky(POWERSHELL_ASSIGNMENT) ?? this.sticky(POWERSHELL_STEP);
      if (assignment) {
        const written = assignment.slice(1).find((group) => group !== undefined) ?? '';
        const target = powerShellTarget(written);
        const name = written.slice(written.indexOf(':') + 1).toLowerCase();
        if (target !== null) assigned.push(target);
        else if (/[\w}\s]=$/.test(assignment[0])) targets.push(name);
        else this.hold(name, 'array'); // += and the like, ++ and --
        continue;
      }
      const condition = this.sticky(POWERSHELL_CONDITION) ?? this.sticky(POWERSHELL_FOREACH);
      if (condition) {
        // A condition holding another could nest without end.
        if (this.inCondition) unreadable();
        this.inCondition = true;
        const begin = this.pos;
        this.found.push(...this.parseList(true));
        this.inCondition = false;
        const [, loopName] = condition;
        if (loopName && !POWERSHELL_ONE_WORD_LIST.test(this.text.slice(begin, this.pos - 1))) this.hold(loopName.toLowerCase(), 'array');
      } else if (!this.sticky(POWERSHELL_BLOCK_WORDS) && !this.sticky(POWERSHELL_FLOW_WORDS)) {
        return;
      }
    }
  }

  private hold(name: string, splits: WordSplit): void {
    this.lists.set(name, eitherSplit(this.lists.get(name), splits) ?? splits);
  }

  private sticky(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.pos;
    const match = pattern.exec(this.text);
    if (match) this.pos = pattern.lastIndex;
    return match;
  }

  private skipBlanks(): void {
    const text = this.text;
    for (;;) {
      const char = text[this.pos] ?? '';
      // PowerShell's whitespace includes Unicode spaces (git\u00a0push is git push).
      if (/[^\S\r\n]/.test(char)) {
        this.pos += 1;
      } else if (char === '`' && /[^\S\r]/.test(text[this.pos + 1] ?? '')) {
        this.pos += 2;
      } else if (char === '`' && text[this.pos + 1] === '\r' && text[this.pos + 2] === '\n') {
        this.pos += 3;
      } else if (char === '#') {
        while (this.pos < text.length && text[this.pos] !== '\n') this.pos += 1;
      } else if (char === '<' && text[this.pos + 1] === '#') {
        const close = text.indexOf('#>', this.pos + 2);
        if (close < 0) unreadable();
        this.pos = close + 2;
      } else {
        return;
      }
    }
  }

  private next(): Token {
    const text = this.text;
    this.skipBlanks();
    // A list with a blank at a comma passes its elements as words, over line ends too (`main, feature`).
    const listed = text[this.pos] === ',';
    while (listed && /[,\s]/.test(text[this.pos] ?? '')) {
      this.pos += 1;
      this.skipBlanks();
    }
    if (this.pos >= text.length) return { kind: 'end' };
    if (text[this.pos] === '\r') {
      // A lone carriage return ends a statement too.
      this.pos += text[this.pos + 1] === '\n' ? 2 : 1;
      return { kind: 'op', op: '\n' };
    }
    const op = POWERSHELL_OPS.find((candidate) => text.startsWith(candidate, this.pos));
    if (op) {
      this.pos += op.length;
      return { kind: 'op', op };
    }
    if (text[this.pos] === '>') return this.redirectOperator('');
    if (text[this.pos] === '<') unreadable(); // reserved in PowerShell
    if (text.startsWith('--%', this.pos)) unreadable(); // stop-parsing: the rest goes through unread
    const word = this.readWord(listed);
    if (word.raw === '') unreadable();
    if (/^(\d|\*)$/.test(word.raw) && text[this.pos] === '>') return this.redirectOperator(word.raw);
    return { kind: 'word', word };
  }

  private redirectOperator(fd: string): Token {
    const op = this.text.startsWith('>>', this.pos) ? '>>' : '>';
    this.pos += op.length;
    if (op === '>' && /^&\d/.test(this.text.slice(this.pos, this.pos + 2))) {
      this.pos += 2;
      return { kind: 'redirect', op: '>&', fd };
    }
    return { kind: 'redirect', op, fd };
  }

  /** listed: a comma with a blank stood before the word. */
  private readWord(listed: boolean): Word {
    const text = this.text;
    const start = this.pos;
    let value = '';
    let dynamic = false;
    let quoted = false;
    let shape = ''; // unquoted characters, as in BashParser.readWord
    const groupsBefore = this.groups.length;
    // Where the word or, after a comma, its list's next element starts; whole: that element is a string or a group.
    let element = start;
    let whole = false;
    while (this.pos < text.length) {
      const char = text[this.pos];
      if (char === '<' && text[this.pos + 1] === '#') unreadable(); // text here, not a comment
      if (/\s/.test(char) || ';|&{})<>'.includes(char)) break;
      if (char === ',' && /^,(?:`?\s|$)/.test(text.slice(this.pos, this.pos + 3))) break;
      // A string or group ends its word, unless a member, an index or a comma follows: "git"push is git push.
      if (whole && !'.[,'.includes(char)) break;
      whole = this.pos === element && /^(?:['"(]|[$@]\(|@['"])/.test(text.slice(this.pos, this.pos + 2));
      if (char === ',') element = this.pos + 1;
      if (char === '.' && this.pos === element && /['"$]/.test(text[this.pos + 1] ?? '')) {
        value += char; // .$x is a dot, then $x
        this.pos += 1;
        break;
      }
      const after = text[this.pos + 1] ?? '';
      // A hashtable runs each entry's value as a statement (@{ a = git push }).
      if (char === '@' && after === '{') unreadable();
      const hereString = char === '@' && this.pos === start && (after === "'" || after === '"');
      const splat = char === '@' && this.pos === start && /[A-Za-z_]/.test(after);
      if (/[^`'"@($]/.test(char) || (char === '@' && !hereString && !splat && after !== '(')) {
        value += char;
        shape += char;
        this.pos += 1;
        continue;
      }
      shape += '\0';
      if (splat) {
        // @name splats an array's values as arguments.
        const begin = this.pos;
        this.pos += 1;
        while (/[A-Za-z0-9_:]/.test(text[this.pos] ?? '')) this.pos += 1;
        value += text.slice(begin, this.pos);
        dynamic = true;
        continue;
      }
      if (char === '`') {
        const escaped = text[this.pos + 1];
        if (escaped === undefined) unreadable();
        if (escaped === '\n' || escaped === '\r') break; // a line continuation
        value += escaped;
        quoted = true;
        this.pos += 2;
        continue;
      }
      if (char === "'") {
        value += this.singleQuoted();
        quoted = true;
        continue;
      }
      if (char === '"') {
        const part = this.doubleQuoted();
        value += part.text;
        dynamic ||= part.dynamic;
        quoted = true;
        continue;
      }
      if (hereString) {
        const part = this.hereString();
        value += part.text;
        dynamic ||= part.dynamic;
        quoted = true;
        continue;
      }
      if (char === '(' || (char === '@' && text[this.pos + 1] === '(')) {
        // After other text, ( calls a method ($ExecutionContext.InvokeCommand.ExpandString('...'), $block.Invoke()),
        // which can run code from a string.
        if (this.pos > start) unreadable();
        // (...) and @(...) run their pipelines like $(...).
        const begin = this.pos;
        this.pos += char === '@' ? 2 : 1;
        this.found.push(...this.nested());
        value += text.slice(begin, this.pos);
        dynamic = true;
        continue;
      }
      const part = this.dollar();
      value += part.text;
      dynamic ||= part.dynamic;
    }
    // PowerShell resolves wildcards in command paths, and pwsh expands them for native commands off Windows.
    if (/[*?]|\[[^\]]+\]/.test(shape)) dynamic = true;
    POWERSHELL_LIST_GOES_ON.lastIndex = this.pos;
    const mixed = shape.includes(',') && (listed || POWERSHELL_LIST_GOES_ON.test(text));
    let bare = '';
    let from = start;
    for (const [begin, end] of this.groups.slice(groupsBefore)) {
      bare += text.slice(from, begin);
      from = end;
    }
    bare += text.slice(from, this.pos);
    if (POWERSHELL_GLUED.test(bare)) unreadable();
    if (/^(?:'[^']*'|"[^"]*")[.[]/.test(bare)) return { text: value, raw: text.slice(start, this.pos), dynamic: true, splits: 'array', parts: [value], quoted, bare, mixed };
    const splits = /^@[A-Za-z_(]/.test(bare) ? 'several' : POWERSHELL_ARRAY.test(bare) ? this.variableSplit(bare) : null;
    return { text: value, raw: text.slice(start, this.pos), dynamic, splits, parts: splits === 'array' ? [value] : [], quoted, bare, mixed };
  }

  /** How a value that is a whole word may split: not at all for a variable alone that the line gives no list. */
  private variableSplit(bare: string): WordSplit | null {
    const [, scope, name] = /^\$\{?(?:(\w+):)?(\w+)\}?$/.exec(bare) ?? [];
    if (!this.settled || !name || (scope && !POWERSHELL_SCOPES.has(scope.toLowerCase()))) return 'array';
    return eitherSplit(this.settled.get(name.toLowerCase()), this.settled.get('*'));
  }

  private singleQuoted(): string {
    const text = this.text;
    let value = '';
    this.pos += 1;
    for (;;) {
      if (this.pos >= text.length) unreadable();
      const char = text[this.pos];
      if (char === "'") {
        if (text[this.pos + 1] !== "'") {
          this.pos += 1;
          return value;
        }
        this.pos += 1;
      }
      value += char;
      this.pos += 1;
    }
  }

  private doubleQuoted(): { text: string; dynamic: boolean } {
    const text = this.text;
    let value = '';
    let dynamic = false;
    this.pos += 1;
    for (;;) {
      if (this.pos >= text.length) unreadable();
      const char = text[this.pos];
      if (char === '"') {
        if (text[this.pos + 1] !== '"') {
          this.pos += 1;
          return { text: value, dynamic };
        }
        value += '"';
        this.pos += 2;
      } else if (char === '`') {
        value += this.escape();
      } else if (char === '$') {
        const part = this.dollar();
        value += part.text;
        dynamic ||= part.dynamic;
      } else {
        value += char;
        this.pos += 1;
      }
    }
  }

  /** A backtick escape in a double-quoted string; `u{2d} spells any character, so it is decoded. */
  private escape(): string {
    const text = this.text;
    const escaped = text[this.pos + 1];
    if (escaped === undefined) unreadable();
    if (escaped === 'u' && text[this.pos + 2] === '{') {
      const close = text.indexOf('}', this.pos + 3);
      const hex = close < 0 ? '' : text.slice(this.pos + 3, close);
      if (!/^[0-9A-Fa-f]{1,6}$/.test(hex) || parseInt(hex, 16) > 0x10ffff) unreadable();
      this.pos = close + 1;
      return String.fromCodePoint(parseInt(hex, 16));
    }
    this.pos += 2;
    return Object.hasOwn(POWERSHELL_ESCAPES, escaped) ? POWERSHELL_ESCAPES[escaped] : escaped;
  }

  /** @'...'@ and @"..."@: the body runs from the next line to a line starting with '@ or "@. */
  private hereString(): { text: string; dynamic: boolean } {
    const text = this.text;
    const quote = text[this.pos + 1];
    let index = this.pos + 2;
    while (text[index] === ' ' || text[index] === '\t') index += 1;
    if (text[index] === '\r') index += 1;
    if (text[index] !== '\n') unreadable();
    const closing = new RegExp(`\\r?\\n${quote}@`, 'g');
    closing.lastIndex = index;
    const match = closing.exec(text);
    if (!match) unreadable();
    const body = text.slice(index + 1, Math.max(index + 1, match.index));
    this.pos = match.index + match[0].length;
    if (quote === "'") return { text: body, dynamic: false };
    const scanned = new PowerShellParser(body, this.depth, this.lists, this.settled).scanExpansions();
    this.found.push(...scanned.found);
    return { text: body, dynamic: scanned.dynamic };
  }

  private dollar(): { text: string; dynamic: boolean } {
    const text = this.text;
    const begin = this.pos;
    const after = text[this.pos + 1] ?? '';
    if (after === '(') {
      this.pos += 2;
      this.found.push(...this.nested());
    } else if (after === '{') {
      const close = text.indexOf('}', this.pos + 2);
      if (close < 0) unreadable();
      this.pos = close + 1;
    } else if (/[A-Za-z0-9_?^$:]/.test(after)) {
      this.pos += 2;
      while (/[A-Za-z0-9_:]/.test(text[this.pos] ?? '')) this.pos += 1;
    } else {
      this.pos += 1;
      return { text: '$', dynamic: false };
    }
    return { text: text.slice(begin, this.pos), dynamic: true };
  }

  private nested(): ShellCommand[] {
    if (this.depth >= 1) unreadable();
    const begin = this.pos;
    this.depth += 1;
    const inner = this.parseList(true);
    this.depth -= 1;
    this.groups.push([begin, this.pos - 1]);
    return inner;
  }
}

// ---------- cmd ----------

const CMD_OPS = ['&&', '||', '&', '|', '(', ')', '\n'];
const CMD_COMPARISONS = new Set(['==', 'equ', 'neq', 'lss', 'leq', 'gtr', 'geq']);
const CMD_IF_TESTS = new Set(['exist', 'defined', 'errorlevel', 'cmdextversion']);

class CmdParser {
  private pos = 0;
  /** A for loop was read: %i is its variable, not text. */
  private looped = false;

  constructor(private readonly text: string, private readonly depth: number) {}

  parseAll(): ShellCommand[] {
    const out: ShellCommand[] = [];
    let words: Word[] = [];
    let redirects: string[] = [];
    let groups = 0;
    const finish = (): void => {
      out.push(...buildCommands(words, redirects, 'cmd', this.depth));
      words = [];
      redirects = [];
    };
    for (;;) {
      const token = this.next();
      if (token.kind === 'end') {
        if (groups > 0) unreadable();
        finish();
        return out;
      }
      if (token.kind === 'op') {
        finish();
        // Blocks: `if exist x (git push) else (echo no)`.
        if (token.op === '(') {
          groups += 1;
        } else if (token.op === ')') {
          if (groups === 0) unreadable();
          groups -= 1;
        }
        continue;
      }
      if (token.kind === 'redirect') {
        if (token.op.endsWith('&')) continue; // 2>&1 duplicates a descriptor
        const target = this.word();
        if (token.op !== '<') redirects.push(target.text);
        continue;
      }
      const word = token.word;
      if (words.length === 0 && !word.quoted) {
        const keyword = word.text.replace(/^@+/, '').toLowerCase();
        if (keyword === 'if') {
          this.ifHeader();
          continue;
        }
        if (keyword === 'for') {
          this.forHeader();
          continue;
        }
        if (keyword === 'else') continue;
      }
      words.push(word);
    }
  }

  private word(): Word {
    const token = this.next();
    if (token.kind !== 'word') unreadable();
    return token.word;
  }

  /** `if [/i] [not] condition`: what follows is the command. */
  private ifHeader(): void {
    let current = this.word();
    if (current.text.toLowerCase() === '/i') current = this.word();
    if (current.text.toLowerCase() === 'not') current = this.word();
    if (CMD_IF_TESTS.has(current.text.toLowerCase())) {
      this.word();
      return;
    }
    if (current.text.includes('==')) {
      if (current.text.endsWith('==')) this.word();
      return;
    }
    const operator = this.word().text.toLowerCase();
    if (CMD_COMPARISONS.has(operator)) {
      this.word();
      return;
    }
    if (!operator.startsWith('==')) unreadable();
  }

  /** `for [options] %%v in (set) do`: what follows is the command. A /f set that is a command isn't read. */
  private forHeader(): void {
    this.looped = true;
    let overOutput = false;
    for (;;) {
      const current = this.word().text.toLowerCase();
      if (current === '/f') overOutput = true;
      if (current === 'in') break;
    }
    const open = this.next();
    if (open.kind !== 'op' || open.op !== '(') unreadable();
    let first = true;
    for (;;) {
      const token = this.next();
      if (token.kind === 'op' && token.op === ')') break;
      if (token.kind !== 'word') unreadable();
      // The decoded text: ^' quotes as well as '. A computed set could be a command too.
      if (first && overOutput && (/^['`]/.test(token.word.text) || token.word.dynamic)) unreadable();
      first = false;
    }
    if (this.word().text.toLowerCase() !== 'do') unreadable();
  }

  private next(): Token {
    const text = this.text;
    for (;;) {
      const char = text[this.pos];
      if (char === ' ' || char === '\t' || char === '\r') this.pos += 1;
      else if (char === '^' && /[ \t\n]/.test(text[this.pos + 1] ?? '')) this.pos += 2;
      else break;
    }
    if (this.pos >= text.length) return { kind: 'end' };
    const op = CMD_OPS.find((candidate) => text.startsWith(candidate, this.pos));
    if (op) {
      this.pos += op.length;
      return { kind: 'op', op };
    }
    if (text[this.pos] === '>' || text[this.pos] === '<') return this.redirectOperator('');
    const word = this.readWord();
    if (word.raw === '') unreadable();
    if (/^\d$/.test(word.raw) && (text[this.pos] === '>' || text[this.pos] === '<')) return this.redirectOperator(word.raw);
    return { kind: 'word', word };
  }

  private redirectOperator(fd: string): Token {
    const text = this.text;
    const op = text.startsWith('>>', this.pos) ? '>>' : text[this.pos];
    this.pos += op.length;
    if (text[this.pos] === '&' && /\d/.test(text[this.pos + 1] ?? '')) {
      this.pos += 2;
      return { kind: 'redirect', op: `${op}&`, fd };
    }
    return { kind: 'redirect', op, fd };
  }

  private readWord(): Word {
    const text = this.text;
    const start = this.pos;
    let value = '';
    let dynamic = false;
    let quoted = false;
    while (this.pos < text.length) {
      const char = text[this.pos];
      if (' \t\r\n&|()<>'.includes(char)) break;
      if (char === '^') {
        const escaped = text[this.pos + 1];
        if (escaped === undefined) unreadable();
        if (escaped === ' ' || escaped === '\t') break; // cmd drops the caret, and the program splits at the blank
        if (escaped !== '\n') value += escaped;
        quoted = true;
        this.pos += 2;
        continue;
      }
      if (char === '"') {
        const close = text.indexOf('"', this.pos + 1);
        if (close < 0) unreadable();
        // \" is a quote character to the program, whose words then start and end elsewhere than cmd's.
        if (text[this.pos - 1] === '\\' || text[close - 1] === '\\') unreadable();
        const part = text.slice(this.pos + 1, close);
        // %VAR% expands inside quotes too.
        for (let index = this.pos + 1; index < close; index += 1) if (text[index] === '%') this.percent(index);
        if (/[%!]/.test(part)) dynamic = true;
        value += part;
        this.pos = close + 1;
        quoted = true;
        continue;
      }
      if (char === '%') this.percent(this.pos);
      if (char === '%' || char === '!') dynamic = true;
      value += char;
      this.pos += 1;
    }
    const pasted = (this.looped && /%~?[A-Za-z$]/.test(value)) || /![^!\s:]+(?::[^!]*)?!/.test(value);
    return { text: value, raw: text.slice(start, this.pos), dynamic, splits: pasted ? 'several' : null, parts: [], quoted };
  }

  /**
   * A % at index: a for variable (%i, %%i, %~nxi) is a value. %NAME% expands before cmd splits the line, so its value
   * could add & or | and run commands the policy never sees; with a closing % ahead the line isn't read. (!NAME!
   * expands after the split and stays a value.)
   */
  private percent(index: number): void {
    if (/^%%?(~[A-Za-z$:]*)?[A-Za-z](?![A-Za-z0-9_%]|:[^%]*%)/.test(this.text.slice(index))) return; // %D:~0,9% is part of D
    if (this.text.includes('%', index + 1)) unreadable();
  }
}
