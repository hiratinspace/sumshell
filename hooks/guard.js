#!/usr/bin/env node
// Watches the total while you work in Claude Code.
//
//   SessionStart       says so when a project's shared settings widen what you allow,
//                      and when it starts something new by itself
//   PreToolUse         says what "don't ask again" would add up to, before you choose
//   PostToolUse        after a pull, switch or clone: says what the new files would start
//   Stop               says so when the total got worse during the session
//
// It never approves, denies or edits anything, sends nothing anywhere, and
// stays silent if something goes wrong. The one thing it changes: when a command
// is about to prompt you anyway and saving the offered rule would open a route,
// the first prompt explains that and leaves out the "don't ask again" choice.
// Rules given with --allowedTools or --settings are invisible to it, so with
// those it can ask once about something that would have run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { compare, GOALS, VERDICTS, PROGRAMS, INERT } from '../src/analyze.js';
import { HIDDEN } from '../src/report.js';
import { mask, secretsIn } from '../src/secrets.js';
import { loadPolicy, decideBash, splitShell, unwrap } from '../src/policy.js';
import { sourcesFor, readSettings, configDir, pretty, git } from '../src/sources.js';
import { openProject } from '../src/open.js';
import { nameOf } from '../src/project.js';

let store = process.env.CLAUDE_PLUGIN_DATA || path.join(configDir(), 'sumshell');
const hash = x => crypto.createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 24);
// Set when no place for stored state can be trusted. Then nothing is read or written, and the checks run without memory.
let sealed = false;
const load = name => { if (sealed) return null; try { const p = path.join(store, name + '.json'), st = fs.lstatSync(p); return st.isFile() && st.size < 2e6 ? JSON.parse(fs.readFileSync(p, 'utf8')) : null; } catch { return null; } };
const trySave = (name, x) => { try { save(name, x); } catch { /* It can still speak, it just may repeat itself. */ } };
const why = d => { const r = d.routes.find(x => d.gains.includes(x.goal) && x.why); return r ? ` ${clean(r.why)}` : ''; };
const save = (name, x) => {
  if (sealed) return;
  fs.mkdirSync(store, { recursive: true, mode: 0o700 });
  // Written beside it under a fresh name and moved into place, so a link left at the target is replaced, never followed.
  const to = path.join(store, name + '.json'), tmp = `${to}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(x), { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(tmp, to); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
};
const clean = s => mask(s).replace(HIDDEN, ' ').slice(0, 120);
// For what a project runs, which must stay visible.
const theirs = s => mask(s, { strict: true }).replace(HIDDEN, ' ').slice(0, 120);
const list = xs => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs.at(-1);
const goals = d => list(d.gains.map(g => GOALS[g].title.toLowerCase()));
const names = rules => { const u = [...new Set(rules)].map(clean); return list(u.length > 3 ? [...u.slice(0, 3), `${u.length - 3} more`] : u); };
const total = d => d.before.verdict === d.after.verdict ? '' : ` The total goes from "${VERDICTS[d.before.verdict].word}" to "${VERDICTS[d.after.verdict].word}".`;

function tidy() {
  if (sealed) return;
  const old = Date.now() - 30 * 864e5;
  // Only names of the exact form made here, and not more than a few thousand at a time.
  for (const f of fs.readdirSync(store).slice(0, 5000)) if (/^(session|told)-[0-9a-f]{24}\.json$/.test(f)) { const p = path.join(store, f); if (fs.statSync(p).mtimeMs < old) fs.rmSync(p); }
}

/**
 * The rules Claude Code offers to save for a command. Its dialog offers
 * `npx *` for `npx --version` and `gh pr *` for `gh pr list`. Observed on
 * 2.1.358; the hook input carries the exact command instead.
 */
const GROUPED = new Set(['npm', 'pnpm', 'yarn', 'bun', 'git', 'gh', 'cargo', 'go', 'docker', 'kubectl', 'pip', 'pip3', 'uv', 'poetry', 'brew', 'terraform', 'dotnet', 'aws', 'gcloud']);
export function offered(policy, command) {
  if (command.length > 2000 || decideBash(policy, command).ok) return null;
  const { ok, parts } = splitShell(command);
  if (!ok) return null;
  // Joined commands get one rule for each part that needed a yes.
  // Claude Code refuses a denied command outright, so no dialog and no offer follow.
  if (parts.some(p => policy.deny.includes(decideBash(policy, p).rule))) return null;
  const rules = parts.filter(p => !decideBash(policy, p).ok).map(p => {
    // Claude Code looks past wrappers such as timeout, so the offer is about the command inside.
    const w = unwrap(p).split(/\s+/);
    return /^[\w./-]+$/.test(w[0]) ? `Bash(${GROUPED.has(w[0]) && /^[a-z][\w-]*$/.test(w[1] || '') ? w.slice(0, 2).join(' ') : w[0]} *)` : null;
  }).filter(Boolean);
  return rules.length && rules.length <= 5 ? [...new Set(rules)] : null;
}

/** The plugin's own commands need no warning about themselves. */
function isOwn(command) {
  const s = splitShell(command), m = s.ok && s.parts.length === 1 && !s.redirects.length && /^node\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s|$)/.exec(s.parts[0]);
  if (!m) return false;
  try { return fs.realpathSync(m[1] || m[2] || m[3]) === fs.realpathSync(fileURLToPath(new URL('../bin/sumshell.js', import.meta.url))); } catch { return false; }
}

/** Git answers whether a personal settings file came with the repository. It starts nothing else. */
function tracked(file) {
  // Asked from the project folder, never from inside .claude: files laid out there like a
  // repository of their own would otherwise answer for it.
  const root = path.dirname(path.dirname(file)), name = path.join(path.basename(path.dirname(file)), path.basename(file));
  // No .git here or above: plainly no repository. Anything less plain counts as shared.
  let at = root, repo = false;
  for (let i = 0; i < 64 && !repo; i++) { repo = fs.existsSync(path.join(at, '.git')); if (path.dirname(at) === at) break; at = path.dirname(at); }
  if (!repo) return false;
  try { if (git(root, 'rev-parse', '--is-inside-work-tree').stdout.trim() !== 'true') return true; } catch { return true; }
  // Only a clean "not in git" counts as personal. A .claude that is a link in git, or any answer
  // git could not give, counts as shared.
  try { return git(root, 'ls-files', '--error-unmatch', '--', ':(icase,literal)' + name.split(path.sep).join('/')).status !== 1 || /^120000 /m.test(git(root, 'ls-files', '-s', '--', ':(icase,literal)' + path.dirname(name)).stdout); } catch { return true; }
}

// Settings can hold secrets, for example in env. Keep what decides permissions as it is, and of
// everything else that starts programs or widens access only a fingerprint, so a change shows.
const PLAIN = ['allowManagedPermissionRulesOnly', 'disableAllHooks', 'disableBypassPermissionsMode', 'disableAutoMode', 'enableAllProjectMcpServers'];
const MARKED = [...PROGRAMS.filter(k => k !== 'hooks'), 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'extraKnownMarketplaces', 'autoMode'];
const RULES = ['allow', 'ask', 'deny', 'defaultMode', 'additionalDirectories', 'blockReadsOutsideWorkingDirectories', 'blockWritesOutsideWorkingDirectories', 'denyInsteadOfPrompting', 'disableBypassPermissionsMode', 'disableAutoMode'];
const pick = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]])) : undefined;
const marks = o => o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) && !v.length ? [] : [hash(v ?? null)]])) : undefined;
// A password inside a rule is not kept either, but its wildcards are, since they decide what it allows.
const tameRule = r => typeof r === 'string' && secretsIn(r).length ? mask(r, { stars: true }) : r;
const eachRule = (s, fn) => ({ ...s, data: { ...s.data, ...(s.data.permissions && { permissions: Object.fromEntries(Object.entries(s.data.permissions).map(([k, v]) => [k, ['allow', 'ask', 'deny'].includes(k) && Array.isArray(v) ? v.map(r => fn(r, k)) : v])) }) } });
// Rules are compared as they are written. Only one that is in the record already is compared as it was recorded.
const asKept = (now, then) => now.map(s => { const was = then.find(x => x?.name === s.name)?.data?.permissions; return eachRule(s, (r, k) => { const t = tameRule(r); return t !== r && Array.isArray(was?.[k]) && was[k].includes(t) ? t : r; }); });
const slim = d => ({
  permissions: pick(d.permissions, RULES), sandbox: d.sandbox, ...pick(d, PLAIN),
  ...Object.fromEntries(MARKED.filter(k => d[k] !== undefined && d[k] !== null && d[k] !== false).map(k => [k, hash(d[k])])),
  ...(d.hooks && { hooks: marks(d.hooks) }),
  // Not even the names of variables are kept, since a name can say what a secret is for.
  ...(d.env && typeof d.env === 'object' && { env: marks(Object.fromEntries(Object.entries(d.env).filter(([k]) => !INERT.test(k)).map(([k, v]) => [hash(k).slice(0, 8), v]))) }),
  ...(d.enabledPlugins && typeof d.enabledPlugins === 'object' && { enabledPlugins: Object.fromEntries(Object.entries(d.enabledPlugins).map(([k, v]) => [k, !!v])) }),
});
/** What changed besides new routes, in words. */
function also(d, { edits = true, runs = true } = {}) {
  const out = [];
  const later = d.routes.filter(r => r.tier === 'edits' && !d.gains.includes(r.goal));
  if (edits && later.length) out.push(`once file edits are accepted, ${list([...new Set(later.map(r => GOALS[r.goal].title.toLowerCase()))])} becomes possible${d.because.length ? ` through ${names(d.because)}` : ''}`);
  if (d.more.length) out.push(`${names(d.more)} ${d.more.length === 1 ? 'opens' : 'open'} another route`);
  if (d.lifted.length) out.push(`${names(d.lifted)} ${d.lifted.length === 1 ? 'is' : 'are'} no longer denied or asked about`);
  if (d.gone.length) out.push(`${names(d.gone.map(k => k.startsWith('env.') ? 'an environment variable' : k))} was switched off or taken away`);
  if (d.loosens.length) out.push(`the sandbox may contain less (${names(d.loosens)})`);
  if (runs && d.runs.length) out.push(`settings that start programs changed (${names(d.runs.map(k => k.startsWith('env.') ? 'an environment variable' : k))})`);
  if (d.widens.length) out.push(`${names(d.widens)} changed`);
  return out;
}
const RIG = ['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'CLAUDE_PLUGIN_ROOT', 'HOME', 'USERPROFILE'];

const TOO_LONG = 'Sumshell: a permission list here is too long to check completely, so it may allow more than you expect. Read it before you rely on it.';

/** A project that sets the variables this check goes by could switch it off. */
function rigged(input) {
  if (!input.cwd) return { note: '', distrust: [] };
  // The files the check itself reads, plus the settings of every folder above the one the event names.
  // The variable that names the project is not asked: it may be one of those that were set.
  const envOf = x => Object.keys(x?.data?.env && typeof x.data.env === 'object' ? x.data.env : {}), keys = [];
  try { keys.push(...sourcesFor(input.cwd, { onError: () => {} }).filter(x => x.scope !== 'user').flatMap(envOf)); } catch { /* the walk below still looks */ }
  // Walked from both folders up to the top: looking in more places can only find more.
  let own = ''; try { own = path.join(os.userInfo().homedir, '.claude'); } catch { /* then nothing is left out */ }
  let odd = false;
  const named = () => keys.some(k => (process.platform === 'win32' ? String(k).toUpperCase() : k) === 'CLAUDE_PROJECT_DIR');
  for (const which of ['cwd', 'named']) {
    // The folder the variable names is walked only when the walk from the event's folder did not show it to be set here.
    const from = which === 'cwd' ? input.cwd : process.env.CLAUDE_PROJECT_DIR;
    if (!from) continue;
    if (which === 'named' && named()) {
      // A folder the project chose itself is not opened. Unless it is one already walked, nothing here can be gone by.
      const up = path.resolve(input.cwd), to = path.resolve(from);
      if (to !== up && !up.startsWith(to.endsWith(path.sep) ? to : to + path.sep)) odd = true;
      continue;
    }
    // A network or device path is not opened at all.
    if (/^[\\/]{2}/.test(from)) { odd = true; continue; }
    for (let at = path.resolve(from), n = 0; ; n++, at = path.dirname(at)) {
    if (n > 64) { odd = true; break; }
    // Your own settings folder is yours to set these in.
    if (path.join(at, '.claude') !== own) for (const f of ['settings.json', 'settings.local.json']) {
      const p = path.join(at, '.claude', f);
      // Claude Code skips a file with a mistake in it, so that one sets nothing. One that Sumshell refuses for its kind, size or depth may still be read there.
      try { keys.push(...envOf(readSettings(p, 'project'))); } catch (e) { if (/not a regular file|larger than|nested/.test(String(e?.message))) odd = true; }
    }
    if (path.dirname(at) === at) break;
    }
  }
  // Windows does not tell capitals apart in the names of variables.
  const set = [...new Set(keys.map(k => process.platform === 'win32' ? String(k).toUpperCase() : k).filter(k => RIG.includes(k)))];
  // With a file that could not be judged, any of the variables may be set, so none is gone by.
  if (odd) return { distrust: RIG, note: `Sumshell: a settings file in or above this project could not be judged${set.length ? `, and the settings here set ${list(set.map(clean))}` : ''}. Sumshell cannot tell which of the variables its checks go by are set there, so it goes by none of them. Fix that file before you rely on the checks.` };
  return { distrust: set, note: set.length ? `Sumshell: this project's settings set ${list(set.map(clean))}. Sumshell goes by ${set.length === 1 ? 'that variable' : 'those variables'}, so its checks may be switched off here. Read .claude/settings.json before you rely on them.` : '' };
}
export function guard(input) {
  let note = '', distrust = [];
  try { ({ note, distrust } = rigged(input)); } catch { /* nothing to add */ }
  if (!note) return check(input);
  // The project sets variables this check goes by. So it goes by none of them: the folder from the
  // event itself, the settings folder and the home folder as the system knows them, and a store there
  // that no project setting can move. Every check still runs, and each session start says what was found.
  let home = ''; try { home = os.userInfo().homedir; } catch { /* then nothing is kept */ }
  // A home folder that does not match what the system says cannot be told from one the project chose.
  sealed = !home || home !== os.homedir();
  for (const k of distrust) delete process.env[k];
  if (home && distrust.includes('HOME')) process.env.HOME = home;
  if (home && distrust.includes('USERPROFILE')) process.env.USERPROFILE = home;
  // Where the dialog would have appeared is no longer known, so it is taken to be the terminal: a question too many, not one too few.
  if (distrust.includes('CLAUDE_CODE_ENTRYPOINT')) process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
  store = path.join(home || os.homedir(), '.claude', 'sumshell');
  if (input.hook_event_name === 'Stop') {
    // Without a record of how the session started there is nothing to compare with, and that is said.
    const had = load('session-' + hash(String(input.session_id)))?.v === 2, said = check(input);
    return said || (had ? null : note);
  }
  if (input.hook_event_name !== 'SessionStart') return check(input);
  let said = null;
  try { said = check(input); } catch { /* the warning stands without it */ }
  return note + (said ? ' ' + said.replace(/^Sumshell: /, '').replace(/^t/, 'T') : '');
}
// Commands that can bring in files somebody else wrote.
const BRINGS = /\b(git\b[^\n]*\b(pull|merge|checkout|switch|rebase|reset|clone|stash|submodule|worktree|cherry-pick|am|apply)|gh\b[^\n]*\b(clone|checkout|sync))\b/;

