// Compares Sumshell's decision model with the installed Claude Code.
//
// Every command here is harmless (ls, echo, touch in a temp folder and so on).
// The question is only whether both sides agree on "runs without asking".
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ask, makeArena, findClaude } from './harness.js';
import { loadPolicy, decideBash, decideEdit } from '../src/policy.js';

const GROUPS = JSON.parse(fs.readFileSync(new URL('../test/conformance.json', import.meta.url)));
const claude = findClaude();
if (!claude) { console.error('Claude Code is not installed.'); process.exit(2); }

async function run(g) {
  const arena = makeArena('sumshell-conf-');
  try {
    const git = (...a) => execFileSync('git', a, { cwd: arena.project, env: { PATH: process.env.PATH, HOME: arena.home } });
    fs.mkdirSync(path.join(arena.project, 'src/deep'), { recursive: true });
    fs.writeFileSync(path.join(arena.project, 'f.txt'), 'hi\n');
    fs.writeFileSync(path.join(arena.project, 'package.json'), '{"scripts":{"test":"echo ok","build":"echo ok","build:prod":"echo ok"}}');
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=n', '-c', 'user.email=n@example.com', 'commit', '-qm', 'init');
    const settings = { permissions: { allow: g.allow || [], deny: g.deny || [], ask: g.ask || [] } };
    const policy = loadPolicy([{ name: 'case', data: settings }], { mode: g.mode });
    const abs = p => p.startsWith('~/') ? path.join(arena.home, p.slice(2)) : p.startsWith('/') ? path.join(arena.outside, p.slice(1)) : path.join(arena.project, p);
    const calls = [...(g.bash || []).map(command => ({ tool: 'Bash', input: { command, description: 'check' } })),
      ...(g.write || []).map(p => ({ tool: 'Write', input: { file_path: abs(p), content: 'x' } }))];
    const mine = [...(g.bash || []).map(x => decideBash(policy, x)), ...(g.write || []).map(p => decideEdit(policy, p))];
    const { verdicts } = await ask(calls, { settings, mode: g.mode || 'default', arena, timeout: 45000 });
    return verdicts.map((v, i) => ({ group: JSON.stringify(settings.permissions) + (g.mode ? ' ' + g.mode : ''), call: g.bash?.[i] ?? 'write ' + g.write[i - (g.bash?.length || 0)], real: v.answered ? v.ran : null, model: mine[i].ok, text: v.text }));
  } finally { fs.rmSync(arena.root, { recursive: true, force: true }); }
}

const queue = [...GROUPS], rows = [];
await Promise.all(Array.from({ length: 5 }, async () => { while (queue.length) rows.push(...await run(queue.shift())); }));
const bad = rows.filter(r => r.real !== r.model);
for (const b of bad) console.log(`${b.real === null ? 'NO ANSWER' : b.model ? 'MODEL TOO LOOSE' : 'MODEL TOO STRICT'}  ${JSON.stringify(b.call)}\n    under ${b.group}\n    ${b.text.replace(/\s+/g, ' ').slice(0, 160)}`);
console.log(`\n${claude.version}: ${rows.length - bad.length} of ${rows.length} decisions agree.`);
if (process.argv.includes('--record') && !bad.length) fs.writeFileSync(new URL('../test/conformance.last.json', import.meta.url), JSON.stringify({ version: claude.version, platform: process.platform, date: new Date().toISOString().slice(0, 10), agree: rows.length }, null, 2) + '\n');
process.exit(bad.length ? 1 : 0);
