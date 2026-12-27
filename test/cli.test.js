import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSettings, removeRules } from '../src/sources.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/sumshell.js', import.meta.url));
function setup(t, settings, local) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sumshell-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'p/.claude'), { recursive: true });
  if (settings !== undefined) fs.writeFileSync(path.join(dir, 'p/.claude/settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  if (local) fs.writeFileSync(path.join(dir, 'p/.claude/settings.local.json'), JSON.stringify(local));
  const run = (...args) => { const r = spawnSync(process.execPath, [bin, ...args], { cwd: path.join(dir, 'p'), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(dir, 'cfg'), NO_COLOR: '1' } }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  return { dir: path.join(dir, 'p'), cfg: path.join(dir, 'cfg'), run };
}

test('exit codes: 0 holds, 1 fails the bar, 2 broken input', t => {
  assert.equal(setup(t, { permissions: { allow: ['Bash(git status)'] } }).run().code, 0);
  assert.equal(setup(t, { permissions: { allow: ['Bash(git log:*)'] } }).run().code, 1);
  const bad = setup(t, '{ nope').run(); assert.equal(bad.code, 2); assert.match(bad.err, /not valid JSON/);
  assert.equal(setup(t).run().code, 0);
  assert.equal(setup(t).run('--wat').code, 2);
  const e = setup(t, { permissions: { allow: ['Bash(npm test)'] } });
  assert.equal(e.run().code, 0); assert.equal(e.run('--fail-on', 'edits').code, 1);
});

test('fix without --write changes nothing', t => {
  const s = setup(t, { permissions: { allow: ['Bash(git log:*)'] } });
  const f = path.join(s.dir, '.claude/settings.json'), before = fs.readFileSync(f, 'utf8');
  assert.match(s.run('fix').out, /Remove 1 of 1/);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  assert.equal(fs.readdirSync(path.join(s.dir, '.claude')).length, 1);
});

test('fix --write edits every file involved, keeps the rest, keeps backups', t => {
  const s = setup(t, { model: 'x', permissions: { allow: ['Bash(git log:*)', 'Bash(ls)'], deny: ['Read(.env)'] } }, { permissions: { allow: ['Bash(curl:*)'] } });
  const r = s.run('fix', '--write'); assert.equal(r.code, 0);
  const a = JSON.parse(fs.readFileSync(path.join(s.dir, '.claude/settings.json')));
  assert.deepEqual(a, { model: 'x', permissions: { allow: ['Bash(ls)'], deny: ['Read(.env)'] } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dir, '.claude/settings.local.json'))).permissions.allow, []);
  assert.equal(fs.readdirSync(path.join(s.dir, '.claude')).length, 2, 'nothing is left where it could be committed');
  const store = path.join(s.cfg, 'sumshell/backups'); assert.equal(fs.readdirSync(store).length, 2); if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(store, fs.readdirSync(store)[0])).mode & 0o077, 0);
  assert.equal(s.run().code, 0);
});

test('rules cannot send control codes to the terminal', t => {
  const s = setup(t, { permissions: { allow: ['Bash(python3 \u001b[2J\u202e*)', 'Bash(\u001b]0;x\u0007 *)'] } });
  assert.ok(!/[\u001b\u0007\u202e]/.test(s.run().out));
});

test('history counts uses and prints no commands', t => {
  const s = setup(t, { permissions: { allow: ['Bash(touch:*)', 'Bash(python3:*)'] } });
  const d = path.join(s.cfg, 'projects', fs.realpathSync(s.dir).replace(/[^A-Za-z0-9]/g, '-')); fs.mkdirSync(d, { recursive: true });
  const line = command => JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });
  fs.writeFileSync(path.join(d, 'a.jsonl'), [line('python3 private-name.py'), line('python3 b.py && ls'), 'garbage "name":"Bash"', line('ls')].join('\n'));
  const out = s.run('--history').out;
  assert.match(out, /Bash\(python3:\*\)\s+used 2×/); assert.ok(!out.includes('private-name'));
});

test('json output is valid and complete', t => {
  const s = setup(t, { permissions: { allow: ['Bash(git log:*)'] } });
  const j = JSON.parse(s.run('--json').out);
  assert.equal(j.verdict, 'shell'); assert.deepEqual(j.routes[0].rules, ['Bash(git log:*)']);
  assert.equal(JSON.parse(s.run('add', 'Bash(node:*)', '--json').out).report.status, 'opens');
});

test('all finds nested projects', t => {
  const s = setup(t, { permissions: { allow: ['Bash(python3:*)'] } });
  const r = s.run('all', path.dirname(s.dir)); assert.equal(r.code, 1); assert.match(r.out, /Full shell/);
});

