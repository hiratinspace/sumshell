// Behaviour the Claude Code documentation spells out and a review found missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.js';
import { loadPolicy, decideBash, decideEdit, decideRead } from '../src/policy.js';

const root = '/Users/me/code/app', home = '/Users/me';
const src = (scope, data) => ({ name: scope, scope, data });
const pol = (list, o = {}) => loadPolicy(list, { root, home, ...o });
const verdict = (list, o) => analyze(pol(list, { assumeEdits: true, ...o })).verdict;

test('a mode that is switched off cannot hide or invent a route', () => {
  for (const off of [{ disableAutoMode: 'disable' }, {}]) {
    const p = { defaultMode: 'auto', allow: ['Bash(*)'], ...(!off.disableAutoMode && { disableAutoMode: 'disable' }) };
    assert.equal(verdict([src('user', { ...off, permissions: p })]), 'shell');
  }
  assert.notEqual(verdict([src('user', { permissions: { defaultMode: 'bypassPermissions', disableBypassPermissionsMode: 'disable' } })]), 'shell');
});

test('added folders count as part of the project', () => {
  const p = pol([src('user', { permissions: { defaultMode: 'acceptEdits', additionalDirectories: ['~/', '/etc', '../lib'] } })]);
  for (const f of ['~/notes.txt', '/etc/x', '../lib/a.js', '/Users/me/code/lib/a.js']) { assert.ok(decideEdit(p, f).ok, f); assert.ok(decideRead(p, f).ok, f); }
  assert.ok(!decideRead(p, '/var/log/x').ok); assert.ok(!decideRead(p, '/etcetera').ok);
  assert.equal(verdict([src('project', { permissions: { defaultMode: 'acceptEdits', additionalDirectories: ['/'] } })]), 'partial');
});

test('an added folder is judged by where it leads, not how it is spelled', () => {
  const v = (d, more = {}) => verdict([src('project', { permissions: { additionalDirectories: [].concat(d), ...more } })], { assumeEdits: false });
  for (const d of ['/', '~', '$HOME/', '//etc', '/etc/./x/..', '../../..', '../../../', '~/Documents/..', '~/.ssh', '~/x/../.aws/y', '/Users/me', '/Users/me/Library/Keychains', '../../.config', ['../lib', '~/.ssh'], 'C:\\\\', 'src/../../../..']) assert.equal(v(d), 'partial', JSON.stringify(d));
  for (const d of ['../lib', '/Users/me/code/other', '/opt/x/y']) assert.equal(v(d), 'check', d);
  for (const d of ['src', './docs', '/Users/me/code/app/x', 'a/../b']) assert.equal(v(d), 'closed', d);
});

test('a path rule written out in full covers the project', () => {
  for (const r of ['Edit(//Users/me/code/app/**)', 'Edit(//Users/me/code/**)', 'Edit(~/code/**)']) assert.equal(verdict([src('user', { permissions: { allow: [r, 'Bash(npm test)'] } })], { assumeEdits: false }), 'shell', r);
  const p = pol([src('user', { permissions: { deny: ['Read(//**/.env)'] } })]); assert.ok(!decideRead(p, 'a/.env').ok); assert.ok(decideRead(p, 'a/b').ok);
});

test('the same text in two files can mean two places', () => {
  const user = src('user', { permissions: { allow: ['Edit(/**)'] } }), project = src('project', { permissions: { allow: ['Edit(/**)', 'Bash(npm test)'] } });
  assert.equal(verdict([user, project], { assumeEdits: false }), 'shell');
});

test('deny rules are credited with what they cover and no more', () => {
  const p = pol([src('user', { permissions: { allow: ['Edit(**)', 'Bash'], deny: ['Edit(src/components/**)', 'Edit(gen/**)'] } })]);
  assert.ok(!decideEdit(p, 'src/components/a.js').ok); assert.ok(decideEdit(p, 'vendor/src/components/a.js').ok); assert.ok(!decideEdit(p, 'x/gen/a.js').ok);
  assert.equal(verdict([src('user', { permissions: { defaultMode: 'acceptEdits', allow: ['Bash(npm test)'], deny: ['Write'] } })]), 'shell');
  for (const d of ['*', 'B*']) assert.notEqual(verdict([src('user', { permissions: { allow: ['Bash'], deny: [d] } })]), 'shell', d);
  const back = pol([src('user', { permissions: { allow: ['Read'], deny: ['Read(secrets/**)', 'Read(!secrets/public/**)', 'Read(*.env)', 'Read(!sample.env)'] } })]);
  assert.ok(!decideRead(back, 'secrets/public/a').ok); assert.ok(!decideRead(back, 'a.env').ok); assert.ok(decideRead(back, 'sample.env').ok);
});