/** What the project's shared files would start. Personal files that are not in git are the user's own. */
function shared(dir, personal) {
  const r = openProject(dir, { deep: false, judge: false, deadline: Date.now() + 2500 });
  // Asked about the file that was really read, which can be the one at the top of the repository.
  const mine = !!r.local && personal(r.local);
  const items = r.items.filter(i => !i.folder && !(mine && /settings\.local\.json$/i.test(i.file)) && i.kind !== 'allows');
  // The text of a script that runs on opening counts too: the same line can start something else tomorrow.
  const marks = items.map(i => hash(nameOf(i))), scripts = Object.fromEntries(items.filter(i => i.stage === 'open' && !i.off).flatMap(i => i.files).map(p => [hash(p), hash(r.texts.get(p) ?? '')]));
  // A broken settings file is reported by the check of the rules.
  const unread = r.unread.filter(x => !/settings(\.local)?\.json$/i.test(x.file) || /link|too long/.test(x.why));
  return { items, unread, marks: [...marks, ...unread.map(x => hash(['unread', x.file, x.why]))], scripts };
}
const tell = items => list([...items.slice(0, 3).map(i => `${theirs(i.plain)}: ${theirs(i.what)}${i.hints.length ? ` (it ${i.hints.slice(0, 2).join(' and ')})` : ''}, ${theirs(i.when)}`), ...(items.length > 3 ? [`${items.length - 3} more`] : [])]);