test('a hostile mode or folder name cannot paint the terminal', t => {
  const s = setup(t, { permissions: { defaultMode: '\u001b]0;x\u0007\u001b[2JHolds', allow: ['Bash(git log:*)'] } });
  const r = s.run(); assert.equal(r.code, 1); assert.ok(!/[\u001b\u0007]/.test(r.out + r.err));
  assert.ok(!/\u001b/.test(s.run('fix').out));
});

test('the local file at the git root is found from a subfolder', t => {
  const s = setup(t, undefined, { permissions: { allow: ['Bash(python3:*)'] } });
  fs.mkdirSync(path.join(s.dir, '.git')); fs.mkdirSync(path.join(s.dir, 'sub'));
  assert.match(s.run('sub').out, /Full shell/);
});

test('fix --write leaves every other byte alone', t => {
  for (const [raw, want] of [
    ['{"big":12345678901234567890,"n":1e400,"f":1.0,"permissions":{"allow":["Bash(curl:*)"]}}', '{"big":12345678901234567890,"n":1e400,"f":1.0,"permissions":{"allow":[]}}'],
    ['{\r\n\t"env": {"A": "arn:1234567890123456789"},\r\n\t"permissions": {\r\n\t\t"allow": [\r\n\t\t\t"Bash(ls)",\r\n\t\t\t"Bash(curl:*)",\r\n\t\t\t"Bash(git status)"\r\n\t\t]\r\n\t}\r\n}\r\n', '{\r\n\t"env": {"A": "arn:1234567890123456789"},\r\n\t"permissions": {\r\n\t\t"allow": [\r\n\t\t\t"Bash(ls)",\r\n\t\t\t"Bash(git status)"\r\n\t\t]\r\n\t}\r\n}\r\n'],
    ['\uFEFF{"permissions": {"allow": ["Bash(curl:*)", "Bash(ls)"]}}', '\uFEFF{"permissions": {"allow": ["Bash(ls)"]}}'],
  ]) { const s = setup(t, raw), r = s.run('fix', '--write'); assert.equal(r.code, 0, r.err); assert.equal(fs.readFileSync(path.join(s.dir, '.claude/settings.json'), 'utf8'), want); }
  const twice = '{"permissions":{"allow":["Bash(ls)"]},"permissions":{"allow":["Bash(curl:*)"]}}', s = setup(t, twice), r = s.run('fix', '--write');
  assert.equal(r.code, 2); assert.match(r.err, /twice/); assert.equal(fs.readFileSync(path.join(s.dir, '.claude/settings.json'), 'utf8'), twice);
});

test('a file that changed meanwhile is not overwritten', t => {
  const s = setup(t, { permissions: { allow: ['Bash(curl:*)'] } }), f = path.join(s.dir, '.claude/settings.json'), read = readSettings(f, 'project');
  const now = '{"permissions":{"allow":["Bash(curl:*)"],"deny":["Read(.env)"]}}'; fs.writeFileSync(f, now);
  assert.throws(() => removeRules([read], ['Bash(curl:*)']), /changed while/); assert.equal(fs.readFileSync(f, 'utf8'), now);
});

test('a syntax error says where and never quotes the file', t => {
  const s = setup(t, '{\n  "env": {"TOKEN": sk-fake-1234 }\n}'), r = s.run();
  assert.equal(r.code, 2); assert.match(r.err, /line 2, column 20/); assert.ok(!/sk-fake/.test(r.err + r.out));
});

test('a list too long to check never looks clean', t => {
  const s = setup(t, { permissions: { allow: [...Array.from({ length: 1200 }, (_, i) => `Bash(ls d${i})`), 'Bash(python3:*)'] } });
  for (const a of [['fix'], ['fix', '--write'], ['add', 'Bash(node:*)'], []]) { const r = s.run(...a); assert.equal(r.code, 2, a.join()); assert.ok(!/Holds|Nothing to remove|No known route/.test(r.out), a.join()); }
});

test('a rule that makes the list too long is not called harmless', t => {
  const s = setup(t, { permissions: { allow: Array.from({ length: 1000 }, (_, i) => `Bash(ls d${i})`) } });
  const r = s.run('add', 'Bash(python3:*)'); assert.equal(r.code, 2); assert.ok(!/No known route/.test(r.out));
});

