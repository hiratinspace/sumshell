// Finds and reads Claude Code settings files. Node only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { loadPolicy, decideBash } from './policy.js';
import { editList, whereBroken } from './edit.js';
import { PROGRAMS } from './analyze.js';

const MANAGED = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
  : process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json' : '/etc/claude-code/managed-settings.json';
export const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
export const pretty = p => { const h = os.homedir(); return p === h || p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p; };

const MAX_BYTES = 5e6, MAX_DEPTH = 64;
/** Settings nested this deeply are not settings, and walking them would overflow the stack. */
export function tooDeep(data, limit = MAX_DEPTH) {
  let level = [data];
  for (let d = 0; level.length; d++) {
    if (d > limit) return true;
    level = level.flatMap(x => x && typeof x === 'object' ? Object.values(x).filter(v => v && typeof v === 'object') : []);
    if (level.length > 200000) return true;
  }
  return false;
}

export function readSettings(file, scope) {
  let raw;
  try {
    // A link to a device or a pipe would never end, and a settings file is small.
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error('it is not a regular file');
    if (st.size > MAX_BYTES) throw new Error(`it is larger than ${MAX_BYTES / 1e6} MB`);
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new Error(`Could not read ${pretty(file)}: ${e.message}`);
  }
  let data;
  raw = raw.replace(/^\uFEFF/, '');
  try { data = raw.trim() ? JSON.parse(raw) : {}; } catch { const at = whereBroken(raw); throw new Error(`${pretty(file)} is not valid JSON${at && `, see ${at}`}. JSON takes no comments and no comma after the last item.`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${pretty(file)} should contain a JSON object.`);
  if (tooDeep(data)) throw new Error(`${pretty(file)} is nested too deeply to check.`);
  return { name: pretty(file), file, scope, data, raw };
}

/** A git worktree shares the local file of the main checkout. Its .git is a small file that says where that is. */
function mainCheckout(g) {
  try {
    if (!fs.statSync(g).isFile() || fs.statSync(g).size > 4096) return null;
    const to = /^gitdir: (.+)/.exec(fs.readFileSync(g, 'utf8'))?.[1].trim();
    if (!to || /^[\\/]{2}/.test(to)) return null; // never reach out to a network share
    const own = path.resolve(path.dirname(g), to), up = fs.readFileSync(path.join(own, 'commondir'), 'utf8').trim();
    if (/^[\\/]{2}/.test(up)) return null;
    const common = path.resolve(own, up); return path.basename(common) === '.git' ? path.dirname(common) : null;
  } catch { return null; }
}

/** Claude Code keeps the local file at the top of the git repository. */
function gitRoot(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    const g = path.join(d, '.git');
    if (fs.existsSync(g)) return mainCheckout(g) || d;
    if (d === path.dirname(d)) return null;
  }
}

/** Settings that apply in a folder, lowest precedence first. */
export function sourcesFor(dir, { user = true, onError } = {}) {
  const at = path.resolve(dir), found = [];
  if (user) found.push([path.join(configDir(), 'settings.json'), 'user']);
  found.push([path.join(at, '.claude', 'settings.json'), 'project'], [path.join(gitRoot(at) || at, '.claude', 'settings.local.json'), 'local'], [path.join(at, '.claude', 'settings.local.json'), 'local']);
  if (user) found.push([MANAGED, 'managed']);
  const seen = new Set();
  // Two names can lead to one file through a link. It counts once.
  const real = f => { try { return fs.realpathSync(f); } catch { return f; } };
  return found.filter(([f]) => !seen.has(real(f)) && seen.add(real(f))).map(([f, s]) => { try { return readSettings(f, s); } catch (e) { if (!onError) throw e; onError(f, e); return null; } }).filter(Boolean);
}

// No configured helper may start: cat-file and ls-tree only read objects, and
// fsmonitor is switched off for ls-files.
export function git(dir, ...a) {
  // Windows looks for programs in the current folder first, and a repository could bring its own git.exe.
  // A folder laid out like a bare repository (HEAD, config, objects, refs) must not be taken for one,
  // or whoever wrote those files would choose git's settings. And nothing may be fetched.
  const r = spawnSync('git', ['-C', path.resolve(dir), '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', ...a], { cwd: path.dirname(process.execPath), env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.error?.code === 'ENOENT') throw new Error('git is not installed.');
  // Output that was cut off, or a git that was stopped, would otherwise read as a short and clean answer.
  if (r.error || r.status === null) throw new Error(`git ${a[0]} did not finish (${r.error?.code || r.signal || 'stopped'}), so there is no answer. This cannot pass.`);
  return r;
}
// Some file systems ignore case, so .Claude would work there too. Elsewhere it is
// a different folder, and its deny rules must not count. So other spellings are refused.
const COMMITTED = /(^|\/)\.claude\/settings(\.local)?\.json$/i, LINKED = /(^|\/)\.claude(\/settings(\.local)?\.json)?$/i;

const EXACT = /(^|\/)\.claude(\/settings(\.local)?\.json)?$/;
// The name a forgiving file system would see: lookalike letters folded, invisible
// characters gone, no dots, spaces or stream names at the end of a part, and old
// Windows short names (CLAUDE~1, SETTIN~1.JSO) written out.
const seenAs = f => f.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').split('/')
  .map(x => x.replace(/:.*$/, '').replace(/[. ]+$/, '').replace(/^cl\w*~\d+$/i, '.claude').replace(/^se\w*~\d+\.jso$/i, 'settings.json')).join('/').toLowerCase().normalize('NFKC');

const GIVES = ['allowed-tools', 'allowedtools', 'tools', 'hooks', 'permissionmode', 'mcpservers'];
// Without one of these, an agent may use more than before.
const LIMITS = ['tools', 'disallowedtools', 'disallowed-tools', 'hooks', 'permissionmode'];
/**
 * The parts of a skill, command or agent file that hand out or limit access, as
 * text by key. This reads plain `key: value` lines only. YAML has many other ways
 * to write a key, so anything unusual sets `odd`, and a person has to read it.
 */
function powers(text) {
  const strict = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/.exec(text), out = {};
  // Something that only resembles the opening or closing line may still count for another reader.
  const torn = !strict && /^[\s\uFEFF\p{Cc}\p{Cf}]*---/u.test(text), head = strict ? strict[1] ?? '' : torn ? text : '';
  if (torn) return { head, odd: true, has: {} };
  // YAML ends a line at more places than this does.
  let key = null, odd = /---|\r(?!\n)|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\ufeff]/.test(head);
  for (const l of head.split(/\r?\n/)) {
    const m = /^([A-Za-z][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(l);
    if (m) { key = m[1].toLowerCase(); if (key in out) odd = true; out[key] = (m[2] || '').trim(); }
    else if (!l.trim() || /^\s*#/.test(l)) continue;
    else if (key && /^([ \t]|- |-$)/.test(l)) out[key] += '\n' + l.trim();
    else odd = true;
  }
  return { head, odd, has: Object.fromEntries(Object.entries(out).filter(([k]) => GIVES.includes(k) || LIMITS.includes(k))) };
}
// A setting that starts a program names a script, wherever that is kept.
const starter = (f, list) => list.find(([d, json, loose]) => {
  // The text is JSON, so a line break or a quote inside a command is spelled with a backslash. Read it as the command has it.
  const plain = json.replace(/\\(.)/g, (_, c) => 'ntr'.includes(c) ? ' ' : c), text = plain + '\n' + plain.replace(/\\/g, '/');
  const own = d === '.' ? f : f.startsWith(d + '/') ? f.slice(d.length + 1) : null; if (!own) return false;
  // `cd scripts && ./guard.sh` and `node scripts/status` name the file in part. Allow rules are matched by the whole path only.
  const base = own.split('/').pop(), bare = own.replace(/\.[A-Za-z0-9]+$/, '');
  // A command can reach a script by the end of its path, or by its bare name after moving into a folder. Where it moved to is not worked out: any move counts.
  const parts = own.split('/'), tails = parts.slice(1, -1).map((_, n) => parts.slice(n + 1).join('/')), entered = /\b(cd|pushd|chdir)\b|(^|[\s"'])(-C|--prefix|--cwd|--directory)\b/.test(text);
  // A bare name without its ending counts anywhere after a program that runs scripts, within that one command, as in `node --no-warnings status`.
  const ran = !bare.includes('/') && new RegExp(`(^|[^\\w.-])(node|deno|bun|tsx|ts-node|python3?|ruby|perl|php|bash|sh|zsh)\\s[^;&|]*?(^|[^\\w./-])(\\./)?${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w./-])`).test(text);
  const names = loose ? [own] : [own, ...tails, ...tails.map(x => x.replace(/\.[A-Za-z0-9]+$/, '')), ...(bare.includes('/') || ran ? [bare] : []), ...(entered ? [base, base.replace(/\.[A-Za-z0-9]+$/, '')] : [])];
  return names.some(n => n.length > 2 && text.includes(n) && new RegExp(`(^|[^\\w.-])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w.-])`).test(text));
});
/** Files that .gitattributes turns into other text on checkout. What is stored is then not what gets read. */
function rewritten(dir, files, starts, text) {
  const out = new Map(), ours = files.filter(f => /(^|\/)(\.claude\/|\.mcp\.json$)/.test(seenAs(f)) || starter(f, starts));
  for (let i = 0; i < ours.length; i += 100) {
    const r = git(dir, 'check-attr', '-z', 'working-tree-encoding', 'filter', 'ident', 'eol', 'crlf', '--', ...ours.slice(i, i + 100));
    if (r.status !== 0) throw new Error('git could not say how the files under .claude are checked out.');
    const p = r.stdout.split('\0');
    for (let j = 0; j + 2 < p.length; j += 3) {
      const [f, k, v] = p.slice(j, j + 3);
      // Windows line endings stop a shell script, or anything started by its #! line.
      // A guard that cannot start guards nothing.
      const bad = k === 'eol' || k === 'crlf' ? v === 'crlf' && (/(^|\/)([^./]+|[^/]+\.(sh|bash|zsh))$/i.test(f) || text(f).startsWith('#!')) : !/^(unspecified|unset)$/.test(v) && !(k === 'working-tree-encoding' && /^utf-?8$/i.test(v));
      if (bad) out.set(f, k);
    }
  }
  return out;
}
/** Changed files, other than settings, that can hand out access or start programs. */
function grants(then, now, blob, starts, old, encoded, whole, plugins) {
  const out = [];
  const differs = g => { const a = whole.then.get(g), b = whole.now.get(g); return !a || !b || a.id !== b.id || a.mode !== b.mode; };
  /** Did anything change at this path or below it, in either commit? */
  const moved = t => [...whole.now.keys(), ...whole.then.keys()].some(g => (t === '.' || g === t || g.startsWith(t + '/')) && differs(g));
  // Files of a plugin that a setting installs from a folder in this repository.
  // When that folder is the one the settings sit in, the parts of it that a plugin is made of are watched.
  const PARTS = /(^|\/)(\.claude-plugin|hooks|commands|agents|skills|scripts|bin)\/|(^|\/)\.(mcp|lsp)\.json$/;
  for (const [at, dir] of plugins) for (const g of new Set([...whole.now.keys(), ...whole.then.keys()])) {
    const rest = dir === '.' ? g : g === dir ? '' : g.startsWith(dir + '/') ? g.slice(dir.length + 1) : null;
    // Anything there that can be run counts as well: a plugin's own files name scripts wherever they like.
    const runs = /\.(c?js|mjs|ts|py|sh|bash|zsh|rb|pl|php|ps1|cmd|bat|json)$/i.test(rest || '') || !/\.[^./]+$/.test(rest || '') || [whole.now.get(g), whole.then.get(g)].some(x => x?.mode === '100755');
    if (rest !== null && differs(g) && (dir !== at || PARTS.test(rest) || runs)) out.push({ at, file: g, why: 'belongs to a plugin folder that a setting installs, and it changed' });
  }
  /** Where a path leads once every link on the way is followed, and whether a link on the way changed. */
  const lead = t => {
    let turned = false;
    for (let hop = 0; hop < 12; hop++) {
      t = t.replace(/\/+$/, '') || '.';
      if (t.startsWith('..') || t.startsWith('/')) return { out: true };
      const parts = t.split('/'), i = parts.findIndex((_, n) => /^1[26]0/.test(whole.now.get(parts.slice(0, n + 1).join('/'))?.mode || ''));
      if (i < 0) return { t, turned };
      const p = parts.slice(0, i + 1).join('/'), x = whole.now.get(p);
      turned ||= differs(p);
      // What a submodule holds is fixed by the commit it names.
      if (x.mode === '160000') return { t: p, turned };
      const to = blob(x).trim();
      if (to.startsWith('/')) return { out: true };
      t = path.posix.normalize(path.posix.join(path.posix.dirname(p), to, ...parts.slice(i + 1)));
    }
    return { lost: true };
  };
  for (const f of then.keys()) if (!now.has(f)) {
    // A guard that is gone lets everything through.
    const from = starter(f, [...starts, ...old]), m = /^(.*?\/)?\.claude\/hooks\//.exec(seenAs(f));
    if (from || m) out.push({ at: from ? from[0] : f.split('/').slice(0, (m[1] || '').split('/').length - 1).join('/') || '.', file: f, why: 'was a hook script or was started by a setting, and it is gone' });
  }
  for (const [f, x] of now) {
    if (encoded.has(f)) { out.push({ at: f.split('/').slice(0, Math.max(0, seenAs(f).split('/').lastIndexOf('.claude') < 0 ? f.split('/').length - 1 : seenAs(f).split('/').lastIndexOf('.claude'))).join('/') || '.', file: f, why: `is rewritten when git checks it out (${encoded.get(f)} in .gitattributes), so the text Claude Code reads was not checked` }); continue; }
    const was = then.get(f), same = was && was.id === x.id && was.mode === x.mode;
    const seen = seenAs(f), parts = f.split('/'), at = n => parts.slice(0, n).join('/') || '.';
    const m = /^(.*?\/)?\.claude\/(skills|commands|agents|hooks)(\/|$)/.exec(seen), add = (n, why) => out.push({ at: at(n), file: f, why });
    if (same) {
      // A link that did not change can still point at something that did.
      const mcp = /(^|\/)\.mcp\.json$/.test(seen), from = !m && !mcp && starter(f, starts);
      if (x.mode === '120000' && (m || mcp || from)) {
        const to = blob(x).trim(), t = path.posix.normalize(path.posix.join(path.posix.dirname(f), to)), n = m ? (m[1] || '').split('/').length - 1 : parts.length - 1;
        const end = to.startsWith('/') ? { out: true } : lead(t);
        const why = end.out ? 'is a link to a place outside this folder, so what it holds was not checked' : end.lost ? 'is a link through too many other links, so what it holds was not checked' : end.turned || moved(end.t) ? `is a link to ${end.t}, and that changed` : '';
        if (why) out.push({ at: from ? from[0] : at(n), file: f, why });
      }
      continue;
    }
    if (m) {
      const n = (m[1] || '').split('/').length - 1;
      if (/^1[26]0/.test(x.mode)) { add(n, 'is a link or a submodule, so what it holds was not checked'); continue; }
      if (m[2] === 'hooks') { add(n, 'is a hook script, and it changed'); continue; }
      if (/\.md$/.test(seen)) {
        const a = powers(blob(was)), b = powers(blob(x));
        const more = GIVES.filter(k => b.has[k] !== undefined && a.has[k] !== b.has[k]), less = LIMITS.filter(k => a.has[k] !== undefined && a.has[k] !== b.has[k] && !more.includes(k));
        if ((a.odd || b.odd) && a.head !== b.head) { add(n, 'has settings at the top in a form Sumshell does not read'); continue; }
        if (more.length || less.length) { add(n, [more.length && `sets ${more.join(', ')}`, less.length && `drops or changes ${less.join(', ')}`].filter(Boolean).join(' and ')); continue; }
        // With tools handed out at the top, the text below decides what they are used for. So does a line that runs a command by itself.
        // A line with !`...` runs a command by itself, under whatever tools the top hands out.
        // So does a block that opens with three backticks and an exclamation mark.
        const own = t => { t = t.replace(/\r\n?/g, '\n'); return [...(t.match(/!`[^`\n]*`/g) || []), ...(t.match(/^[ \t]*(`{3,}|~{3,})[ \t]*!.*\n[\s\S]*?(?:^[ \t]*\1|(?![\s\S]))/gm) || [])].join('\n'); };
        if (own(blob(x)) && own(blob(x)) !== own(blob(was))) { add(n, 'runs a command by itself (a line with !`...` or a block that opens with ```!), and that command is new or changed'); continue; }
      } else if (m[2] === 'skills' && parts.length - n > 3) { add(n, 'is a file that a skill can run or read, and it changed'); continue; }
    } else if (/(^|\/)\.mcp\.json$/.test(seen)) {
      const servers = t => { try { return JSON.parse(t.replace(/^\uFEFF/, '') || '{}').mcpServers ?? {}; } catch { return null; } }, a = servers(blob(was)) ?? {}, b = servers(blob(x));
      const more = b && Object.keys(b).filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
      if (!more || more.length) add(parts.length - 1, more ? `adds or changes a tool server: ${more.slice(0, 5).join(', ')}` : 'could not be read');
      continue;
    }
    const from = starter(f, starts);
    if (from) out.push({ at: from[0], file: f, why: 'is started by a setting, and it changed' });
  }
  return out;
}

