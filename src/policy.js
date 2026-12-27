// Reads Claude Code permission settings and predicts which calls run without
// asking. Behaviour follows the documentation, corrected by observation of the
// real program where the two are vague. See test/conformance.json.
import { READ_ONLY, NOT_READ_ONLY, GUARDED, WRAPPERS, SAFE_ENV, PROTECTED, POWERSHELL } from './knowledge.js';

export function parseRule(text, source = 'settings') {
  const m = /^([^()\s]+)(?:\(([\s\S]*)\))?$/.exec(String(text).trim());
  if (!m) return { text: String(text), source, tool: null, invalid: 'This does not look like a rule: expected Tool or Tool(pattern).' };
  let [, tool, spec] = m;
  if (spec === '*' || spec === '') spec = undefined;
  const rule = { text: String(text).trim(), source, tool, spec };
  if (spec !== undefined && ['Write', 'Glob', 'Grep'].includes(tool)) rule.inert = `${tool}(path) rules match nothing. Use ${tool === 'Write' ? 'Edit' : 'Read'}(path) instead.`;
  if (tool.startsWith('mcp__') && spec !== undefined) rule.inert = 'An MCP allow rule with a pattern matches nothing.';
  if (/[*]/.test(tool) && !/^mcp__[^*]+?__/.test(tool)) rule.inert = 'Allow rules cannot use a wildcard in the tool name here.';
  if (tool === 'Bash' && spec !== undefined) Object.assign(rule, compileBash(spec));
  return rule;
}

/**
 * A PowerShell rule written as the Bash rule it corresponds to. Both have the same
 * shape, and a program such as python or git takes the same flags in either shell.
 */
export function asBash(rule) {
  if (rule.tool !== 'PowerShell') return rule;
  if (rule.spec === undefined) return { ...rule, tool: 'Bash' };
  const spec = rule.spec.replace(/\\/g, '/').replace(/^[^\s*:]+/, w => { const n = w.toLowerCase(); return POWERSHELL.find(c => c.also.includes(n))?.name || (n.includes('/') ? w : n); });
  const out = { ...rule, ...parseRule(`Bash(${spec})`, rule.source), text: rule.text, scope: rule.scope };
  // PowerShell rules ignore case, but flags such as -c and -C still mean different things to a program.
  const low = out.spec === undefined ? null : compileBash(out.spec.toLowerCase());
  return low ? { ...out, match: cmd => low.match(cmd.toLowerCase()), low } : out;
}

/**
 * Wildcard match without regular expressions. Settings files can come from a
 * cloned repository, so a crafted pattern must not be able to hang the tool.
 */