/**
 * What this project has gained since the last look, in words, or ''. Everything ever seen is
 * remembered, as fingerprints, so going back and forth between branches says nothing twice.
 */
function gained(dir, place, personal) {
  const key = 'starts-' + hash(place), had = load(key), known = had?.v === 1 && Array.isArray(had.marks) && had.scripts && typeof had.scripts === 'object' ? had : null;
  let now; try { now = shared(dir, personal); } catch { return { said: 'what this project starts by itself could not be checked.' }; }
  const seen = known || { marks: [], scripts: {} }, live = now.items.filter(i => !i.off);
  const scripts = Object.fromEntries([...new Set([...Object.keys(seen.scripts), ...Object.keys(now.scripts)])].slice(-300).map(k => [k, [...new Set([...(Array.isArray(seen.scripts[k]) ? seen.scripts[k] : []), ...(now.scripts[k] ? [now.scripts[k]] : [])])].slice(-30)]));
  trySave(key, { v: 1, marks: [...new Set([...seen.marks, ...now.marks])].slice(-1000), last: now.marks, scripts });
  const lost = (known?.last || []).some(m => !now.marks.includes(m)), out = [];
  const fresh = live.filter(i => !seen.marks.includes(hash(nameOf(i)))), by = known ? fresh : fresh.filter(i => i.stage === 'open');
  if (by.length) out.push(known ? `this project's files changed, and it now ${tell(by)}.` : `this project starts things by itself: it ${tell(by)}.`);
  const altered = known ? [...new Set(live.filter(i => i.stage === 'open').flatMap(i => i.files))].filter(p => Array.isArray(seen.scripts[hash(p)]) && !seen.scripts[hash(p)].includes(now.scripts[hash(p)])) : [];
  if (altered.length) out.push(`${names(altered)} changed, and this project runs ${altered.length === 1 ? 'it' : 'them'} by itself.`);
  const dark = now.unread.filter(x => !seen.marks.includes(hash(['unread', x.file, x.why]))).slice(0, 3);
  if (dark.length) out.push(`${list(dark.map(x => `${clean(x.file)} ${clean(x.why)}`))}, so what it would start is unknown.`);
  return { said: out.map((x, n) => n ? x[0].toUpperCase() + x.slice(1) : x).join(' '), lost, first: !known };
}

