// Puts the real engine inside the page, so the site and the CLI cannot disagree.
import fs from 'node:fs';
const at = p => new URL('../' + p, import.meta.url);
const strip = f => fs.readFileSync(at('src/' + f), 'utf8').replace(/^import .*;\n/gm, '').replace(/^export (const|function)/gm, '$1');
const engine = ['knowledge.js', 'policy.js', 'analyze.js'].map(strip).join('\n')
  // It has helpers with the same names, so it gets a room of its own.
  + `\nconst { tighten, REASONS } = (() => {\n${strip('tighten.js')}\nreturn { tighten, REASONS };\n})();`;
if (/^\s*(import|export)\s/m.test(engine)) throw new Error('A module statement survived the bundle.');
const last = JSON.parse(fs.readFileSync(at('test/conformance.last.json')));
// Every number in the survey section comes from the recorded totals.
const { date, all } = JSON.parse(fs.readFileSync(at('test/survey.json')));
const share = n => 100 * n / all.files, v = all.verdicts;
const groups = { code: all.how.code, other: v.shell - all.how.code, edits: v.edits, rest: v.boxed + v.partial + v.publish + v.check, holds: v.closed };
// Whole percentages that add up to 100: give the spare points to the largest remainders.
const whole = Object.fromEntries(Object.entries(groups).map(([k, n]) => [k, Math.floor(share(n))]));
for (const [k] of Object.entries(groups).sort((a, b) => share(b[1]) % 1 - share(a[1]) % 1).slice(0, 100 - Object.values(whole).reduce((a, b) => a + b))) whole[k]++;
const facts = { FILES: all.files.toLocaleString('en-US'), SHELL: whole.code + whole.other, CODE: whole.code, OTHER: whole.other, EDITS: whole.edits, REST: whole.rest, HOLDS: whole.holds,
  CAREFUL: Math.round(100 * groups.other / (all.files - groups.code)), GIT: Math.round(share(all.gitAlone)), BOX: Math.round(share(all.sandboxed)),
  DATE: new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }),
  // One square for each list in a hundred, and the count behind it.
  ...Object.fromEntries(Object.keys(groups).flatMap(k => [['SQ_' + k.toUpperCase(), `<i class="f-${k}"></i>`.repeat(whole[k])], ['N_' + k.toUpperCase(), groups[k].toLocaleString('en-US')]])) };
const page = fs.readFileSync(at('site/template.html'), 'utf8')
  .replace('/*ENGINE*/', () => engine.replaceAll('</script', '<\\/script'))
  .replace(/\{\{(\w+)\}\}/g, (m, k) => facts[k] ?? m)
  .replaceAll('{{AGREE}}', last.agree).replaceAll('{{VERSION}}', last.version.replace(/ .*/, ''));
if (/\{\{\w+\}\}/.test(page)) throw new Error('A number was not filled in.');
fs.writeFileSync(at('site/index.html'), page);
console.log(`site/index.html, ${(page.length / 1024).toFixed(0)} KB`);
