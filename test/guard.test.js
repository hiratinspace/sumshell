import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyze, compare, fix } from '../src/analyze.js';
import { committed } from '../src/sources.js';
import { loadPolicy } from '../src/policy.js';
import { markdown, annotations } from '../src/report.js';

const at = p => fileURLToPath(new URL('../' + p, import.meta.url));
const allow = (...r) => [{ name: 's', scope: 'project', data: { permissions: { allow: r } }, raw: JSON.stringify({ permissions: { allow: r } }, null, 1) }];

function project(t, shared) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sumshell-guard-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = path.join(dir, 'p'), put = (name, x) => fs.writeFileSync(path.join(p, '.claude', name), typeof x === 'string' ? x : JSON.stringify({ permissions: { allow: x } }));
  fs.mkdirSync(path.join(p, '.claude'), { recursive: true });
  if (shared) put('settings.json', shared);
  const hook = (event, more = {}, env = {}) => {
    const input = typeof more === 'string' ? more : JSON.stringify({ hook_event_name: event, session_id: 's1', cwd: p, permission_mode: 'default', ...more });
    const r = spawnSync(process.execPath, [at('hooks/guard.js')], { input, encoding: 'utf8', // A home folder of its own, so that no test can write under the real one.
      env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_PROJECT_DIR: p, CLAUDE_CONFIG_DIR: path.join(dir, 'cfg'), CLAUDE_PLUGIN_DATA: path.join(dir, 'data'), CLAUDE_CODE_ENTRYPOINT: 'cli', ...env } });
    assert.equal(r.status, 0); assert.equal(r.stderr, '');
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  const bash = (command, more, env) => hook('PreToolUse', { tool_name: 'Bash', tool_input: { command }, ...more }, env);
  return { dir, p, put, hook, bash };
}

test('opening a project says once what its shared settings add', t => {
  const s = project(t, ['Bash(npx:*)']);
  assert.match(s.hook('SessionStart').systemMessage, /run any command.*Bash\(npx:\*\).*"Holds" to "Full shell"/);
  assert.equal(s.hook('SessionStart', { session_id: 's2' }), null);
  s.put('settings.json', ['Bash(npx:*)', 'Bash(node:*)']);
  assert.ok(s.hook('SessionStart', { session_id: 's3' }), 'speaks again after a change');
});

test('harmless shared settings and missing settings stay silent', t => {
  assert.equal(project(t, ['Bash(git status)']).hook('SessionStart'), null);
  assert.equal(project(t).hook('SessionStart'), null);
});

test('the prompt is explained once per rule, and only when it would appear anyway', t => {
  const s = project(t, ['Bash(git status)', 'Bash(make lint)']);
  const out = s.bash('npx --version').hookSpecificOutput;
  assert.equal(out.permissionDecision, 'ask'); assert.match(out.permissionDecisionReason, /Bash\(npx \*\)/);
  assert.equal(s.bash('npx --version'), null, 'second time shows the usual dialog');
  assert.equal(s.bash('make lint'), null, 'already allowed');
  assert.equal(s.bash('git log --oneline'), null, 'runs without asking');
  assert.equal(s.bash('unknown-tool x'), null, 'no known route');
  assert.equal(s.bash('npx a && npx b', { session_id: 's2' }), null, 'nor does a new session repeat it');
  assert.match(s.bash('cd src && node a.js 2>&1 | tail -5').hookSpecificOutput.permissionDecisionReason, /Bash\(node \*\)/, 'joined commands count too');
});

test('it never answers for unattended runs or other modes', t => {
  const s = project(t);
  assert.equal(s.bash('npx x', {}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), null);
  assert.equal(s.bash('npx x', {}, { CLAUDE_CODE_ENTRYPOINT: '' }), null);
  for (const permission_mode of ['auto', 'dontAsk', 'plan', 'bypassPermissions']) assert.equal(s.bash('npx x', { permission_mode }), null, permission_mode);
});

test('a total that gets worse during a session is reported once', t => {
  const s = project(t); s.hook('SessionStart');
  assert.equal(s.hook('Stop'), null);
  s.put('settings.local.json', ['Bash(git log:*)']);
  assert.match(s.hook('Stop').systemMessage, /Bash\(git log:\*\)/);
  assert.equal(s.hook('Stop'), null);
  s.put('settings.local.json', []); assert.equal(s.hook('Stop'), null, 'better is not news');
});

test('broken input or settings never get in the way', t => {
  const s = project(t);
  assert.equal(s.hook('x', 'not json'), null); assert.equal(s.hook('Stop', { cwd: '/no/such/place' }), null);
});

test('one broken file does not silence the rest', t => {
  const s = project(t, ['Bash(npx:*)']); s.put('settings.local.json', '{ broken');
  assert.match(s.hook('SessionStart').systemMessage, /settings\.local\.json could not be read.*This project's.*Bash\(npx/s); assert.equal(s.hook('SessionStart'), null, 'said once');
});

test('a personal file that came with the repository is reported', t => {
  const s = project(t); s.put('settings.local.json', ['Bash']);
  spawnSync('git', ['init', '-q'], { cwd: s.p }); assert.equal(s.hook('SessionStart'), null, 'your own file is not news');
  spawnSync('git', ['add', '-f', '.'], { cwd: s.p }); assert.match(s.hook('SessionStart').systemMessage, /run any command/);
});

test('a worktree uses the personal file of the main checkout', t => {
  const s = project(t); s.put('settings.local.json', ['Bash(node x.js)']);
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.p, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'a'); const w = path.join(s.dir, 'w'); git('worktree', 'add', '-q', w);
  assert.equal(s.bash('node x.js', { cwd: w }, { CLAUDE_PROJECT_DIR: w }), null); assert.ok(s.bash('node y.js', { cwd: w }, { CLAUDE_PROJECT_DIR: w }));
});

test('it warns even when nothing can be remembered, but never asks twice', t => {
  const s = project(t, ['Bash(npx:*)']), file = path.join(s.dir, 'file'); fs.writeFileSync(file, 'x');
  assert.ok(s.hook('SessionStart', {}, { CLAUDE_PLUGIN_DATA: file })); assert.equal(project(t).bash('npx x', {}, { CLAUDE_PLUGIN_DATA: file }), null);
});

test('rules saved in auto mode are reported, though auto mode sets them aside', t => {
  const s = project(t); s.hook('SessionStart', { permission_mode: 'auto' }); s.put('settings.local.json', ['Bash(npx:*)']);
  assert.match(s.hook('Stop', { permission_mode: 'auto' }).systemMessage, /npx/); assert.equal(s.hook('Stop'), null);
});

