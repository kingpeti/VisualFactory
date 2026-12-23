import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { type ShellCommand, splitCommands } from './shellCommands.ts';

interface Row {
  name: string;
  line: string;
  /** Each command in order, partially matched; null: the line can't be read. */
  expected: Partial<ShellCommand>[] | null;
}

const encoded = (text: string): string => Buffer.from(text, 'utf16le').toString('base64');
const commitHeredoc = [
  'git commit -m "$(cat <<\'EOF\'',
  'fix(server): don\'t drop the "quoted" (parens) part',
  '',
  '- also $(rm -rf x) and `id` stay data',
  'EOF',
  ')"',
].join('\n');

const bashRows: Row[] = [
  {
    name: 'every separator',
    line: 'a; b && c || d | e |& f & g',
    expected: [{ argv: ['a'] }, { argv: ['b'] }, { argv: ['c'] }, { argv: ['d'] }, { argv: ['e'] }, { argv: ['f'] }, { argv: ['g'] }],
  },
  { name: 'newlines', line: 'npm test\nnpm run build', expected: [{ argv: ['npm', 'test'] }, { argv: ['npm', 'run', 'build'] }] },
  { name: 'subshell', line: '(cd web && make)', expected: [{ argv: ['cd', 'web'] }, { argv: ['make'] }] },
  { name: 'group', line: '{ echo a; git push; }', expected: [{ argv: ['echo', 'a'] }, { argv: ['git', 'push'] }] },
  {
    name: 'if keywords',
    line: 'if git diff --quiet; then echo clean; elif true; then :; else git stash; fi',
    expected: [
      { argv: ['git', 'diff', '--quiet'] }, { argv: ['echo', 'clean'] }, { argv: ['true'] }, { argv: [':'] },
      { argv: ['git', 'stash'] },
    ],
  },
  {
    name: 'for header',
    line: 'for f in a b; do rm "$f"; done',
    expected: [{ argv: [], assigns: ['f'] }, { argv: ['rm', '$f'], dynamic: [false, true] }],
  },
  {
    name: 'for header substitution runs',
    line: 'for f in $(git ls-files); do echo "$f"; done',
    expected: [{ argv: [], assigns: ['f'] }, { argv: ['git', 'ls-files'] }, { argv: ['echo', '$f'] }],
  },
  { name: 'for assigns a guarded name', line: 'for HOME in /tmp/x; do git status; done', expected: [{ argv: [], assigns: ['HOME'] }, { argv: ['git', 'status'] }] },
  { name: 'for over a code variable', line: 'for PROMPT_COMMAND in x; do :; done', expected: null },
  { name: 'while and until', line: 'while true; do sleep 1; done; until false; do :; done', expected: [{ argv: ['true'] }, { argv: ['sleep', '1'] }, { argv: ['false'] }, { argv: [':'] }] },
  { name: 'negation', line: '! git push', expected: [{ argv: ['git', 'push'] }] },
  {
    name: 'test brackets keep their operators',
    line: '[[ -f a && -d b ]] && git push',
    expected: [{ argv: ['[[', '-f', 'a', '&&', '-d', 'b', ']]'] }, { argv: ['git', 'push'] }],
  },
  {
    name: 'single, double and ANSI-C quotes',
    line: 'echo \'a  b\' "c \\"d\\" \\$e" $\'f\\tg\'',
    expected: [{ argv: ['echo', 'a  b', 'c "d" $e', 'f\tg'], dynamic: [false, false, false, false] }],
  },
  { name: 'line continuation', line: 'git commit \\\n  -m "x"', expected: [{ argv: ['git', 'commit', '-m', 'x'] }] },
  { name: 'comment', line: 'ls # && git push', expected: [{ argv: ['ls'] }] },
  { name: 'hash inside a word', line: 'echo a#b', expected: [{ argv: ['echo', 'a#b'] }] },
  {
    name: 'Windows paths in quotes',
    line: 'cat "C:\\Users\\pat\\notes.txt" \'D:\\work\\x\'',
    expected: [{ argv: ['cat', 'C:\\Users\\pat\\notes.txt', 'D:\\work\\x'] }],
  },
  {
    name: 'argv[0] normalized',
    line: '"C:\\Program Files\\Git\\cmd\\Git.EXE" status; /usr/bin/npm.cmd test; ./Run.BAT',
    expected: [{ argv: ['git', 'status'] }, { argv: ['npm', 'test'] }, { argv: ['run'] }],
  },
  {
    name: 'heredoc commit message stays one git command',
    line: commitHeredoc,
    expected: [
      { argv: ['git', 'commit', '-m', expect.stringContaining('$(cat <<')], dynamic: [false, false, false, true] },
      { argv: ['cat'] },
    ],
  },
  {
    name: 'heredoc to a file, then another command',
    line: "cat > notes.md <<'EOF'\n$(git push)\nEOF\ngit status",
    expected: [{ argv: ['cat'], redirects: ['notes.md'] }, { argv: ['git', 'status'] }],
  },
  {
    name: 'unquoted heredoc body substitutions run',
    line: 'cat <<EOF\nrun `git push` now\nEOF',
    expected: [{ argv: ['cat'] }, { argv: ['git', 'push'] }],
  },
  {
    name: 'tab-stripped heredoc',
    line: 'git commit -F - <<-EOF\n\tbody\n\tEOF\ngit push',
    expected: [{ argv: ['git', 'commit', '-F', '-'] }, { argv: ['git', 'push'] }],
  },
  {
    name: 'command substitution in double quotes',
    line: 'echo "$(touch x)"',
    expected: [{ argv: ['echo', '$(touch x)'], dynamic: [false, true] }, { argv: ['touch', 'x'] }],
  },
  {
    name: 'backticks',
    line: 'ls `rm -rf x`',
    expected: [{ argv: ['ls', '`rm -rf x`'], dynamic: [false, true] }, { argv: ['rm', '-rf', 'x'] }],
  },
  {
    name: 'process substitution',
    line: 'diff <(git show a:f) <(git show b:f)',
    expected: [
      { argv: ['diff', '<(git show a:f)', '<(git show b:f)'], dynamic: [false, true, true] },
      { argv: ['git', 'show', 'a:f'] },
      { argv: ['git', 'show', 'b:f'] },
    ],
  },
  { name: 'output process substitution', line: 'ls >(tee x)', expected: [{ argv: ['ls', '>(tee x)'] }, { argv: ['tee', 'x'] }] },
  { name: 'arithmetic is not a command', line: 'echo $((1 + (2 * 3)))', expected: [{ argv: ['echo', '$((1 + (2 * 3)))'], dynamic: [false, true] }] },
  { name: 'variables are dynamic', line: 'git push origin "$BRANCH" ${REF}', expected: [{ argv: ['git', 'push', 'origin', '$BRANCH', '${REF}'], dynamic: [false, false, false, true, true] }] },
  {
    name: 'leading assignments',
    line: 'GH_TOKEN=x GIT_ASKPASS="a b" git push',
    expected: [{ argv: ['git', 'push'], assigns: ['GH_TOKEN', 'GIT_ASKPASS'] }],
  },
  {
    name: 'assignment alone, its substitution split',
    line: 'REF=$(git rev-parse HEAD)',
    expected: [{ argv: [], assigns: ['REF'] }, { argv: ['git', 'rev-parse', 'HEAD'] }],
  },
  { name: 'env -u', line: 'env -u GH_TOKEN git push', expected: [{ argv: ['git', 'push'], unsets: ['GH_TOKEN'], assigns: [] }] },
  {
    name: 'env options and assignments',
    line: 'env -i --unset=GITHUB_TOKEN GIT_CONFIG_COUNT=1 git push',
    expected: [{ argv: ['git', 'push'], unsets: ['GITHUB_TOKEN', '*'], assigns: ['GIT_CONFIG_COUNT'] }],
  },
  // Clearing the environment drops GIT_CONFIG_* and GH_* too: '*' stands for every variable.
  { name: 'env - clears the environment', line: 'env - git push origin "$B"', expected: [{ argv: ['git', 'push', 'origin', '$B'], unsets: ['*'] }] },
  { name: 'env --ignore-environment', line: 'env --ignore-environment gh pr list', expected: [{ argv: ['gh', 'pr', 'list'], unsets: ['*'] }] },
  { name: 'exec -c clears the environment', line: 'exec -c gh pr list', expected: [{ argv: ['gh', 'pr', 'list'], unsets: ['*'] }] },
  { name: 'sudo resets the environment', line: 'sudo git push origin "$B"', expected: [{ argv: ['git', 'push', 'origin', '$B'], unsets: ['*'] }] },
  { name: 'sudo -E keeps it', line: 'sudo -E git push', expected: [{ argv: ['git', 'push'], unsets: [] }] },
  { name: 'read targets assign', line: 'read -r GH_CONFIG_DIR <<< /tmp/x', expected: [{ argv: ['read', '-r', 'GH_CONFIG_DIR'], assigns: ['GH_CONFIG_DIR'] }] },
  { name: 'read without a name sets REPLY', line: 'read -p "name? "', expected: [{ assigns: ['REPLY'] }] },
  { name: 'printf -v assigns', line: 'printf -v GH_CONFIG_DIR %s /tmp/x', expected: [{ assigns: ['GH_CONFIG_DIR'] }] },
  { name: 'mapfile assigns', line: 'mapfile -t lines < list.txt', expected: [{ assigns: ['lines'] }] },
  {
    name: 'xargs adds its input as a computed argument',
    line: 'echo merge 7 | xargs gh pr',
    expected: [{ argv: ['echo', 'merge', '7'] }, { argv: ['gh', 'pr', ''], dynamic: [false, false, true] }],
  },
  {
    name: 'xargs -I marks the replaced words',
    line: 'echo merge | xargs -I{} gh pr {} 7',
    expected: [{ argv: ['echo', 'merge'] }, { argv: ['gh', 'pr', '{}', '7'], dynamic: [false, false, true, false] }],
  },
  { name: 'named descriptor redirect', line: '{fd}>/dev/null gh pr merge 7', expected: [{ argv: ['gh', 'pr', 'merge', '7'], redirects: ['/dev/null'] }] },
  { name: 'named descriptor closed', line: '{fd}>&- git push origin main', expected: [{ argv: ['git', 'push', 'origin', 'main'], redirects: [] }] },
  { name: 'CRLF line endings are dropped', line: 'git push origin main\r\ngit status\r', expected: [{ argv: ['git', 'push', 'origin', 'main'] }, { argv: ['git', 'status'] }] },
  {
    name: 'CRLF heredoc commit message',
    line: "git commit -m \"$(cat <<'EOF'\r\nfix: x\r\nEOF\r\n)\"",
    expected: [{ argv: ['git', 'commit', '-m', "$(cat <<'EOF'\nfix: x\nEOF\n)"] }, { argv: ['cat'] }],
  },
  { name: 'integer counters in arithmetic', line: 'n=0; for i in 1 2; do n=$((n + i)); done', expected: [{ assigns: ['n'] }, { assigns: ['i'] }, { assigns: ['n'] }] },
  {
    name: 'stacked wrappers',
    line: 'sudo -u root nohup timeout -s KILL 30 nice -n 5 time -p exec git push',
    expected: [{ argv: ['git', 'push'], dynamic: [false, false] }],
  },
  { name: 'command -p is a wrapper', line: 'command -p git push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'command -v is not', line: 'command -v git', expected: [{ argv: ['command', '-v', 'git'] }] },
  { name: 'xargs', line: 'git branch | xargs -0 -n1 -I{} git branch -D {}', expected: [{ argv: ['git', 'branch'] }, { argv: ['git', 'branch', '-D', '{}'] }] },
  { name: 'winpty', line: 'winpty -Xallow-non-tty git push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'setsid and stdbuf', line: 'setsid -f stdbuf -o0 git push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'globs are dynamic', line: 'rm -f dist/*.js "*.md" src/[ab].ts', expected: [{ argv: ['rm', '-f', 'dist/*.js', '*.md', 'src/[ab].ts'], dynamic: [false, false, true, false, true] }] },
  { name: 'git reflog braces are no expansion', line: 'git log HEAD@{1}..main', expected: [{ argv: ['git', 'log', 'HEAD@{1}..main'] }] },
  { name: 'sudo assignments', line: 'sudo GH_TOKEN=x git push', expected: [{ argv: ['git', 'push'], assigns: ['GH_TOKEN'] }] },
  { name: 'wrapper alone stays', line: 'env', expected: [{ argv: ['env'] }] },
  {
    name: 'export and unset',
    line: 'export GH_TOKEN=abc GIT_ASKPASS; unset GITHUB_TOKEN; export -n GH_CONFIG_DIR',
    expected: [
      { argv: ['export', 'GH_TOKEN=abc', 'GIT_ASKPASS'], assigns: ['GH_TOKEN', 'GIT_ASKPASS'] },
      { argv: ['unset', 'GITHUB_TOKEN'], unsets: ['GITHUB_TOKEN'] },
      { argv: ['export', '-n', 'GH_CONFIG_DIR'], unsets: ['GH_CONFIG_DIR'] },
    ],
  },
  { name: 'bash -lc', line: 'bash -lc "git push"', expected: [{ argv: ['git', 'push'] }] },
  { name: 'sh -c with options', line: 'sh -e -o pipefail -c \'git fetch; git push\'', expected: [{ argv: ['git', 'fetch'] }, { argv: ['git', 'push'] }] },
  {
    name: 'outer environment reaches the inner commands',
    line: 'GH_TOKEN=x bash -c "gh api user" > out.txt',
    expected: [{ argv: ['gh', 'api', 'user'], assigns: ['GH_TOKEN'], redirects: ['out.txt'] }],
  },
  { name: 'shell running a script stays', line: 'bash ./deploy.sh', expected: [{ argv: ['bash', './deploy.sh'] }] },
  { name: 'cmd /d /c', line: 'cmd /d /c "git push"', expected: [{ argv: ['git', 'push'] }] },
  { name: 'cmd //c from Git Bash', line: 'cmd.exe //c "git status & git push"', expected: [{ argv: ['git', 'status'] }, { argv: ['git', 'push'] }] },
  { name: 'pwsh -NoProfile -c', line: 'pwsh -NoProfile -c "Get-Item x; git push"', expected: [{ argv: ['get-item', 'x'] }, { argv: ['git', 'push'] }] },
  {
    name: 'powershell -Command prefix and value options',
    line: 'powershell.exe -nop -ExecutionPolicy Bypass -comm git push',
    expected: [{ argv: ['git', 'push'] }],
  },
  { name: '-EncodedCommand', line: `pwsh -NoProfile -EncodedCommand ${encoded('git push origin main')}`, expected: [{ argv: ['git', 'push', 'origin', 'main'] }] },
  { name: '-ec', line: `powershell -ec ${encoded('git push origin main')}`, expected: [{ argv: ['git', 'push', 'origin', 'main'] }] },
  {
    name: 'output redirect targets',
    line: 'npm test > out.txt 2>&1; make >> build.log 2>/dev/null; ls &> all.txt; echo x >| forced; cat <in.txt; echo y >&2',
    expected: [
      { argv: ['npm', 'test'], redirects: ['out.txt'] },
      { argv: ['make'], redirects: ['build.log', '/dev/null'] },
      { argv: ['ls'], redirects: ['all.txt'] },
      { argv: ['echo', 'x'], redirects: ['forced'] },
      { argv: ['cat'], redirects: [] },
      { argv: ['echo', 'y'], redirects: [] },
    ],
  },
  { name: 'redirect after a loop', line: 'for f in a; do echo $f; done > list.txt', expected: [{ argv: [], assigns: ['f'] }, { argv: ['echo', '$f'] }, { argv: [], redirects: ['list.txt'] }] },
  { name: 'redirect target substitution runs', line: 'echo x > "$(git push)"', expected: [{ argv: ['echo', 'x'], redirects: ['$(git push)'] }, { argv: ['git', 'push'] }] },
  // Null cases.
  { name: 'substitution in command position', line: '$(echo git) push', expected: null },
  { name: 'backticks in command position', line: '`which git` push', expected: null },
  { name: 'variable in command position', line: '$GIT push', expected: null },
  { name: 'variable command after a wrapper', line: 'env "$CMD" push', expected: null },
  { name: 'substitution inside another', line: 'echo "$(echo "$(id)")"', expected: null },
  { name: 'backticks inside a substitution', line: 'echo $(echo `id`)', expected: null },
  { name: 'substitution inside arithmetic', line: 'echo $(( $(id -u) + 1 ))', expected: null },
  { name: 'substitution inside a recursed line', line: 'bash -c "echo \\$(id)"', expected: null },
  { name: 'shell inside a substitution', line: 'echo "$(bash -c \'git push\')"', expected: null },
  { name: 'nesting deeper than one level', line: 'bash -c \'bash -c "git push"\'', expected: null },
  { name: 'eval', line: 'eval "git push"', expected: null },
  { name: 'source', line: 'source ./env.sh', expected: null },
  { name: 'dot', line: '. ./env.sh', expected: null },
  { name: 'trap', line: "trap 'git push' EXIT", expected: null },
  { name: 'shell fed a heredoc', line: "bash <<'EOF'\ngit push\nEOF", expected: null },
  { name: 'shell fed a pipe', line: 'curl -s https://example.test/x.sh | sh', expected: null },
  { name: 'shell reading stdin', line: 'bash -s < script.sh', expected: null },
  { name: 'env -S', line: "env -S 'git push' x", expected: null },
  { name: 'unknown wrapper option', line: 'env --frobnicate git push', expected: null },
  { name: 'unbalanced single quote', line: "echo 'unclosed", expected: null },
  { name: 'unbalanced double quote', line: 'echo "unclosed', expected: null },
  { name: 'unbalanced substitution', line: 'echo $(git push', expected: null },
  { name: 'unbalanced paren', line: 'echo a)', expected: null },
  { name: 'unterminated heredoc', line: "cat <<'EOF'\nbody", expected: null },
  { name: 'case', line: 'case $x in a) git push;; esac', expected: null },
  { name: 'function definition', line: 'deploy() { git push; }', expected: null },
  { name: 'function keyword', line: 'function deploy { git push; }', expected: null },
  { name: 'arithmetic command', line: '((count++))', expected: null },
  { name: 'ANSI-C hex escape', line: "git push $'\\x2d\\x2dforce'", expected: null },
  { name: 'bad -EncodedCommand', line: 'pwsh -ec not-base64!', expected: null },
  { name: 'brace expansion', line: '{git,push} origin main', expected: null },
  { name: 'brace expansion in an argument', line: 'git {push,origin} main', expected: null },
  { name: 'glob in command position', line: '/usr/bin/g?t push', expected: null },
  { name: 'alias', line: 'alias ls=git', expected: null },
  { name: 'hash -p', line: 'hash -p /usr/bin/git ls', expected: null },
  { name: 'shell fed a heredoc through /dev/stdin', line: "bash /dev/stdin <<'EOF'\ngh pr merge 7\nEOF", expected: null },
  { name: 'shell fed a heredoc through /proc/self/fd/0', line: 'sh /proc/self/fd/0 <<EOF\ngit push origin main\nEOF', expected: null },
  { name: 'shell fed a pipe through /dev/stdin', line: "echo 'git push origin main' | bash /dev/stdin", expected: null },
  { name: 'shell running a process substitution', line: "bash <(echo 'gh pr merge 7')", expected: null },
  { name: 'carriage return inside a word', line: 'g\rh pr merge 7', expected: null },
  { name: 'time before an assignment', line: 'time CI=1 git push', expected: [{ argv: ['git', 'push'], assigns: ['CI'] }] },
  { name: 'time before a group and reserved words', line: 'time { git push; }; time -p -- ! git pull; time if a; then b; fi', expected: [{ argv: ['git', 'push'] }, { argv: ['git', 'pull'] }, { argv: ['a'] }, { argv: ['b'] }] },
  { name: 'time before a coprocess', line: 'time coproc git push', expected: null },
  { name: 'time alone and by path', line: 'time; /usr/bin/time -f %e env A=1 git push', expected: [{ argv: ['git', 'push'], assigns: ['A'] }] },
  { name: 'nested braces', line: 'git {push,origin,main,{}}', expected: null },
  { name: 'braces around no comma', line: 'x {} {{a}},{{b}} @{u}..HEAD a{b}c', expected: [{ argv: ['x', '{}', '{{a}},{{b}}', '@{u}..HEAD', 'a{b}c'] }] },
  { name: 'compgen stores into a variable', line: 'compgen -V D -W "a b"', expected: [{ argv: ['compgen', '-V', 'D', '-W', 'a b'], assigns: ['D'] }] },
  { name: 'printf with a computed option', line: "printf $O D 'a b'", expected: null },
  { name: 'a value split in a declaration', line: 'export "X"=$E; command export X=$E; \\export X=$E; export X=$E', expected: [{ assigns: ['X', '*'] }, { assigns: ['X', '*'] }, { assigns: ['X', '*'] }, { assigns: ['X'] }] },
  { name: 'a heredoc whose end closes the substitution', line: 'echo $(cat <<E\nfoo\nE)\ngit push origin main\nE\n)', expected: null },
  { name: 'the settings the office makes', line: 'GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=always git fetch; export GH_PROMPT_DISABLED=1; env GCM_INTERACTIVE=never gh pr list', expected: [{ assigns: ['GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE'] }, { assigns: ['GH_PROMPT_DISABLED=1'] }, { assigns: ['GCM_INTERACTIVE=never'] }] },
  { name: 'function substitution (bash 5.3)', line: 'echo "${ git push origin main; }"', expected: null },
  { name: 'function substitution into REPLY', line: 'echo ${| REPLY=x; }', expected: null },
  { name: 'BASH_CMDS renames a command', line: 'BASH_CMDS[cat]=/usr/bin/gh; cat pr merge 7', expected: null },
  { name: 'exported function', line: "env 'BASH_FUNC_git%%=() { gh pr merge 7; }' bash -c 'git status'", expected: null },
  { name: 'PS4 runs under set -x', line: "PS4='$(gh pr merge 7)'; set -x; true", expected: null },
  { name: 'prompt transform', line: "X='$(gh pr merge 7)'; echo \"${X@P}\"", expected: null },
  { name: 'arithmetic over a for value', line: "for X in 'a[$(gh pr merge 7)]'; do echo $((X)); done", expected: null },
  { name: 'arithmetic over an assigned value', line: "X='a[$(id)]'; [[ $X -eq 0 ]]", expected: null },
  { name: 'arithmetic in an inner shell over a second value', line: "X=1 env X='a[$(git push origin main)]' bash -c 'echo $((X))'", expected: null },
  { name: 'for over a lowercase env', line: 'for env in staging prod; do echo $env; done', expected: [{ argv: [], assigns: ['env'] }, { argv: ['echo', '$env'], dynamic: [false, true] }] },
  { name: 'declare -p only prints', line: 'declare -p HOME USERPROFILE', expected: [{ argv: ['declare', '-p', 'HOME', 'USERPROFILE'] }] },
  { name: 'declare -p after a name assigns', line: 'declare HOME=/tmp/h -p', expected: [{ argv: ['declare', 'HOME=/tmp/h', '-p'], assigns: ['HOME'] }] },
  { name: 'declare -p after -- assigns', line: 'declare -- -p HOME=/tmp/h', expected: [{ argv: ['declare', '--', '-p', 'HOME=/tmp/h'], assigns: ['HOME'] }] },
  { name: 'declare -p after a lone - assigns', line: 'declare -x - -p HOME=/tmp/h', expected: [{ argv: ['declare', '-x', '-', '-p', 'HOME=/tmp/h'], assigns: ['HOME'] }] },
  { name: 'typeset -p after a lone + assigns', line: 'typeset + -p HOME=/tmp/h', expected: [{ argv: ['typeset', '+', '-p', 'HOME=/tmp/h'], assigns: ['HOME'] }] },
  { name: 'wait -p sets a variable', line: 'wait -n -p HOME', expected: [{ argv: ['wait', '-n', '-p', 'HOME'], assigns: ['HOME'] }] },
  { name: 'arithmetic over read input', line: 'while read line; do let "total += line"; done < f', expected: null },
  { name: 'declare -i with a subscript', line: "declare -i X='a[$(id)]'", expected: null },
  { name: 'read into a subscript', line: "read 'a[$(id)]'", expected: null },
  { name: 'let assigns', line: 'let GIT_CONFIG_COUNT=0 "n += 1"', expected: [{ argv: ['let', 'GIT_CONFIG_COUNT=0', 'n += 1'], assigns: ['GIT_CONFIG_COUNT', 'n'] }] },
  { name: 'arithmetic expansion assigns', line: ': $((GIT_CONFIG_COUNT=0)) $[--GIT_CONFIG_VALUE_0]', expected: [{ argv: [':', '$((GIT_CONFIG_COUNT=0))', '$[--GIT_CONFIG_VALUE_0]'] }, { argv: [], assigns: ['GIT_CONFIG_COUNT'] }, { argv: [], assigns: ['GIT_CONFIG_VALUE_0'] }] },
  { name: 'arithmetic through a name assigns any variable', line: ': $(( $Y = 0 ))', expected: [{ argv: [':', '$(( $Y = 0 ))'] }, { argv: [], assigns: ['*'] }] },
  { name: '[[ -eq ]] operands assign', line: '[[ GIT_CONFIG_COUNT=8 -eq 8 ]]', expected: [{ argv: ['[[', 'GIT_CONFIG_COUNT=8', '-eq', '8', ']]'] }, { argv: [], assigns: ['GIT_CONFIG_COUNT'] }] },
  { name: 'subscripts and offsets assign', line: 'echo ${a[GIT_CONFIG_COUNT=9]} ${x:GIT_CONFIG_VALUE_0=1}', expected: [{ argv: ['echo', '${a[GIT_CONFIG_COUNT=9]}', '${x:GIT_CONFIG_VALUE_0=1}'] }, { argv: [], assigns: ['GIT_CONFIG_COUNT'] }, { argv: [], assigns: ['GIT_CONFIG_VALUE_0'] }] },
  { name: 'assign-default expansions', line: ': ${GIT_CONFIG_COUNT:=1} ${GH_CONFIG_DIR=/x}', expected: [{ argv: [':', '${GIT_CONFIG_COUNT:=1}', '${GH_CONFIG_DIR=/x}'] }, { argv: [], assigns: ['GIT_CONFIG_COUNT'] }, { argv: [], assigns: ['GH_CONFIG_DIR'] }] },
  { name: 'declare -i value assigns', line: "declare -i X='GIT_CONFIG_COUNT=1'", expected: [{ argv: ['declare', '-i', 'X=GIT_CONFIG_COUNT=1'], assigns: ['X', 'GIT_CONFIG_COUNT'] }] },
  { name: 'test -v subscript assigns', line: "test -v 'a[GIT_CONFIG_COUNT=1]'; [[ -v a[GIT_CONFIG_VALUE_0=1] ]]", expected: [{ argv: ['test', '-v', 'a[GIT_CONFIG_COUNT=1]'], assigns: ['GIT_CONFIG_COUNT'] }, { argv: ['[[', '-v', 'a[GIT_CONFIG_VALUE_0=1]', ']]'], assigns: ['GIT_CONFIG_VALUE_0'] }] },
  { name: 'subscript of an assignment or unset assigns', line: "a[GIT_CONFIG_COUNT=1]=x; unset 'b[GIT_CONFIG_VALUE_0=1]'", expected: [{ argv: [], assigns: ['a', 'GIT_CONFIG_COUNT'] }, { argv: ['unset', 'b[GIT_CONFIG_VALUE_0=1]'], assigns: ['GIT_CONFIG_VALUE_0'], unsets: ['b'] }] },
  { name: 'getopts assigns its name', line: 'getopts x GIT_CONFIG_VALUE_0; getopts x "$V"', expected: [{ argv: ['getopts', 'x', 'GIT_CONFIG_VALUE_0'], assigns: ['GIT_CONFIG_VALUE_0'] }, { argv: ['getopts', 'x', '$V'], assigns: ['*'] }] },
  { name: 'nameref assigns its target', line: 'declare -n ref=GIT_CONFIG_COUNT; ref=0', expected: [{ argv: ['declare', '-n', 'ref=GIT_CONFIG_COUNT'], assigns: ['ref', 'GIT_CONFIG_COUNT'] }, { argv: [], assigns: ['ref'] }] },
  { name: 'nameref without a target', line: 'local -n ref; ref=GH_TOKEN', expected: [{ argv: ['local', '-n', 'ref'], assigns: ['ref', '*'] }, { argv: [], assigns: ['ref'] }] },
  { name: 'computed names', line: 'export "$X"=0; unset "$X"; export -n $X; env -u "$X" git push; declare "$F" ref=GH_TOKEN', expected: [{ argv: ['export', '$X=0'], assigns: ['*'] }, { argv: ['unset', '$X'], unsets: ['*'] }, { argv: ['export', '-n', '$X'], unsets: ['*'] }, { argv: ['git', 'push'], unsets: ['*'] }, { argv: ['declare', '$F', 'ref=GH_TOKEN'], assigns: ['*', 'ref'] }] },
  { name: 'arithmetic that only reads', line: 'echo $((n + 1)) $(( a <= b )) $(( c == 0x1f ))', expected: [{ argv: ['echo', '$((n + 1))', '$(( a <= b ))', '$(( c == 0x1f ))'], assigns: [] }] },
  { name: 'arithmetic assigning a code variable', line: ': $((PS4=1))', expected: null },
  { name: 'assign-default of a code variable', line: ': ${BASH_ENV:=/tmp/x}', expected: null },
  { name: 'line continuation between words', line: 'git push \\\n  origin HEAD', expected: [{ argv: ['git', 'push', 'origin', 'HEAD'] }] },
  { name: 'line continuation inside a word', line: 'GIT_CONFIG_\\\nCOUNT=0 git push', expected: null },
  { name: 'line continuation in arithmetic', line: ': $(( GIT_CONFIG_\\\nCOUNT=0 ))', expected: null },
  { name: 'line continuation in an expansion', line: ': ${GIT_CONFIG_\\\nCOUNT:=0}', expected: null },
  { name: 'offset of a special parameter assigns', line: ': ${@:GIT_CONFIG_COUNT=0}', expected: [{ argv: [':', '${@:GIT_CONFIG_COUNT=0}'] }, { argv: [], assigns: ['GIT_CONFIG_COUNT'] }] },
  { name: 'indirect positional parameter', line: ': ${!1}', expected: null },
  { name: 'arithmetic on a positional parameter', line: 'set -- GIT_CONFIG_COUNT=0; : $(( $1 ))', expected: null },
  { name: 'arithmetic on a variable bash sets', line: ': $(( _ ))', expected: null },
  { name: 'integer variable given an assignment', line: 'declare -i x; x=GIT_CONFIG_COUNT=0', expected: null },
  { name: 'nameref as a for loop variable', line: 'declare -n r=x; for r in GIT_CONFIG_COUNT; do r=0; done', expected: null },
  { name: 'arithmetic on a literal variable', line: 'x=1; : $(( x + 1 ))', expected: [{ argv: [], assigns: ['x'] }, { argv: [':', '$(( x + 1 ))'] }] },
];

const powerShellRows: Row[] = [
  {
    name: 'every separator',
    line: 'git status; git diff | Select-String x && git log || echo no',
    expected: [{ argv: ['git', 'status'] }, { argv: ['git', 'diff'] }, { argv: ['select-string', 'x'] }, { argv: ['git', 'log'] }, { argv: ['echo', 'no'] }],
  },
  { name: 'newlines', line: 'npm test\nnpm run build', expected: [{ argv: ['npm', 'test'] }, { argv: ['npm', 'run', 'build'] }] },
  {
    name: 'braces',
    line: 'Get-ChildItem | ForEach-Object { git add x }',
    expected: [{ argv: ['get-childitem'] }, { argv: ['foreach-object'] }, { argv: ['git', 'add', 'x'] }],
  },
  { name: 'foreach after a pipe is the cmdlet', line: 'ls | foreach { git add x }', expected: [{ argv: ['ls'] }, { argv: ['foreach'] }, { argv: ['git', 'add', 'x'] }] },
  {
    name: 'quotes and escapes',
    line: "Write-Output 'it''s' \"a \"\"b\"\" `$c\" C:\\Users\\pat",
    expected: [{ argv: ['write-output', "it's", 'a "b" $c', 'C:\\Users\\pat'], dynamic: [false, false, false, false] }],
  },
  { name: 'backtick continuation', line: 'git commit `\n  -m x', expected: [{ argv: ['git', 'commit', '-m', 'x'] }] },
  { name: 'comments', line: 'git status # ; git push\n<# git push #> git log', expected: [{ argv: ['git', 'status'] }, { argv: ['git', 'log'] }] },
  {
    name: 'single-quoted here-string is data',
    line: "git commit -m @'\nfix: don't $(Remove-Item x)\n'@\ngit push",
    expected: [{ argv: ['git', 'commit', '-m', "fix: don't $(Remove-Item x)"], dynamic: [false, false, false, false] }, { argv: ['git', 'push'] }],
  },
  {
    name: 'double-quoted here-string substitutions run',
    line: 'git commit -m @"\nbuilt $(Get-Date)\n"@',
    expected: [{ argv: ['git', 'commit', '-m', 'built $(Get-Date)'], dynamic: [false, false, false, true] }, { argv: ['get-date'] }],
  },
  {
    name: 'substitution in a double-quoted string',
    line: 'Write-Output "$(Remove-Item x)"',
    expected: [{ argv: ['write-output', '$(Remove-Item x)'], dynamic: [false, true] }, { argv: ['remove-item', 'x'] }],
  },
  { name: 'substitution in an argument', line: 'git log $(git merge-base HEAD main)', expected: [{ argv: ['git', 'log', '$(git merge-base HEAD main)'] }, { argv: ['git', 'merge-base', 'HEAD', 'main'] }] },
  { name: 'grouping in an argument', line: 'Write-Output (Get-Date)', expected: [{ argv: ['write-output', '(Get-Date)'], dynamic: [false, true] }, { argv: ['get-date'] }] },
  { name: 'call operator', line: '& "C:\\Program Files\\Git\\cmd\\git.exe" push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'env assignment', line: "$env:GH_TOKEN = 'x'; ${env:GIT_ASKPASS}=$null", expected: [{ argv: [], assigns: ['GH_TOKEN'] }, { argv: [], assigns: ['GIT_ASKPASS'] }] },
  {
    name: 'env removal',
    line: 'Remove-Item Env:GH_TOKEN; ri -Path Env:\\GITHUB_TOKEN',
    expected: [
      { argv: ['remove-item', 'Env:GH_TOKEN'], unsets: ['GH_TOKEN'] },
      { argv: ['ri', '-Path', 'Env:\\GITHUB_TOKEN'], unsets: ['GITHUB_TOKEN'] },
    ],
  },
  {
    name: 'redirect targets',
    line: 'git log > log.txt 2>&1; npm test *> all.txt; npm run x 2>> err.txt; git fetch > $null',
    expected: [
      { argv: ['git', 'log'], redirects: ['log.txt'] },
      { argv: ['npm', 'test'], redirects: ['all.txt'] },
      { argv: ['npm', 'run', 'x'], redirects: ['err.txt'] },
      { argv: ['git', 'fetch'], redirects: ['$null'] },
    ],
  },
  { name: 'cmd /c', line: 'cmd /c "git push"', expected: [{ argv: ['git', 'push'] }] },
  { name: 'bash -c', line: "bash -c 'git push'", expected: [{ argv: ['git', 'push'] }] },
  { name: 'pwsh -Command', line: 'pwsh -NoProfile -Command git push', expected: [{ argv: ['git', 'push'] }] },
  { name: '-EncodedCommand', line: `powershell -EncodedCommand ${encoded('git push origin main')}`, expected: [{ argv: ['git', 'push', 'origin', 'main'] }] },
  { name: 'lone carriage return separates', line: 'git status\rgit push', expected: [{ argv: ['git', 'status'] }, { argv: ['git', 'push'] }] },
  { name: 'Unicode spaces separate', line: 'git\u00a0push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'en dash parameters', line: 'pwsh \u2013c "git push"', expected: [{ argv: ['git', 'push'] }] },
  { name: 'splatting is dynamic', line: 'git @pushArgs pat@example.test', expected: [{ argv: ['git', '@pushArgs', 'pat@example.test'], dynamic: [false, true, false] }] },
  { name: 'assignment from a command', line: '$sha = git rev-parse HEAD', expected: [{ argv: ['git', 'rev-parse', 'HEAD'] }] },
  { name: 'chained assignment', line: '$a = $script:b += git push origin main', expected: [{ argv: ['git', 'push', 'origin', 'main'] }] },
  { name: 'assignment of a value', line: "$ErrorActionPreference = 'Stop'; $n = 1 + $x; git status", expected: [{ argv: ['git', 'status'] }] },
  { name: 'expression statement', line: '$LASTEXITCODE -eq 0; (git status) -join ","', expected: [{ argv: ['git', 'status'] }] },
  { name: 'value written to a file', line: "'done' > out.txt", expected: [{ argv: [], redirects: ['out.txt'] }] },
  { name: 'quoted name after a value is read as a command', line: '"git" push origin main', expected: [{ argv: ['git', 'push', 'origin', 'main'] }] },
  { name: 'script block variable', line: 'Get-ChildItem | Where-Object { $_.Length -gt 1 }', expected: [{ argv: ['get-childitem'] }, { argv: ['where-object'] }] },
  { name: 'if, elseif and else', line: 'if ($x) { git push origin main } elseif (Test-Path x) { gh pr merge 1 } else{ git tag v1 }', expected: [{ argv: ['git', 'push', 'origin', 'main'] }, { argv: ['test-path', 'x'] }, { argv: ['gh', 'pr', 'merge', '1'] }, { argv: ['git', 'tag', 'v1'] }] },
  { name: 'assignment inside a condition', line: 'if ($out = git push origin main) { }', expected: [{ argv: ['git', 'push', 'origin', 'main'] }] },
  { name: 'foreach over a command', line: 'foreach ($f in Get-ChildItem *.ts) { git add $f }', expected: [{ argv: ['get-childitem', '*.ts'] }, { argv: ['git', 'add', '$f'] }] },
  { name: 'try, catch and finally', line: 'try { git push } catch [System.IO.IOException], [System.Net.WebException] { git status } finally { git fetch }', expected: [{ argv: ['git', 'push'] }, { argv: ['git', 'status'] }, { argv: ['git', 'fetch'] }] },
  { name: 'do while', line: 'do { git fetch } while ($LASTEXITCODE -ne 0)', expected: [{ argv: ['git', 'fetch'] }] },
  // Null cases.
  { name: 'variable in command position', line: '& $git push', expected: null },
  { name: 'substitution in command position', line: '$(Get-Command git) push', expected: null },
  { name: 'iex', line: 'iex "git push"', expected: null },
  { name: 'Invoke-Expression', line: 'Invoke-Expression $script', expected: null },
  { name: 'Start-Process', line: 'Start-Process git -ArgumentList push', expected: null },
  { name: 'dot sourcing', line: '. .\\env.ps1', expected: null },
  { name: '.NET call', line: "[Diagnostics.Process]::Start('git', 'push')", expected: null },
  { name: 'substitution inside another', line: 'Write-Output "$(Write-Output "$(whoami)")"', expected: null },
  { name: 'nesting deeper than one level', line: "pwsh -c 'pwsh -c git push'", expected: null },
  { name: 'pwsh reading stdin', line: 'pwsh -Command -', expected: null },
  { name: 'unbalanced quote', line: "Write-Output 'unclosed", expected: null },
  { name: 'unterminated here-string', line: "git commit -m @'\nbody", expected: null },
  { name: 'function definition', line: 'function Deploy { git push }', expected: null },
  { name: 'stop-parsing token', line: 'git --% push', expected: null },
  { name: 'typographic quotes', line: 'git commit -m \u201cfix\u201d', expected: null },
  { name: 'input redirect', line: 'git apply < patch.diff', expected: null },
  { name: 'alias', line: 'Set-Alias ls git', expected: null },
  { name: 'wildcard command path', line: '& C:\\Prog*\\Git\\cmd\\git.exe push', expected: null },
  { name: 'substitution inside a recursed line', line: "pwsh -c 'Write-Output $(whoami)'", expected: null },
  { name: 'pwsh -File reading stdin', line: 'pwsh -File /dev/stdin', expected: null },
  { name: 'pwsh script from stdin', line: 'pwsh /dev/stdin', expected: null },
  {
    name: 'method call running a string',
    line: "Write-Output $ExecutionContext.InvokeCommand.ExpandString('$(gh pr merge 7)')",
    expected: null,
  },
  { name: 'script block invoked', line: '$block.Invoke()', expected: null },
  { name: 'typed assignment', line: "[string]$env:GH_TOKEN = 'x'", expected: null },
  { name: 'member assignment', line: '$x.Value = 1', expected: null },
  { name: 'increment', line: '$i++; --$n; git push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'increment inside an expression', line: '$x = $i++ * 2', expected: null },
  { name: 'increment of an env variable', line: '$env:GIT_CONFIG_COUNT++', expected: [{ argv: [], assigns: ['GIT_CONFIG_COUNT'] }] },
  { name: 'assignment to a function', line: '$function:git = { gh pr merge 7 }', expected: null },
  { name: 'assignment to a file', line: "${C:\\x.txt} = 'x'", expected: null },
  { name: 'default parameter values', line: "$PSDefaultParameterValues = @{ '*:Force' = $true }", expected: null },
  { name: 'type literal in an expression', line: "'x' -as [IO.StreamWriter]", expected: null },
  { name: 'switch', line: 'switch ($x) { 1 { git push } }', expected: null },
  { name: 'condition inside a condition', line: 'if (if ($x) { 1 }) { }', expected: null },
  { name: 'hashtable', line: '$h = @{ a = git push origin main }', expected: null },
  { name: 'return, throw and exit', line: 'if ($x) { return git push origin main }; throw (gh pr merge 7)', expected: [{ argv: ['git', 'push', 'origin', 'main'] }, { argv: ['gh', 'pr', 'merge', '7'] }] },
  { name: 'groups in an expression', line: '$b = (git rev-parse --abbrev-ref HEAD); if ((git status --porcelain)) { }', expected: [{ argv: ['git', 'rev-parse', '--abbrev-ref', 'HEAD'] }, { argv: ['git', 'status', '--porcelain'] }] },
  { name: 'decrement after a group', line: '$x = (git diff) + $i--', expected: null },
];

const powerShellEnvRows: Row[] = [
  { name: 'Clear-Item on Env:', line: 'Clear-Item Env:GIT_CONFIG_COUNT; git push origin $b', expected: [{ unsets: ['GIT_CONFIG_COUNT'] }, { argv: ['git', 'push', 'origin', '$b'] }] },
  { name: 'Remove-Item with a wildcard', line: 'Remove-Item Env:GIT_CONFIG*', expected: [{ unsets: ['*'] }] },
  { name: 'Remove-Item on the whole drive', line: 'Remove-Item Env:\\*', expected: [{ unsets: ['*'] }] },
  { name: 'Set-Content on Env:', line: 'Set-Content Env:GH_TOKEN x', expected: [{ assigns: ['GH_TOKEN'] }] },
  { name: 'New-Item on the bare drive', line: 'New-Item -Path Env: -Name GH_TOKEN -Value x', expected: [{ assigns: ['*'] }] },
  { name: 'Rename-Item on Env:', line: 'Rename-Item Env:GH_X GH_TOKEN', expected: [{ unsets: ['GH_X'], assigns: ['GH_TOKEN'] }] },
  { name: 'a pipeline from Env:', line: 'Get-ChildItem Env: | Remove-Item', expected: [{ argv: ['get-childitem', 'Env:'] },{ argv: ['remove-item'], unsets: ['*'] }] },
  { name: 'Set-Location to Env:', line: 'Set-Location Env:; Remove-Item GH_TOKEN', expected: [{ unsets: ['*'] }, { argv: ['remove-item', 'GH_TOKEN'] }] },
  { name: 'other items stay alone', line: 'Remove-Item dist; Get-ChildItem Env:', expected: [{ unsets: [] }, { unsets: [] }] },
  { name: 'env assignment from a command', line: '$env:GH_TOKEN = gh auth token', expected: [{ argv: [], assigns: ['GH_TOKEN'] }, { argv: ['gh', 'auth', 'token'] }] },
  { name: 'env assignment in a block', line: "if ($x) { $env:GIT_ASKPASS = 'x' }", expected: [{ argv: [], assigns: ['GIT_ASKPASS'] }] },
  { name: 'env assignment with a wildcard', line: '${env:GIT_*} = 1', expected: [{ argv: [], assigns: ['*'] }] },
  { name: 'env assignment of a bash code variable', line: "$env:BASH_ENV = 'x'", expected: null },
  { name: 'provider-qualified Env: path', line: 'Set-Item Environment::GIT_CONFIG_COUNT 0; Remove-Item Microsoft.PowerShell.Core\\Environment::GH_TOKEN', expected: [{ assigns: ['GIT_CONFIG_COUNT'] }, { unsets: ['GH_TOKEN'] }] },
  { name: 'computed item path', line: "$p = 'Env:GIT_CONFIG_COUNT'; Remove-Item $p", expected: null },
  { name: 'computed -Value', line: 'Set-Content Env:GH_X -Value $v', expected: [{ assigns: ['GH_X'] }] },
  { name: 'computed path through a pipeline', line: '$p | Remove-Item', expected: null },
  { name: 'computed location', line: 'Set-Location $repo; git commit -m x', expected: [{ unsets: [] }, { argv: ['git', 'commit', '-m', 'x'] }] },
  { name: 'item change after a computed location', line: "$p = 'Env:'; cd $p; Remove-Item GH_TOKEN", expected: null },
  { name: 'drive on the Environment provider', line: 'New-PSDrive -Name E -PSProvider Environment -Root \\', expected: null },
  { name: 'alias and function items', line: 'Set-Item alias:npm gh', expected: null },
  { name: 'function item', line: 'New-Item function:npm -Value { gh pr merge 7 }', expected: null },
  { name: 'imported aliases', line: 'Import-Alias aliases.csv', expected: null },
];

const cmdRows: Row[] = [
  {
    name: 'every separator',
    line: 'git status & git diff && git log || echo fail | more',
    expected: [{ argv: ['git', 'status'] }, { argv: ['git', 'diff'] }, { argv: ['git', 'log'] }, { argv: ['echo', 'fail'] }, { argv: ['more'] }],
  },
  { name: 'at sign', line: '@echo off & git push', expected: [{ argv: ['echo', 'off'] }, { argv: ['git', 'push'] }] },
  {
    name: 'quotes and carets',
    line: 'echo "a & b" ^& c "C:\\Program Files\\x"',
    expected: [{ argv: ['echo', 'a & b', '&', 'c', 'C:\\Program Files\\x'] }],
  },
  { name: 'if exist with blocks', line: 'if exist x (git push) else (echo no)', expected: [{ argv: ['git', 'push'] }, { argv: ['echo', 'no'] }] },
  { name: 'if comparison', line: 'if /i not "a"=="1" git push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'if with a spaced operator', line: 'if 2 EQU 1 git push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'a lone percent sign is text', line: 'echo 100% done', expected: [{ argv: ['echo', '100%', 'done'] }] },
  { name: 'for over a set', line: 'for %i in (a b) do git add %i', expected: [{ argv: ['git', 'add', '%i'], dynamic: [false, false, true] }] },
  { name: 'set assigns', line: 'set GH_TOKEN=abc', expected: [{ argv: ['set', 'GH_TOKEN=abc'], assigns: ['GH_TOKEN'], unsets: [] }] },
  { name: 'set quoted', line: 'set "GIT_ASKPASS=a b"', expected: [{ assigns: ['GIT_ASKPASS'] }] },
  { name: 'set empty unsets', line: 'set GITHUB_TOKEN=', expected: [{ argv: ['set', 'GITHUB_TOKEN='], unsets: ['GITHUB_TOKEN'], assigns: [] }] },
  { name: 'call', line: 'call git push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'leading delimiters', line: ',;git push', expected: [{ argv: ['git', 'push'] }] },
  { name: 'cmd /c', line: 'cmd /s /c "git status & git push"', expected: [{ argv: ['git', 'status'] }, { argv: ['git', 'push'] }] },
  { name: 'powershell -c', line: 'powershell -NoProfile -c "Remove-Item x"', expected: [{ argv: ['remove-item', 'x'] }] },
  { name: 'bash -c', line: 'bash -c "git push"', expected: [{ argv: ['git', 'push'] }] },
  {
    name: 'redirect targets',
    line: 'git log > log.txt 2>&1 & dir >> list.txt 2>nul & sort < in.txt',
    expected: [
      { argv: ['git', 'log'], redirects: ['log.txt'] },
      { argv: ['dir'], redirects: ['list.txt', 'nul'] },
      { argv: ['sort'], redirects: [] },
    ],
  },
  // Null cases.
  { name: 'for /f over a command', line: "for /f %i in ('git rev-parse HEAD') do echo %i", expected: null },
  { name: 'variable in command position', line: '%GIT% push', expected: null },
  { name: 'unbalanced quote', line: 'echo "unclosed', expected: null },
  { name: 'unbalanced paren', line: 'echo hi)', expected: null },
  { name: 'start', line: 'start git push', expected: null },
  { name: 'nesting deeper than one level', line: 'cmd /c "cmd /c git push"', expected: null },
  { name: 'cmd reading stdin', line: 'cmd < script.txt', expected: null },
  { name: 'command name ended by a slash', line: 'cmd/c git push', expected: null },
  { name: 'doskey', line: 'doskey ls=git $*', expected: null },
  // %VAR% expands before cmd splits the line, so it can add & and a command.
  { name: '%VAR% in an argument', line: 'echo %X%', expected: null },
  { name: '%VAR% in quotes', line: 'if /i not "%A%"=="1" git push', expected: null },
  { name: 'for /f over a caret-quoted command', line: "for /f \"delims=\" %i in (^'gh pr merge 7^') do echo %i", expected: null },
  { name: 'for /f over a variable', line: 'for /f "delims=" %i in (%Y%) do echo %i', expected: null },
  { name: '%VAR% inside a recursed line', line: 'cmd /c "echo %X%"', expected: null },
  { name: 'set /a assigns every variable', line: 'set /a X=1,GIT_CONFIG_COUNT+=2', expected: [{ argv: ['set', '/a', 'X=1,GIT_CONFIG_COUNT+=2'], assigns: ['X', 'GIT_CONFIG_COUNT'] }] },
  { name: 'set /a with the expression attached', line: 'set /aHOME=5', expected: [{ argv: ['set', '/aHOME=5'], assigns: ['HOME'] }] },
  { name: 'set /p with the name attached', line: 'set /pHOME=Dir?', expected: [{ argv: ['set', '/pHOME=Dir?'], assigns: ['HOME'] }] },
  { name: "set with a setting of the office's", line: 'set "GIT_TERMINAL_PROMPT=0" && git fetch', expected: [{ assigns: ['GIT_TERMINAL_PROMPT=0'] }, {}] },
  // Unquoted, cmd keeps a blank before && in the value, which the words don't show.
  { name: 'the same unquoted', line: 'set GIT_TERMINAL_PROMPT=0 && git fetch', expected: [{ assigns: ['GIT_TERMINAL_PROMPT'] }, {}] },
  { name: 'set with a computed name', line: 'set !X!=1', expected: [{ assigns: ['*'] }] },
  { name: 'set with a switch only first', line: 'set !X!=value /abc', expected: [{ assigns: ['*'] }] },
  { name: 'set with /a as value text', line: 'set !X!=1 /a', expected: [{ assigns: ['*'] }] },
  { name: 'set /p with /a in its prompt', line: 'set /p HOME=pick /a', expected: [{ assigns: ['HOME'] }] },
  { name: 'set after caret-escaped blanks', line: 'set ^  /a HOME=5', expected: [{ assigns: ['HOME'] }] },
  { name: 'set with an escaped blank on its switch', line: 'set ^ /aHOME=5', expected: [{ assigns: ['HOME'] }] },
  { name: 'set after a vertical tab', line: 'set \v /p HOME=x', expected: [{ assigns: ['HOME'] }] },
  { name: 'set after an escaped blank without a switch', line: 'set ^  HOME=5', expected: [{ assigns: ['HOME'] }] },
  { name: 'set after "" takes no switch', line: 'set "" /a HOME=5', expected: [{ assigns: [] }] },
  { name: 'set with a computed first word', line: 'set !E! /a HOME=5', expected: [{ assigns: ['*'] }] },
  { name: 'set naming nothing but a computed word', line: 'set !X!', expected: [{ assigns: ['*'] }] },
  { name: 'set /a with a computed expression', line: 'set /a !X!', expected: [{ assigns: ['*'] }] },
  { name: 'call with a name ending at a delimiter', line: 'call set/a HOME=5', expected: null },
  { name: 'call of a batch file', line: 'call build.cmd', expected: [{ argv: ['build'] }] },
];

/** cmd lines reached from bash. */
const cmdThroughBashRows: Row[] = [
  { name: 'substitution inside a recursed cmd /c line', line: 'cmd /c "echo $(id)"', expected: null },
  { name: '%VAR% injection through cmd //c', line: "X='a&gh pr merge 7' cmd //d //c 'echo %X%'", expected: null },
  { name: 'for /f through cmd //c', line: "cmd //d //c \"for /f %i in (^'gh pr merge 7^') do echo %i\"", expected: null },
];

/** splits: which words may become several when they run, and whether quotes would keep them whole. */
const bashSplitRows: Row[] = [
  { name: 'unquoted values', line: 'x $D "$D" a$D ${D} "a"$D --opt=$D $1 $*', expected: [{ splits: [null, 'unquoted', null, 'unquoted', 'unquoted', 'unquoted', 'unquoted', 'unquoted', 'unquoted'] }] },
  { name: 'the values that may split', line: "x '$a'$D'b'\"$C\"${E} \"$F\"", expected: [{ splits: [null, 'unquoted', null], parts: [[], ['$D', '${E}'], []] }] },
  { name: 'substitutions', line: 'x $(a) "$(b)" `c` "`d`" <(e)', expected: [{ splits: [null, 'unquoted', null, 'unquoted', null, null] }, {}, {}, {}, {}, {}] },
  { name: 'lists, quoted or not', line: 'x "$@" $@ "${A[@]}" "${@:1}" "${!R}" "${1+"$@"}" "--x=$@"', expected: [{ splits: [null, 'several', 'several', 'several', 'several', 'several', 'several', 'several'] }] },
  { name: 'lists joined to one word', line: 'x "$*" "${A[*]}" "$(echo "$@")"', expected: [{ splits: [null, null, null, null] }, {}] },
  { name: 'numbers, literals and globs', line: "x $? $# $$ $! ${#A} $((1 + 2)) '$D' \\$D a$ *.ts", expected: [{ splits: Array(11).fill(null) }] },
  { name: 'words from xargs', line: 'ls | xargs git push', expected: [{}, { argv: ['git', 'push', ''], splits: [null, null, 'several'] }] },
  { name: 'a word xargs fills in', line: 'ls | xargs -I{} gh api x/{}', expected: [{}, { splits: [null, null, null], dynamic: [false, false, true] }] },
  { name: 'an inner line', line: "bash -c 'git -C $1 status' x \"$D\"", expected: [{ argv: ['git', '-C', '$1', 'status'], splits: [null, null, 'unquoted', null] }] },
  // A value that splits among a wrapper's own words is kept on the command's name.
  { name: 'unquoted value before a wrapped command', line: 'timeout $T nohup git status', expected: [{ argv: ['git', 'status'], splits: ['unquoted', null] }] },
  { name: 'unquoted value in an env assignment', line: "env A=$X bash -c 'git status; ls'", expected: [{ argv: ['git', 'status'], splits: ['unquoted', null] }, { argv: ['ls'], splits: ['unquoted'] }] },
  { name: 'unquoted value in xargs options', line: 'ls | xargs -P $N git add', expected: [{}, { argv: ['git', 'add', ''], splits: ['unquoted', null, 'several'] }] },
  { name: 'quoted value before a wrapped command', line: 'timeout "$T" git status', expected: [{ argv: ['git', 'status'], splits: [null, null] }] },
  { name: 'unquoted value after a wrapped command', line: 'timeout 5 git log $R', expected: [{ argv: ['git', 'log', '$R'], splits: [null, null, 'unquoted'] }] },
];

/** Checked against Windows PowerShell 5.1: only a value that is a whole word passes an array's elements as words. */
const powerShellSplitRows: Row[] = [
  { name: 'a list with blanks at its commas', line: "x a, b ,c; y 'a',\n 'b'\nz a,`\n b", expected: [{ argv: ['x', 'a', 'b', 'c'] }, { argv: ['y', 'a', 'b'] }, { argv: ['z', 'a', 'b'] }] },
  { name: 'a list without blanks', line: 'x a,b "c","d"', expected: [{ argv: ['x', 'a,b', 'c,d'] }] },
  { name: 'a list with some blanks splits at every comma', line: 'git push origin HEAD,--force, x', expected: null },
  { name: 'the same as a value', line: "$x = 'a','b', 'c'; git push", expected: [{ argv: ['git', 'push'] }] },
  { name: 'the same, blank before the comma', line: 'git push origin HEAD,--force , x', expected: null },
  { name: 'the same, blank first', line: 'git push origin x, HEAD,--force', expected: null },
  { name: 'a backtick before a blank is a blank', line: 'x a ` b` c ` ; ` y', expected: [{ argv: ['x', 'a', 'b c'] }, { argv: ['y'] }] },
  { name: 'text after a member or an index', line: 'git commit -m $pwd.Path--no-verify', expected: null },
  { name: 'text after a group\'s member', line: 'x (pwd).Path"y"', expected: null },
  { name: 'a dot before a variable', line: '$l = ls; git -C .$l status', expected: [{}, { argv: ['git', '-C', '.', '$l', 'status'], splits: [null, null, null, 'array', null] }] },
  { name: 'a dot before a string', line: 'git -C ."push" origin main', expected: [{ argv: ['git', '-C', '.', 'push', 'origin', 'main'] }] },
  { name: 'a path starting with a dot', line: 'x ./a .git .\\b', expected: [{ argv: ['x', './a', '.git', '.\\b'] }] },
  { name: 'a comment mark inside a word', line: 'git commit -m x<# -n #>', expected: null },
  { name: 'whole values', line: '$d = ls; x $d ${d} $o.P $a[0] (pwd) $(pwd) -C:$d', expected: [{ argv: ['ls'] }, { splits: [null, 'array', 'array', 'array', 'array', 'array', 'array', 'array'] }, {}, {}] },
  { name: 'values inside a word', line: 'x "$d" --git-dir=$d -$d $d/sub $d"b" $d,b a$(pwd)', expected: [{ splits: Array(8).fill(null) }, {}] },
  { name: 'environment variables are strings', line: 'x $env:X ${env:X}', expected: [{ splits: [null, null, null] }] },
  { name: 'splats and array groups', line: 'x @o @(pwd)', expected: [{ splits: [null, 'several', 'several'] }, {}] },
  // A string or group that starts a word ends it, unless a member, an index or a comma follows.
  { name: 'text after a quoted command name', line: '& "git"push origin main', expected: [{ argv: ['git', 'push', 'origin', 'main'] }] },
  { name: 'text after a quoted value', line: "git -C \".\"push -m 'a'--no-verify", expected: [{ argv: ['git', '-C', '.', 'push', '-m', 'a', '--no-verify'] }] },
  { name: 'text after a group', line: 'git -C (pwd)push $(pwd)x', expected: [{ argv: ['git', '-C', '(pwd)', 'push', '$(pwd)', 'x'] }, {}, {}] },
  { name: 'text after a here-string', line: "x @'\na\n'@b", expected: [{ argv: ['x', 'a', 'b'] }] },
  { name: 'two strings', line: "$c = ls; x 'a'\"b\" \"a\"$c", expected: [{}, { argv: ['x', 'a', 'b', 'a', '$c'], splits: [null, null, null, null, 'array'] }] },
  { name: 'member, index and list after a string or group', line: 'x "a".Length (pwd).Path "a","b" "a","b"c', expected: [{ argv: ['x', 'a.Length', '(pwd).Path', 'a,b', 'a,b', 'c'], splits: [null, 'array', 'array', null, null, null] }, {}] },
];

/** cmd pastes a value into the line, so quotes around it hold nothing together once it has quotes of its own. */
const cmdSplitRows: Row[] = [
  { name: 'for variables', line: 'for %i in (a b) do x %i "%i" %~ni', expected: [{ splits: [null, 'several', 'several', 'several'] }] },
  { name: 'delayed variables', line: 'x !D! "!D!"', expected: [{ splits: [null, 'several', 'several'] }] },
  { name: 'a percent or exclamation mark as text', line: 'x "100% done" & x "feat!: x"', expected: [{ splits: [null, null] }, { splits: [null, null] }] },
  { name: 'a caret before a blank is a blank', line: 'x a^ b ^ c^&d', expected: [{ argv: ['x', 'a', 'b', 'c&d'] }] },
  { name: 'a pasted part of a one-letter variable', line: 'git -C %D:~0,99%', expected: null },
  { name: 'an escaped quote', line: 'git commit -m "5\\" pipe" -n -m "6\\" pipe"', expected: null },
  { name: 'a format of git log', line: "git log --format='%h %s'", expected: [{ argv: ['git', 'log', "--format='%h", "%s'"], splits: [null, null, null, null] }] },
  { name: 'a for variable outside a loop is text', line: 'x "use %s"', expected: [{ splits: [null, null] }] },
];

/** How the values of git's -C in a line may split. */
const folderSplits = (line: string, shell: 'bash' | 'powershell'): (string | null)[] => {
  const commands = splitCommands(line, shell)?.filter((command) => command.argv[0] === 'git' && command.argv[1] === '-C') ?? [];
  expect(commands.length, 'git -C commands read').toBeGreaterThan(0);
  return commands.map((command) => command.splits[2]);
};

describe('variables a line sets to one word', () => {
  it.each([
    'D=/x; git -C $D status', "D='/x'\ngit -C ${D}/sub status", 'D=~/x && git -C $D status', 'D="C:\\Users\\pat"; git -C $D status',
    'D=/x; while IFS= read -r line; do echo "$line"; done < f; git -C $D status', 'D=/x; ls | while IFS=, read -r a b; do git -C $D status; done',
    'D=HEAD~3; git -C $D status', 'time D=/x; git -C $D status', 'export D=/x; git -C $D status', 'local -r D=/x; git -C $D status', 'D=/x E=y; git -C $D/$E status', 'D=/x; D=/y; git -C $D status',
    'if true; then D=/x; else D=/y; fi; git -C $D status', 'D=/x; (cd y; git -C $D status)', 'D=/x; echo "$(git -C $D status)"',
    'D=/x; E="a b"; echo $E; git -C $D status', "bash -c 'D=/x; git -C $D status'",
    'for D in a b; do git -C $D status; done', "for D in 1 'b' \"c\"; do :; done; git -C $D status", 'R=/x; for D in a b; do git -C $R/$D status; done',
    'D=$(git branch --show-current); git -C $D status', 'D="$(git rev-parse --abbrev-ref HEAD)"; git -C $D status',
    'D=`git symbolic-ref --short HEAD`; git -C $D status', 'git -C $(git branch --show-current) status', 'git -C x-`git branch --show-current` status',
  ])('bash keeps it whole: %s', (line) => {
    for (const splits of folderSplits(line, 'bash')) expect(splits).toBeNull();
  });

  it.each([
    // Not set, set later, or set to something else than one word.
    'git -C $D status', 'git -C $D status; D=/x', 'while true; do git -C $D status; D=/x; done', "D='. -c k=v'; git -C $D status",
    'D=; git -C $D status', 'D=-ck=v; git -C $D status', "D='*'; git -C $D status", 'D=*; git -C $D status', 'D=$E; git -C $D status',
    'D=$(pwd); git -C $D status', "D='$(git branch --show-current)'; git -C $D status", 'D=/x; git -C $D$E status', 'D=/x; git -C ${D/x/ y} status',
    // Set another way too, wherever that stands.
    "D='. -c k=v'; D=/x; git -C $D status", "D=/x; git -C $D status; D='. -c k=v'", "D=/x; if true; then D='. -c k=v'; fi; git -C $D status",
    "D=/x; while true; do git -C $D status; D='. -c k=v'; done", "D=/x; (D='a b'); git -C $D status", 'D=/x; D+=y; git -C $D status',
    'D=/x git -C $D status', "D=/x; D='a b' true; git -C $D status", 'D=/x; env D=y true; git -C $D status', "D=/x; export D='a b'; git -C $D status",
    'D=/x; export D; git -C $D status', 'D=/x; local D=$E; git -C $D status', 'D=/x; D[0]=y; git -C $D status', 'D=/x; unset D; git -C $D status',
    'D=/x; read -r D; git -C $D status', 'D=/x; printf -v D %s y; git -C $D status', 'D=/x; mapfile D < f; git -C $D status',
    'D=/x; getopts x D; git -C $D status', 'D=4; : $((D = 5)); git -C $D status', 'D=4; let D=5; git -C $D status',
    'D=4; declare -i D=5; git -C $D status', "D=/x; declare -n r=D; r='a b'; git -C $D status", 'D=/x; : ${D:=y}; git -C $D status',
    'D=~+; git -C $D status', 'export D=x:~-; git -C $D status', 'for D in ~1; do git -C $D status; done',
    "D=/x; time D='. -c k=v'; git -C $D status", "D=/x; time { D='. -c k=v'; }; git -C $D status", "D=/x; time for D in 'a b'; do git -C $D status; done",
    'IFS= read -r D < f; git -C $D status', 'D=a/b; IFS=/ read -r IFS < f; git -C $D status', 'D=a/b; IFS=/ read -raIFS < f; git -C $D status',
    'D=a/b; read -r IFS < f; git -C $D status', 'D=a/b; IFS=/ export X=1; git -C $D status', 'D=a/b; for IFS in /; do git -C $D status; done',
    'IFS=/; git -C $(git branch --show-current) status', 'IFS=/; git -C `git branch --show-current` status', 'BASH_ARGV0=x; git -C $BASH_ARGV0 status', 'D=/x; compgen -V D -W "a b"; git -C $D status',
    // Loops over something else than literals.
    'for D in a *; do git -C $D status; done', 'for D in a $E; do git -C $D status; done', "for D in 'a b'; do git -C $D status; done",
    'for D in -c x; do git -C $D status; done', 'for D; do git -C $D status; done', 'for D in; do git -C $D status; done',
    "for D in a; do :; done; for D in 'a b'; do git -C $D status; done",
    // IFS or a computed name changed: nothing is certain. PWD changes with cd.
    'IFS=/; D=a/b; git -C $D status', 'D=/x; export "$E"=1; git -C $D status', 'PWD=/x; cd "a b"; git -C $PWD status',
    "D='. -c k=v' bash -c 'true || D=/x; git -C $D status'",
  ])('bash may split it: %s', (line) => {
    expect(folderSplits(line, 'bash')).toContain('unquoted');
  });

  it.each([
    'git -C $dir status', 'git -C ${dir} status', 'git -C $PWD status', "$d = 'C:\\a b'; git -C $d status", '$d = "$x\\sub"; git -C $d status',
    '$d = 12; git -C $d status', "$D = 'a'\n$d = 'b'\ngit -C $script:d status", "if ($x) { $d = 'a' } else { $d = 'b' }; git -C $d status",
    "$d = $e = 'a'; git -C $d status", "foreach ($d in 'a', 'b c') { git -C $d status }", 'foreach ($d in @("a","$b", 3)) { git -C $d status }',
    "$e = 'a', 'b'; git -C $d status", "ls -Path x | tee-x -v; $d = 'a'; git -C $d status",
  ])('PowerShell keeps it whole: %s', (line) => {
    for (const splits of folderSplits(line, 'powershell')) expect(splits).toBeNull();
  });

  it.each([
    "$d = '.', '-c', 'k=v'; git -C $d status", "$d = @('.'); git -C $d status", '$d = Get-Location; git -C $d status', '$d = (pwd); git -C $d status',
    "$d = 'a' + 'b'; git -C $d status", "$d = & 'a'; git -C $d status", "$d = 'a' | Write-Output; git -C $d status", "$d = 'a' && ls; git -C $d status",
    '$d = $e; git -C $d status', "$d = 'a'; $d += 'b'; git -C $d status", "$d = '-ck=v'; git -C $d status", "$d = '. \" -c k=v'; git -C $d status",
    "$d = 'a'; if ($x) { $d = 'a', 'b' }; git -C $d status", "while ($x) { git -C $d status; $d = 'a', 'b' }", "$D = $e = 'a', 'b'; git -C $d status",
    "$script:d = 'a', 'b'; git -C $d status", '$x = @"\n$($d = ls)\n"@; git -C $d status',
    'foreach ($d in $dirs) { git -C $d status }', "foreach ($d in ('a', 'b'), 'c') { git -C $d status }", 'foreach ($d in ls) { git -C $d status }',
    // Set without an =, or by PowerShell itself.
    'ls -OutVariable d; git -C $d status', 'ls -ov:d; git -C $d status', 'ls -PipelineVariable d; git -C $d status', 'Set-Variable d $x; git -C $d status',
    'ls | Tee-Object -v d; git -C $d status', "& { git -C $args status } '.' '-c' 'k=v'", 'ls | ForEach-Object { git -C $_ status }', 'git -C $function:d status',
    'git -C $d.Path status', 'git -C $d[0] status',
    'ls \u2013OutVariable d; git -C $d status', 'ls \u2014ov d; git -C $d status',
  ])('PowerShell may split it: %s', (line) => {
    expect(folderSplits(line, 'powershell').some((splits) => splits !== null)).toBe(true);
  });

  it.each([
    ["$d = 'a', '-b'", 'several'], ["$d = 'a','b'", 'several'], ["$d = @('a',\n  'b')", 'several'], ["$d = @(); $d += '-n'", 'several'], ['$d = $a, "b"', 'several'],
    ["if ($x) { $d = 'a', 'b' } else { $d = ls }", 'several'],
    ['$d = ls', 'array'], ['$d = @(ls)', 'array'], ["$d = '-n'", 'option'], ["$d = '-n x'", 'option'], ["$d = '-n'; if ($x) { $d = '-m' }", 'option'], ["$d = '-n'; if ($x) { $d = ls }", 'several'], ["$d = ls; if ($x) { $d = '-n' }", 'several'], ["$d = '-n'; $d = 'a', 'b'", 'several'], ["$d = 'a, b' + $x", 'array'], ['Set-Variable d a,b', 'array'],
  ])('a list or an option written out counts, whatever else the variable gets: %s', (line, splits) => {
    expect(folderSplits(`${line}; git -C $d status`, 'powershell')).toEqual([splits]);
  });
});

describe('splitCommands', () => {
  describe.each([
    ['bash', bashRows],
    ['powershell', powerShellRows],
    ['powershell', powerShellEnvRows],
    ['cmd', cmdRows],
    ['bash', cmdThroughBashRows],
    ['bash', bashSplitRows],
    ['powershell', powerShellSplitRows],
    ['cmd', cmdSplitRows],
  ] as const)('%s', (shell, rows) => {
    it.each(rows)('$name', (row) => {
      const result = splitCommands(row.line, shell);
      if (row.expected === null) {
        expect(result).toBeNull();
        return;
      }
      expect(result).toMatchObject(row.expected);
    });
  });

  it('keeps argv, dynamic, splits and parts the same length', () => {
    const commands = splitCommands('FOO=1 sudo env -u X git push "$REF" `id`', 'bash');
    expect(commands).toHaveLength(2);
    for (const command of commands ?? []) {
      expect(command.dynamic).toHaveLength(command.argv.length);
      expect(command.splits).toHaveLength(command.argv.length);
      expect(command.parts).toHaveLength(command.argv.length);
    }
  });
});
