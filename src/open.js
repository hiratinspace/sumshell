// Reads the files of a project that Claude Code or VS Code would act on, without
// running, following or fetching anything. Node only.
import fs from 'node:fs';
import path from 'node:path';
import { wanted, skipped, mentioned, inspect } from './project.js';

const MAX_FILE = 2e6, MAX_SEEN = 60000, MAX_READ = 400;

/** One file as { path, text } or { path, problem }. Links are not followed: they could lead out of the project. */
function take(root, rel) {
  const full = path.join(root, ...rel.split('/'));
  try {
    for (let d = path.dirname(full); d.length > root.length; d = path.dirname(d)) if (fs.lstatSync(d).isSymbolicLink()) return { path: rel, problem: 'is behind a link, which was not followed' };
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) return { path: rel, problem: 'is a link, which was not followed' };
    if (!st.isFile()) return { path: rel, problem: 'is not a regular file' };
    if (st.size > MAX_FILE) return { path: rel, problem: `is larger than ${MAX_FILE / 1e6} MB` };
    return { path: rel, text: fs.readFileSync(full, 'utf8') };
  } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : { path: rel, problem: `could not be read (${e.code || 'error'})` }; }
}

/**
 * Looks through a folder and says what it would start, connect to or allow.
 * deep: also look in subfolders, for a repository that holds several projects.
 */
export function openProject(dir, { deep = true, judge = true, deadline = Infinity } = {}) {
  const root = fs.realpathSync(dir), all = [], linked = [], problems = [];
  let seen = 0, cut = false;
  // Nearest folders first, so that a very large project still gets its main settings read.
  const queue = deep ? [''] : ['.claude', '.vscode', ''];
  for (let i = 0; i < queue.length && !cut; i++) {
    const here = queue[i];
    let list; try { if (here && fs.lstatSync(path.join(root, here)).isSymbolicLink()) { linked.push(here); continue; } list = fs.readdirSync(path.join(root, here), { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') problems.push({ file: here || '.', why: 'could not be opened' }); continue; }
    for (const e of list) {
      const rel = here ? here + '/' + e.name : e.name;
      if (++seen > MAX_SEEN || Date.now() > deadline) { cut = true; break; }
      if (e.isDirectory()) { if (!skipped(rel) && (deep || (here && rel !== '.claude/worktrees'))) queue.push(rel); }
      else if (e.isSymbolicLink() && /(^|\/)(\.claude|\.vscode|\.claude\/(skills|agents|commands)(\/[^/]+)?)$/i.test(rel)) linked.push(rel);
      else all.push(rel);
    }
  }
  // In a folder further down a repository, the personal settings at its top count as well.
  let top = root; while (!fs.existsSync(path.join(top, '.git')) && path.dirname(top) !== top) top = path.dirname(top);
  const above = top !== root && fs.existsSync(path.join(top, '.git')) && !all.some(p => /^\.claude\/settings\.local\.json$/i.test(p)) && take(top, '.claude/settings.local.json');
  for (const l of linked) problems.push({ file: l, why: 'is a link to another place, which was not followed' });
  if (cut) problems.push({ file: '.', why: 'is too large to look through completely, so not every folder was looked at' });
  const names = all.filter(wanted), files = names.slice(0, MAX_READ).map(p => Date.now() > deadline ? { path: p, problem: 'was not read, because this took too long' } : take(root, p)).filter(Boolean);
  if (names.length > MAX_READ) problems.push({ file: '.', why: `has ${names.length} settings files, and only the first ${MAX_READ} were read` });
  if (above) files.push(above);
  // The scripts that start-up commands name are read too, for hints about what they do.
  for (const p of mentioned(files)) { const f = take(root, p); if (f) { files.push(f); all.push(p); } }
  return { ...inspect(files, { all, problems, judge }), local: above ? path.join(top, '.claude', 'settings.local.json') : files.some(f => f.path === '.claude/settings.local.json') ? path.join(root, '.claude', 'settings.local.json') : '', texts: new Map(files.map(f => [f.path, f.text ?? ''])) };
}
