#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyze, fix, whatIf, compare, RANK, GOALS, VERDICTS } from '../src/analyze.js';
import { loadPolicy, parseRule } from '../src/policy.js';
import { sourcesFor, readSettings, findProjects, countUsage, readHistory, removeRules, committed, pretty, configDir } from '../src/sources.js';
import { tighten, REASONS } from '../src/tighten.js';
import { markdown, annotations, refusal, HIDDEN } from '../src/report.js';

const HELP = `
sumshell: find out what your agent's permission rules add up to

  sumshell [folder]            check the rules that apply in a folder (default: here)
  sumshell add "<rule>"        see what one more rule would make possible
  sumshell fix [folder]        show the fewest rules to remove, and why
  sumshell fix --write         remove them (a backup of each file is kept)
  sumshell tighten [folder]    replace risky rules with narrow ones learned from your past
                               commands, and replay those to show what it would cost
  sumshell tighten --write     apply that (a backup of each file is kept)
  sumshell all [folder]        check every project under a folder
  sumshell diff <commit>       compare committed settings with an earlier commit

  --settings <file>            check one settings file instead of a folder
  --mode <mode>                pretend a permission mode: default, acceptEdits, auto, dontAsk,
                               plan, bypassPermissions
  --strict-edits               do not assume that file edits get accepted
  --history                    count how often each rule was used, from local transcripts
  --break-combos               let fix and tighten also remove rules that are only risky together
  --min-uses <n>               with tighten: how often a command must appear (default: 3)
  --json                       machine-readable output
  --recursive                  with diff: also check settings in subfolders
  --github                     with diff: notes on the pull request and a job summary
  --fail-on <level>            exit 1 at this verdict or worse: shell, edits, partial, or check
                               for anything but "Holds" (default: shell)
                               with diff: passes every change that stays below this verdict,
                               also new hooks and removed deny rules
  --no-user                    ignore your user and managed settings (useful in CI)
  --version, --help

Sumshell never runs the commands it describes. It changes a file only with --write.
`;

const tty = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
const paint = n => s => tty ? `\x1b[${n}m${s}\x1b[0m` : String(s);
const c = { bold: paint(1), dim: paint(2), red: paint(31), green: paint(32), yellow: paint(33), cyan: paint(36) };
const tone = { shell: c.red, edits: c.yellow, partial: c.yellow, boxed: c.cyan, publish: c.yellow, check: c.yellow, closed: c.green };
// Rule text comes from files other people may have written. Never let it drive the terminal.
const shown = ch => ch === '\n' ? '↵' : ch.codePointAt(0) > 0xffff ? `\\u{${ch.codePointAt(0).toString(16)}}` : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
const clean = s => String(s).replace(HIDDEN, shown);
const say = (...x) => console.log(...x);
const wrap = (s, pad, width = Math.min(process.stdout.columns || 88, 96)) => {
  const out = ['']; for (const w of s.split(' ')) { if ((out.at(-1) + ' ' + w).length > width - pad.length && out.at(-1)) out.push(''); out[out.length - 1] += (out.at(-1) ? ' ' : '') + w; }
  return out.join('\n' + pad);
};

function column(rules, word, color, limit = 10) {
  const rows = rules.slice(0, limit).map(clean), more = rules.length - rows.length;
  if (more > 0) rows.push(`${more} more`);
  if (!rows.length) rows.push('no allow rules');
  const w = Math.max(...rows.map(r => r.length), word.length, 18);
  rows.forEach((r, i) => say(`  ${i ? c.dim('+') : ' '} ${r}`));
  say('  ' + c.dim('─'.repeat(w + 2)));
  say(`  ${c.dim('=')} ${c.bold(color(word))}\n`);
}

const VERB = { bash: '$', powershell: 'PS>', edit: 'edit', read: 'read', fetch: 'fetch', mcp: 'tool' };
function printRoute(r) {
  const g = GOALS[r.goal];
  const tag = r.guess ? c.dim('  a guess from the name') : r.contained ? c.cyan('  inside the sandbox') : r.tier === 'edits' ? c.yellow('  once edits are accepted') : '';
  say(`  ${c.bold(g.title)}${tag}`);
  if (r.rules.length) say(`    ${c.dim('through')} ${r.rules.map(x => clean(x.text)).join(c.dim(' + '))}`);
  r.steps.forEach((s, i) => {
    say(`    ${c.dim(i + 1 + '.')} ${c.dim(VERB[s.kind])} ${c.cyan(clean(s.text))}`);
    if (s.note) say('       ' + c.dim(wrap(clean(s.note), '       ')));
  });
  if (r.assumes.length) say('    ' + c.dim('Assumes ' + r.assumes.join(' and ') + '.'));
  if (!r.guess) say('    ' + c.dim(r.seen ? 'Observed on Claude Code 2.1.358.' : 'Predicted from documentation, not observed.') + '\n');
  else say('    ' + c.dim(clean(r.why)) + '\n');
}