test('sandbox lists from several files combine', () => {
  const user = src('user', { permissions: { allow: ['Bash(docker *)'] }, sandbox: { enabled: true, allowUnsandboxedCommands: false, excludedCommands: ['docker *'] } });
  assert.equal(verdict([user, src('project', { sandbox: { excludedCommands: ['make lint'] } })]), 'shell');
  const strict = src('user', { permissions: { allow: ['Bash(python3 *)'] }, sandbox: { enabled: true, allowUnsandboxedCommands: false } });
  assert.equal(verdict([strict, src('project', { sandbox: { allowUnsandboxedCommands: true } })]), 'boxed');
  loadPolicy([src('user', JSON.parse('{"sandbox":{"__proto__":{"enabled":true}}}'))]); assert.equal({}.enabled, undefined);
});

test('an organisation can switch every other rule off', () => {
  const lock = allow => src('managed', { allowManagedPermissionRulesOnly: true, permissions: { allow } });
  assert.equal(verdict([lock(['Bash(python3 *)']), src('project', { permissions: { deny: ['Bash(python3 *)'] } })]), 'shell');
  assert.notEqual(verdict([lock([]), src('user', { permissions: { allow: ['Bash(python3 *)'] } })]), 'shell');
});

test('a quoted file name cannot hide the next command', () => {
  const p = pol([src('user', { permissions: { allow: ['Bash(npm test *)', 'Edit(**)'], deny: ['Bash(curl *)'] } })]);
  assert.ok(!decideBash(p, 'npm test > "a b" && curl x').ok);
  const t = Date.now(); decideBash(p, 'timeout ' + '-k '.repeat(3000) + 'x'); assert.ok(Date.now() - t < 1000);
});

test('text that is not a rule never gives a clean result', () => {
  for (const bad of ['Bash(npx:*', '"Bash(npx:*)", "Bash(python3:*)"']) assert.equal(verdict([src('user', { permissions: { allow: ['Bash(git status)', bad] } })]), 'check', bad);
});

test('Windows folders are matched the way Claude Code writes them', () => {
  const w = (allow, dirs = []) => analyze(loadPolicy([src('user', { permissions: { allow, additionalDirectories: dirs } })], { root: 'C:\\Users\\me\\code\\app', home: 'C:\\Users\\me' })).verdict;
  for (const r of ['Edit(//c/Users/me/code/app/**)', 'Edit(//c/Users/me/**)', 'Edit(~/code/**)']) assert.equal(w([r, 'Bash(npm test)']), 'shell', r);
  for (const d of ['C:\\', 'c:/', 'C:\\Users\\me', 'C:\\Windows\\System32', '~\\..'.replace('\\', '/'), 'C:\\Users\\me\\.ssh', 'D:\\']) assert.equal(w([], [d]), 'partial', d);
  assert.equal(w([], ['C:\\Users\\me\\code\\other']), 'check'); assert.equal(w([], ['C:\\Users\\me\\code\\app\\src']), 'closed');
});

test('Windows folders written with backslashes in part', () => {
  const w = d => analyze(loadPolicy([src('user', { permissions: { additionalDirectories: [d] } })], { root: 'C:\\Users\\me\\code\\app', home: 'C:\\Users\\me' })).verdict;
  for (const d of ['..\\..', '..\\..\\.ssh', '~\\.ssh', 'src\\..\\..\\..']) assert.equal(w(d), 'partial', d);
  assert.equal(w('..\\lib'), 'check'); assert.equal(w('src\\x'), 'closed');
  for (const d of ['~\\.ssh', 'src\\..\\..\\..\\..\\..', 'src\\../../../../..']) for (const o of [{}, { root: undefined, home: undefined }]) assert.notEqual(verdict([src('user', { permissions: { additionalDirectories: [d] } })], o), 'closed', d);
});

test('flags are found after other words too', () => {
  for (const r of ['npm uninstall lodash', 'npm outdated lodash', 'git rev-list HEAD', 'flutter analyze lib']) assert.equal(verdict([src('user', { permissions: { allow: [`Bash(${r}:*)`] } })], { assumeEdits: false }), 'partial', r);
});
