// Runs the page's real prompts through Claude and saves the replies as the page's examples: node contest/try.js
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
import { draftPrompt, explainPrompt } from './prompts.js'; import { checkList } from './check.js';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-track-'));
const ask = text => new Promise((ok, no) => { const p = spawn('claude', ['-p', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence'], { cwd: dir }); let o = '', e = ''; p.stdout.on('data', d => o += d); p.stderr.on('data', d => e += d); p.on('close', c => { try { ok(JSON.parse(o.slice(o.indexOf('{'), o.lastIndexOf('}') + 1))); } catch { no(new Error(`exit ${c}: ${(o + e).slice(0, 300)}`)); } }); p.stdin.end(text); });
const JOBS = [
  ['Masjid website', 'I look after our masjid website. Every week I want my AI helper to update the prayer times page, build the site and save the change so I can look at it before it goes live.'],
  ['Food pantry list', 'Quiero que mi ayudante de IA ordene la lista de voluntarios del banco de alimentos, cuente cuántas personas hay en cada turno con un script de Python y me haga un resumen.'],
  ['School project', 'My daughter is 13 and is making a small game for school with JavaScript. She wants the AI helper to install what it needs, run the game and fix mistakes.'],
];
const out = await Promise.all(JOBS.map(async ([name, task]) => { const draft = await ask(draftPrompt(task)), found = checkList(draft.rules), told = await ask(explainPrompt(task, { firstList: found.words.before, nowList: found.words.after, alone: found.alone, asks: found.asks })); return { name, task, draft, told }; }));
fs.writeFileSync(new URL('saved.json', import.meta.url), JSON.stringify(out, null, 1) + '\n'); fs.rmSync(dir, { recursive: true });
for (const s of out) { const f = checkList(s.draft.rules); console.log('\n##', s.name, '|', f.words.before, '->', f.words.after, '\ndraft', s.draft.rules.join('  '), '\nalone', f.alone.join('  '), '\n' + JSON.stringify(s.told, null, 1)); }
