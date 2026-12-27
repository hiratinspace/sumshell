// Builds both pages from one source: node contest/build.js
//   contest/index.html        the page on Claude's own site
//   contest/web/              the standalone site: a page, and a small server that asks Claude
//   contest/skill/            the skill: the same checker as a command
import fs from 'node:fs';
const at = p => new URL(p, import.meta.url), read = p => fs.readFileSync(at(p), 'utf8');
const strip = p => read(p).replace(/^import .*;\n/gm, '').replace(/^export (const|function)/gm, '$1');
const core = `const { checkList, readList, factsOf, tidyDraft, tidyTold } = (() => {\n${['../src/knowledge.js', '../src/policy.js', '../src/analyze.js', 'check.js'].map(strip).join('\n')}\nreturn { checkList, readList, factsOf, tidyDraft, tidyTold };\n})();\n${strip('prompts.js')}`;
if (/^\s*(import|export)\s/m.test(core)) throw new Error('A module statement survived.');
const page = standalone => read('template.html').replace('{{VIA}}', standalone ? ', through this site’s server and Vercel,' : '').replace('/*CODE*/', () => `const STANDALONE = ${standalone};\n${core}\nconst SAVED = ${JSON.stringify(JSON.parse(read('saved.json')))};`.replaceAll('</', '<\\/'));
fs.writeFileSync(at('index.html'), page(false));
for (const d of ['web/public', 'web/lib']) fs.mkdirSync(at(d), { recursive: true });
fs.writeFileSync(at('web/public/index.html'), page(true));
fs.writeFileSync(at('web/lib/core.js'), `${core}\nexport { checkList, factsOf, tidyDraft, tidyTold, draftPrompt, explainPrompt };\n`);
fs.writeFileSync(at('skill/permission-slip/scripts/check.mjs'), `// Built by contest/build.js. Reads a JSON list of rules, adds the project's own settings, and prints the verdict. Changes nothing.
import fs from 'node:fs';
${core}
const stop = m => { console.error(m); process.exit(1); };
let extra; try { extra = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { stop('Give the rules as a JSON list.'); }
if (!Array.isArray(extra) || extra.some(r => typeof r !== 'string' || !/^[A-Za-z_][\\w*]*(\\([^\\n]*\\))?$/.test(r))) stop('Every rule must be text like Bash(git status).');
const FILE = '.claude/settings.json', had = fs.existsSync(FILE);
let mine = { original: null, rules: [] };
if (had) { let j; try { j = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { stop(FILE + ' is not valid JSON, so nothing was checked.'); } if (j && typeof j === 'object' && !Array.isArray(j) && j.permissions === undefined) j.permissions = {}; mine = readList(JSON.stringify(j)); if (mine.error) stop(mine.error); }
const rules = [...new Set([...mine.rules, ...extra])];
if (!rules.length) stop('There are no rules to check.');
let f; try { f = checkList(rules, { original: mine.original }); } catch (e) { stop(e.message); }
// Everything that has to change in an existing file for the verdict to be true of it. A sandbox may let commands run unasked, so that is switched off too.
const p = f.settings.permissions, change = { 'permissions.allow': p.allow, 'permissions.ask': p.ask, 'permissions.defaultMode': p.defaultMode, ...(f.settings.sandbox ? { 'sandbox.autoAllowBashIfSandboxed': false, 'sandbox.allowUnsandboxedCommands': false } : {}) };
console.log(JSON.stringify({ existingFile: had, before: f.words.before, after: f.words.after, alone: f.alone, asks: f.asks, notChecked: f.leftOut, ...(had ? { change } : { settings: f.settings }) }, null, 2));
`);
// After a change to the skill, zip it again: cd contest/skill && zip -qrX permission-slip.zip permission-slip
fs.copyFileSync(at('skill/permission-slip.zip'), at('web/public/permission-slip.zip'));