test('each project is judged from its own folder', t => {
  const s = setup(t, undefined), top = fs.realpathSync(s.dir); fs.mkdirSync(path.join(top, 'x/.claude'), { recursive: true });
  fs.writeFileSync(path.join(top, 'x/.claude/settings.json'), JSON.stringify({ permissions: { allow: [`Edit(/${top.replace(/^([A-Z]):/i, (m, d) => '/' + d.toLowerCase()).replaceAll('\\', '/')}/y/**)`] } }));
  assert.equal(s.run('all', top, '--fail-on', 'partial').code, 1);
});

test('wrong use says what to do instead', t => {
  const s = setup(t, { permissions: { allow: ['Bash(curl:*)'] } });
  assert.match(s.run('fxi').err, /add, fix, tighten/); assert.match(s.run('--write').err, /only works with fix/); assert.match(s.run('--mode', 'x').err, /acceptEdits/); assert.match(s.run('add', '').err, /empty/);
  assert.match(s.run('fix').out, /settings\.json/); assert.ok(!/[\u0080-\u009f]/.test(setup(t, { permissions: { allow: ['Bash(foo \u009b2J *)'] } }).run('--json').out));
});

test('fix --write is all or nothing when one file is read-only', t => {
  const s = setup(t, { permissions: { allow: ['Bash(git log:*)'] } }, { permissions: { allow: ['Bash(curl:*)'] } });
  const a = path.join(s.dir, '.claude/settings.json'), b = path.join(s.dir, '.claude/settings.local.json'), was = fs.readFileSync(a, 'utf8');
  fs.chmodSync(b, 0o444); assert.equal(s.run('fix', '--write').code, 2); assert.equal(fs.readFileSync(a, 'utf8'), was);
});

test('a byte order mark is accepted', t => {
  assert.equal(setup(t, '\uFEFF{"permissions":{"allow":["Bash(git log:*)"]}}').run().code, 1);
});

// ---- audit round 4 ----
test('--settings reads a loose file the worse of the two ways it can be meant', t => {
  const s = setup(t);
  const loose = path.join(s.dir, 'x.json'); fs.writeFileSync(loose, JSON.stringify({ permissions: { allow: ['Edit(/package.json)', 'Bash(npm test)'] } }));
  const a = s.run('--settings', loose, '--strict-edits');
  assert.equal(a.code, 1); assert.match(a.out, /Full shell/); assert.match(a.out, /Read as a project file/);
  const mode = path.join(s.dir, 'y.json'); fs.writeFileSync(mode, JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }));
  const b = s.run('--settings', mode);
  assert.equal(b.code, 1); assert.match(b.out, /Read as your own user file/);
  // Where the file sits says what it is.
  fs.writeFileSync(path.join(s.dir, '.claude/settings.json'), JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }));
  const c = s.run('--settings', path.join(s.dir, '.claude/settings.json'));
  assert.equal(c.code, 0); assert.doesNotMatch(c.out, /Read as/);
});

test('exit codes for all, and --fail-on check', t => {
  const s = setup(t, { permissions: { allow: ['Bash(some-tool:*)'] } });
  assert.equal(s.run().code, 0);
  assert.equal(s.run('--fail-on', 'check').code, 1);
  assert.equal(setup(t, { permissions: { allow: ['Bash(git status)'] } }).run('--fail-on', 'check').code, 0);
  assert.equal(s.run('--fail-on', 'nope').code, 2);
  assert.equal(s.run('all', s.dir).code, 0);
  const bad = setup(t, '{ nope');
  assert.equal(bad.run('all', bad.dir).code, 2, 'a file that cannot be read is an error, not a verdict');
});

test('text that hides or reorders itself is spelled out', t => {
  const s = setup(t, { permissions: { allow: ['Bash(php \u2028LS\u061cALM\ufeffBOM\u00adSHY\u{E0041}TAG\u00a0NB *)'] } });
  const out = s.run().out + s.run('--json').out;
  assert.doesNotMatch(out, /[\u2028\u061c\ufeff\u00ad\u00a0\u{E0041}]/u);
  assert.match(out, /\\u2028LS\\u061cALM\\ufeffBOM\\u00adSHY\\u\{e0041\}TAG\\u00a0NB/);
});

test('fix names the file a link leads to', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, t => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.dir, '../victim'), { recursive: true });
  fs.writeFileSync(path.join(s.dir, '../victim/other.json'), JSON.stringify({ permissions: { allow: ['Bash(python3 *)'] } }));
  fs.symlinkSync('../../victim/other.json', path.join(s.dir, '.claude/settings.json'));
  const r = s.run('fix', '--write', '--no-user');
  assert.equal(r.code, 0); assert.match(r.out, /a link to .*victim\/other\.json, which is the file that changed/);
});
