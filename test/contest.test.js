import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import { checkList, readList, tidyDraft, tidyTold } from '../contest/check.js';
const asked = (rules, r) => checkList(rules).asks.some(a => a.rule === r);
test('contest: rules the engine rates mildly still ask first', () => {
  for (const r of ['Bash(rm:*)', 'Bash(git reset --hard)', 'Bash(adb shell:*)', 'Bash(aws s3 cp:*)', 'Bash(python manage.py shell:*)', 'Bash(bin/rails runner:*)', 'Bash(terraform destroy:*)', 'Bash(git push:*)', 'Bash(sqlite3 a.db:*)', 'Bash(some-unknown-thing:*)', 'Edit(src/**)', 'Write', 'Bash', 'Bash(git log:*)']) assert.ok(asked([r], r), r);
});
test('contest: harmless rules go ahead, and nothing left alone reaches a shell', () => {
  assert.deepEqual(checkList(['Bash(git status)', 'Bash(ls:*)']).asks, []);
  for (const s of JSON.parse(fs.readFileSync(new URL('../contest/saved.json', import.meta.url)))) { const f = checkList(s.draft.rules); assert.ok(['closed', 'edits'].includes(f.after), s.name); assert.equal(f.alone.length + f.asks.length, new Set(s.draft.rules).size); assert.equal(f.settings.permissions.defaultMode, 'default'); }
});
test('contest: junk does not crash it', () => { for (const r of [[], ['', null, 3, {}], ['('], ['Bash(']]) assert.ok(checkList(r).settings); assert.throws(() => checkList(['x'.repeat(9000)]), { code: 'too_long' }); });
test('contest: no pair that reaches a shell is left to go ahead alone', () => {
  for (const l of [['Bash(tee:*)', 'Bash(npm test)'], ['Bash(sed:*)', 'Bash(npm run build)'], ['Bash(cp:*)', 'Bash(npm test)'], ['Edit(src/**)', 'Bash(npm test)']]) { const f = checkList(l); assert.ok(['closed', 'edits'].includes(f.after), l.join()); assert.ok(f.asks.some(a => a.rule === l[0]), l.join()); }
});
test('contest: a dangerous command asks however it is written', () => {
  for (const r of ['Bash(/bin/rm:*)', 'Bash(git -C . reset --hard)', 'Bash(git stash:*)', 'Bash(git branch:*)', 'Bash(git switch:*)', 'Bash(timeout 5 rm:*)', 'Bash(env rm -rf src)', 'Bash(LANG=C rm:*)', 'Bash(touch:*)', 'Bash(ls && rm x)', 'Bash(ls; rm x)', 'Bash(npm run deploy)', 'Bash(npm publish)', 'Bash(node -e x)', 'Bash(python3 ../x.py)', 'Bash(python3 /tmp/x.py)', 'PowerShell(del *)', 'PowerShell(Get-Item *)', 'Bash(*)', 'Bash(l*)', 'Bash(rg --pre ./x.sh foo)', 'Bash(rg:*)', 'Bash(git log --output=x)', 'Bash(git diff --ext-diff)', 'Bash(git diff --output x)', 'Bash(tree:*)', 'Bash(tree * src)', 'Bash(tree src*)', 'Bash(date * x)', 'Bash(rg f*)', 'Bash(git diff *x)', 'Bash(tree -o x)', 'Bash(date:*)', 'Bash(date -s x)', 'Bash(date -f x)', 'Bash(git add --x:*)', 'mcp__x__delete']) assert.ok(asked([r], r), r);
});
test('contest: a pasted settings file keeps what makes it stricter and names the rest', () => {
  const original = { hooks: { x: 1 }, env: { A: '1' }, sandbox: { enabled: true, filesystem: { denyRead: ['~/.ssh'] }, network: { deniedDomains: ['a.b'], allowedDomains: ['c.d'] }, excludedCommands: ['x'] }, permissions: { allow: ['Bash(git status)', 'Bash(rm:*)'], deny: ['Read(.env)'], ask: ['Bash(git push:*)'], defaultMode: 'bypassPermissions' } };
  const { settings: s, leftOut } = checkList(original.permissions.allow, { original });
  assert.deepEqual(leftOut, ['hooks', 'env', 'sandbox.network.allowedDomains', 'sandbox.excludedCommands']);
  assert.deepEqual([s.hooks, s.env, s.sandbox, s.permissions.deny, s.permissions.allow, s.permissions.ask, s.permissions.defaultMode], [undefined, undefined, { filesystem: { denyRead: ['~/.ssh'] }, network: { deniedDomains: ['a.b'] }, enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false }, ['Read(.env)'], ['Bash(git status)'], ['Bash(git push:*)', 'Bash(rm:*)'], 'default']);
});
test('contest: a deny rule is never read as an allowed one', () => {
  for (const t of ['{"permissions":{"deny":["Bash(git status)"],}}', '{\n// x\n"permissions":{"deny":[\n"Bash(git status)"\n]}}', '"deny": [\n"Bash(git status)"\n]', 'deny: Bash(git status)', '[\n"Bash(ls)",\n]', '{"a":1}', '{"permissions":{"allow":"Bash"}}', '{"allow":["Bash(ls)"]}', '"x"', 'null']) assert.ok(readList(t).error, t);
  const only = readList('{"permissions":{"deny":["Bash(git status)"]}}'); assert.deepEqual(only.rules, []);
  assert.deepEqual(checkList(only.rules, only).settings.permissions, { deny: ['Bash(git status)'], defaultMode: 'default', allow: [], ask: [] });
  assert.deepEqual(readList('- Bash(git status)\n"Bash(ls:*)",\nhello there').rules, ['Bash(git status)', 'Bash(ls:*)']);
});
test('contest: a check that runs out of time gives no answer', () => { assert.throws(() => checkList(['Bash(git status)', 'Bash(npm test)'], { ms: -1 }), { code: 'too_long' }); });
test('contest: only checked fields of an AI reply are used', () => {
  assert.deepEqual(tidyDraft({ rules: ['Bash(ls:*)', 'Here is a poem', 7, 'x'.repeat(300), ...Array(20).fill('Read(a)')], poem: 'x' }).rules.length, 12);
  for (const x of [null, {}, { rules: 'Bash' }, 'x']) assert.deepEqual(tidyDraft(x), { rules: [] });
  const f = checkList(['Bash(git status)', 'Bash(rm:*)']), t = tidyTold({ summary: 'a'.repeat(9000), poem: 'x', alone: [{ rule: 'Bash(git status)', plain: 'ok', more: 1 }, { rule: 'Bash(rm:*)', plain: 'fine' }], asks: 'x', tip: {} }, f);
  assert.deepEqual([t.summary.length, t.alone, t.asks, t.tip, Object.keys(t).length], [500, [{ rule: 'Bash(git status)', plain: 'ok' }], [], '', 4]);
});
test('contest: the skill checks a project without changing it, and refuses what it cannot read', async () => {
  const { spawnSync } = await import('node:child_process'), fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slip-')), file = path.join(dir, '.claude/settings.json'); fs.mkdirSync(path.dirname(file));
  const go = input => spawnSync(process.execPath, [fileURLToPath(new URL('../contest/skill/permission-slip/scripts/check.mjs', import.meta.url))], { cwd: dir, input, encoding: 'utf8' });
  try {
    assert.deepEqual(JSON.parse(go('["Bash(git status)","Bash(rm:*)"]').stdout).alone, ['Bash(git status)']);
    const old = '{"permissions":{"deny":["Read(.env)"],"allow":["Bash(git log:*)"]},"env":{"A":"1"}}'; fs.writeFileSync(file, old);
    const f = JSON.parse(go('["Bash(git status)"]').stdout);
    assert.deepEqual([f.alone, f.asks.map(a => a.rule), f.change['permissions.allow'], f.notChecked, Object.keys(f.change).length], [['Bash(git status)'], ['Bash(git log:*)'], ['Bash(git status)'], ['env'], 3]);
    assert.equal(fs.readFileSync(file, 'utf8'), old);
    for (const bad of ['nope', '{}', '["a b"]', '[7]']) { const r = go(bad); assert.equal(r.status, 1); assert.equal(r.stdout, ''); }
    for (const sandbox of [{ enabled: true }, { enabled: true, autoAllowBashIfSandboxed: true, excludedCommands: ['docker'] }]) {
      fs.writeFileSync(file, JSON.stringify({ sandbox })); const b = JSON.parse(go('["Bash(git status)"]').stdout);
      assert.deepEqual([b.change['sandbox.autoAllowBashIfSandboxed'], b.change['sandbox.allowUnsandboxedCommands'], b.notChecked], [false, false, sandbox.excludedCommands ? ['sandbox.excludedCommands'] : []]);
    }
    // What the skill saves reads back with the same verdict.
    fs.rmSync(file); const slip = JSON.parse(go('["Bash(npm run build)","Bash(git log:*)","Edit(content/**)"]').stdout);
    fs.writeFileSync(file, JSON.stringify(slip.settings)); assert.equal(JSON.parse(go('[]').stdout).after, slip.after);
    fs.writeFileSync(file, '{oops'); assert.equal(go('["Bash(ls)"]').status, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('contest: the marketplace offers the skill as a plugin of its own', async () => {
  const fs = await import('node:fs'), at = p => new URL('../' + p, import.meta.url), m = JSON.parse(fs.readFileSync(at('.claude-plugin/marketplace.json'), 'utf8')), p = m.plugins.find(x => x.name === 'permission-slip');
  assert.ok(fs.existsSync(at(`${p.source}/${p.skills[0]}/SKILL.md`))); assert.ok(fs.readFileSync(at('contest/template.html'), 'utf8').includes(`/plugin install ${p.name}@${m.name}<`));
});