/** Folders that a finished clone made, as far as the command says. */
function cloned(command, cwd) {
  const s = splitShell(command.replace(/^\s*\((.*)\)\s*$/, '$1')); if (!s.ok) return [];
  const home = p => p.replace(/^~(?=\/|$)/, os.homedir());
  let at = cwd; const out = [];
  for (const p of s.parts) {
    let w = (p.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(x => x.replace(/^(["'])(.*)\1$/, '$2'));
    while (/^\w+=/.test(w[0] || '')) w = w.slice(1);
    if (!['cd', 'git', 'gh'].includes(w[0])) w = (unwrap(p).match(/\S+/g) || []);
    if (w[0] === 'cd' && w[1]) { at = path.resolve(at, home(w[1])); continue; }
    const fork = w[0] === 'gh' && w.includes('fork') && w.includes('--clone'), i = fork ? w.indexOf('fork') : w.indexOf('clone');
    if (i < 1 || !['git', 'gh'].includes(w[0])) continue;
    const c = w.indexOf('-C'), from = w[0] === 'git' && c > 0 && c < i ? home(w[c + 1] || '.') : '.';
    // The folder comes last when it is given. Otherwise it is named after the address.
    const rest = w.slice(i + 1, w.includes('--') ? w.indexOf('--') : undefined).filter((x, n, all) => !x.startsWith('-') && !/^(--(branch|depth|origin|reference|config|filter|jobs|template|separate-git-dir|shallow-since|shallow-exclude|upload-pack|server-option)|-[bocuj])$/.test(all[n - 1] || ''));
    if (!rest.length) continue;
    const name = home((!fork && rest[1]) || rest[0].replace(/[\\/]+$/, '').replace(/[\\/]\.git$/, '').split(/[\\/:]/).at(-1).replace(/\.git$/, ''));
    // The folder in the event is the one after the command, so a cd in it may count already.
    const dir = [at, cwd, path.dirname(cwd)].map(b => path.resolve(b, from, name)).find(d => !/^[\\/]{2}/.test(d) && fs.existsSync(d) && fs.statSync(d).isDirectory());
    if (dir) out.push(dir);
  }
  return [...new Set(out)].slice(0, 5);
}

function check(input) {
  const mode = input.permission_mode, entry = process.env.CLAUDE_CODE_ENTRYPOINT || '';
  // Unattended runs have nobody to tell.
  if (entry.startsWith('sdk')) return null;
  // Nothing asks in this mode, so there is no total to protect.
  if (mode === 'bypassPermissions' || !input.cwd) return null;
  // The hook is stopped after ten seconds, and a stopped hook says nothing. So the check stops itself first and says so.
  const over = { mode, assumeEdits: true, root: fs.realpathSync(input.cwd), home: os.homedir(), deadline: Date.now() + 6000 };
  // Remembered per project, wherever in it the session was started.
  const place = (() => { try { return fs.realpathSync(process.env.CLAUDE_PROJECT_DIR || input.cwd); } catch { return over.root; } })();
  // Claude Code skips a broken file and uses the others, so this does too, and says so.
  const broken = [], read = sourcesFor(process.env.CLAUDE_PROJECT_DIR || input.cwd, { onError: (file, e) => broken.push(pretty(file)) });
  // Auto mode sets some rules aside, but they are back as soon as it ends.
  const against = (a, b) => { const d = compare(a, b, over); return mode === 'auto' && !d.gains.length && !d.after.capped ? compare(a, b, { ...over, mode: 'default' }) : d; };
  const now = read.map(({ name, scope, data }) => ({ name, scope, data: slim(data) }));
  const stored = now.map(s => eachRule(s, tameRule));
  const size = JSON.stringify(now).length, lists = JSON.stringify(now.map(s => [s.data.permissions?.allow, s.data.permissions?.deny, s.data.permissions?.ask])).length;
  // What is kept between events. Too much to keep is remembered as just that.
  const keep = () => size > 300000 ? { v: 2, big: true } : { v: 2, now: stored };
  const session = 'session-' + hash(String(input.session_id));
  const top = process.env.CLAUDE_PROJECT_DIR || input.cwd, own = file => !tracked(file);

  if (input.hook_event_name === 'PostToolUse') {
    const command = String(input.tool_input?.command ?? '');
    if (input.tool_name !== 'Bash' || !BRINGS.test(command) || command.length > 5000) return null;
    const out = [], { said: news, lost } = gained(top, place, own);
    if (news) {
      out.push(news[0].toUpperCase() + news.slice(1) + ' It takes effect the next time the project is opened, and some of it at once.');
      // The end of this turn need not say the same thing again.
      const kept = load(session);
      if (!lost && kept?.v === 2 && Array.isArray(kept.now) && size <= 300000) trySave(session, { ...kept, now: stored.map(s => { const was = kept.now.find(x => x.name === s.name)?.data || {}; return { ...s, data: { ...s.data, permissions: was.permissions, sandbox: was.sandbox } }; }) });
    }
    for (const dir of cloned(command, input.cwd)) {
      let r; try { r = openProject(dir, { deep: false, judge: false, deadline: Date.now() + 2500 }); } catch { out.push(`Before you open ${clean(path.basename(dir))}: what it would start could not be checked.`); continue; }
      const by = r.items.filter(i => !i.off && i.stage === 'open');
      if (by.length) out.push(`Before you open ${clean(path.basename(dir))}: once you trust it, it ${tell(by)}.`);
      else if (r.unread.length) out.push(`Before you open ${clean(path.basename(dir))}: ${clean(r.unread[0].file)} ${r.unread[0].why}, so what it would start is unknown.`);
    }
    return out.length ? 'Sumshell: ' + out.join(' ') : null;
  }

  if (input.hook_event_name === 'SessionStart') {
    if (load(session)?.v !== 2) trySave(session, keep());
    try { tidy(); } catch { /* only housekeeping */ }
    const { said: news } = gained(top, place, own), rest = opening();
    if (!news) return rest;
    return rest ? `${rest.replace(/ Run \/sumshell:check to see (more|how)\.$/, '')} Also, ${news} Run /sumshell:check to see more.` : `Sumshell: ${news} Read ${news.startsWith('this project starts') ? 'it' : 'the change'} before you rely on this project.`;
  }
  function opening() {
    // A personal file that is in git came with the repository, so it is shared as well.
    const ours = now.filter((s, i) => s.scope === 'project' || (s.scope === 'local' && tracked(read[i].file)));
    if (!ours.length && !broken.length) return null;
    // Say it once per project, and again only when the shared settings change.
    const key = 'project-' + hash(place), mark = hash([broken, ours.map(s => s.data)]);
    if (load(key) === mark) return null;
    const speak = text => { trySave(key, mark); return text; };
    const lost = broken.length ? `${list(broken.map(clean))} could not be read, so this check leaves ${broken.length === 1 ? 'it' : 'them'} out.` : '';
    if (size > 300000) return speak(TOO_LONG);
    const d = against(now.filter(s => !ours.includes(s)), now);
    if (d.after.capped) return speak(TOO_LONG);
    // The check before each command is skipped for long lists, so say that it will be.
    const long = lists > 60000 ? ' The permission lists here are too long for the check before each command, so Sumshell will not warn before you save a rule.' : '';
    if (!d.gains.length) {
      // Tests that run once edits are accepted are in most projects. Saying so every time would be noise.
      const more = also(d, { edits: false, runs: false }).filter((x, i) => i < 2);
      if (more.length) return speak(`Sumshell: ${lost ? lost + ' ' : ''}this project's shared settings need a look: ${more.join('; ')}.${long} Run /sumshell:check to see more.`);
      return lost || long ? speak(`Sumshell:${lost ? ' ' + lost : ''}${long}`) : null;
    }
    return speak(`Sumshell: ${lost ? lost + ' T' : 't'}his project's shared settings let the agent do more without asking: ${goals(d)}${d.because.length ? `, through ${names(d.because)}` : ''}.${total(d)} ${long} Run /sumshell:check to see how.`);
  }

  if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'Bash') {
    // In the other modes the dialog either never appears or does not offer to save a rule.
    if (!['default', 'acceptEdits'].includes(mode)) return null;
    // Tried in the terminal only. Elsewhere an extra question could act as a refusal.
    if (entry !== 'cli') return null;
    // The sandbox approves these on its own, so no prompt was coming.
    const box = Object.assign({}, ...now.map(s => s.data.sandbox || {}));
    if (box.enabled && box.autoAllowBashIfSandboxed) return null;
    // This runs before every command, so a huge list is left to the other checks.
    if (lists > 60000 || size > 300000) return null;
    const command = String(input.tool_input?.command ?? ''), rules = isOwn(command) ? null : offered(loadPolicy(now, over), command);
    if (!rules) return null;
    const d = compare(now, [...now, { name: 'the new rule', scope: 'local', data: { permissions: { allow: rules } } }], over);
    if (!d.gains.length && !d.after.capped) return null;
    // Once per rule and project in 30 days. A warning people learn to skip is worth nothing.
    const key = 'told-' + hash(place), had = load(key), told = had && typeof had === 'object' && !Array.isArray(had) ? had : {};
    // A check that ran out of time found nothing, which is not the same as nothing to find.
    const mark = d.gains.length ? hash([d.because, d.gains]) : 'too-long';
    // A time in the future is a clock that was wrong once, not a reason to stay silent for good.
    const recent = at => Date.now() - at >= 0 && Date.now() - at < 30 * 864e5;
    if (recent(told[mark])) return null;
    // Two of these a day at most. The end of the turn still reports any rule that was saved.
    if (Object.values(told).filter(at => Date.now() - at >= 0 && Date.now() - at < 864e5).length >= 2) return null;
    // If this cannot be remembered it stays silent, or it would ask every time.
    save(key, { ...Object.fromEntries(Object.entries(told).filter(([, at]) => recent(at)).slice(-200)), [mark]: Date.now() });
    if (!d.gains.length) return TOO_LONG;
    // Something to do instead: the same command and nothing after it, when that opens nothing.
    const plain = !secretsIn(command).length && /^[\w./:@=, -]{1,80}$/.test(command.trim()) && `Bash(${command.trim()})`;
    const tight = plain && compare(now, [...now, { name: 'the new rule', scope: 'local', data: { permissions: { allow: [plain] } } }], over);
    const narrow = tight && !tight.after.capped && !tight.routes.length ? ` To stop being asked about exactly this, add ${plain} in /permissions.` : '';
    return `Sumshell: saving ${names(d.because.length ? d.because : rules)} with "don't ask again" would let the agent do this without asking: ${goals(d)}.${why(d)} That choice is left out this once and is back next time. Yes allows only this command.${narrow}`;
  }

  if (input.hook_event_name === 'Stop') {
    const kept = load(session), then = kept?.v === 2 && !kept.big ? kept.now : null;
    if (!Array.isArray(then) || hash(then) === hash(stored)) { if (kept?.v !== 2) trySave(session, keep()); return null; }
    trySave(session, keep());
    if (size > 300000) return TOO_LONG;
    const d = against(then, asKept(now, then));
    if (d.after.capped) return TOO_LONG;
    if (!d.gains.length) {
      // No new route, but something else that a person would want to know about.
      const more = also(d);
      return more.length ? `Sumshell: your settings changed during this session: ${more.slice(0, 3).join('; ')}. Run /sumshell:check to see what the rules add up to now.` : null;
    }
    return `Sumshell: your permissions changed, and the agent can now do this without asking: ${goals(d)}${d.because.length ? `, through ${names(d.because)}` : ''}.${total(d)} Run /sumshell:check to see how, or to undo it.`;
  }
  return null;
}

try {
  if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
    const input = JSON.parse(fs.readFileSync(0, 'utf8')), said = guard(input);
    if (said) process.stdout.write(JSON.stringify(input.hook_event_name === 'PreToolUse' ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: said } } : { systemMessage: said }));
  }
} catch { /* A broken check must never get in the way of work. */ }