/**
 * Committed settings in a folder, as they are now and as they were at a commit.
 * Returns one entry per project folder. With `deep`, looks in subfolders too.
 */
export function committed(ref, dir, { deep = false } = {}) {
  if (!/^[\w][\w./@{}~^-]*$/.test(ref)) throw new Error(`"${ref}" is not a commit, branch or tag name.`);
  if (git(dir, 'rev-parse', '--git-dir').status) throw new Error(`"${dir}" is not in a git repository.`);
  if (git(dir, 'cat-file', '-e', `${ref}^{commit}`).status) throw new Error(`git does not know "${ref}" here. In CI, fetch it first.`);
  const names = (r, strict) => { if (r.status) throw new Error('git could not list the settings files.'); 
    const every = r.stdout.split('\0').filter(Boolean).map(l => ({ mode: l.slice(0, 6), id: /[0-9a-f]{40,64}/.exec(l)[0], f: l.slice(l.indexOf('\t') + 1) }));
    whole[strict ? 'now' : 'then'] = new Map(every.map(x => [x.f, x]));
    const found = every.filter(({ f }) => deep || !f.includes('/') || /^\.claude(\/|$)/.test(seenAs(f)));
    // A link or a submodule can put settings where this comparison does not look.
    const link = strict && found.find(({ mode, f }) => /^1[26]0000$/.test(mode) && LINKED.test(seenAs(f)));
    if (link) throw new Error(`${link.f} is a link or a submodule, so its settings cannot be compared. This cannot pass.`);
    const odd = strict && found.find(({ f }) => LINKED.test(seenAs(f)) && !EXACT.test(f));
    if (odd) throw new Error(`${JSON.stringify(odd.f)} is an unusual spelling of a Claude settings file. Some computers would read it and some would not, so this cannot pass.`);
    const lost = strict && found.find(({ f }) => f.includes('\uFFFD') && LINKED.test(seenAs(f)));
    if (lost) throw new Error(`${JSON.stringify(lost.f)} has a name that is not valid text, so this cannot pass.`);
    all[strict ? 'now' : 'then'] = new Map(found.map(x => [x.f, x]));
    return found.map(x => x.f).filter(f => COMMITTED.test(f));
  }, all = {}, whole = {};
  // Only the real repository counts. A folder that merely looks like one is refused.
  const top = git(dir, 'rev-parse', '--show-toplevel', '--show-prefix'); if (top.status || !top.stdout.trim()) throw new Error(`"${dir}" is not inside a checked out git repository. This cannot pass.`);
  const prefix = top.stdout.split('\n')[1]?.trim() || '';
  const then = names(git(dir, 'ls-tree', '-r', '-z', ref, '.')), now = names(git(dir, 'ls-files', '-s', '-z', '--', '.'), true);
  // A shared file that is not added to git yet still counts when checking by hand.
  if (!now.includes('.claude/settings.json') && fs.existsSync(path.join(dir, '.claude/settings.json'))) now.push('.claude/settings.json');
  const folder = f => path.posix.dirname(path.posix.dirname(f)), scope = f => /\.local\.json$/i.test(f) ? 'local' : 'project';
  const blob = x => { const got = x && !/^160/.test(x.mode) && git(dir, 'cat-file', 'blob', x.id); return got && !got.status ? got.stdout : ''; };
  // The disk first, so that edits not added to git yet count when checking by hand.
  // A tracked file that is missing there, as in a sparse checkout, is read from git.
  const read = f => {
    const s = readSettings(path.join(path.resolve(dir), f), scope(f)); if (s) return { ...s, short: f };
    const x = all.now.get(f); if (!x) return null;
    const raw = blob(x).replace(/^\uFEFF/, ''); let data; try { data = JSON.parse(raw || '{}'); } catch { throw new Error(`${f} is not valid JSON in git${whereBroken(raw) && `, see ${whereBroken(raw)}`}.`); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${f} should contain a JSON object.`);
    return { name: f, file: path.join(path.resolve(dir), f), scope: scope(f), data, raw, short: f };
  };
  const after = new Map(now.map(f => [f, read(f)])), starts = [...after].filter(([, s]) => s).map(([f, s]) => [folder(f), JSON.stringify(PROGRAMS.map(k => s.data[k]))]);
  // A rule that names a script in the repository approves whatever that script becomes.
  for (const [f, s] of after) if (s && Array.isArray(s.data.permissions?.allow)) starts.push([folder(f), JSON.stringify(s.data.permissions.allow.filter(r => typeof r === 'string' && /^(Bash|PowerShell)\(/.test(r)).map(r => r.replace(/^\w+\((\.\/)?/, ' '))), true]);
  const plugins = [...after].filter(([, s]) => s).flatMap(([f, s]) => Object.values(s.data.extraKnownMarketplaces && typeof s.data.extraKnownMarketplaces === 'object' ? s.data.extraKnownMarketplaces : {}).map(m => m?.source?.path ?? (typeof m?.source === 'string' ? m.source : m?.path)).filter(d => typeof d === 'string' && !/^([/~]|[a-z]+:)/i.test(d))
    .map(d => [folder(f), path.posix.normalize(path.posix.join(folder(f), d)).replace(/\/+$/, '') || '.'])).filter(([, d]) => !d.startsWith('..'));
  // Claude Code also reads the local file at the top of the repository in every folder below it.
  const rootName = (prefix ? prefix.split('/').filter(Boolean).map(() => '..').join('/') + '/' : '') + '.claude/settings.local.json';
  const rootThen = (() => { const got = git(dir, 'cat-file', 'blob', `${ref}:.claude/settings.local.json`); if (got.status) return null; try { const data = JSON.parse(got.stdout.replace(/^\uFEFF/, '') || '{}'); return data && typeof data === 'object' && !Array.isArray(data) ? { name: `${rootName} at ${ref}`, scope: 'local', data } : null; } catch { return null; } })();
  const rootNow = (() => {
    const got = git(dir, 'ls-files', '-s', '-z', '--', ':(top).claude/settings.local.json'), l = got.stdout.split('\0')[0]; if (got.status) throw new Error('git could not list the settings files.'); if (!l) return null;
    if (/^1[26]0/.test(l)) throw new Error('.claude/settings.local.json at the top of the repository is a link or a submodule, so its settings cannot be compared. This cannot pass.');
    const s = readSettings(path.join(path.resolve(dir), rootName), 'local'); if (s) return { ...s, short: rootName };
    const raw = git(dir, 'cat-file', 'blob', /[0-9a-f]{40,64}/.exec(l)[0]).stdout.replace(/^\uFEFF/, ''); let data; try { data = JSON.parse(raw || '{}'); } catch { throw new Error(`${rootName} is not valid JSON in git.`); }
    return data && typeof data === 'object' && !Array.isArray(data) ? { name: rootName, file: path.join(path.resolve(dir), rootName), scope: 'local', data, raw, short: rootName } : null;
  })();
  const below = at => prefix !== '' || at !== '.';
  const old = then.map(f => { try { const d = JSON.parse(blob(all.then.get(f)).replace(/^\uFEFF/, '')); return [folder(f), JSON.stringify(PROGRAMS.map(k => d[k]))]; } catch { return [folder(f), '']; } });
  const files = grants(all.then, all.now, blob, starts, old, rewritten(dir, [...all.now.keys()], starts, f => blob(all.now.get(f))), whole, plugins);
  return [...new Set([...[...then, ...now].map(folder), ...files.map(x => x.at)])].sort().map(at => ({
    folder: at, files: files.filter(x => x.at === at),
    before: then.filter(f => folder(f) === at).map(f => {
      const got = git(dir, 'cat-file', 'blob', `${ref}:./${f}`); if (got.status) throw new Error(`Could not read ${f} at ${ref}.`);
      let data; try { data = JSON.parse(got.stdout.replace(/^\uFEFF/, '') || '{}'); } catch { return null; } // broken before counts as empty
      return data && typeof data === 'object' && !Array.isArray(data) ? { name: `${f} at ${ref}`, scope: scope(f), data } : null;
    }).filter(Boolean).concat(below(at) && rootThen ? [rootThen] : []),
    after: now.filter(f => folder(f) === at).map(f => after.get(f)).filter(Boolean).concat(below(at) && rootNow ? [rootNow] : []),
  }));
}

/** Every folder under `root` that has its own Claude settings. */
export function findProjects(root, depth = 8) {
  const out = [], unread = [], skip = new Set(['node_modules', '.git', 'Library', '.Trash', 'dist', 'build', '.venv', 'venv']);
  const home = path.dirname(configDir());
  (function walk(d, n) {
    let list; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { unread.push(d); return; }
    if (d !== home && list.some(e => e.name === '.claude' && !e.isFile())) {
      let has = []; try { has = fs.readdirSync(path.join(d, '.claude')); } catch (e) { if (['EACCES', 'EPERM'].includes(e.code)) unread.push(path.join(d, '.claude')); }
      if (has.some(f => ['settings.json', 'settings.local.json'].includes(f))) out.push(d);
    }
    if (n) for (const e of list) if (e.isDirectory() && !skip.has(e.name) && !e.name.startsWith('.')) walk(path.join(d, e.name), n - 1);
    else if (list.some(e => e.isDirectory() && !skip.has(e.name) && !e.name.startsWith('.'))) out.deep = (out.deep || 0) + 1;
  })(path.resolve(root), depth);
  return Object.assign(out, { unread });
}

/**
 * Past Bash commands from local transcripts: [{ command, typed, at, here }].
 * `typed` is there when `command` was shortened from a full path, and `here`
 * says whether it ran in this folder. Commands the person turned down
 * are left out, and so are copies that a resumed session carries over.
 */
export async function readHistory(dir) {
  const shorten = (line, cwd) => typeof cwd === 'string' && cwd.length > 1 && line.includes(cwd) ? line.split(cwd).reduce((a, b) => a + (b.startsWith('/') ? '.' : /^($|[\s'";|&)])/.test(b) ? '.' : cwd) + b) : line;
  const root = path.join(configDir(), 'projects'), found = new Map(), refused = new Set();
  // Claude Code names the folder after the path with every other character turned into a dash, so
  // /a/my-app and /a/my/app share one. The folder recorded in each line tells them apart.
  const places = dir ? [...new Set([path.resolve(dir), (() => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } })()])] : [];
  const mine = new Set(places.map(p => p.replace(/[^A-Za-z0-9]/g, '-'))), inside = cwd => typeof cwd !== 'string' || places.some(p => cwd === p || cwd.startsWith(p + path.sep));
  const REFUSED = /doesn't want to proceed|has been denied|was blocked|requires approval|haven't granted|was rejected/;
  let folders; try { folders = fs.readdirSync(root); } catch { return []; }
  for (const f of folders) {
    // Saved tool output can hold lines that look like commands. Only the transcripts themselves are read.
    let files; try { files = fs.readdirSync(path.join(root, f), { recursive: true }).filter(x => x.endsWith('.jsonl') && !x.split(path.sep).includes('tool-results')); } catch { continue; }
    for (const x of files) {
      // A folder, a dangling link or an unreadable file here is no reason to stop.
      try {
      const input = fs.createReadStream(path.join(root, f, x)), rl = readline.createInterface({ input, crlfDelay: Infinity });
      await new Promise((ok, no) => { input.once('open', ok); input.once('error', no); });
      for await (const line of rl) {
        const no = REFUSED.test(line);
        if (!no && !line.includes('"name":"Bash"')) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        for (const b of Array.isArray(j.message?.content) ? j.message.content : []) {
          if (no && b?.type === 'tool_result' && b.is_error) { refused.add(b.tool_use_id); continue; }
          if (b?.type !== 'tool_use' || b.name !== 'Bash' || (j.type !== undefined && j.type !== 'assistant') || typeof b.input?.command !== 'string' || b.input.command.length > 10000) continue;
          // Transcripts spell out the project folder. The matcher thinks in relative paths.
          const typed = b.input.command, command = shorten(typed, j.cwd);
          found.set(b.id || `${f}/${x}/${found.size}`, { command, ...(command !== typed && { typed }), at: Date.parse(j.timestamp) || 0, here: mine.has(f) && inside(j.cwd) });
        }
      }
      } catch { continue; }
    }
  }
  return [...found].filter(([id]) => !refused.has(id)).map(([, x]) => x);
}

/** Count how often each rule was what let a past command through. */
export async function countUsage(policy, { dir } = {}) {
  const uses = {}, memo = new Map(), items = (await readHistory(dir)).filter(x => !dir || x.here);
  for (const { command: c } of items) {
    if (!memo.has(c)) memo.set(c, decideBash(policy, c).by?.map(r => r.text) || []);
    for (const r of memo.get(c)) uses[r] = (uses[r] || 0) + 1;
  }
  return { uses, commands: items.length };
}

/** Replace a file in one step, so it is never half written. Follows links and keeps the file's mode. */
function replaceFile(file, body, tag) {
  const real = fs.realpathSync(file), mode = fs.statSync(real).mode & 0o7777, tmp = `${real}.${tag}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', mode);
    try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(tmp, mode); fs.renameSync(tmp, real);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

/**
 * Take rules off the allow lists they live in, and add others. A rule can be
 * text, or { text, source } to mean one file only. Only the lists change.
 *
 * All files or none: a copy of each is kept first, in Sumshell's own folder so
 * that it cannot end up in a commit, and a failure puts back what was changed.
 */
export function removeRules(sources, rules, added = []) {
  const key = (text, source) => JSON.stringify([text, source]), gone = new Set(rules.map(r => typeof r === 'string' ? r : key(r.text, r.source)));
  return rewrite(sources, s => ({ allow: { drop: r => gone.has(r.trim()) || gone.has(key(r.trim(), s.name)), add: added.filter(a => a.source === s.name).map(a => a.text) } }));
}

/** what(source) gives { allow, ask, deny }, each { drop(rule), add: [rule] }. All files change, or none does. */
export function rewrite(sources, what) {
  const plan = [];
  for (const s of sources) {
    if (!s.file || s.scope === 'managed') continue;
    const edits = [];
    for (const [list, { drop, add }] of Object.entries(what(s))) {
      const had = s.data.permissions?.[list]; if (!Array.isArray(had)) continue;
      const keep = had.filter(r => typeof r !== 'string' || !drop(r)), extra = [...new Set(add)].filter(a => !keep.includes(a));
      if (keep.length !== had.length || extra.length) edits.push({ list, drop, keep, extra, count: had.length - keep.length });
    }
    if (!edits.length) continue;
    const name = pretty(s.file), stop = why => { throw new Error(`${name} ${why}. Nothing was changed.`); };
    let old; try { old = fs.readFileSync(s.file); fs.accessSync(s.file, fs.constants.W_OK); fs.accessSync(path.dirname(fs.realpathSync(s.file)), fs.constants.W_OK); } catch { stop('cannot be written'); }
    const text = old.toString('utf8'), bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    if (text.slice(bom.length) !== s.raw) stop('changed while Sumshell was working. Run it again');
    if (!Buffer.from(text).equals(old)) stop('is not plain UTF-8 text, so remove the rules by hand');
    let next = s.raw; try { for (const e of edits) next = editList(next, e.list, e.drop, e.extra); } catch (e) { stop(`${e.message}, so remove the rules by hand`); }
    const want = { ...s.data, permissions: { ...s.data.permissions, ...Object.fromEntries(edits.map(e => [e.list, [...e.keep, ...e.extra]])) } };
    if (JSON.stringify(JSON.parse(next)) !== JSON.stringify(want)) stop('could not be edited safely, so remove the rules by hand');
    plan.push({ file: s.file, name, old, next: bom + next, count: edits.reduce((n, e) => n + e.count, 0) });
  }
  if (!plan.length) return [];
  const tag = new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid, store = path.join(configDir(), 'sumshell', 'backups'), done = [];
  try {
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    plan.forEach((p, i) => { p.backup = path.join(store, `${tag}-${i + 1}-${path.basename(p.file)}`); fs.writeFileSync(p.backup, p.old, { mode: 0o600, flag: 'wx' }); });
  } catch (e) { throw new Error(`Could not keep a backup in ${pretty(store)} (${e.code || e.message}). Nothing was changed.`); }
  for (const p of plan) {
    try { replaceFile(p.file, p.next, tag); done.push(p); } catch (e) {
      const left = done.filter(d => { try { replaceFile(d.file, d.old, tag); return false; } catch { return true; } });
      throw new Error(`Could not write ${p.name} (${e.code || e.message}). ${left.length ? `These were already changed: ${left.map(d => `${d.name} (backup ${pretty(d.backup)})`).join(', ')}.` : 'Nothing was changed.'}`);
    }
  }
  // Old copies hold whole settings files, so they are not kept for ever.
  try { const cut = Date.now() - 90 * 864e5; for (const f of fs.readdirSync(store)) { const at = path.join(store, f); if (fs.lstatSync(at).isFile() && fs.statSync(at).mtimeMs < cut) fs.rmSync(at, { force: true }); } } catch { /* tidying is optional */ }
  return plan.map(p => { const real = fs.realpathSync(p.file); return { file: p.file, removed: p.count, backup: p.backup, ...(real !== fs.realpathSync(path.dirname(p.file)) + path.sep + path.basename(p.file) && { real }) }; });
}
export { loadPolicy };

/** Git answers whether a personal settings file came with the repository. It starts nothing else. */
export function tracked(file) {
  // Asked from the project folder, never from inside .claude: files laid out there like a
  // repository of their own would otherwise answer for it.
  const root = path.dirname(path.dirname(file)), name = path.join(path.basename(path.dirname(file)), path.basename(file));
  // No .git here or above: plainly no repository. Anything less plain counts as shared.
  let at = root, repo = false;
  for (let i = 0; i < 64 && !repo; i++) { repo = fs.existsSync(path.join(at, '.git')); if (path.dirname(at) === at) break; at = path.dirname(at); }
  if (!repo) return false;
  try { if (git(root, 'rev-parse', '--is-inside-work-tree').stdout.trim() !== 'true') return true; } catch { return true; }
  // Only a clean "not in git" counts as personal. A .claude that is a link or a submodule in git, or any answer
  // git could not give, counts as shared.
  try { return git(root, 'ls-files', '--error-unmatch', '--', ':(icase,literal)' + name.split(path.sep).join('/')).status !== 1 || /^1[26]0000 /m.test(git(root, 'ls-files', '-s', '--', ':(icase,literal)' + path.dirname(name)).stdout); } catch { return true; }
}
