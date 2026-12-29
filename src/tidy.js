// Finds rules that do not do what they look like: block rules that block
// nothing, and rules with a password written into them. Changes nothing itself.
import { secretsIn } from './secrets.js';

const FILES = { Write: 'Edit', NotebookEdit: 'Edit', MultiEdit: 'Edit', Glob: 'Read', Grep: 'Read' };
// Folders at the top of a disk. One slash in front of them reads as a full path and is not.
// In a project, /bin or /tmp may well be a folder of the project, so only plain cases count there.
const TOP = /^\/(Users\/|home\/|root\/|etc(\/|$)|usr\/|Volumes\/|var\/(log|lib|run|www|folders|db)|private\/(etc|var|tmp)|[a-zA-Z]\/(Users|Windows|Program))/;
const TOP_OWN = /^\/(Users|home|root|etc|var|private|opt|usr|tmp|Volumes|mnt|srv|Library|Applications|System|bin|sbin|dev|proc)(\/|$)/;
const literal = p => p.split(/[*?[{]/)[0].replace(/\/$/, '');

/**
 * Why a block rule on a file blocks nothing, and how to write it, or null.
 * exists(path) says whether a path as written is there, seen from where such a rule starts.
 */
export function deadRule(text, scope = 'project', { exists = () => false } = {}) {
  const m = /^(Read|Edit|Write|NotebookEdit|MultiEdit|Glob|Grep)\(([\s\S]*)\)$/.exec(String(text).trim());
  if (!m || !m[2].trim() || m[2].trim() === '*') return null;
  let [, tool, spec] = m; const why = new Set();
  if (FILES[tool]) { why.add(`Claude Code never checks a path in a ${tool} rule. It goes by ${FILES[tool]} rules`); tool = FILES[tool]; }
  // A command written into a rule about files. There is no safe guess at what was meant.
  if (/^[a-z][\w.-]*\s+-{1,2}\w/.test(spec)) return { why: 'This is a command inside a rule about files, so it matches no file', use: [] };
  let parts = [spec];
  const whole = literal(spec).trim(), real = whole.includes(',') && exists(whole);
  if (/,\s*(?=[~./*$\w"'`])/.test(spec) && !/[{[]/.test(spec) && !real) { why.add('Commas do not separate paths here. Each path needs a rule of its own'); parts = spec.split(','); }
  const use = parts.map(raw => {
    let p = raw.trim(); if (!p) return '';
    const quoted = /^(["'`])(.*)\1$/.exec(p);
    if (quoted) { why.add('The quotes are taken as part of the file name'); p = quoted[2].trim(); }
    else if (parts.length === 1 && raw !== raw.trimStart()) why.add('The space at the start is taken as part of the file name');
    if (/["'`]/.test(p)) return null;
    if (/^(\$HOME|\$\{HOME\})(?=\/|$)/.test(p)) { why.add('$HOME is not filled in here. Write ~ for the home folder'); return p.replace(/^(\$HOME|\$\{HOME\})/, '~'); }
    if (/^\$\{?\w+\}?/.test(p)) { why.add('Variables are not filled in here'); return null; }
    if (/^\/(?!\/)/.test(p) && (scope === 'user' ? TOP_OWN : TOP).test(p) && !exists(/^\/[^/*?[{]+/.exec(p)?.[0] || p)) {
      why.add(`One slash at the start means ${scope === 'user' ? 'the ~/.claude folder' : 'the project folder'}, not the top of the disk. A full path starts with two`); return '/' + p;
    }
    return p;
  }).filter(p => p !== '');
  if (!why.size) return null;
  return { why: [...why].join('. '), use: use.includes(null) ? [] : [...new Set(use)].map(p => `${tool}(${p})`) };
}

/** Everything worth cleaning up in these settings: [{ kind, list, text, source, scope, why, use }]. */
export function tidy(sources, { exists = () => false } = {}) {
  const out = [];
  for (const s of sources) for (const list of ['allow', 'ask', 'deny']) {
    const rules = s.data?.permissions?.[list]; if (!Array.isArray(rules)) continue;
    for (const r of new Set(rules)) {
      if (typeof r !== 'string') continue;
      const at = { list, text: r, source: s.name, scope: s.scope };
      if (secretsIn(r).length) out.push({ ...at, kind: 'secret', why: 'A password or key is written into this rule', use: [] });
      const dead = list === 'allow' ? null : deadRule(r, s.scope, { exists: p => exists(p, s) });
      if (dead) out.push({ ...at, kind: 'dead', ...dead });
    }
  }
  return out;
}