function printScan(res, { usage } = {}) {
  const v = VERDICTS[res.verdict];
  const involved = [...new Set(res.routes.filter(r => !r.guess && r.goal !== 'publish').flatMap(r => r.rules.map(x => x.text)))];
  say();
  const half = res.capped && RANK[res.verdict] < RANK.shell;
  column(involved.length ? involved : res.rules.map(r => r.text), half ? 'Not fully checked' : v.word, half ? c.yellow : tone[res.verdict]);
  say('  ' + wrap(half ? 'This list is too long to check completely, so there is no result.' : v.line, '  '));
  say('  ' + c.dim(`${res.rules.length} allow rules, ${res.modeSet ? clean(res.mode) + ' mode' : 'no mode set'}, sandbox ${res.sandbox ? 'on' : 'off'}. ${res.sources.length ? 'Read ' + res.sources.map(clean).join(', ') : 'No settings files found.'}`) + '\n');
  for (const p of res.problems) say('  ' + c.yellow('! ') + clean(p));
  if (res.problems.length) say();
  // One route per goal is enough to make the point. --json has all of them.
  const shown = new Set(); let hidden = 0;
  const order = Object.keys(GOALS);
  for (const r of [...res.routes].sort((x, y) => order.indexOf(x.goal) - order.indexOf(y.goal))) { if (shown.has(r.goal)) { hidden++; continue; } shown.add(r.goal); printRoute(r); }
  if (hidden) say('  ' + c.dim(`${hidden} more route${hidden > 1 ? 's' : ''} in --json`) + '\n');
  const group = (status, title) => {
    const list = res.rules.filter(status); if (!list.length) return;
    say('  ' + c.bold(title));
    for (const r of list.slice(0, 12)) say(`    ${clean(r.text)}${usage ? c.dim(`  used ${usage[r.text] || 0}×`) : ''}`);
    if (list.length > 12) say(c.dim(`    and ${list.length - 12} more`));
    say();
  };
  if (usage) group(r => ['opens', 'combines'].includes(r.status), 'Rules on a route');
  group(r => r.redundant, 'Not needed: Claude Code already allows the harmless uses');
  group(r => r.status === 'inert', 'Has no effect as written');
  group(r => r.status === 'dropped', 'Set aside in auto mode');
  group(r => r.status === 'unknown', 'Unknown to Sumshell, which does not mean safe');
}

function printTighten(what, r) {
  const n = (x, one, many = one + 's') => `${x.toLocaleString('en-US')} ${x === 1 ? one : many}`;
  say(`\n  ${c.bold(what)}\n`);
  for (const x of r.fix.removed) say(`  ${c.red('−')} ${clean(x.text)}`);
  for (const x of r.added) say(`  ${c.green('+')} ${clean(x.text)}  ${c.dim(`covers ${n(x.uses, 'past use')}`)}`);
  if (r.removals.some(x => !x.text.startsWith('Bash'))) say('\n  ' + wrap('Only past Bash commands are replayed. How often the other removed rules were used, such as Edit, WebFetch or PowerShell rules, is not known.', '  '));
  if (!r.commands) { say('\n  ' + wrap('There are no past commands to learn from here, so nothing takes the place of the removed rules.', '  ') + '\n'); return; }
  say('\n  ' + wrap(`Replayed ${n(r.commands, 'past command')}. Your rules let ${n(r.ran, 'command')} through. Only removing the risky rules would ask about ${r.lost.toLocaleString('en-US')} of them. With the replacements: ${c.bold(r.asks.toLocaleString('en-US'))}.`, '  '));
  if (r.test) say('\n  ' + wrap(`Tested on commands it had not seen: rules learned from the older 70% would have asked about ${n(r.test.tightened, 'command')} of the newest ${r.test.commands.toLocaleString('en-US')}, over ${n(r.test.days, 'active day')}. Only removing: ${r.test.removed.toLocaleString('en-US')}.`, '  '));
  const why = Object.entries(r.why).sort((a, b) => b[1] - a[1]);
  if (why.length) { say('\n  ' + c.bold('Why it would still ask')); for (const [k, x] of why) say(`    ${String(x).padStart(6)}  ${REASONS[k]}`); }
  if (!r.final.sandbox && (r.why.nested || 0) + (r.why.other || 0) > r.lost / 4) say('\n  ' + wrap('For the lines no rule can cover, a strict sandbox with autoAllowBashIfSandboxed can run them without asking and contain them. Commands that need the network or other folders fail there until you allow those.', '  '));
  if (r.yours.length) say('\n  ' + c.bold('Left to you') + '\n    ' + wrap(r.yours.map(x => `${clean(x.name)} (${x.uses})`).join(', '), '    '));
  say();
}

