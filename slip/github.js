// Reads the few files that matter from a public GitHub project, straight from the visitor's browser.
// One question to GitHub for the list of files, then one for each file worth reading.
import { wanted, skipped, mentioned, inspect } from '../src/project.js';

const PART = /^[\w.-]{1,100}$/;
/** What someone may paste: a project, branch, file or pull request address, an address to clone, or owner/name. */
export function parseLink(text) {
  let t = String(text).trim().replace(/^git clone\s+/, '').replace(/^gh repo clone\s+/, '').replace(/^["'<]+|["'>]+$/g, '');
  t = t.replace(/^(ssh:\/\/)?git@github\.com[:/]/i, 'https://github.com/');
  if (/^(www\.)?github\.com\//i.test(t)) t = 'https://' + t;
  if (/^[\w.-]+\/[\w.-]+$/.test(t)) t = 'https://github.com/' + t;
  let u; try { u = new URL(t); } catch { return { error: 'That does not look like a GitHub link. It should look like github.com/owner/project.' }; }
  if (!/^(www\.)?github\.com$/i.test(u.hostname)) return { error: 'Only projects on github.com can be checked here. For anything else, copy it to your computer and use the command below.' };
  const [owner, name = '', kind, ...rest] = u.pathname.split('/').filter(Boolean).map(x => { try { return decodeURIComponent(x); } catch { return x; } }), repo = name.replace(/\.git$/, '');
  if (!PART.test(owner || '') || !PART.test(repo) || /^\.+$/.test(repo)) return { error: 'That link has no project in it. It should look like github.com/owner/project.' };
  if (kind === 'pull' && /^\d+$/.test(rest[0] || '')) return { owner, repo, refs: [`refs/pull/${rest[0]}/head`], label: `pull request ${rest[0]}` };
  if (kind === 'commit' && /^[0-9a-f]{7,40}$/i.test(rest[0] || '')) return { owner, repo, refs: [rest[0]], label: `commit ${rest[0].slice(0, 7)}` };
  if (kind === 'releases' && rest[0] === 'tag' && rest[1]) return { owner, repo, refs: [rest.slice(1).join('/')] };
  if (kind === 'commits' && rest.length) return { owner, repo, refs: [rest.join('/')] };
  if (kind === 'compare') return { error: 'That link compares two versions. Paste a link to the branch or pull request instead.' };
  // A branch name can have slashes in it, so the longest reading is tried first.
  if ((kind === 'tree' || kind === 'blob') && rest.length) { const n = Math.min(rest.length, 4); return { owner, repo, refs: Array.from({ length: n }, (_, i) => rest.slice(0, n - i).join('/')) }; }
  return { owner, repo, refs: ['HEAD'], label: 'the main branch' };
}

const enc = p => p.split('/').map(encodeURIComponent).join('/');
const stop = message => { throw Object.assign(new Error(message), { told: true }); };

/** Loads and checks. `get` is fetch. Throws an error with .told when there is something to tell the person. */
export async function checkRepo(link, get = fetch, signal) {
  const ask = async url => { try { return await get(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' }); } catch (e) { if (signal?.aborted) throw e; stop('GitHub could not be reached. Check your connection and try again.'); } };
  let tree, ref;
  for (ref of link.refs) {
    const r = await ask(`https://api.github.com/repos/${enc(link.owner)}/${enc(link.repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    if (r.status === 403 || r.status === 429) stop('GitHub only answers about 60 of these questions an hour from one connection, and yours are used up. Try again later, or use the command below, which has no limit.');
    if (r.status === 409) stop('This project is empty.');
    if (r.status === 404 || r.status === 422) continue;
    if (!r.ok) stop('GitHub did not answer properly. Try again in a minute.');
    tree = await r.json().catch(() => null); break;
  }
  if (!tree) stop('GitHub has no public project or branch at that address. A private project can only be checked on your computer, with the command below.');
  if (!Array.isArray(tree.tree)) stop('GitHub did not answer properly. Try again in a minute.');
  const problems = [], all = [], links = new Set(), size = new Map();
  if (tree.truncated) problems.push({ file: 'This project', why: 'is so large that GitHub did not list every file, so some were not looked at' });
  for (const x of tree.tree) {
    if (typeof x?.path !== 'string' || skipped(x.path)) continue;
    if (x.mode === '120000') { links.add(x.path); if (wanted(x.path) || /(^|\/)(\.claude|\.vscode|\.claude\/(skills|agents|commands)(\/[^/]+)?)$/i.test(x.path)) problems.push({ file: x.path, why: 'is a link to another place, which was not followed' }); }
    else if (x.type === 'commit') { if (/(^|\/)(\.claude|\.vscode)(\/|$)/i.test(x.path)) problems.push({ file: x.path, why: 'comes from another project, which was not looked at' }); }
    else if (x.type === 'blob') { all.push(x.path); size.set(x.path, x.size); }
  }
  // Settings at the top of the project first.
  const names = all.filter(wanted).sort((a, b) => a.split('/').length - b.split('/').length), MAX = 80;
  if (names.length > MAX) problems.push({ file: 'This project', why: `has ${names.length} settings files, and only the first ${MAX} were read` });
  const take = async p => {
    if (size.get(p) > 1e6) return { path: p, problem: 'is too large to read here' };
    const r = await ask(`https://raw.githubusercontent.com/${enc(link.owner)}/${enc(link.repo)}/${enc(ref)}/${enc(p)}`);
    return r.ok ? { path: p, text: await r.text() } : { path: p, problem: 'could not be loaded from GitHub' };
  };
  const files = await Promise.all(names.slice(0, MAX).map(take));
  files.push(...await Promise.all(mentioned(files, all).map(take)));
  return { ...inspect(files, { all: [...all, ...links], problems }), ref, name: `${link.owner}/${link.repo}`, label: link.label || `branch ${ref}` };
}