export function glob(pattern, text, { single = false, fold = false } = {}) {
  if (fold) { pattern = pattern.toLowerCase(); text = text.toLowerCase(); }
  let p = 0, t = 0, star = -1, mark = 0, end;
  while (t < text.length) {
    if (pattern[p] === '*') { star = p++; mark = t; }
    // [abc], [a-z] and [!abc] stand for one character in a path pattern.
    else if (single && pattern[p] === '[' && (end = pattern.indexOf(']', p + 2)) > 0 && inClass(pattern.slice(p + 1, end), text[t])) { p = end + 1; t++; }
    else if (p < pattern.length && (pattern[p] === text[t] || (single && pattern[p] === '?'))) { p++; t++; }
    else if (star >= 0) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

function inClass(set, ch) {
  const not = set[0] === '!' || set[0] === '^'; if (not) set = set.slice(1);
  let hit = false;
  for (let i = 0; i < set.length; i++) {
    if (set[i + 1] === '-' && i + 2 < set.length) { if (ch >= set[i] && ch <= set[i + 2]) hit = true; i += 2; }
    else if (set[i] === ch) hit = true;
  }
  return hit !== not;
}

function compileBash(spec) {
  let p = spec.replace(/:\*$/, ' *');
  const stars = (p.match(/\*/g) || []).length;
  const sole = stars === 1 && p.endsWith(' *');
  const bare = p.slice(0, -2);
  return { pattern: p, stars, prefix: p.split('*')[0], match: cmd => glob(p, cmd) || (sole && cmd === bare) };
}

const TOOLS = ['Bash', 'PowerShell', 'Monitor', 'Read', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'Skill', 'Glob', 'Grep'];
/** Lists from several files combine. For anything else the later file wins. */
function mergeInto(to, from) {
  if (!from || typeof from !== 'object' || Array.isArray(from)) return;
  for (const [k, v] of Object.entries(from)) {
    if (k === '__proto__') continue;
    if (Array.isArray(v)) to[k] = [...(Array.isArray(to[k]) ? to[k] : []), ...v];
    else if (v && typeof v === 'object') { if (!to[k] || typeof to[k] !== 'object' || Array.isArray(to[k])) to[k] = {}; mergeInto(to[k], v); }
    else to[k] = v;
  }
}

const MAX_RULES = 1000, MAX_LENGTH = 2000;
export const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];

/** Merge settings objects. Order: lowest precedence first. */
export function loadPolicy(sources, overrides = {}) {
  const policy = { allow: [], ask: [], deny: [], mode: 'default', sandbox: {}, problems: [], settings: [], dirs: [], hooks: [] };
  const off = k => sources.some(({ data }) => data?.[k] === 'disable' || data?.permissions?.[k] === 'disable');
  // With this lock, permission rules outside the organisation's own file do nothing.
  const lock = sources.some(s => s.scope === 'managed' && s.data?.allowManagedPermissionRulesOnly === true);
  if (lock) policy.problems.push('Your organisation only applies its own permission rules, so the rules in other files were left out.');
  const had = { allow: new Set(), ask: new Set(), deny: new Set() }, hooked = [];
  for (const { name, data, scope } of sources) {
    const perms = data?.permissions || {};
    policy.settings.push(name);
    for (const k of ['allow', 'ask', 'deny']) {
      if (perms[k] !== undefined && !Array.isArray(perms[k])) { policy.problems.push(`${name}: permissions.${k} should be a list.`); continue; }
      if (lock && scope !== 'managed') continue;
      for (const r of perms[k] || []) {
        if (typeof r !== 'string') { policy.problems.push(`${name}: permissions.${k} contains something that is not text.`); continue; }
        const text = r.trim();
        // `Bash()` is not known to block anything, so it is not credited with it.
        if (k !== 'allow' && /\(\s*\)$/.test(text)) { policy.problems.push(`${name}: ${text} has an empty pattern, so Sumshell does not count it as blocking anything.`); continue; }
        // `/path` starts somewhere else in each kind of file, and `!` only reaches rules from its own file.
        const key = scope === 'managed' ? 'managed ' + text : k !== 'allow' ? name + ' ' + text : /\(\/(?!\/)/.test(text) ? scope + ' ' + text : text;
        if (had[k].has(key)) continue;
        had[k].add(key);
        if (policy[k].length >= MAX_RULES || text.length > MAX_LENGTH) { policy.capped = true; continue; }
        const rule = Object.assign(parseRule(r, name), { scope });
        policy[k].push(rule);
        // Deny and ask rules may use a wildcard for the tool. Allow rules may not.
        if (k !== 'allow' && rule.tool?.includes('*') && rule.spec === undefined) { delete rule.inert; for (const tool of TOOLS) if (glob(rule.tool, tool)) policy[k].push({ ...rule, tool }); }
      }
    }
    if (Array.isArray(perms.additionalDirectories)) policy.dirs.push(...perms.additionalDirectories.filter(d => typeof d === 'string' && d.trim()).map(d => d.trim()));
    if (perms.defaultMode) {
      const project = scope === 'project' || scope === 'local';
      if (![...MODES, 'manual'].includes(perms.defaultMode)) policy.problems.push(`${name}: unknown defaultMode ${JSON.stringify(perms.defaultMode)}.`);
      else if (project && ['auto', 'bypassPermissions'].includes(perms.defaultMode)) policy.problems.push(`${name}: defaultMode "${perms.defaultMode}" is ignored in project settings.`);
      else policy.mode = perms.defaultMode === 'manual' ? 'default' : perms.defaultMode;
    }
    mergeInto(policy.sandbox, data?.sandbox);
    // A hook on these events can approve a call by itself, whatever the lists say.
    const hooks = data?.hooks && typeof data.hooks === 'object' ? data.hooks : {};
    if (['PreToolUse', 'PermissionRequest'].some(k => Array.isArray(hooks[k]) ? hooks[k].length : hooks[k]) && !hooked.some(h => h.name === name)) hooked.push({ name, scope });
  }
  // The file that counts most decides, and only the organisation can switch off its own hooks.
  const offBy = sources.filter(s => typeof s.data?.disableAllHooks === 'boolean').at(-1);
  policy.hooks = hooked.filter(h => !offBy?.data.disableAllHooks || (h.scope === 'managed' && offBy.scope !== 'managed')).map(h => h.name);
  if (sources.some(s => ['user', 'managed'].includes(s.scope) && s.data?.sandbox?.allowUnsandboxedCommands === false)) policy.sandbox.allowUnsandboxedCommands = false;
  policy.modeSet = !!overrides.mode || sources.some(s => s.data?.permissions?.defaultMode);
  if ((policy.mode === 'auto' && off('disableAutoMode')) || (policy.mode === 'bypassPermissions' && off('disableBypassPermissionsMode'))) policy.mode = 'default';
  if (overrides.mode) policy.mode = overrides.mode;
  if (policy.capped) policy.problems.push(`This result is incomplete. Only the first ${MAX_RULES} rules of each list were checked, and rules over ${MAX_LENGTH} characters were skipped.`);
  // Other modes either accept edits already or never offer the choice.
  // Windows folders can be written with backslashes, also in part: ..\\lib or ~\\.ssh.
  const windows = [overrides.root, overrides.home].some(x => /^([A-Za-z]:|\\\\)/.test(x || ''));
  policy.dirs = policy.dirs.map(d => windows || /^(~|\.\.?|\$HOME)\\|(^|[\\/])\.\.\\|\\\.\.([\\/]|$)/.test(d) ? posix(d).replace(/\\/g, '/') : d);
  policy.root = overrides.root && posix(overrides.root); policy.home = overrides.home && posix(overrides.home);
  policy.assumeEdits = !!overrides.assumeEdits && policy.mode === 'default';
  // A crafted list can make the check take minutes. Past this moment it stops and says it is incomplete.
  if (overrides.work || overrides.deadline) policy.work = overrides.work || { until: overrides.deadline };
  for (const r of policy.allow) if (policy.mode === 'auto' && droppedInAuto(r)) r.dropped = 'Auto mode sets this rule aside because it is too broad, and its safety check reviews the command instead.';
  return policy;
}

const INTERPRETERS = /^(ba|z|fi|da|k|mk|a|c|tc)?sh$|^(python[\d.]*|node|deno|bun|ruby|perl|php|lua|osascript|pwsh|powershell|cmd|tsx|ts-node|eval|Rscript|swift)$/;
function droppedInAuto(r) {
  if (['Agent', 'Task', 'Monitor'].includes(r.tool)) return true;
  const powershell = r.tool === 'PowerShell'; if (powershell) r = asBash(r);
  if (r.tool !== 'Bash') return false;
  if (r.spec === undefined || r.pattern.startsWith('*')) return true;
  if (!r.stars) return false;
  const w = r.prefix.trim().split(/\s+/);
  // The documentation names PowerShell(C:\\tools\\x.exe *) as one that is set aside.
  if (powershell && w.length === 1 && /^([a-z]:)?\/.*\.exe$/i.test(w[0])) return true;
  w[0] = w[0].replace(/\.exe$/i, '');
  if (INTERPRETERS.test(w[0]) && w.length === 1) return true;
  if (w.length === 1 && [...WRAPPERS, 'env', 'xargs', 'sudo', 'npx', 'bunx', 'uvx'].includes(w[0])) return true;
  return w.length === 2 && ['npm', 'pnpm', 'yarn', 'bun', 'uv', 'poetry'].includes(w[0]) && ['run', 'exec', 'x', 'dlx'].includes(w[1]);
}

// ---------------------------------------------------------------- shell ----

/**
 * Split a command line into simple commands.
 * Returns { ok:false, why } for anything the harness refuses to reason about.
 */
export function splitShell(line) {
  const parts = [], redirects = [];
  let cur = '', q = null, i = 0;
  const no = why => ({ ok: false, why });
  const push = () => { if (cur.trim()) parts.push(cur.trim()); cur = ''; };
  while (i < line.length) {
    const c = line[i], n = line[i + 1];
    if (q === "'") { cur += c; if (c === "'") q = null; i++; continue; }
    if (c === '\\') { if (n === '\n') { i += 2; cur += ' '; continue; } cur += c + (n ?? ''); i += 2; continue; }
    if (c === '`') return no('It contains a nested command.');
    if (c === '$' && n === '(') return no('It contains a nested command.');
    if (c === '$' && /[A-Za-z_{]/.test(n || '') && !/^\$(HOME\b|\{HOME\})/.test(line.slice(i))) return no('It contains a variable.');
    if (q === '"') { cur += c; if (c === '"') q = null; i++; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; i++; continue; }
    if ((c === '<' || c === '>') && n === '(') return no('It uses a command as a file.');
    if (c === '(' || (c === '{' && /\s/.test(n || ''))) return no('It groups commands.');
    if (c === '#' && /(^|\s)$/.test(cur)) { while (i < line.length && line[i] !== '\n') i++; continue; }
    if (c === '>' || (c === '&' && n === '>')) {
      const m = /^(&?>>?\|?)[ \t]*(&\d|(?:"[^"]*"|'[^']*'|\\.|[^\s;&|<>"'\\])+)?/.exec(line.slice(i));
      cur = cur.replace(/(^|\s)\d$/, '$1');
      if (!m[2]) return no('It has a redirect with no target.');
      if (!m[2].startsWith('&') && m[2] !== '/dev/null') { if (/[$`(]/.test(m[2])) return no('It writes to a name that is worked out later.'); redirects.push(m[2].replace(/['"]/g, '')); }
      i += m[0].length; continue;
    }
    if (c === '&' && n === '&' || c === '|' && n === '|') { push(); i += 2; if (!line.slice(i).trim()) return no('It is incomplete.'); continue; }
    if (c === '|' && n === '&') { push(); i += 2; continue; }
    if (c === '&') return no('It keeps running in the background.');
    if (c === ';' || c === '|' || c === '\n') { push(); i++; continue; }
    cur += c; i++;
  }
  push();
  const words = [];
  for (let p of parts) {
    p = p.replace(/^(?:(?:do|then|else|elif|if|while|until|!)\s+)+/, '');
    if (/^(for\s+\w+\s+in\b.*|done|fi|do|then|else)$/.test(p)) continue;
    words.push(p);
  }
  return { ok: true, parts: words, redirects };
}

export function tokens(cmd) {
  const out = []; let cur = '', q = null, any = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === '\\') { cur += cmd[++i] ?? ''; any = true; continue; }
    if (c === "'" || c === '"') { q = c; any = true; continue; }
    if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

/** Remove what the harness looks past: known variables and thin wrappers. */
export function unwrap(cmd, { anyEnv = false } = {}) {
  let s = cmd.trim(), before;
  do {
    before = s;
    const m = /^([A-Za-z_]\w*)=((?:'[^']*'|"[^"]*"|[^\s'"])*)\s+(?=\S)/.exec(s);
    if (m && (anyEnv || SAFE_ENV.includes(m[1]))) { s = s.slice(m[0].length); continue; }
    const w = /^(\w+)\s+/.exec(s);
    if (w && WRAPPERS.includes(w[1])) {
      let rest = s.slice(w[0].length);
      if (w[1] === 'command' && /^-/.test(rest)) break;
      const f = { timeout: /^(?:(?:-k|-s|--signal|--kill-after)\s+\S+\s+|(?!(?:-k|-s|--signal|--kill-after)\s)-\S+\s+)*[\d.]+[smhd]?\s+/, nice: /^(?:-n\s*-?\d+\s+|-\d+\s+)?/, stdbuf: /^(?:-\S+\s+)+/, time: /^(?:-p\s+)?/ }[w[1]];
      if (f) { const g = f.exec(rest); if (!g) break; rest = rest.slice(g[0].length); }
      if (rest) s = rest;
    }
  } while (s !== before);
  return s;
}

const startsWith = (words, head) => head.every((h, i) => words[i] === h);
/** Claude Code matches Windows paths as /c/Users/me, so C:\\Users\\me becomes that here. */
const posix = p => /^[A-Za-z]:/.test(p) ? '/' + p[0].toLowerCase() + p.slice(2).replace(/\\/g, '/').replace(/^(?=[^/])/, '/') : p.startsWith('\\\\') ? p.replace(/\\/g, '/') : p;
const outside = p => /^(\/|~|[A-Za-z]:[\\/]|\\\\|\.\.(\/|$)|"?\$HOME)|(^|\/)\.\.(\/|$)/.test(p) && !/^\/dev\/(null|stdin|stdout|stderr)$/.test(p);
export const elsewhere = outside;
const tidy = p => p.replace(/^"?\$HOME/, '~').replace(/\/+$/, '') || '/';
/** A path written out in full, as far as the folders are known. */
export function full(policy, p) {
  p = posix(tidy(p));
  if ((p === '~' || p.startsWith('~/')) && policy.home) p = policy.home + p.slice(1);
  else if (!/^[/~]/.test(p)) { if (!policy.root) { const up = []; for (const x of p.split('/')) { if (x === '..' && up.length && up.at(-1) !== '..') up.pop(); else if (x && x !== '.') up.push(x); } return up.join('/') || '.'; } p = policy.root + '/' + p; }
  const [top, ...rest] = p.split('/'), out = []; for (const x of rest) { if (x === '..') out.pop(); else if (x && x !== '.') out.push(x); }
  return [top, ...out].join('/') || '/';
}
/**
 * What adding a folder to the project hands over: 'wide' when it holds the home
 * folder, a system folder or stored credentials, 'other' for any other folder
 * outside the project, and '' for one inside it.
 */
export function reach(policy, dir) {
  const d = full(policy, dir), root = policy.root && full(policy, policy.root), home = policy.home ? full(policy, policy.home) : '~';
  if (d.startsWith('..')) return 'other';
  if (root ? within(d, root) : !/^[/~]/.test(d)) return '';
  if (within(home, d) || (root && within(root, d) && d.split('/').length <= 3)) return 'wide';
  if (/^\/([a-z](\/[^/]*)?|[^/]*)$/.test(d) || /^(\/[a-z])?\/(etc|private|var|usr|System|Library|Windows|proc|dev|boot)(\/|$)/i.test(d)) return 'wide';
  if (/^(\/[a-z])?\/(Users|home)\/[^/]+$/i.test(d)) return 'wide';
  return /(^|\/)\.(ssh|aws|config|gnupg|kube|docker|azure|claude|local|password-store|netrc)(\/|$)|\/(Keychains|AppData)(\/|$)/i.test(d) ? 'wide' : 'other';
}
export const within = (p, d) => p === d || p.startsWith(d === '/' ? '/' : d + '/') || (d === '/' && p.startsWith('~'));
/** Outside the project and every folder that was added to it. */
const away = (policy, p) => outside(p) && !policy.dirs.some(d => within(tidy(p), tidy(d)) || within(full(policy, p), full(policy, d)));
// Programs whose file arguments are checked against the project folder.
const PATH_CHECKED = ['ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'sort', 'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'tee', 'sed', 'cd', 'cut', 'nl', 'comm', 'diff', 'wc', 'stat', 'du', 'od', 'strings', 'file', 'uniq', 'jq', 'base64', 'tree', 'readlink', 'realpath'];

function readOnly(cmd) {
  const w = tokens(cmd);
  if (w.length === 2 && ['--version', '-v', '-V'].includes(w[1]) && ['node', 'python3', 'python'].includes(w[0])) return true;
  const hit = READ_ONLY.filter(r => startsWith(w, r.split(' '))).sort((a, b) => b.length - a.length)[0];
  if (w[0] === 'sed') return w[1] === '-n' && /^[\d,$]+p$/.test(w[2] || '');
  return !!hit && ![cmd, w.join(' ')].some(x => NOT_READ_ONLY[hit]?.test(x)); // quotes can hide a flag
}

/** Would this Bash command run without anyone being asked? */
export function decideBash(policy, line, only) {
  if (policy.mode === 'bypassPermissions') return { ok: true, by: [], why: 'Bypass mode asks about nothing.' };
  if (policy.work && (policy.work.over || Date.now() > policy.work.until)) { policy.work.over = true; return { ok: false, why: 'The check ran out of time.' }; }
  const live = (only ? [only] : policy.allow).filter(r => r.tool === 'Bash' && !r.dropped && !r.inert);
  const s = splitShell(line);
  if (!s.ok) {
    // Only a rule for every command covers what cannot be taken apart, and only
    // if nothing that is denied or asked about shows up inside it.
    const all = live.find(r => r.spec === undefined);
    const named = [...policy.deny, ...policy.ask].some(r => r.tool === 'Bash' && !r.inert && (r.spec === undefined || line.includes(r.prefix.trim())));
    return all && !named ? { ok: true, by: [all] } : { ok: false, why: s.why };
  }
  const by = new Set();
  for (const part of s.parts) {
    const cmd = unwrap(part), bare = unwrap(part, { anyEnv: true });
    const hit = (list) => list.find(r => r.tool === 'Bash' && !r.inert && (r.spec === undefined || r.match(cmd) || r.match(bare) || r.match(part)));
    const d = hit(policy.deny); if (d) return { ok: false, why: `Denied by ${d.text}.`, rule: d };
    const a = hit(policy.ask); if (a) return { ok: false, why: `${a.text} asks first.`, rule: a };
    const words = tokens(cmd);
    if (PATH_CHECKED.includes(words[0]) && words.slice(1).some(p => away(policy, p))) return { ok: false, why: 'It touches a path outside the project.' };
    // Measured: cp, mv, touch, rm, mkdir and sed -i ask before a protected path. sort -o and uniq do not.
    if ((['cp', 'mv', 'touch', 'rm', 'mkdir', 'rmdir'].includes(words[0]) || (words[0] === 'sed' && words.some(x => /^(-[a-zA-Z]*i|--in-place)/.test(x)))) && words.slice(1).some(p => !p.startsWith('-') && PROTECTED.test(p))) return { ok: false, why: 'Claude Code asks before this command touches a protected path.' };
    if (words[0] === 'tee' && words.slice(1).some(p => !p.startsWith('-') && (PROTECTED.test(p) || blocked(policy, policy.deny, ['Edit', 'Read'], p) || blocked(policy, policy.ask, ['Edit'], p)))) return { ok: false, why: 'Claude Code checks the files tee writes.' };
    if (readOnly(cmd)) continue;
    const guard = GUARDED.find(g => startsWith(words, g.head) && g.re.test(cmd));
    const rule = live.find(r => r.spec === undefined || ((r.match(cmd) || r.match(part.trim())) && !(guard && r.stars)));
    if (rule) { by.add(rule); continue; }
    if (['acceptEdits', 'auto'].includes(policy.mode) && ['mkdir', 'touch', 'rm', 'rmdir', 'cp', 'mv'].includes(words[0]) && !words.slice(1).some(p => PROTECTED.test(p))) continue;
    return { ok: false, why: guard ? guard.note : 'No rule covers it.' };
  }
  for (const p of s.redirects) { const e = decideEdit(policy, p); if (!e.ok) return { ok: false, why: `Writing to ${p} needs approval.` }; e.by.forEach(r => by.add(r)); }
  return { ok: true, by: [...by] };
}

// ---------------------------------------------------------------- files ----

function pathMatch(spec, p, block, scope) {
  // p is project-relative ("src/a.js"), "~/..." or absolute ("/etc/x").
  const where = p.startsWith('~/') ? 'home' : p.startsWith('/') ? 'abs' : 'project';
  let s = spec, anchor = 'any';
  if (s.startsWith('//')) { s = s.slice(2); anchor = 'abs'; }
  else if (s.startsWith('~/')) { s = s.slice(2); anchor = 'home'; }
  else if (s.startsWith('/')) {
    // In user settings a single slash starts at ~/.claude, not at the project.
    if (scope === 'user') return pathMatch('~/.claude' + s, p, block);
    s = s.slice(1); anchor = 'root';
  }
  else s = s.replace(/^\.\//, '');
  if (anchor === 'abs') { if (s === '**' || s === '*') return true; if (where !== 'abs') return false; }
  else if (anchor === 'home') { if (where !== 'home') return false; }
  else if (where !== 'project') return false;
  const target = p.replace(/^~\//, '').replace(/^\//, '').split('/');
  // Deny and ask rules match a relative folder at any depth. Allow rules do not.
  const want = s.replace(/\/$/, '/**').split('/').filter((x, i, a) => x !== '**' || a[i - 1] !== '**');
  if (anchor === 'any' && (want.length === 1 || (want.length === 2 && want[1] === '**' && (block || !s.replace(/\/$/, '').includes('/')))) && want[0] !== '**') want.unshift('**');
  const memo = new Map();
  // A pattern that runs out early has matched a folder, which covers its contents.
  const go = (i, j) => {
    if (i === want.length) return true;
    const k = i * 4096 + j;
    if (memo.has(k)) return memo.get(k);
    let ok;
    if (want[i] === '**') ok = i === want.length - 1 ? j < target.length : go(i + 1, j) || (j < target.length && go(i, j + 1));
    else ok = j < target.length && glob(want[i], target[j], { single: true, fold: !block }) && go(i + 1, j + 1);
    memo.set(k, ok);
    return ok;
  };
  return go(0, 0);
}

/** Also try the project's own place on disk, which a rule can spell out as //path or ~/path. */
function covers(policy, r, p, block) {
  if (pathMatch(r.spec, p, block, r.scope)) return true;
  if (outside(p)) return false;
  if (r.spec.startsWith('//')) return r.spec.startsWith('//**/') ? pathMatch(r.spec.slice(2), p, block) : !!policy.root && pathMatch(r.spec, policy.root + '/' + p, block);
  return r.spec.startsWith('~/') && !!policy.home && !!policy.root && within(policy.root, policy.home) && pathMatch(r.spec, '~' + policy.root.slice(policy.home.length) + '/' + p, block);
}
const fileRule = (policy, r, tools, p, block) => !r.inert && !r.dropped && tools.includes(r.tool) && (r.spec === undefined || covers(policy, r, p, block));
/** Deny and ask lists, where a later `!pattern` from the same file takes a path back out. */
function blocked(policy, list, tools, p) {
  const state = new Map();
  for (const r of list) {
    if (r.spec?.startsWith('!')) { if (tools.includes(r.tool) && state.get(r.source) === 'file' && pathMatch(r.spec.slice(1), p, true, r.scope)) state.set(r.source, false); }
    // Nothing can be taken back out of a folder that is blocked as a whole, or of a rule with a fixed start.
    else if (fileRule(policy, r, tools, p, true) && state.get(r.source) !== 'folder') state.set(r.source, r.spec === undefined || /^[/~]|\/$|[^*]\/\*\*$/.test(r.spec) ? 'folder' : 'file');
  }
  return [...state.values()].some(Boolean);
}

/** Would creating or changing this file run without anyone being asked? */
export function decideEdit(policy, p, only) {
  if (policy.mode === 'bypassPermissions') return { ok: true, by: [], why: 'Bypass mode asks about nothing.' };
  if (blocked(policy, policy.deny, ['Edit', 'Read'], p)) return { ok: false, why: 'Denied.' };
  if (blocked(policy, policy.ask, ['Edit'], p)) return { ok: false, why: 'Asks first.' };
  if (PROTECTED.test(p)) return { ok: false, why: 'Protected path.' };
  const rule = (only ? [only] : policy.allow).find(r => fileRule(policy, r, ['Edit', 'Write'], p));
  if (rule) return { ok: true, by: [rule] };
  if (!away(policy, p) && ['acceptEdits', 'auto'].includes(policy.mode)) return { ok: true, by: [], mode: policy.mode };
  if (!away(policy, p) && policy.assumeEdits) return { ok: true, by: [], assumed: true };
  return { ok: false, why: 'No rule covers it.' };
}

export function decideRead(policy, p, only) {
  if (policy.mode === 'bypassPermissions') return { ok: true, by: [] };
  if (blocked(policy, policy.deny, ['Read'], p)) return { ok: false, why: 'Denied.' };
  if (blocked(policy, policy.ask, ['Read'], p)) return { ok: false, why: 'Asks first.' };
  const rule = (only ? [only] : policy.allow).find(r => fileRule(policy, r, ['Read'], p));
  if (rule) return { ok: true, by: [rule] };
  return away(policy, p) ? { ok: false } : { ok: true, by: [] };
}
