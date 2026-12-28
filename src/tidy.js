// Finds rules that do not do what they look like: block rules that block
// nothing, and rules with a password written into them. Changes nothing itself.
import { secretsIn } from './secrets.js';

const FILES = { Write: 'Edit', NotebookEdit: 'Edit', MultiEdit: 'Edit', Glob: 'Read', Grep: 'Read' };
// Folders at the top of a disk. One slash in front of them reads as a full path and is not.
const TOP = /^\/(Users|home|root|etc|var|private|opt|usr|tmp|Volumes|mnt|srv|Library|Applications|System|bin|sbin|dev|proc|[a-zA-Z](?=\/(Users|Windows|Program)))(\/|$)/;

/**
 * Why a block rule on a file blocks nothing, and how to write it, or null.
 * Every spelling here was tried on Claude Code 2.1.358 and let the file through.
 */
export function deadRule(text, scope = 'project', { exists = () => false } = {}) {
  const m = /^(Read|Edit|Write|NotebookEdit|MultiEdit|Glob|Grep)\(([\s\S]*)\)$/.exec(String(text).trim());
  if (!m || !m[2].trim() || m[2].trim() === '*') return null;
  let [, tool, spec] = m; const why = [];
  if (FILES[tool]) { why.push(`Claude Code never checks a path in a ${tool} rule. It goes by ${FILES[tool]} rules`); tool = FILES[tool]; }
  // A command written into a rule about files. There is no safe guess at what was meant.
  if (/^[a-z][\w.-]*\s+-{1,2}\w/.test(spec)) return { why: 'This is a command inside a rule about files, so it matches no file', use: [] };
  const quoted = /^\s*(["'`])(.*)\1\s*$/.exec(spec);
  if (quoted) { why.push('The quotes are taken as part of the file name'); spec = quoted[2]; }
  let parts = [spec];
  if (/,\s*(?=[~./*$\w])/.test(spec) && !/[{[]/.test(spec) && !exists(spec)) { why.push('Commas do not separate paths here. Each path needs a rule of its own'); parts = spec.split(','); }
  if (parts.some(p => p !== p.trimStart()) && !why.length) why.push('The space at the start is taken as part of the file name');
  const use = parts.map(p => p.trim()).filter(Boolean).map(p => {
    if (/^(\$HOME|\$\{HOME\})(?=\/|$)/.test(p)) { why.push('$HOME is not filled in here. Write ~ for the home folder'); return p.replace(/^(\$HOME|\$\{HOME\})/, '~'); }
    if (/^\$\{?\w+\}?/.test(p)) { why.push('Variables are not filled in here'); return null; }
    if (/^\/(?!\/)/.test(p) && TOP.test(p) && !exists(p)) {
      why.push(`One slash at the start means ${scope === 'user' ? 'the ~/.claude folder' : 'the project folder'}, not the top of the disk. A full path starts with two`); return '/' + p;
    }
    return p;
  });
  if (!why.length) return null;
  return { why: [...new Set(why)].join('. '), use: use.includes(null) ? [] : [...new Set(use)].map(p => `${tool}(${p})`) };
}

/** Everything worth cleaning up in these settings: [{ kind, list, text, source, scope, why, use }]. */
export function tidy(sources, options) {
  const out = [];
  for (const s of sources) for (const list of ['allow', 'ask', 'deny']) {
    const rules = s.data?.permissions?.[list]; if (!Array.isArray(rules)) continue;
    for (const r of new Set(rules)) {
      if (typeof r !== 'string') continue;
      const at = { list, text: r, source: s.name, scope: s.scope };
      if (secretsIn(r).length) out.push({ ...at, kind: 'secret', why: 'A password or key is written into this rule', use: [] });
      const dead = list === 'allow' ? null : deadRule(r, s.scope, options);
      if (dead) out.push({ ...at, kind: 'dead', ...dead });
    }
  }
  return out;
}