async function main() {
  let a;
  try {
    a = parseArgs({ allowPositionals: true, options: {
      settings: { type: 'string' }, mode: { type: 'string' }, 'strict-edits': { type: 'boolean' }, history: { type: 'boolean' }, json: { type: 'boolean' },
      'fail-on': { type: 'string' }, 'no-user': { type: 'boolean' }, write: { type: 'boolean' }, github: { type: 'boolean' }, recursive: { type: 'boolean' }, 'break-combos': { type: 'boolean' }, 'min-uses': { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' } } });
  } catch (e) { throw new Error(e.message.split('. ')[0] + '. Try sumshell --help.'); }
  const o = a.values;
  if (o.help) return say(HELP), 0;
  if (o.version) return say(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version), 0;
  const strict = !o['fail-on']; o['fail-on'] ||= 'shell';
  if (!['shell', 'edits', 'partial', 'check'].includes(o['fail-on'])) throw new Error('--fail-on takes shell, edits, partial or check.');
  if (o.mode && !['default', 'acceptEdits', 'auto', 'dontAsk', 'plan', 'bypassPermissions'].includes(o.mode)) throw new Error(`Unknown mode "${o.mode}". Use default, acceptEdits, auto, dontAsk, plan or bypassPermissions.`);
  const cmd = ['add', 'fix', 'tighten', 'all', 'scan', 'diff'].includes(a.positionals[0]) ? a.positionals.shift() : 'scan';
  for (const [flag, where] of [['write', ['fix', 'tighten']], ['break-combos', ['fix', 'tighten']], ['min-uses', ['tighten']], ['github', ['diff']], ['recursive', ['diff']]])
    if (o[flag] !== undefined && !where.includes(cmd)) throw new Error(`--${flag} only works with ${where.join(' or ')}, for example: sumshell ${where[0]} --${flag}`);
  const ruleArg = cmd === 'add' || cmd === 'diff' ? a.positionals.shift() : null;
  const dir = a.positionals.shift() || '.';
  if (a.positionals.length) throw new Error(`Unexpected "${a.positionals[0]}". Put rules in quotes.`);
  if (!o.settings && !(fs.existsSync(dir) && fs.statSync(dir).isDirectory())) throw new Error(`"${dir}" is not a folder${/^[a-z]+$/.test(dir) ? ' or a command. The commands are add, fix, tighten, all and diff' : ''}.`);
  const over = { mode: o.mode, assumeEdits: !o['strict-edits'], root: o.settings ? undefined : fs.realpathSync(dir), home: os.homedir(), deadline: Date.now() + 60000 };
  // A rule that starts with one slash means ~/.claude in your own file and the project folder in a
  // project file. Where the place of the file does not say which it is, the worse reading is shown.
  let readAs = '';
  const load = d => {
    if (!o.settings) return sourcesFor(d, { user: !o['no-user'] });
    const file = path.resolve(o.settings), inside = (f, dir) => f.startsWith(dir + path.sep);
    const known = inside(file, path.resolve(configDir())) ? 'user' : /managed-settings\.json$/.test(file) ? 'managed' : path.basename(path.dirname(file)) === '.claude' ? (path.basename(file) === 'settings.local.json' ? 'local' : path.basename(file) === 'settings.json' ? 'project' : '') : '';
    const s = readSettings(file, known || 'user'); if (!s) throw new Error(`No file at ${o.settings}.`);
    if (known) return [s];
    const rank = x => RANK[analyze(loadPolicy([x], over)).verdict], other = { ...s, scope: 'project' };
    if (rank(other) > rank(s)) { readAs = 'Read as a project file, where it comes out worse than as your own user file. A rule that starts with one slash means the project folder there.'; return [other]; }
    if (rank(s) > rank(other)) readAs = 'Read as your own user file, where it comes out worse than as a project file. A mode set here counts, and a rule that starts with one slash means ~/.claude.';
    return [s];
  };
  // check: anything but "Holds" fails, for those who want every rule known.
  const code = v => (o['fail-on'] === 'check' ? v !== 'closed' : RANK[v] >= RANK[o['fail-on']]) ? 1 : 0;
  const out = x => say(JSON.stringify(x, (k, v) => v instanceof RegExp ? undefined : k === 'rules' && Array.isArray(v) && v[0]?.tool ? v.map(r => r.text) : v, 2).replace(/[\u007f-\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u3164\p{Cf}\p{Zl}\p{Zp}]/gu, ch => [...ch].map(x => x.codePointAt(0) > 0xffff ? x.split('').map(u => '\\u' + u.charCodeAt(0).toString(16)).join('') : '\\u' + x.charCodeAt(0).toString(16).padStart(4, '0')).join('')));
  const whole = x => { if (x.capped) throw new Error('A permission list here is too long to check completely, so there is no reliable answer. Shorten it first.'); };

  if (cmd === 'all') {
    const found = findProjects(dir), rows = found.map(d => { try { return { dir: d, ...analyze(loadPolicy(load(d), { ...over, root: o.settings ? undefined : fs.realpathSync(d) })) }; } catch (e) { return { dir: d, error: e.message }; } });
    for (const d of found.unread) rows.push({ dir: d, error: 'This folder could not be opened.' });
    if (o.json) out(rows); else {
      say(); if (!rows.length) say('  No projects with Claude settings under ' + pretty(path.resolve(dir)));
      for (const r of rows.sort((x, y) => (RANK[y.verdict] ?? 9) - (RANK[x.verdict] ?? 9))) say(r.error ? `  ${c.red('unreadable'.padEnd(13))} ${clean(pretty(r.dir))}  ${c.dim(clean(r.error))}` : `  ${tone[r.verdict](VERDICTS[r.verdict].word.padEnd(13))} ${clean(pretty(r.dir))}  ${c.dim(r.rules.length + ' rules')}${r.capped ? c.yellow('  too long, only partly checked') : ''}`);
      if (found.deep) say(c.dim(`\n  ${found.deep} ${found.deep === 1 ? 'folder lies' : 'folders lie'} deeper than eight levels and ${found.deep === 1 ? 'was' : 'were'} not searched. Neither were hidden folders.`));
      say();
    }
    return rows.some(r => r.error || r.capped) ? 2 : rows.some(r => code(r.verdict)) ? 1 : 0;
  }

  if (cmd === 'diff') {
    if (!ruleArg) throw new Error('Give a commit to compare with, for example: sumshell diff main');
    if (o.settings) throw new Error('diff reads .claude/settings.json from git, so it does not take --settings.');
    const parts = committed(ruleArg, dir, { deep: !!o.recursive }).map(p => ({ ...p, d: compare(p.before, p.after, { ...over, root: path.join(fs.realpathSync(dir), p.folder) }) }));
    const cut = parts.find(p => p.d.after.capped);
    if (cut) throw new Error('A permission list here is too long to check completely, so this cannot pass.');
    // Without --fail-on any widening fails. With it, only a widening that reaches that verdict.
    const bad = ({ d, files }) => strict ? d.worse || [d.more, d.hidden, d.runs, d.loosens, d.lifted, d.gone, d.widens, d.problems, files].some(x => x.length) : (d.worse || (o['fail-on'] === 'check' && d.before.verdict === 'closed')) && code(d.after.verdict) === 1;
    if (o.github) {
      const root = process.env.GITHUB_WORKSPACE || process.cwd(), summary = process.env.GITHUB_STEP_SUMMARY;
      for (const p of parts) {
        const real = f => { try { return fs.realpathSync(f); } catch { return path.resolve(f); } };
        for (const l of annotations(p.d, p.after, bad(p), s => path.relative(real(root), real(s.file)).split(path.sep).join('/'), p.files.map(x => ({ ...x, path: path.join(dir, x.file) })))) say(l);
        if (summary) fs.appendFileSync(summary, markdown(p.d, p.folder, p.files) + '\n');
      }
      // The log is parsed for commands too, so it gets no rule text beyond the escaped notes.
      say(parts.length ? `Checked ${parts.length} ${parts.length === 1 ? 'folder' : 'folders'}.` : 'No committed Claude settings.');
      return parts.some(bad) ? 1 : 0;
    }
    if (o.json) return out(parts.map(({ folder, d, files }) => ({ folder, files: files.map(({ file, why }) => ({ file, why })), protectionsLost: d.gone, worse: d.worse, before: d.before.verdict, after: d.after.verdict, gains: d.gains, because: d.because, more: d.more, hidden: d.hidden, loosens: d.loosens, unsure: d.unsure, added: d.added, removed: d.removed, lifted: d.lifted, runs: d.runs, widens: d.widens, problems: d.after.problems, newProblems: d.problems, routes: d.routes }))), parts.some(bad) ? 1 : 0;
    if (!parts.length) say('\n  No committed Claude settings, now or then.\n');
    for (const { folder, d, files } of parts) {
      say(`\n  ${tone[d.before.verdict](VERDICTS[d.before.verdict].word)}${d.before.verdict === d.after.verdict ? '' : ` ${c.dim('→')} ${tone[d.after.verdict](VERDICTS[d.after.verdict].word)}`}  ${c.dim(`since ${clean(ruleArg)}${folder === '.' ? '' : ' in ' + clean(folder)}`)}\n`);
      for (const r of d.added) say(`  ${c.red('+')} ${clean(r)}${d.unsure.includes(r) ? c.dim('  cannot judge') : d.more.includes(r) ? c.yellow('  opens another route') : ''}`);
      for (const r of d.removed) say(`  ${c.green('−')} ${clean(r)}`);
      for (const r of d.lifted) say(`  ${c.red('−')} ${clean(r)} ${c.dim('no longer denied or asked about')}`);
      for (const r of d.hidden) say(`  ${c.yellow('!')} ${clean(r)} is held back only by a narrower deny or ask rule. That is easy to get around.`);
      for (const k of d.gone) say(`  ${c.yellow('!')} ${clean(k)} was taken away or switched. It protected something.`);
      for (const x of files) say(`  ${c.yellow('!')} ${clean(x.file)} ${clean(x.why)}. Read it by hand.`);
      for (const k of d.loosens) say(`  ${c.yellow('!')} ${clean(k)} changed. The sandbox may contain less than before.`);
      for (const k of d.runs) say(`  ${c.yellow('!')} ${clean(k)} changed. It can start programs, so read it by hand.`);
      for (const k of d.widens) say(`  ${c.yellow('!')} ${k} changed. It can widen access, so read it by hand.`);
      for (const p of d.after.problems) say(`  ${c.yellow('!')} ${clean(p)}`);
      say();
      if (d.routes.length) { say('  ' + c.red('Newly possible: ') + d.routes.map(r => GOALS[r.goal].title.toLowerCase() + (r.tier === 'edits' ? ' once edits are accepted' : '')).join(', ') + '\n'); d.routes.forEach(printRoute); }
      else say('  ' + (d.worse ? c.yellow('The total got worse.') : bad({ d, files }) ? c.yellow('No new route was found, but the changes above need a person.') : c.green('No new route was found.')) + '\n');
    }
    return parts.some(bad) ? 1 : 0;
  }

  const sources = load(dir);
  if (cmd === 'add') {
    if (ruleArg == null) throw new Error('Give a rule, for example: sumshell add "Bash(git log *)"');
    if (!ruleArg.trim()) throw new Error('The rule is empty. For example: sumshell add "Bash(git log *)"');
    whole(analyze(loadPolicy(sources, over)));
    const p = parseRule(ruleArg); if (p.invalid) throw new Error(p.invalid);
    const w = whatIf(sources, ruleArg, over); whole(w.after);
    if (!w.report) throw new Error('This rule could not be checked.');
    if (o.json) return out(w), w.gains.length ? 1 : 0;
    say(`\n  Adding ${c.bold(clean(ruleArg))}\n`);
    if (w.gains.length) say('  ' + c.red('Newly possible: ') + w.gains.map(g => GOALS[g].title.toLowerCase()).join(', ') + '\n');
    else if (w.routes.length) say('  ' + c.yellow('Opens another route to something already possible, or possible once edits are accepted.') + '\n');
    else if (w.report?.status === 'unknown') say('  ' + c.yellow('Sumshell does not know this one.') + '\n');
    else say('  ' + c.green('No known route goes through this rule.') + '\n');
    const s = new Set(); for (const r of w.routes) if (!s.has(r.goal) && s.add(r.goal)) printRoute(r);
    for (const n of w.report?.notes || []) say('  ' + wrap(n, '  ') + '\n');
    return w.gains.length ? 1 : 0;
  }

  if (cmd === 'tighten') {
    const min = o['min-uses'] === undefined ? 3 : Number(o['min-uses']);
    if (!Number.isInteger(min) || min < 1) throw new Error('--min-uses takes a whole number, 1 or more.');
    const all = await readHistory(o.settings ? undefined : dir), opt = { strict: !!o['break-combos'], minUses: min };
    // Your own settings apply everywhere, so they learn from every project first.
    // The project's settings then learn from this project, with yours left alone.
    const own = sources.filter(s => s.scope === 'user'), rest = sources.filter(s => s.scope !== 'user'), passes = [];
    if (own.length) passes.push({ what: 'Your settings, in every project', r: tighten(own, all, { ...over, root: undefined }, opt) });
    if (rest.some(s => s.scope !== 'managed')) passes.push({ what: 'This project\'s settings', r: tighten([...(passes[0]?.r.after || []).map(s => ({ ...s, scope: 'managed' })), ...rest], all.filter(x => x.here), over, opt) });
    const now = analyze(loadPolicy(sources, over)), work = passes.filter(p => p.r.fix.removed.length);
    if (now.capped) throw new Error('A permission list here is too long to check completely, so it was not tightened. Shorten it first.');
    // Each pass sees part of the settings. This is all of them together.
    const ownAfter = own.length ? passes[0].r.after : [], restAfter = passes.length > (own.length ? 1 : 0) ? passes.at(-1).r.after.slice(ownAfter.length) : rest;
    const together = analyze(loadPolicy([...ownAfter, ...restAfter], over));
    if (together.capped || passes.some(p => p.r.fix.after.capped)) throw new Error('The permission lists here took too long to check, so nothing was tightened. Shorten them first.');
    const changed = o.write && work.length ? removeRules(sources, work.flatMap(p => p.r.removals), work.flatMap(p => p.r.added)) : [];
    if (o.json) return out({ before: now.verdict, after: together.verdict, problems: now.problems, passes: passes.map(({ what, r }) => ({ settings: what, removed: r.removals, added: r.added, leftToYou: r.yours, commands: r.commands, letThrough: r.ran, asksIfRemoved: r.lost, asksIfTightened: r.asks, why: r.why, test: r.test })), changed }), 0;
    for (const p of now.problems) say('  ' + c.yellow('! ') + clean(p));
    if (!work.length) {
      say(`\n  ${['closed', 'boxed', 'check', 'publish'].includes(now.verdict) ? c.green('Nothing to tighten.') : 'No single rule to swap.'} The total here is ${tone[now.verdict](VERDICTS[now.verdict].word)}.`);
      if (['shell', 'edits', 'partial'].includes(now.verdict)) say('  ' + wrap('It comes from the permission mode or from rules that are only risky together. Run sumshell to see how, or add --break-combos to take those apart too.', '  '));
      say(); return 0;
    }
    for (const { what, r } of work) printTighten(what, r);
    say(`  ${c.bold('All settings together:')} ${tone[now.verdict](VERDICTS[now.verdict].word)} ${c.dim('→')} ${tone[together.verdict](VERDICTS[together.verdict].word)}\n`);
    if (together.verdict === 'edits' && !o['break-combos']) say('  ' + wrap('What is left opens only once file edits are accepted. Add --break-combos to take those pairs apart too, or turn on the sandbox to contain them.', '  ') + '\n');
    for (const x of changed) say(`  ${c.green('Updated')} ${clean(pretty(x.file))}${x.real ? c.yellow(`  a link to ${clean(pretty(x.real))}, which is the file that changed`) : ''}\n  ${c.dim('Backup  ' + clean(pretty(x.backup)))}`);
    if (changed.length) say(); else say('  ' + (o.write ? 'Nothing was written.' : `Run ${c.bold('sumshell tighten --write')} to apply this.`) + '\n');
    return 0;
  }

  const policy = loadPolicy(sources, over);
  const usage = o.history ? await countUsage(policy, { dir: o.settings ? undefined : dir }) : null;
  if (cmd === 'fix') {
    const f = fix(sources, over, { usage: usage?.uses, breakCombos: !!o['break-combos'] });
    whole(f.before); whole(f.after);
    let changed = [];
    if (o.write && f.removed.length) changed = removeRules(sources, f.removed.map(r => r.text));
    if (o.json) return out({ removed: f.removed, before: f.before.verdict, after: f.after.verdict, suggestSandbox: f.sandbox, managed: f.managed, optimal: f.optimal, problems: f.before.problems, changed }), 0;
    say();
    for (const p of f.before.problems) say('  ' + c.yellow('! ') + clean(p) + '\n');
    if (!f.removed.length) say('  ' + (f.before.routes.some(r => r.goal !== 'publish' && !r.guess) ? (f.managed.length ? 'Nothing you can remove here.' : f.before.verdict === 'boxed' ? 'The sandbox contains what is left, so nothing has to go.' : 'No single rule is the problem.') : c.green('Nothing to remove.')) + '\n');
    else {
      say(`  ${c.bold(`Remove ${f.removed.length} of ${f.before.rules.length} rules`)}  ${tone[f.before.verdict](VERDICTS[f.before.verdict].word)} ${c.dim('→')} ${tone[f.after.verdict](VERDICTS[f.after.verdict].word)}\n`);
      for (const s of sources.filter(s => s.scope !== 'managed')) {
        const here = f.removed.filter(r => s.data.permissions?.allow?.some?.(x => typeof x === 'string' && x.trim() === r.text)); if (!here.length) continue;
        say(`  ${c.dim(clean(s.name))}${s.scope === 'user' && !o.settings ? c.yellow('  applies to all your projects') : ''}`);
        for (const r of here) say(`  ${c.red('−')} ${clean(r.text)}  ${c.dim(r.redundant ? (r.uses ? `used ${r.uses}×: the harmless uses stay allowed, the others will ask` : 'costs nothing: harmless uses are already allowed') : usage ? `used ${r.uses || 0}×, you will be asked instead` : 'you will be asked instead')}`);
        say();
      }
    }
    if (f.managed.length) say('  ' + wrap(`Set by your organisation, so only an administrator can change: ${f.managed.map(clean).join(', ')}`, '  ') + '\n');
    if (!f.optimal) say('  ' + c.yellow('This list is long enough that the search stopped early, so a shorter one may exist.') + '\n');
    if (f.sandbox) {
      say('  ' + wrap('What is left needs two steps: change a project file, then run it. That is how coding agents work, so contain it rather than ban it. Turn on the sandbox:', '  '));
      say('\n    ' + c.cyan('"sandbox": { "enabled": true, "allowUnsandboxedCommands": false }') + '\n');
    }
    for (const x of changed) say(`  ${c.green('Updated')} ${clean(pretty(x.file))}${x.real ? c.yellow(`  a link to ${clean(pretty(x.real))}, which is the file that changed`) : ''}\n  ${c.dim('Backup  ' + clean(pretty(x.backup)))}`);
    if (changed.length) say(); else if (f.removed.length) say('  ' + (o.write ? 'Nothing was written.' : `Run ${c.bold('sumshell fix --write')} to apply this.`) + '\n');
    return 0;
  }
  const res = analyze(policy);
  if (readAs) res.problems.unshift(readAs);
  if (o.json) out({ ...res, usage: usage?.uses }); else printScan(res, { usage: usage?.uses });
  // An incomplete check must not look like a pass.
  return res.capped ? 2 : code(res.verdict);
}

main().then(n => { process.exitCode = n; }).catch(e => {
  if (process.argv.includes('--github')) {
    say(refusal(e.message));
    try { if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Agent permissions could not be checked\n\nThis fails on purpose. See the error in the log.\n'); } catch { /* the exit code still says it */ }
    process.exitCode = 2; return;
  }
  console.error('sumshell: ' + clean(e.message)); process.exitCode = 2; });
