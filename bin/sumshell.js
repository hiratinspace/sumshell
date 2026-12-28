#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyze, fix, whatIf, compare, RANK, GOALS, VERDICTS } from '../src/analyze.js';
import { loadPolicy, parseRule } from '../src/policy.js';
import { sourcesFor, readSettings, findProjects, countUsage, readHistory, removeRules, rewrite, committed, pretty, configDir, tracked } from '../src/sources.js';
import { tighten, REASONS } from '../src/tighten.js';
import { openProject } from '../src/open.js';
import { inspect, LEVELS, LIMIT, NEXT, RULES } from '../src/project.js';
import { tidy } from '../src/tidy.js';
import { mask, secretsIn } from '../src/secrets.js';
import { markdown, annotations, refusal, HIDDEN } from '../src/report.js';

const HELP = `
sumshell: find out what your agent's permission rules add up to

  sumshell [folder]            check the rules that apply in a folder (default: here)
  sumshell preview <folder>    before you open a project: what it would start by itself,
                               connect to or allow. Reads files, runs nothing
  sumshell clean [folder]      find block rules that block nothing, and passwords saved in rules
  sumshell clean --write       repair them (a backup of each file is kept)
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
// Nor print a password that someone saved inside a rule.
// Rules that someone else may have written: a project's shared settings, a personal file that came
// with the repository, or a file from an unknown place. With and without the spaces around them.
const foreign = new Set();
const note = sources => { for (const x of sources) if (x.scope === 'project' || x.unknown || (x.scope === 'local' && tracked(x.file))) for (const list of ['allow', 'ask', 'deny']) for (const r of [].concat(x.data?.permissions?.[list] ?? [])) if (typeof r === 'string') foreign.add(r).add(r.trim()); return sources; };
const clean = s => mask(s, { strict: foreign.has(s) }).replace(HIDDEN, shown);
// For a project someone else made: what it runs must stay visible.
const theirs = s => mask(s, { strict: true }).replace(HIDDEN, shown);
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

function printScan(res, { usage, starts = [], tidy: messy = [] } = {}) {
  // A list that holds says little when the project starts programs of its own.
  const v = starts.length && res.verdict === 'closed' ? { word: 'Rules hold, but programs start', line: 'No way out was found through the rules. But this project also starts things by itself, and no rule limits those. See below.' } : VERDICTS[res.verdict];
  const involved = [...new Set(res.routes.filter(r => !r.guess && r.goal !== 'publish').flatMap(r => r.rules.map(x => x.text)))];
  say();
  const half = res.capped && RANK[res.verdict] < RANK.shell;
  column(involved.length ? involved : res.rules.map(r => r.text), half ? 'Not fully checked' : v.word, half || v !== VERDICTS[res.verdict] ? c.yellow : tone[res.verdict]);
  say('  ' + wrap(half ? 'This list is too long to check completely, so there is no result.' : v.line, '  '));
  say('  ' + c.dim(`${res.rules.length} allow rules, ${res.modeSet ? clean(res.mode) + ' mode' : 'no mode set'}, sandbox ${res.sandbox ? 'on' : 'off'}. ${res.sources.length ? 'Read ' + res.sources.map(clean).join(', ') : 'No settings files found.'}`) + '\n');
  for (const p of res.problems) say('  ' + c.yellow('! ') + clean(p));
  if (res.problems.length) say();
  if (starts.length) {
    say('  ' + c.bold('Starts by itself in this project'));
    for (const i of starts.slice(0, 6)) printItem(i);
    if (starts.length > 6) say(c.dim(`    and ${starts.length - 6} more. Run sumshell preview to see all of it.`));
    say();
  }
  if (messy.length) {
    const dead = messy.filter(x => x.kind === 'dead').length, held = messy.length - dead;
    say('  ' + c.yellow('! ') + wrap([dead && `${dead} block ${dead === 1 ? 'rule does' : 'rules do'} not block anything as written.`, held && `${held} ${held === 1 ? 'rule has' : 'rules have'} a password or key in ${held === 1 ? 'it' : 'them'}.`, 'Run sumshell clean to see.'].filter(Boolean).join(' '), '    ') + '\n');
  }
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

function printItem(i) {
  say(`    ${c.cyan(wrap(theirs(i.what), '      '))}`);
  say('      ' + c.dim(wrap(`${theirs(i.plain[0].toUpperCase() + i.plain.slice(1))}, ${theirs(i.when)}.${i.off ? ' Switched off for now.' : ''} In ${theirs(i.file)}.`, '      ')));
  if (i.hints.length) say('      ' + c.yellow(wrap(`Look closely: it ${i.hints.join(', ')}.`, '      ')));
  if (i.fetches) say('      ' + c.dim(wrap('It can download a package from the internet and run it. This check does not look inside the package.', '      ')));
  if (i.missing.length) say('      ' + c.yellow(wrap(`${i.missing.map(theirs).join(', ')} is not in the project, so what it does is unknown.`, '      ')));
  const dark = i.unseen.filter(p => i.stage === 'open'); if (dark.length) say('      ' + c.yellow(wrap(`${dark.slice(0, 5).map(theirs).join(', ')} was not read, so what it does is unknown.`, '      ')));
}

function printPreview(r, name) {
  const l = LEVELS[r.level], live = r.items.filter(i => !i.off), color = { starts: c.red, look: c.yellow, later: c.bold, unsure: c.yellow, quiet: c.bold }[r.level];
  say(`\n  ${c.bold(theirs(name))}\n\n  ${color(l.word)}\n  ${wrap(r.line, '  ')}\n`);
  const group = (title, list) => { if (!list.length) return; say('  ' + c.bold(title)); for (const i of list.slice(0, 15)) printItem(i); if (list.length > 15) say(c.dim(`    and ${list.length - 15} more, all in --json`)); say(); };
  const nested = live.filter(i => i.folder), sub = () => group('In a subfolder, if you open it or work in it', nested.sort((a, b) => (b.stage === 'open') - (a.stage === 'open')));
  if (r.level === 'look') sub();
  group('Starts by itself once you open and trust it', live.filter(i => i.stage === 'open' && !i.folder));
  group('Starts servers', live.filter(i => i.stage === 'ask' && !i.folder));
  group('Can act later', live.filter(i => i.stage === 'use' && !i.folder));
  if (r.level !== 'look') sub();
  group('Switched off', r.items.filter(i => i.off));
  const wide = r.rules.filter(x => x.count || x.mode);
  if (wide.length) {
    say('  ' + c.bold('Lets the agent do without asking'));
    for (const x of wide) say(`    ${wrap((x.folder ? `In ${theirs(x.folder)}: ` : '') + RULES[x.verdict], '    ')}${x.through.length ? '\n      ' + c.dim(wrap('Through ' + x.through.map(theirs).join(', '), '      ')) : ''}`);
    say();
  }
  if (r.unread.length) { say('  ' + c.yellow('Not checked')); for (const x of r.unread.slice(0, 15)) say(`    ${theirs(x.file)} ${theirs(x.why)}`); say(); }
  if (r.notes.length) say('  ' + wrap(`Also sets things that Sumshell cannot judge: ${[...new Set(r.notes.map(n => theirs(n.what)))].slice(0, 12).join(', ')}.`, '  ') + '\n');
  say('  ' + c.bold('What to do now')); for (const x of NEXT[r.level]) say('    ' + wrap(x, '    ')); say();
  say('  ' + c.dim(wrap(LIMIT, '  ')) + '\n');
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
  const cmd = ['add', 'fix', 'tighten', 'all', 'scan', 'diff', 'preview', 'clean'].includes(a.positionals[0]) ? a.positionals.shift() : 'scan';
  for (const [flag, where] of [['write', ['fix', 'tighten', 'clean']], ['break-combos', ['fix', 'tighten']], ['min-uses', ['tighten']], ['github', ['diff']], ['recursive', ['diff']]])
    if (o[flag] !== undefined && !where.includes(cmd)) throw new Error(`--${flag} only works with ${where.join(' or ')}, for example: sumshell ${where[0]} --${flag}`);
  const ruleArg = cmd === 'add' || cmd === 'diff' ? a.positionals.shift() : null;
  const dir = a.positionals.shift() || '.';
  if (a.positionals.length) throw new Error(`Unexpected "${a.positionals[0]}". Put rules in quotes.`);
  if (!o.settings && !(fs.existsSync(dir) && fs.statSync(dir).isDirectory())) throw new Error(`"${dir}" is not a folder${/^[a-z]+$/.test(dir) ? ' or a command. The commands are preview, clean, add, fix, tighten, all and diff' : ''}.`);
  const over = { mode: o.mode, assumeEdits: !o['strict-edits'], root: o.settings ? undefined : fs.realpathSync(dir), home: os.homedir(), deadline: Date.now() + 60000 };
  // A rule that starts with one slash means ~/.claude in your own file and the project folder in a
  // project file. Where the place of the file does not say which it is, the worse reading is shown.
  let readAs = '';
  const load = d => note(find(d)), find = d => {
    if (!o.settings) return sourcesFor(d, { user: !o['no-user'] });
    const file = path.resolve(o.settings), inside = (f, dir) => f.startsWith(dir + path.sep);
    const known = inside(file, path.resolve(configDir())) ? 'user' : /managed-settings\.json$/.test(file) ? 'managed' : path.basename(path.dirname(file)) === '.claude' ? (path.basename(file) === 'settings.local.json' ? 'local' : path.basename(file) === 'settings.json' ? 'project' : '') : '';
    const s = readSettings(file, known || 'user'); if (!s) throw new Error(`No file at ${o.settings}.`);
    // Anyone can give a file the name of a managed one.
    if (known) return [{ ...s, unknown: known === 'managed' }];
    const rank = x => RANK[analyze(loadPolicy([x], over)).verdict], other = { ...s, scope: 'project' };
    if (rank(other) > rank(s)) { readAs = 'Read as a project file, where it comes out worse than as your own user file. A rule that starts with one slash means the project folder there.'; return [other]; }
    if (rank(s) > rank(other)) readAs = 'Read as your own user file, where it comes out worse than as a project file. A mode set here counts, and a rule that starts with one slash means ~/.claude.';
    return [{ ...s, unknown: true }];
  };
  // check: anything but "Holds" fails, for those who want every rule known.
  const code = v => (o['fail-on'] === 'check' ? v !== 'closed' : RANK[v] >= RANK[o['fail-on']]) ? 1 : 0;
  // What a project starts was masked when it was read, in the way that keeps commands visible.
  const out = (x, strict = false, seen = new Set((x?.startsByItself || []).flatMap(i => [i.what, i.plain, i.when]))) => say(JSON.stringify(x, (k, v) => v instanceof RegExp ? undefined : k === 'rules' && Array.isArray(v) && v[0]?.tool ? v.map(r => mask(r.text, { strict: strict || foreign.has(r.text) })) : typeof v === 'string' ? mask(v, { strict: strict || seen.has(v) || foreign.has(v) }) : v, 2).replace(/[\u007f-\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u3164\p{Cf}\p{Zl}\p{Zp}]/gu, ch => [...ch].map(x => x.codePointAt(0) > 0xffff ? x.split('').map(u => '\\u' + u.charCodeAt(0).toString(16)).join('') : '\\u' + x.charCodeAt(0).toString(16).padStart(4, '0')).join('')));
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
    if (o.json) return out(parts.map(({ folder, d, files }) => ({ folder, files: files.map(({ file, why }) => ({ file, why })), protectionsLost: d.gone, worse: d.worse, before: d.before.verdict, after: d.after.verdict, gains: d.gains, because: d.because, more: d.more, hidden: d.hidden, loosens: d.loosens, unsure: d.unsure, added: d.added, removed: d.removed, lifted: d.lifted, runs: d.runs, widens: d.widens, problems: d.after.problems, newProblems: d.problems, routes: d.routes })), true), parts.some(bad) ? 1 : 0;
    if (!parts.length) say('\n  No committed Claude settings, now or then.\n');
    for (const { folder, d, files } of parts) {
      say(`\n  ${tone[d.before.verdict](VERDICTS[d.before.verdict].word)}${d.before.verdict === d.after.verdict ? '' : ` ${c.dim('→')} ${tone[d.after.verdict](VERDICTS[d.after.verdict].word)}`}  ${c.dim(`since ${theirs(ruleArg)}${folder === '.' ? '' : ' in ' + theirs(folder)}`)}\n`);
      for (const r of d.added) say(`  ${c.red('+')} ${theirs(r)}${d.unsure.includes(r) ? c.dim('  cannot judge') : d.more.includes(r) ? c.yellow('  opens another route') : ''}`);
      for (const r of d.removed) say(`  ${c.green('−')} ${theirs(r)}`);
      for (const r of d.lifted) say(`  ${c.red('−')} ${theirs(r)} ${c.dim('no longer denied or asked about')}`);
      for (const r of d.hidden) say(`  ${c.yellow('!')} ${theirs(r)} is held back only by a narrower deny or ask rule. That is easy to get around.`);
      for (const k of d.gone) say(`  ${c.yellow('!')} ${theirs(k)} was taken away or switched. It protected something.`);
      for (const x of files) say(`  ${c.yellow('!')} ${theirs(x.file)} ${theirs(x.why)}. Read it by hand.`);
      for (const k of d.loosens) say(`  ${c.yellow('!')} ${theirs(k)} changed. The sandbox may contain less than before.`);
      for (const k of d.runs) say(`  ${c.yellow('!')} ${theirs(k)} changed. It can start programs, so read it by hand.`);
      for (const k of d.widens) say(`  ${c.yellow('!')} ${k} changed. It can widen access, so read it by hand.`);
      for (const p of d.after.problems) say(`  ${c.yellow('!')} ${theirs(p)}`);
      say();
      if (d.routes.length) { say('  ' + c.red('Newly possible: ') + d.routes.map(r => GOALS[r.goal].title.toLowerCase() + (r.tier === 'edits' ? ' once edits are accepted' : '')).join(', ') + '\n'); d.routes.forEach(printRoute); }
      else say('  ' + (d.worse ? c.yellow('The total got worse.') : bad({ d, files }) ? c.yellow('No new route was found, but the changes above need a person.') : c.green('No new route was found.')) + '\n');
    }
    return parts.some(bad) ? 1 : 0;
  }

  if (cmd === 'preview') {
    if (o.settings) throw new Error('preview looks at a whole folder, so it does not take --settings.');
    const r = openProject(dir);
    if (o.json) out({ level: r.level, meaning: { word: LEVELS[r.level].word, line: r.line }, items: r.items.map(({ full, ...i }) => i), rules: r.rules, notes: r.notes, unread: r.unread, files: r.files, limit: LIMIT }, true); else printPreview(r, pretty(path.resolve(dir)));
    return { starts: 1, look: 1, unsure: 2, later: 0, quiet: 0 }[r.level];
  }

  const sources = load(dir);
  // Where a path in a rule starts: ~/.claude for your own file, the project folder for a project file.
  const there = (p, src) => { const at = path.dirname(src.file); return !/^(~|\/\/)/.test(p) && fs.existsSync(path.join(src.scope === 'user' ? (o.settings ? at : configDir()) : o.settings && path.basename(at) !== '.claude' ? at : o.settings ? path.dirname(at) : path.resolve(dir), p)); };
  if (cmd === 'clean') {
    // This command points out passwords, so here every one it knows is hidden, whoever wrote the rule.
    foreign.clear();
    const found = tidy(sources, { exists: there }), mine = found.filter(x => x.scope !== 'managed');
    const fixable = mine.filter(x => x.list === 'allow' ? x.kind === 'secret' : x.use.length && !secretsIn(x.text).length);
    const changed = o.write && fixable.length ? rewrite(sources, s => Object.fromEntries(['allow', 'ask', 'deny'].map(list => {
      const here = fixable.filter(x => x.source === s.name && x.list === list), gone = new Set(here.map(x => x.text));
      // An allow rule with a password in it goes. A block or ask rule never goes without a working one in its place.
      return [list, { drop: r => gone.has(r), add: here.flatMap(x => x.use) }];
    }))) : [];
    if (o.json) return out({ found, changed }), found.length ? 1 : 0;
    say();
    if (!found.length) say('  ' + c.bold('Nothing to clean up.') + ' No block rule with a known mistake and no password was found.\n');
    const dead = found.filter(x => x.kind === 'dead'), held = found.filter(x => x.kind === 'secret');
    if (dead.length) {
      say('  ' + c.bold(`${dead.length} ${dead.length === 1 ? 'rule' : 'rules'} that ${dead.length === 1 ? 'does' : 'do'} not work as written`) + '\n');
      for (const x of dead) { say(`  ${c.red('−')} ${clean(x.text)}  ${c.dim(`${x.list}, ${clean(x.source)}`)}`); for (const u of x.use) say(`  ${c.green('+')} ${clean(u)}`); say('    ' + c.dim(wrap(x.why + '.' + (x.use.length ? '' : ' Rewrite it by hand.'), '    ')) + '\n'); }
    }
    if (held.length) {
      say('  ' + c.bold(`${held.length} ${held.length === 1 ? 'rule has' : 'rules have'} a password or key written into ${held.length === 1 ? 'it' : 'them'}`) + '\n');
      for (const x of held) say(`  ${c.red('−')} ${clean(x.text)}  ${c.dim(`${x.list}, ${clean(x.source)}`)}`);
      if (held.some(x => x.list !== 'allow')) say('\n  ' + wrap('A block or ask rule is left in place, because taking it out would allow more. Rewrite it by hand without the password.', '  '));
      say('\n  ' + wrap('Taking the rule out does not make the password safe again. Change the password too, because anything that could read this file may have it.', '  ') + '\n');
    }
    for (const x of changed) say(`  ${c.green('Updated')} ${clean(pretty(x.file))}${x.real ? c.yellow(`  a link to ${clean(pretty(x.real))}, which is the file that changed`) : ''}\n  ${c.dim('Backup  ' + clean(pretty(x.backup)))}`);
    if (changed.length) say('\n  ' + wrap('To undo, copy the backup over the settings file.', '  '));
    if (changed.length) say(held.length ? '\n  ' + wrap('The backup still has the old passwords in it. Delete it once you are happy with the change.', '  ') + '\n' : '');
    else if (found.length) say('  ' + (fixable.length ? `Run ${c.bold('sumshell clean --write')} to repair ${fixable.length === found.length ? 'this' : 'what can be repaired'}.` : 'Nothing here can be repaired for you.') + '\n');
    if (found.length || !o.write) say('  ' + c.dim(wrap('This finds known mistakes and passwords that look like passwords. It can miss some.', '  ')) + '\n');
    return found.length > (changed.length ? fixable.length : 0) ? 1 : 0;
  }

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
  // Rules say nothing about programs that the project starts itself, so those are named as well.
  const project = o.settings ? inspect([{ path: '.claude/settings.json', text: JSON.stringify(sources[0].data) }], { judge: false }) : openProject(dir, { deep: false, judge: false });
  const starts = project.items.filter(i => !i.off && i.stage === 'open'), messy = tidy(sources, { exists: there });
  if (o.json) out({ ...res, usage: usage?.uses, startsByItself: starts.map(({ what, plain, when, file, hints }) => ({ what, plain, when, file, hints })), cleanUp: messy }); else printScan(res, { usage: usage?.uses, starts, tidy: messy });
  // An incomplete check must not look like a pass.
  return res.capped ? 2 : o['fail-on'] === 'check' && starts.length ? 1 : code(res.verdict);
}

main().then(n => { process.exitCode = n; }).catch(e => {
  if (process.argv.includes('--github')) {
    say(refusal(e.message));
    try { if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Agent permissions could not be checked\n\nThis fails on purpose. See the error in the log.\n'); } catch { /* the exit code still says it */ }
    process.exitCode = 2; return;
  }
  console.error('sumshell: ' + clean(e.message)); process.exitCode = 2; });
