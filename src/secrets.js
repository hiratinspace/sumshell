// Finds passwords and keys written out in a rule or a command, so they can be
// pointed out without being repeated. It goes by shape, so it can miss some.

// A placeholder, a variable or a wildcard is not a secret.
const EMPTY = /^(["']?)(\$|<|\{\{|%|\*|\.{3}|x{3,}|-|(your|my|the|some|example|changeme|placeholder|redacted|dummy|token|password|secret|true|false|null|none|undefined)\b[\w-]*\1$)/i;
const NAME = '[A-Za-z0-9_-]*(?:passw(?:or)?d|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|PGPASSWORD|MYSQL_PWD)';
const VALUE = `(?:"[^"\\n]{4,}"|'[^'\\n]{4,}'|[^\\s"'&|;)]{4,})`;
// Each pattern has one group for what comes before the secret and one for the secret.
const SHAPES = [
  // Keys that say what they are.
  /()(\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{25,}|dop_v1_[a-f0-9]{40,}|SG\.[\w-]{16,}\.[\w-]{16,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{5,}))/g,
  /((?:authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic|token|digest)?\s*)([^\s"',;]{6,})/gi,
  /((?:x-)?(?:api|auth|access|private|secret)-?(?:key|token)\s*:\s*)([^\s"',;]{6,})/gi,
  new RegExp(`((?:^|[\\s"'(;&|?])${NAME}=)(${VALUE})`, 'gi'),
  new RegExp(`(--?(?:[a-z-]*(?:password|passphrase|secret|token|api-?key|access-?key))(?:=|\\s+))(${VALUE})`, 'gi'),
  // user:password in a web address, and curl -u user:password.
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"']{0,80}:)([^\s/@"']{3,})(?=@)/gi,
  /(\bcurl\b[^\n]*?\s(?:-u|--user)[= ]?["']?[^\s:"']{1,80}:)([^\s"']{3,})/g,
  /(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n]*?\s-p)([^\s"')]{4,})/g,
  /(\bsshpass\s+-p\s*)([^\s)]{3,})/g,
];

/** Where the secrets are: [[from, to]], in order and without overlaps. */
export function secretsIn(text) {
  const t = String(text), found = [];
  if (t.length > 20000) return found;
  for (const re of SHAPES) for (const m of t.matchAll(re)) {
    if (EMPTY.test(m[2])) continue;
    const from = m.index + m[1].length; found.push([from, from + m[2].length]);
  }
  found.sort((a, b) => a[0] - b[0]);
  return found.reduce((out, [a, b]) => { const last = out.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]); return out; }, []);
}

export const HIDDEN_SECRET = '[hidden]';
/** The text with every secret replaced. Safe to print. */
export function mask(text) {
  const t = String(text); let out = '', at = 0;
  for (const [a, b] of secretsIn(t)) { out += t.slice(at, a) + HIDDEN_SECRET; at = b; }
  return out + t.slice(at);
}

/** Characters that cannot be seen, or that change how the text around them is shown. */
export const HIDDEN = /[\u0000-\u001f\u007f-\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u3164\p{Cf}\p{Zl}\p{Zp}]/gu;
