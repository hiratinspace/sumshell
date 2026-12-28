// Finds passwords and keys written out in a rule or a command, so they can be
// pointed out without being repeated. It goes by shape, so it can miss some.

// A placeholder, a variable, a wildcard, a path, a number or the word before the secret is not a secret.
const EMPTY = /^["']?(\$|<|\{\{|%|\*|\.{0,2}\/|~|\.{3}|x{3,}|-|\w+=|\d{1,8}["']?$|(your|my|the|some|an?)[-_ ]?(own[-_ ]?)?(password|token|secret|(api[-_ ]?)?key)|(example|changeme|placeholder|redacted|dummy|token|password|secret|bearer|basic|digest|true|false|null|none|undefined|on|off|yes|no|enabled|disabled)["']?$)/i;
// Names that only ever hold a password, and names that also hold ordinary words.
const SURE = '(?:passw(?:or)?d|passphrase|PGPASSWORD|MYSQL_PWD|SSHPASS|(?:[A-Za-z0-9]{0,30}[_-])?pass)', MAYBE = '(?:secret|token|key|credentials?)';
const VALUE = `(?:"[^"\\n]{4,500}"|'[^'\\n]{4,500}'|[^\\s"'&|;)]{4,500})`;
const odd = v => { const w = v.replace(/^["']|["']$/g, ''); return w.length >= 8 && !/[.](pem|key|txt|json|crt|env)$/i.test(w) && (/\d/.test(w) && /[a-z]/i.test(w) || w.length >= 24); };
const always = () => true;
// Each pattern has one group for what comes before the secret and one for the secret, and a test for the value.
const SHAPES = [
  // Keys that say what they are.
  [/()(\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,200}|sk_(?:live|test)_[A-Za-z0-9]{10,200}|gh[pousr]_[A-Za-z0-9]{20,200}|github_pat_[A-Za-z0-9_]{20,200}|glpat-[A-Za-z0-9_-]{16,200}|xox[abeoprs]-[A-Za-z0-9-]{10,200}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,200}|npm_[A-Za-z0-9]{30,200}|hf_[A-Za-z0-9]{25,200}|dop_v1_[a-f0-9]{40,200}|SG\.[\w-]{16,100}\.[\w-]{16,100}|eyJ[\w-]{10,2000}\.eyJ[\w-]{10,2000}\.[\w-]{5,2000}))/g, always],
  [/(hooks\.slack\.com\/services\/)([\w/]{20,200})/g, always],
  [/((?:authorization|proxy-authorization)\s{0,9}[:=]\s{0,9}(?:(?:bearer|basic|token|digest)\s{1,9})?)([^\s"',;]{6,2000})/gi, always],
  [/((?:api|auth|access|private|secret)-?(?:key|token)\s{0,9}:\s{0,9})([^\s"',;]{6,500})/gi, odd],
  [new RegExp(`((?:^|[\\s"'(;&|?])(?:[A-Za-z0-9_-]{0,40}[_-])?${SURE}=)(${VALUE})`, 'gi'), always],
  [new RegExp(`((?:^|[\\s"'(;&|?])(?:[A-Za-z0-9_-]{0,40}[_-])?(?:api)?${MAYBE}=)(${VALUE})`, 'gi'), odd],
  [new RegExp(`((?<![\\w-])--?(?!no-)(?:[a-z]{1,15}-){0,3}(?:password|passphrase|passwd)(?:=|\\s{1,9}))(${VALUE})`, 'gi'), always],
  [new RegExp(`((?<![\\w-])--?(?!no-)(?:[a-z]{1,15}-){0,3}(?:secret|token|api-?key|access-?key)(?:=|\\s{1,9}))(${VALUE})`, 'gi'), odd],
  // user:password in a web address, and curl -u user:password.
  [/(\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@"']{0,80}:)([^\s/"']{3,200})(?=@)/gi, always],
  [/(\bcurl\b[^\n]{0,300}?\s(?:-u|--user)[= ]?["']?[^\s:"']{1,80}:)([^\s"')]{3,200})/g, always],
  [/(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n]{0,300}?\s-p)([^\s"')]{4,200})/g, always],
  [/(\bdocker\s{1,9}login\b[^\n]{0,300}?\s-p\s{1,9})([^\s"')]{3,200})/g, always],
  [/(\bredis-cli\b[^\n]{0,300}?\s-a\s{1,9})([^\s"')]{3,200})/g, always],
  [/(\bsshpass\s{1,9}-p\s{0,9})([^\s)]{3,200})/g, always],
];
const LONG = 20000;

/**
 * Where the secrets are: [[from, to]], in order and without overlaps.
 * strict: leave out what could be part of a command. In `"PASSWORD=" ; x ""` the text between the quotes is not a password.
 */
export function secretsIn(text, { strict = false } = {}) {
  const t = String(text).slice(0, LONG), found = [];
  for (const [re, fits] of SHAPES) for (const m of t.matchAll(re)) {
    // Something that runs is never hidden as if it were only a password.
    let v = m[2]; if (EMPTY.test(v) || /\$[({]|`/.test(v) || !fits(v)) continue;
    if (strict) { if (/^["']/.test(v)) { if (/[\s;|&<>()]/.test(v)) continue; } else v = v.split(/[;|&<>()]/)[0]; if (v.length < 3) continue; }
    const from = m.index + m[1].length; found.push([from, from + v.length]);
  }
  found.sort((a, b) => a[0] - b[0]);
  return found.reduce((out, [a, b]) => { const last = out.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]); return out; }, []);
}

/** The text with every secret replaced. Safe to print. What is too long to look through is cut off, and says so.
 * strict: for commands that someone else wrote. It hides less, so that a command cannot pass for a password.
 * stars: keep every *, so that a rule still covers what it covered. */
export function mask(text, { stars = false, strict = false } = {}) {
  const all = String(text), t = all.slice(0, LONG); let out = '', at = 0;
  for (const [a, b] of secretsIn(t, { strict })) { out += t.slice(at, a) + (stars ? t.slice(a, b).replace(/[^*]+/g, '[hidden]') : '[hidden]'); at = b; }
  return out + t.slice(at) + (all.length > LONG ? ` ... (${all.length - LONG} more characters, not shown)` : '');
}

/** Characters that cannot be seen, or that change how the text around them is shown. */
export const HIDDEN = /[\u0000-\u001f\u007f-\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u3164\p{Cf}\p{Zl}\p{Zp}]/gu;