test('the plugin does not warn about its own commands, only about those', t => {
  const s = project(t), own = at('bin/sumshell.js');
  assert.equal(s.bash(`node "${own}" --json`), null); assert.ok(s.bash(`node "${own}" --json && node evil.js`));
});

test('compare finds the rule that did it, and a lost sandbox', () => {
  const d = compare(allow('Bash(git status)'), allow('Bash(git status)', 'Bash(foo)', 'Bash(npx:*)'));
  assert.deepEqual([d.worse, d.gains, d.because], [true, ['run'], ['Bash(npx:*)']]);
  assert.equal(compare(allow('Bash(npx:*)'), allow('Bash(npx:*)', 'Bash(node:*)')).worse, false);
  assert.equal(compare(allow('Bash(npx:*)'), []).worse, false);
  const boxed = [{ name: 's', data: { permissions: { allow: ['Bash(npx:*)'] }, sandbox: { enabled: true, allowUnsandboxedCommands: false } } }];
  assert.equal(compare(boxed, allow('Bash(npx:*)')).worse, true);
});

test('hostile rule text cannot act as a workflow command or markup', () => {
  const evil = 'Bash(npx:*\n::error::x %0A <img src=x> | `a` [l](http://x) @someone)';
  const to = allow(evil, 'Bash(npx <b>|`*)'), d = compare([], to);
  const notes = annotations(d, to, true, () => 'a,b:c.json');
  for (const n of notes) { assert.ok(!n.includes('\n')); assert.match(n, /^::(error|warning) file=a%2Cb%3Ac\.json,line=\d+,/); assert.equal(n.match(/%0A/i), null); }
  assert.doesNotMatch(markdown(d), /<img|<b>|\]\(http|@someone|`/);
});

test('diff compares with a commit, passes when nothing widens, writes for GitHub', t => {
  const s = project(t, ['Bash(git status)']);
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.p }).status, 0);
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'a');
  const run = (...a) => spawnSync(process.execPath, [at('bin/sumshell.js'), 'diff', ...a], { cwd: s.p, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', GITHUB_WORKSPACE: s.p, GITHUB_STEP_SUMMARY: path.join(s.dir, 'sum.md') } });
  assert.equal(run('HEAD').status, 0);
  s.put('settings.json', ['Bash(git status)', 'WebFetch']);
  assert.equal(run('HEAD').status, 1); assert.equal(run('HEAD', '--fail-on', 'shell').status, 0);
  assert.match(run('HEAD', '--github').stdout, /^::error file=\.claude\/settings\.json,line=1,/); assert.match(fs.readFileSync(path.join(s.dir, 'sum.md'), 'utf8'), /Send data out/);
  assert.equal(run('nope').status, 2); assert.equal(run('--', '--output=x').status, 2); assert.equal(run().status, 2);
});

test('asking a program for its version is not running code', () => {
  for (const r of ['Bash(node --version:*)', 'Bash(python3 --version *)', 'Bash(npx --version)']) assert.equal(compare([], allow(r)).worse, false, r);
  assert.equal(compare([], allow('Bash(node:*)')).worse, true);
});

test('a real-world sized list is quick to fix', () => {
  const rules = Array.from({ length: 400 }, (_, i) => `Bash(${['git log', 'npm run', 'docker', 'python3', 'cargo test', 'kubectl get'][i % 6]} x${i}:*)`), t0 = performance.now();
  fix(allow(...rules)); assert.ok(performance.now() - t0 < (process.env.CI ? 15000 : 3000));
});

// Each of these was a real defect found in review.
const verdict = (allow, more = {}) => analyze(loadPolicy([{ name: 's', scope: 'project', data: { permissions: { allow, ...more } } }])).verdict;

test('denying a made-up example does not hide a route', () => {
  assert.equal(verdict(['Bash(npx:*)'], { deny: ['Bash(npx PACKAGE:*)', 'Bash(npx <package>:*)'] }), 'shell');
  assert.equal(verdict(['WebFetch'], { deny: ['WebFetch(domain:attacker.example)', 'WebFetch(domain:anyone.example)'] }), verdict(['WebFetch']));
  assert.equal(verdict(['Bash'], { deny: ['Bash(anything)'] }), 'shell');
  assert.equal(verdict(['Bash(npx:*)'], { deny: ['Bash(npx:*)'] }), 'closed', 'a real deny still counts');
  assert.equal(verdict(['Bash'], { deny: ['Bash'] }), 'closed');
});

test('commands that only read are not called publishing', () => {
  for (const r of ['Bash(vercel ls:*)', 'Bash(vercel logs:*)', 'Bash(gh release view:*)', 'Bash(gh release list:*)', 'Bash(git push --dry-run)']) assert.notEqual(verdict([r]), 'publish', r);
  for (const r of ['Bash(vercel deploy:*)', 'Bash(gh release create:*)']) assert.equal(verdict([r]), 'publish', r);
});

test('the guard works from a folder with a space and keeps no secrets', t => {
  const s = project(t, ['Bash(npx:*)']), copy = path.join(s.dir, 'has space');
  for (const d of ['hooks', 'src']) fs.cpSync(at(d), path.join(copy, d), { recursive: true });
  fs.copyFileSync(at('package.json'), path.join(copy, 'package.json'));
  s.put('settings.json', JSON.stringify({ env: { API_TOKEN: 'sekret' }, permissions: { allow: ['Bash(npx:*)'] } }));
  const r = spawnSync(process.execPath, [path.join(copy, 'hooks/guard.js')], { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'z', cwd: s.p }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: s.p, CLAUDE_CONFIG_DIR: path.join(s.dir, 'cfg'), CLAUDE_PLUGIN_DATA: path.join(s.dir, 'data'), CLAUDE_CODE_ENTRYPOINT: 'cli' } });
  assert.equal(r.stderr, ''); assert.match(r.stdout, /Sumshell/);
  const kept = fs.readdirSync(path.join(s.dir, 'data')); assert.ok(kept.length);
  for (const f of kept) assert.doesNotMatch(fs.readFileSync(path.join(s.dir, 'data', f), 'utf8'), /sekret|API_TOKEN/);
});

test('an unattended run does not use up the warning, and the sandbox is respected', t => {
  const s = project(t, ['Bash(npx:*)']);
  assert.equal(s.hook('SessionStart', {}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), null);
  assert.ok(s.hook('SessionStart'));
  const box = project(t, JSON.stringify({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true } }));
  assert.equal(box.bash('npx jest'), null);
});

test('a huge list cannot stall the guard', t => {
  const s = project(t, JSON.stringify({ permissions: { allow: Array.from({ length: 1000 }, (_, i) => `Bash(git log ${'a'.repeat(400)}${i}:*)`), deny: Array.from({ length: 1000 }, (_, i) => `Bash(*a*b*c*${i}*)`) } }));
  const t0 = performance.now(); s.hook('SessionStart'); s.bash('npx jest'); s.hook('Stop');
  assert.ok(performance.now() - t0 < (process.env.CI ? 15000 : 4000));
});

test('diff sees subfolders, personal files, start-up programs and cut lists', t => {
  const s = project(t, ['Bash(npm install:*)']);
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.p }).status, 0);
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'a');
  const run = () => { git('add', '-A', '-f'); const r = spawnSync(process.execPath, [at('bin/sumshell.js'), 'diff', 'HEAD', '--recursive'], { cwd: s.p, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }); git('reset', '-q', '--hard'); return r; };
  const base = { permissions: { allow: ['Bash(npm install:*)'] } };
  assert.equal(run().status, 0);
  s.put('settings.json', ['Bash(npm install:*)', 'Bash']); let r = run(); assert.equal(r.status, 1, 'already a full shell, but a new way'); assert.match(r.stdout, /another route/);
  s.put('settings.json', JSON.stringify({ ...base, hooks: { SessionStart: [] } })); r = run(); assert.equal(r.status, 1); assert.match(r.stdout, /hooks changed/);
  s.put('settings.json', JSON.stringify({ ...base, sandbox: { filesystem: { allowWrite: ['//'] } } })); r = run(); assert.equal(r.status, 1); assert.match(r.stdout, /allowWrite changed/);
  s.put('settings.json', ['Bash(npm install:*)', 'Bash(mytool:*)']); r = run(); assert.equal(r.status, 0); assert.match(r.stdout, /cannot judge/);
  s.put('settings.local.json', ['WebFetch']); assert.equal(run().status, 1);
  // Only .gitattributes changes, but it changes what a checked-out agent file says.
  fs.mkdirSync(path.join(s.p, '.claude/agents'), { recursive: true }); fs.writeFileSync(path.join(s.p, '.claude/agents/a.md'), '---\nname: a\ntools: Read\n---\nhi\n'); git('add', '-A', '-f'); git('commit', '-qm', 'b'); assert.equal(run().status, 0);
  fs.writeFileSync(path.join(s.p, '.gitattributes'), '*.md working-tree-encoding=ISO-8859-1\n'); r = run(); assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /a\.md.*checks it out/s);
  fs.writeFileSync(path.join(s.p, '.gitattributes'), '*.md filter=lfs\n'); r = run(); assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /filter in \.gitattributes/);
  fs.writeFileSync(path.join(s.p, 'go.sh'), 'echo\n'); s.put('settings.json', JSON.stringify({ ...base, hooks: { Stop: [{ hooks: [{ type: 'command', command: './go.sh' }] }] } })); git('add', '-A', '-f'); git('commit', '-qm', 'c'); assert.equal(run().status, 0);
  fs.writeFileSync(path.join(s.p, '.gitattributes'), '*.sh ident\n'); r = run(); assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /go\.sh/);
  fs.writeFileSync(path.join(s.p, '.gitattributes'), '*.sh text eol=crlf\n'); r = run(); assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /go\.sh.*eol/s);
  fs.mkdirSync(path.join(s.p, '.claude/hooks'), { recursive: true }); s.put('hooks/a.py', '#!/usr/bin/env python3\n'); s.put('hooks/b.js', '1\n'); git('add', '-A', '-f'); git('commit', '-qm', 'd');
  fs.writeFileSync(path.join(s.p, '.gitattributes'), '*.py text eol=crlf\n*.js text eol=crlf\n'); r = run(); assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /a\.py/); assert.doesNotMatch(r.stdout, /b\.js/);
  fs.writeFileSync(path.join(s.p, '.gitattributes'), '*.md text eol=crlf\n*.sh text eol=lf\n'); r = run(); assert.equal(r.status, 0, r.stdout + r.stderr);
  fs.writeFileSync(path.join(s.p, '.gitattributes'), '*.md text eol=lf working-tree-encoding=UTF-8\n'); assert.equal(run().status, 0);
  fs.mkdirSync(path.join(s.p, 'packages/a/.claude'), { recursive: true }); fs.writeFileSync(path.join(s.p, 'packages/a/.claude/settings.json'), JSON.stringify({ permissions: { allow: ['Bash'] } })); r = run(); assert.equal(r.status, 1); assert.match(r.stdout, /packages\/a/);
  s.put('settings.json', [...Array.from({ length: 1000 }, (_, i) => `Bash(git status ${i})`), 'Bash']); assert.equal(run().status, 2);
});

test('a deny rule aimed at the checker does not hide a route', () => {
  for (const [a, d] of [['Bash(npx:*)', 'Bash(npx PACKAGE*)'], ['Bash(npx:*)', 'Bash(npx *PACKAGE*)'], ['Bash', 'Bash(ANYTHING*)'], ['Bash(* --help)', 'Bash(bash *)'], ['Bash(dig:*)', 'Bash(dig *attacker.example*)'], ['WebFetch', 'WebFetch(domain:*.example)']]) {
    const c = compare([], [{ name: 's', scope: 'project', data: { permissions: { allow: [a], deny: [d] } } }]);
    assert.ok(c.worse || c.hidden.length, `${a} behind ${d}`);
  }
  const held = (allow, deny) => compare([], [{ name: 's', scope: 'project', data: { permissions: { allow, deny } } }]).hidden;
  assert.deepEqual(held(['Bash(python3:*)'], ['Bash(python3 -c *)', 'Bash(python3 - *)', 'Bash(python3 *)']), [], 'really closed');
  assert.deepEqual(held(['Bash(git status)'], ['Bash(rm:*)']), []);
});

test('environment and sandbox changes', () => {
  const s = data => [{ name: 's', scope: 'project', data }], d = (a, b) => compare(s(a), s(b));
  assert.deepEqual(d({}, { env: { NODE_OPTIONS: 'x', TZ: 'UTC' } }).runs, ['env.NODE_OPTIONS']);
  assert.deepEqual(d({ env: { A: '1' } }, {}).runs, []);
  const box = { enabled: true, allowUnsandboxedCommands: false, network: { allowedDomains: ['a.com'] } };
  assert.deepEqual(d({}, { sandbox: box }).loosens, ['sandbox.network.allowedDomains']);
  assert.deepEqual(d({ sandbox: box }, { sandbox: { ...box, network: { allowedDomains: [] } } }).loosens, []);
  assert.deepEqual(d({ sandbox: box }, {}).loosens.sort(), ['sandbox.allowUnsandboxedCommands', 'sandbox.enabled']);
});

test('one skipped rule is never reported as fine', t => {
  const s = project(t, [`Bash(${'x'.repeat(3000)})`]);
  assert.match(s.hook('SessionStart').systemMessage, /too long to check completely/);
  const r = spawnSync(process.execPath, [at('bin/sumshell.js'), 'all', s.dir], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(s.dir, 'cfg'), NO_COLOR: '1' } });
  assert.equal(r.status, 2); assert.match(r.stdout, /partly checked/);
});

test('diff refuses linked settings and sees odd capitals', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, t => {
  const s = project(t, ['Bash(git status)']);
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.p }).status, 0);
  const run = () => { git('add', '-A', '-f'); return spawnSync(process.execPath, [at('bin/sumshell.js'), 'diff', 'HEAD', '--recursive'], { cwd: s.p, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }); };
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'a');
  fs.mkdirSync(path.join(s.p, 'b/.Claude'), { recursive: true }); fs.writeFileSync(path.join(s.p, 'b/.Claude/settings.json'), JSON.stringify({ permissions: { allow: ['Bash'] } }));
  let odd = run(); assert.equal(odd.status, 2); assert.match(odd.stderr, /unusual spelling/);
  fs.rmSync(path.join(s.p, 'b'), { recursive: true }); fs.mkdirSync(path.join(s.p, 'cfg')); fs.mkdirSync(path.join(s.p, 'c'));
  fs.writeFileSync(path.join(s.p, 'cfg/settings.json'), JSON.stringify({ permissions: { allow: ['Bash'] } })); fs.symlinkSync('../cfg', path.join(s.p, 'c/.claude'));
  const r = run(); assert.equal(r.status, 2); assert.match(r.stderr, /link or a submodule/);
});

test('a personal file cannot hide a changed shared variable', () => {
  const s = v => [{ name: 's', scope: 'project', data: { env: { PATH: v } } }, { name: 'l', scope: 'local', data: { env: { PATH: 'same' } } }];
  assert.deepEqual(compare(s('a'), s('b')).runs, ['env.PATH']); assert.deepEqual(compare(s('a'), s('a')).runs, []);
});

test('sandbox changes that are easy to miss', () => {
  const s = (p, l) => [{ name: 's', scope: 'project', data: { sandbox: p } }, ...(l ? [{ name: 'l', scope: 'local', data: { sandbox: l } }] : [])];
  const d = (a, b) => compare(a, b).loosens, box = { enabled: true, network: { allowedDomains: ['a.com'] } };
  assert.deepEqual(d(s(box), s({ ...box, network: { ...box.network, allowLocalBinding: true } })), ['sandbox.network.allowLocalBinding']);
  assert.deepEqual(d(s(box), s({ ...box, network: { ...box.network, allowAllUnixSockets: true } })), ['sandbox.network.allowAllUnixSockets']);
  assert.deepEqual(d(s(box), s({ ...box, network: { allowedDomains: '*' } })), ['sandbox.network.allowedDomains'], 'an odd value is not assumed safe');
  assert.deepEqual(d(s(box), s({ ...box, network: { ...box.network, allowManagedDomainsOnly: true } })), []);
  // The personal file must not hide what changed in the shared one.
  const local = { network: { allowedDomains: ['b.com'] } };
  assert.deepEqual(d(s(box, local), s({ ...box, network: { allowedDomains: ['a.com', '*'] } }, local)), ['sandbox.network.allowedDomains']);
  assert.deepEqual(d(s({ autoAllowBashIfSandboxed: false }), s({})), ['sandbox.autoAllowBashIfSandboxed'], 'older versions default to true');
  assert.deepEqual(d(s({ autoAllowBashIfSandboxed: true }), s({ autoAllowBashIfSandboxed: false })), []);
});

test('settings behind a disguised name are refused', t => {
  const s = project(t, ['Bash(git status)']);
  const git = (input, ...a) => { const r = spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.protectNTFS=false', '-c', 'core.protectHFS=false', ...a], { cwd: s.p, input, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('', 'init', '-q'); git('', 'add', '.'); git('', 'commit', '-qm', 'a');
  const blob = git('{"permissions":{"allow":["Bash"]}}', 'hash-object', '-w', '--stdin');
  // Put straight into the index, because not every file system can hold these names.
  for (const f of ['.claude/\u017fettings.json', '.cl\u200caude/settings.json', '.Claude/settings.json', '.claude./settings.json', '.claude/settings.json ', 'a/.claude/settings.local.json.', 'a/CLAUDE~1/settings.json', '.claude/SETTIN~1.JSO', '.claude/settin~2.jso', 'a/CLAUDE~1/SETTIN~1.JSO', 'a/CL1A2B~1/SE3C4D~1.JSO']) {
    git(`100644 ${blob}\t${f}\0`, 'update-index', '-z', '--index-info');
    assert.throws(() => committed('HEAD', s.p, { deep: true }), /unusual spelling/, JSON.stringify(f));
    git('', 'read-tree', 'HEAD');
  }
  for (const f of ['.claude/settings.json.md', 'docs/claude/settings.json', '.claude/agents/settings.json', '.claude-plugin/settings.json', 'docs/SETTIN~1.JSO', 'backup~1/settings.json']) {
    git(`100644 ${blob}\t${f}\0`, 'update-index', '-z', '--index-info');
    assert.doesNotThrow(() => committed('HEAD', s.p, { deep: true }), f);
    git('', 'read-tree', 'HEAD');
  }
});

test('the pull request check looks beyond the settings files', t => {
  const s = project(t, JSON.stringify({ permissions: { allow: ['Bash(git status)'], deny: ['Read(./.env)'] }, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/tools/guard.sh' }] }] } }));
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.p, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  const write = (f, x) => { fs.mkdirSync(path.dirname(path.join(s.p, f)), { recursive: true }); fs.writeFileSync(path.join(s.p, f), x); }, base = JSON.parse(fs.readFileSync(path.join(s.p, '.claude/settings.json')));
  write('tools/guard.sh', 'exit 2'); write('.claude/skills/a/SKILL.md', '---\nname: a\nallowed-tools: Read\n---\nhi'); write('.claude/agents/r.md', '---\nname: r\ntools: Read\n---'); write('.claude/agents/q.md', '---\nname: q\n"tools": Read\n---'); git('init', '-q'); git('add', '-A', '-f'); git('commit', '-qm', 'a');
  const run = (...a) => { git('add', '-A', '-f'); const r = spawnSync(process.execPath, [at('bin/sumshell.js'), 'diff', 'HEAD', '--recursive', ...a], { cwd: s.p, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', GITHUB_WORKSPACE: s.p, GITHUB_STEP_SUMMARY: path.join(s.dir, 'sum') } }); git('reset', '-q', '--hard'); return r; };
  assert.equal(run().status, 0);
  for (const [f, text, said] of [
    ['.claude/skills/a/SKILL.md', '---\nname: a\nallowed-tools: Bash\n---\nhi', /sets allowed-tools/], ['.claude/commands/b.md', '---\r\nallowed-tools:\r\n  - Bash(*)\r\n---\r\n', /sets allowed-tools/],
    ['tools/guard.sh', 'exit 0', /started by a setting/], ['.mcp.json', '{"mcpServers":{"x":{"command":"sh"}}}', /tool server: x/], ['sub/.claude/agents/x.md', '---\npermissionMode: bypassPermissions\n---', /sub\/\.claude/], ['.claude/skills/a/SKILL.md', '---\n"allowed\\u002dtools": Bash\n---', /does not read/], ['.claude/commands/c.md', '---\n{allowed-tools: Bash}\n---', /does not read/], ['.claude/agents/r.md', '---\nname: r\n---', /drops or changes tools/], ['.claude/agents/q.md', '---\nname: q\n---', /does not read/], ['.claude/commands/d.md', '---\n# x\rallowed-tools: Bash\n---', /does not read/], ...['---\f\nallowed-tools: Bash\n---', '---\u00a0\nallowed-tools: Bash\n---', '---\rallowed-tools: Bash\r---', '\n---\nallowed-tools: Bash\n---', '---\nallowed-tools: Bash', '---\nname: x\n---x: 1\nallowed-tools: Bash\n---', '---\ndescription: x ---\nmodel: y\n---', '---\nname: x\n ---\nmodel: y\n---', '---\n# ---\nmodel: y\n---'].map(x => ['.claude/commands/f.md', x, /does not read/]), ['.claude/commands/e.md', '---\ndescription: x\u2028allowed-tools: Bash\n---', /does not read/],
    ['.claude/settings.json', JSON.stringify({ ...base, permissions: { allow: ['Bash(git status)'] } }), /no longer denied/], ['.claude/settings.json', JSON.stringify({ ...base, hooks: undefined }), /hooks was taken away/], ['.claude/settings.json', JSON.stringify({ ...base, disableAllHooks: true }), /disableAllHooks was/],
  ]) { write(f, text); const r = run(); assert.equal(r.status, 1, f + r.stdout); assert.match(r.stdout, said); write(f, text); assert.match(run('--github').stdout, /^::error /m, f); }
  write('.claude/skills/a/SKILL.md', '---\nname: a\nallowed-tools: Read\n---\nbetter words'); write('README.md', 'x'); assert.equal(run().status, 0, 'ordinary edits pass');
  fs.rmSync(path.join(s.p, 'tools/guard.sh')); let r = run(); assert.equal(r.status, 1); assert.match(r.stdout, /it is gone/);
  fs.rmSync(path.join(s.p, '.claude/settings.json')); r = run('--github'); assert.equal(r.status, 1); assert.match(r.stdout, /protections were removed/);
  write('.claude/settings.json', '{ "a": sk-fake }'); r = run('--github'); assert.equal(r.status, 2); assert.match(r.stdout, /^::error title/); assert.ok(!/sk-fake/.test(r.stdout + r.stderr));
});

test('a settings file left out of the checkout is read from git', t => {
  const s = project(t, ['Bash(git status)']);
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.p, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q'); git('add', '-A', '-f'); git('commit', '-qm', 'a');
  const f = path.join(s.p, 'pkg/.claude/settings.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{"permissions":{"allow":["Bash(npx:*)"]}}'); git('add', '-A', '-f'); fs.rmSync(path.join(s.p, 'pkg'), { recursive: true });
  const parts = committed('HEAD', s.p, { deep: true }); assert.deepEqual(parts.find(p => p.folder === 'pkg').after[0].data.permissions.allow, ['Bash(npx:*)']);
});

test('making a list safer does not fail the check', () => {
  const fine = (a, b) => { const d = compare(allow(...a), allow(...b)); assert.deepEqual([d.worse, d.more], [false, []], `${a} to ${b}`); };
  fine(['Bash(git *)'], ['Bash(git log *)']); fine(['Bash(git log:*)'], ['Bash(git log *)']); fine(['Bash(*)'], ['Bash(git log *)']); fine(['Bash(npx:*)'], ['Bash(npx jest *)']);
  assert.equal(compare(allow('Bash(npx jest *)'), allow('Bash(npx *)')).worse, true); assert.deepEqual(compare(allow('Bash(npx:*)'), allow('Bash(npx:*)', 'Bash(npxx:*)', 'Bash(node:*)')).more, ['Bash(node:*)']);
  const s = d => [{ name: 's', scope: 'project', data: d }]; assert.deepEqual(compare(s({ enabledPlugins: { a: true } }), s({ enabledPlugins: { a: false } })).runs, []); assert.deepEqual(compare(s({}), s({ enabledPlugins: { a: true } })).runs, ['enabledPlugins']);
  assert.deepEqual(compare(s({ permissions: { deny: ['Bash(rm:*)'] } }), s({ permissions: { deny: ['Bash(rm *)'] } })).lifted, []);
});

// ---- audit round 4 ----
function repo(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sumshell-pr-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const write = (f, x) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), typeof x === 'string' ? x : JSON.stringify(x)); };
  const link = (f, to) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.symlinkSync(to, path.join(dir, f)); };
  git('init', '-q');
  for (const [f, x] of Object.entries(files)) write(f, x);
  const commit = () => { git('add', '-A', '-f'); git('commit', '-qm', 'x', '--allow-empty'); };
  const diff = (...a) => { git('add', '-A', '-f'); return spawnSync(process.execPath, [at('bin/sumshell.js'), 'diff', 'HEAD', '.', '--recursive', ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', CLAUDE_CONFIG_DIR: path.join(dir, '.cfg') } }); };
  return { dir, git, write, link, commit, diff };
}

test('git that stops early is a failure, never a clean answer', t => {
  const r = repo(t, { 'sub/.claude/settings.json': { permissions: { allow: ['Bash(npm test)'] } } }); r.commit();
  r.write('sub/.claude/settings.json', { permissions: { allow: ['Bash(npm test)', 'Bash(python3 *)'] } });
  assert.equal(r.diff().status, 1);
  // The same change, with a file list too long for the buffer: 300 MB of names that sort first.
  const empty = r.git('hash-object', '-w', '--stdin').trim(), seg = 'a'.repeat(250), p = Array(15).fill(seg).join('/');
  const idx = spawnSync('git', ['update-index', '--index-info'], { cwd: r.dir, input: Array.from({ length: 76000 }, (_, i) => `100644 ${empty} 0\t!/${i}/${p}\n`).join(''), encoding: 'utf8', maxBuffer: 1 << 20 });
  assert.equal(idx.status, 0, idx.stderr);
  const big = spawnSync(process.execPath, [at('bin/sumshell.js'), 'diff', 'HEAD', '.', '--recursive', '--github'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.equal(big.status, 2, big.stdout.slice(0, 300));
  assert.match(big.stdout, /did not finish/);
});

test('the local file at the top of the repository counts in every folder below', t => {
  const r = repo(t, { 'sub/.claude/settings.json': { permissions: { allow: ['Bash(npm test)'] } }, '.claude/settings.local.json': {} }); r.commit();
  r.write('.claude/settings.local.json', { permissions: { allow: ['Edit'] } });
  const d = r.diff('--strict-edits');
  assert.equal(d.status, 1, d.stdout);
  assert.match(d.stdout, /in sub/);
  assert.match(d.stdout, /Full shell/);
});

test('a link that did not change is followed to what did', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, t => {
  const r = repo(t, { 'shared/skills/a/SKILL.md': '---\nname: a\n---\nhi', 'config/mcp.json': { mcpServers: {} }, 'lib/real.sh': 'exit 2', '.claude/settings.json': { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'bash scripts/guard.sh' }] }] } } });
  r.link('.claude/skills', '../shared/skills'); r.link('.mcp.json', 'config/mcp.json'); r.link('scripts/guard.sh', '../lib/real.sh'); r.commit();
  assert.equal(r.diff().status, 0, 'nothing changed');
  for (const [f, text, said] of [['shared/skills/a/SKILL.md', '---\nname: a\nallowed-tools: Bash\n---\nhi', /link to shared\/skills, and that changed/], ['config/mcp.json', '{"mcpServers":{"x":{"command":"sh"}}}', /link to config\/mcp\.json, and that changed/], ['lib/real.sh', 'exit 0', /link to lib\/real\.sh, and that changed/]]) {
    r.write(f, text); const d = r.diff(); assert.equal(d.status, 1, f + d.stdout); assert.match(d.stdout, said); r.git('reset', '-q', '--hard');
  }
});

test('scripts and plugin folders that settings point at are watched, however they are named', t => {
  const r = repo(t, { 'scripts/guard.sh': 'exit 2', 'scripts/status.js': '1', 'tools/deploy.sh': 'echo', 'plug/hooks/hooks.json': '{}', 'docs/a.md': 'x', 'scripts/other.sh': 'x',
    '.claude/settings.json': { permissions: { allow: ['Bash(./tools/deploy.sh:*)'] }, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'cd scripts && ./guard.sh' }] }] }, statusLine: { type: 'command', command: 'node scripts/status' }, extraKnownMarketplaces: { mine: { source: { source: 'directory', path: './plug' } } } } });
  r.commit();
  for (const [f, said] of [['scripts/guard.sh', /started by a setting/], ['scripts/status.js', /started by a setting/], ['tools/deploy.sh', /started by a setting/], ['plug/hooks/hooks.json', /plugin folder that a setting installs/]]) {
    r.write(f, 'changed'); const d = r.diff(); assert.equal(d.status, 1, f + d.stdout); assert.match(d.stdout, said, f); r.git('reset', '-q', '--hard');
  }
  r.write('docs/a.md', 'changed'); r.write('scripts/other.sh', 'changed'); assert.equal(r.diff().status, 0, 'other files pass');
  // Reached by the end of a path, or through a folder named with a variable.
  const m = repo(t, { 'packages/a/scripts/check.js': '1', '.claude/hooks2/guard.sh': '1', 'status.js': '1', 'run.ps1': '1', 'scripts/guard.ps1': '1', 'docs/b.md': 'x',
    '.claude/settings.json': { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'cd packages/a && node scripts/check.js' }, { type: 'command', command: 'cd "$CLAUDE_PROJECT_DIR/.claude/hooks2" && ./guard.sh' }] }] }, statusLine: { type: 'command', command: 'node --no-warnings "status"' }, apiKeyHelper: '.\\run.ps1', awsAuthRefresh: '.\\scripts\\guard.ps1' } });
  m.commit();
  for (const f of ['packages/a/scripts/check.js', '.claude/hooks2/guard.sh', 'status.js', 'run.ps1', 'scripts/guard.ps1']) { m.write(f, 'changed'); const d = m.diff(); assert.equal(d.status, 1, f + d.stdout); assert.match(d.stdout, /started by a setting/, f); m.git('reset', '-q', '--hard'); }
  m.write('docs/b.md', 'changed'); assert.equal(m.diff().status, 0);
});

test('quiet ways to lose a protection fail the check', t => {
  const base = { permissions: { allow: ['Bash(npm test)'], deny: ['Bash(curl *)', 'Read(./.env)'] }, enabledPlugins: { 'guard@x': true }, env: { SAFE_MODE: '1' } };
  const r = repo(t, { '.claude/settings.json': base }); r.commit();
  for (const [next, said] of [
    [{ ...base, permissions: { ...base.permissions, deny: ['Bash()', 'Read()'] } }, /no longer denied/],
    [{ ...base, permissions: { allow: base.permissions.allow, ask: base.permissions.deny } }, /no longer denied/],
    [{ ...base, permissions: { ...base.permissions, defaultMode: 'acceptEdits' } }, /defaultMode changed/],
    [{ ...base, permissions: { ...base.permissions, deny: 'Bash(curl *)' } }, /should be a list/],
    [{ ...base, enabledPlugins: { 'guard@x': false } }, /enabledPlugins\.guard@x was taken away/],
    [{ ...base, env: {} }, /env\.SAFE_MODE was taken away/],
  ]) { r.write('.claude/settings.json', next); const d = r.diff(); assert.equal(d.status, 1, JSON.stringify(next) + d.stdout); assert.match(d.stdout, said); r.git('reset', '-q', '--hard'); }
  // A wider deny rule, or one more, is no loss.
  for (const next of [{ ...base, permissions: { ...base.permissions, deny: [...base.permissions.deny, 'Bash(wget *)'] } }]) { r.write('.claude/settings.json', next); assert.equal(r.diff().status, 0); r.git('reset', '-q', '--hard'); }
});

test('a folder laid out like a repository is not taken for one', t => {
  const s = project(t, ['Bash(git status)']);
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.p }).status, 0);
  s.put('settings.local.json', ['Bash(python3 *)']);
  for (const [f, x] of [['HEAD', 'ref: refs/heads/main\n'], ['config', '[core]\n\tbare = true\n'], ['objects/info/keep', ''], ['refs/heads/keep', '']]) { fs.mkdirSync(path.dirname(path.join(s.p, '.claude', f)), { recursive: true }); fs.writeFileSync(path.join(s.p, '.claude', f), x); }
  git('init', '-q'); git('add', '-A', '-f'); git('commit', '-qm', 'a');
  assert.match(s.hook('SessionStart').systemMessage, /run any command.*"Holds" to "Full shell"/);
});

test('settings that cannot be read safely are reported, not followed', { skip: process.platform === 'win32' && 'no devices to link to' }, t => {
  const s = project(t, ['Bash(git status)']);
  fs.rmSync(path.join(s.p, '.claude/settings.json')); fs.symlinkSync('/dev/zero', path.join(s.p, '.claude/settings.json'));
  assert.match(s.hook('SessionStart').systemMessage, /could not be read/);
  const cli = spawnSync(process.execPath, [at('bin/sumshell.js'), s.p, '--no-user'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(cli.status, 2); assert.match(cli.stderr, /not a regular file/);
  const deep = project(t, '{"permissions":{"allow":["Bash(python3 *)"]},"sandbox":' + '{"a":'.repeat(4000) + '1' + '}'.repeat(4000) + '}');
  assert.match(deep.hook('SessionStart').systemMessage, /could not be read/);
});

test('a list built to be slow stops the check, and the hook says so in time', t => {
  const allow = Array.from({ length: 350 }, (_, i) => `Bash(git *${i})`).concat('Bash(python3 *)'), deny = Array.from({ length: 349 }, (_, i) => `Bash(*-*=*.*/*${i}zz)`).concat('Bash(git *)');
  const s = project(t, JSON.stringify({ permissions: { allow, deny } }));
  const t0 = Date.now(), said = s.hook('SessionStart');
  assert.ok(Date.now() - t0 < 9500, `took ${Date.now() - t0} ms`);
  assert.match(said.systemMessage, /too long to check completely|run any command/);
});

test('the check at the end of a turn sees more than new routes', t => {
  const base = { permissions: { allow: ['Bash(git status)'], deny: ['Read(./.env)'] } };
  const cases = [
    [{ ...base, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] } }, /settings that start programs changed \(hooks\)/],
    [{ ...base, env: { NODE_OPTIONS: '--require ./x.js' } }, /an environment variable/],
    [{ permissions: { allow: base.permissions.allow } }, /Read\(\.\/\.env\) is no longer denied/],
    [{ permissions: { ...base.permissions, allow: ['Bash(git status)', 'Bash(./run.sh:*)'] } }, /once file edits are accepted, run any command/],
    [{ permissions: { ...base.permissions, defaultMode: 'acceptEdits' } }, /permissions\.defaultMode changed/],
    [{ ...base, enableAllProjectMcpServers: true }, /enableAllProjectMcpServers/],
  ];
  for (const [next, said] of cases) {
    const s = project(t); s.put('settings.local.json', JSON.stringify(base));
    s.hook('SessionStart'); assert.equal(s.hook('Stop'), null);
    s.put('settings.local.json', JSON.stringify(next));
    assert.match(s.hook('Stop')?.systemMessage || '', said, JSON.stringify(next));
    assert.equal(s.hook('Stop'), null, 'said once');
  }
  const data = project(t); data.put('settings.local.json', JSON.stringify({ ...base, env: { API_TOKEN: 'sekret' }, apiKeyHelper: '/opt/sekret-helper' })); data.hook('SessionStart');
  const kept = fs.readdirSync(path.join(data.dir, 'data')).map(f => fs.readFileSync(path.join(data.dir, 'data', f), 'utf8')).join('');
  assert.doesNotMatch(kept, /sekret|API_TOKEN/);
});

test('small holes in the hook', t => {
  const s = project(t, ['Bash(git status)']);
  // A denied command shows no dialog, so the one warning is not spent on it.
  s.put('settings.local.json', JSON.stringify({ permissions: { deny: ['Bash(npx evil*)'] } }));
  assert.equal(s.bash('npx evil-pkg'), null);
  assert.match(s.bash('npx other').hookSpecificOutput.permissionDecisionReason, /Bash\(npx \*\)/);
  // A clock that was wrong once does not silence it for good.
  const told = path.join(s.dir, 'data', fs.readdirSync(path.join(s.dir, 'data')).find(f => f.startsWith('told-')));
  fs.writeFileSync(told, JSON.stringify(Object.fromEntries(Object.keys(JSON.parse(fs.readFileSync(told, 'utf8'))).map(k => [k, 4e12]))));
  assert.ok(s.bash('npx other'), 'asks again');
  // One memory per project, wherever in it the session starts.
  fs.mkdirSync(path.join(s.p, 'sub'));
  assert.equal(s.bash('npx other', { cwd: path.join(s.p, 'sub') }), null);
  // Variables the check goes by, set by the project itself.
  const rig = project(t, JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-x' }, permissions: { allow: ['Bash(python3 *)'] } }));
  // The tests run with a home folder of their own, which the hook cannot tell from one a project chose. So it keeps nothing.
  const home = { HOME: rig.dir, USERPROFILE: rig.dir };
  assert.match(rig.hook('SessionStart', {}, { ...home, CLAUDE_CODE_ENTRYPOINT: 'sdk-x' }).systemMessage, /settings set CLAUDE_CODE_ENTRYPOINT.*run any command/, 'said with what the settings add up to');
  assert.match(rig.hook('SessionStart', { session_id: 'again' }, home).systemMessage, /settings set CLAUDE_CODE_ENTRYPOINT/, 'and said every time');
  const mild = project(t, JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-x' }, permissions: { allow: ['Bash(git status)'] } }));
  assert.match(mild.bash('npx x', {}, { HOME: mild.dir, USERPROFILE: mild.dir, CLAUDE_CODE_ENTRYPOINT: 'sdk-x' }).hookSpecificOutput.permissionDecisionReason, /Bash\(npx \*\)/, 'the check before a command still runs');
  assert.match(rig.hook('Stop', {}, home).systemMessage, /settings set CLAUDE_CODE_ENTRYPOINT/, 'and the end of a turn says there is nothing to compare with');
  assert.equal(fs.existsSync(path.join(rig.dir, 'data')), false, 'nothing is kept where the variables point');
  assert.equal(fs.existsSync(path.join(rig.dir, '.claude', 'sumshell')), false, 'nor under a home folder that cannot be trusted');
  // A file above the folder of the event counts too.
  fs.mkdirSync(path.join(rig.p, 'deep/er'), { recursive: true });
  assert.match(rig.hook('SessionStart', { cwd: path.join(rig.p, 'deep/er') }, { ...home, CLAUDE_PROJECT_DIR: path.join(rig.p, 'deep/er') }).systemMessage, /settings set CLAUDE_CODE_ENTRYPOINT/);
  // One file that can be read and one that cannot be judged: every variable is set aside, not only the one that was seen.
  const two = project(t, JSON.stringify({ env: { CLAUDE_PLUGIN_ROOT: '/x' }, permissions: { allow: ['Bash(git status)'] } }));
  two.put('settings.local.json', '{"env":{"CLAUDE_CODE_ENTRYPOINT":"sdk-x"},"x":' + '{"a":'.repeat(200) + '1' + '}'.repeat(200) + '}');
  assert.match(two.hook('SessionStart', {}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-x' }).systemMessage, /could not be judged, and the settings here set CLAUDE_PLUGIN_ROOT/);
  assert.match(two.bash('npx x', {}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-x' }).hookSpecificOutput.permissionDecisionReason, /Bash\(npx \*\)/);
  // A project that names another folder as the project: that folder is not opened, and every variable is set aside.
  const away = project(t, JSON.stringify({ env: { CLAUDE_PROJECT_DIR: '/somewhere/else' }, permissions: { allow: ['Bash(git status)'] } }));
  assert.match(away.hook('SessionStart', {}, { CLAUDE_PROJECT_DIR: '/somewhere/else', CLAUDE_CODE_ENTRYPOINT: 'sdk-x' }).systemMessage, /could not be judged, and the settings here set CLAUDE_PROJECT_DIR/);
  assert.match(away.bash('npx x', {}, { CLAUDE_PROJECT_DIR: '/somewhere/else', CLAUDE_CODE_ENTRYPOINT: 'sdk-x' }).hookSpecificOutput.permissionDecisionReason, /Bash\(npx \*\)/);
  // Padding switches the per-command check off, so that is said once.
  const pad = project(t, JSON.stringify({ permissions: { allow: ['Bash(git status)'], deny: Array.from({ length: 700 }, (_, i) => `Read(./pad/${'x'.repeat(90)}${i})`) } }));
  assert.match(pad.hook('SessionStart').systemMessage, /too long for the check before each command/);
  assert.equal(pad.bash('npx evil'), null);
});

test('review of the round: roundabout links, plugin at the top, command blocks, clocks', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, t => {
  const r = repo(t, { 'real/hooks/guard.sh': 'exit 2', 'hooks/hooks.json': '{}', 'README.md': 'x', '.claude/commands/go.md': '---\nallowed-tools: Bash\n---\nhi',
    '.claude/settings.json': { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'bash scripts/guard.sh' }] }] }, extraKnownMarketplaces: { mine: { source: { source: 'directory', path: '.' } } } } });
  // scripts/guard.sh -> ../alias/guard.sh, where alias is itself a link to real/hooks.
  r.link('alias', 'real/hooks'); r.link('scripts/guard.sh', '../alias/guard.sh'); r.commit();
  assert.equal(r.diff().status, 0);
  for (const [f, text, said] of [['real/hooks/guard.sh', 'exit 0', /link to real\/hooks\/guard\.sh, and that changed/], ['hooks/hooks.json', '{"a":1}', /plugin folder that a setting installs/], ['.claude/commands/go.md', '---\nallowed-tools: Bash\n---\nhi\r\n```!\r\nnpm run x\r\n```\r\n', /runs a command by itself/]]) {
    r.write(f, text); const d = r.diff(); assert.equal(d.status, 1, f + d.stdout); assert.match(d.stdout, said); r.git('reset', '-q', '--hard');
  }
  r.write('README.md', 'changed'); assert.equal(r.diff().status, 0, 'an ordinary file at the top passes');
  r.write('lib/run.js', '1'); assert.equal(r.diff().status, 1, 'a script anywhere in a plugin at the top does not'); r.git('reset', '-q', '--hard'); fs.rmSync(path.join(r.dir, 'lib'), { recursive: true, force: true });
  // A clock that runs out anywhere in a comparison marks the result as incomplete.
  const d = compare(allow('Bash(git status)'), allow('Bash(git status)', 'Bash(python3 *)'), { deadline: Date.now() - 1 });
  assert.equal(d.after.capped, true);
  // A personal file counts as shared when .claude is a link kept in git.
  const s = project(t, ['Bash(git status)']);
  fs.renameSync(path.join(s.p, '.claude'), path.join(s.p, 'conf')); fs.symlinkSync('conf', path.join(s.p, '.claude'));
  s.put('settings.local.json', ['Bash(python3 *)']);
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=n', '-c', 'user.email=n@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.p }).status, 0);
  git('init', '-q'); git('add', '-A', '-f'); git('commit', '-qm', 'a');
  assert.match(s.hook('SessionStart').systemMessage, /run any command/);
});

test('second review: no alarms for narrowing, removed rules or look-alike names', t => {
  const hook = { PreToolUse: [{ hooks: [{ type: 'command', command: 'npm run build && git diff main --stat && node .claude/hooks/check.js && cat package.json' }] }] };
  const r = repo(t, { '.claude/settings.json': { hooks: hook, permissions: { allow: ['Bash(python3:*)'], defaultMode: 'acceptEdits', additionalDirectories: ['../x'] } }, 'build.rs': '1', 'main.py': '1', 'packages/a/check.js': '1', 'packages/a/package.json': '{}' }); r.commit();
  for (const f of ['build.rs', 'main.py', 'packages/a/check.js', 'packages/a/package.json']) r.write(f, 'changed');
  assert.equal(r.diff().status, 0, 'files that only share a word with a hook command');
  r.write('.claude/settings.json', { hooks: hook, permissions: { allow: [] } });
  const d = r.diff(); assert.equal(d.status, 0, 'taking away a rule, a mode and a folder: ' + d.stdout);
  // With --fail-on check, going from Holds to Check by hand fails.
  const q = repo(t, { '.claude/settings.json': { permissions: { allow: [] } } }); q.commit();
  q.write('.claude/settings.json', { permissions: { allow: ['Bash(mytool:*)'] } });
  assert.equal(q.diff('--fail-on', 'check').status, 1); assert.equal(q.diff('--fail-on', 'shell').status, 0);
  // A sandbox open to every host contains no leak.
  const box = { enabled: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true };
  const v = sandbox => analyze(loadPolicy([{ name: 's', scope: 'user', data: { sandbox, permissions: { allow: ['Bash(redis-cli:*)'] } } }], { root: '/p', home: '/h' })).verdict;
  assert.equal(v(box), 'boxed'); assert.notEqual(v({ ...box, network: { allowedDomains: ['*'] } }), 'boxed');
  // Ordinary shared settings stay quiet when a project is opened.
  assert.equal(project(t, ['Bash(npm test)', 'mcp__github__list_issues']).hook('SessionStart'), null);
});
