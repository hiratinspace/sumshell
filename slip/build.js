// Builds the website and the skill from one source: npm run slip
//   slip/web/                 the website: the project check, the slip page, and a small server that asks Claude
//   slip/skill/               the skill: the same checker as a command
import fs from 'node:fs';
const at = p => new URL(p, import.meta.url), read = p => fs.readFileSync(at(p), 'utf8');
const strip = p => read(p).replace(/^import .*;\n/gm, '').replace(/^export (const|function|async function)/gm, '$1');
const core = `const { checkList, readList, factsOf, tidyDraft, tidyTold } = (() => {\n${['../src/knowledge.js', '../src/policy.js', '../src/analyze.js', 'check.js'].map(strip).join('\n')}\nreturn { checkList, readList, factsOf, tidyDraft, tidyTold };\n})();\n${strip('prompts.js')}`;
if (/^\s*(import|export)\s/m.test(core)) throw new Error('A module statement survived.');
// The project check gets a scope of its own, since both parts use some of the same short names.
const project = `const { inspect, LEVELS, LIMIT, NEXT, RULES, HIDDEN, parseLink, checkRepo } = (() => {\nconst { analyze, VERDICTS, INERT, loadPolicy } = (() => {\n${['../src/knowledge.js', '../src/policy.js', '../src/analyze.js'].map(strip).join('\n')}\nreturn { analyze, VERDICTS, INERT, loadPolicy };\n})();\n${['../src/secrets.js', '../src/edit.js', '../src/project.js', 'github.js'].map(strip).join('\n')}\nreturn { inspect, LEVELS, LIMIT, NEXT, RULES, HIDDEN, parseLink, checkRepo };\n})();`;
if (/^\s*(import|export)\s/m.test(project)) throw new Error('A module statement survived.');
const front = read('project.html').replace('/*CODE*/', () => `${project}\nconst EXAMPLES = ${JSON.stringify(JSON.parse(read('examples.json')))};`.replaceAll('</', '<\\/'));
const page = read('template.html').replace('/*CODE*/', () => `${core}\nconst SAVED = ${JSON.stringify(JSON.parse(read('saved.json')))};`.replaceAll('</', '<\\/'));
// Two parts that use the same name would leave a page that does nothing.
for (const h of [front, page]) new Function(h.slice(h.indexOf('<script>') + 8, h.lastIndexOf('</script>')));
for (const d of ['web/public', 'web/lib']) fs.mkdirSync(at(d), { recursive: true });
fs.writeFileSync(at('web/public/index.html'), front);
fs.writeFileSync(at('web/public/slip.html'), page);
fs.writeFileSync(at('web/lib/core.js'), `${core}\nexport { checkList, factsOf, tidyDraft, tidyTold, draftPrompt, explainPrompt };\n`);
fs.writeFileSync(at('skill/permission-slip/scripts/check.mjs'), `// Built by slip/build.js. Reads a JSON list of rules, adds the project's own settings, and prints the verdict. Changes nothing.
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
// After a change to the skill, zip it again: cd slip/skill && zip -qrX permission-slip.zip permission-slip
fs.copyFileSync(at('skill/permission-slip.zip'), at('web/public/permission-slip.zip'));
