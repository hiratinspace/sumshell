// Turns a comparison into text for a pull request. Rule text comes from the
// person opening it, so nothing here may let that text act as markup or as a
// workflow command.
import { GOALS, VERDICTS } from './analyze.js';

/** Characters that cannot be seen, or that change how the text around them is shown. */
export const HIDDEN = /[\u0000-\u001f\u007f-\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u3164\p{Cf}\p{Zl}\p{Zp}]/gu;
const plain = s => String(s).replace(HIDDEN, ' ').replace(/##\[/g, '## [').slice(0, 300);
const html = s => plain(s).replace(/[&<>"'`|*_[\]\\@#:.~$]/g, ch => `&#${ch.charCodeAt(0)};`);
const code = s => `<code>${html(s)}</code>`;
const list = xs => xs.slice(0, 15).map(code).join(', ') + (xs.length > 15 ? ` and ${xs.length - 15} more` : '');
const data = s => plain(s).replace(/%/g, '%25');
const prop = s => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const quiet = d => !d.worse && !d.more.length && !d.unsure.length && !d.runs.length && !d.hidden.length && !d.loosens.length && !d.widens.length && !d.lifted.length && !d.gone.length;
const title = r => GOALS[r.goal].title + (r.tier === 'edits' ? ', once file edits are accepted' : '');

/** For the log of a run that had to stop. */
export const refusal = text => `::error title=Agent permissions::${data(text)}`;

export function markdown(d, folder = '.', files = []) {
  const a = VERDICTS[d.before.verdict], b = VERDICTS[d.after.verdict], out = [`## What the agent permissions add up to${folder === '.' ? '' : ' in ' + code(folder)}`, ''];
  out.push(d.before.verdict === d.after.verdict ? `**${b.word}**, the same as before.` : `**${a.word}** before, **${b.word}** with this change.`, '');
  if (d.routes.length) {
    out.push(b.line, '', '| Newly possible | Because of | How |', '| --- | --- | --- |');
    for (const r of d.routes) out.push(`| ${title(r)} | ${r.rules.map(x => code(x.text)).join(' and ') || 'the permission mode'} | ${r.steps.map(s => code(s.text)).join(', then ')} |`);
    out.push('', 'Each route says what the documented flags of these programs allow. Nothing here was run.', '');
  } else if (d.worse) out.push(b.line, '');
  if (d.more.length) out.push(`- New rules that open another route by themselves: ${list(d.more)}`);
  if (d.hidden.length) out.push(`- New rules held back only by a narrower deny or ask rule, which is easy to get around: ${list(d.hidden)}`);
  if (d.loosens.length) out.push(`- Sandbox settings that may contain less than before: ${list(d.loosens)}`);
  if (d.lifted.length) out.push(`- Deny or ask rules taken away: ${list(d.lifted)}`);
  if (d.gone.length) out.push(`- Protections that were taken away or switched: ${list(d.gone)}`);
  for (const x of files.slice(0, 15)) out.push(`- ${code(x.file)} ${html(x.why)}. Read it by hand.`);
  if (files.length > 15) out.push(`- ${files.length - 15} more files that can hand out access or start programs changed.`);
  if (d.runs.length) out.push(`- Settings that can start programs changed. Read them by hand: ${list(d.runs)}`);
  if (d.widens.length) out.push(`- Settings that can widen access changed. Read them by hand: ${list(d.widens)}`);
  if (d.unsure.length) out.push(`- New rules Sumshell cannot judge: ${list(d.unsure)}`);
  if (quiet(d) && !files.length) out.push(d.before.verdict === d.after.verdict && ['shell', 'edits'].includes(d.after.verdict) ? 'This change adds nothing new, but the settings were already this open. `sumshell fix` shows what to remove.' : 'No new route was found.');
  const p = d.after.problems; if (p.length) out.push('', ...p.slice(0, 15).map(x => '- ' + html(x)), ...(p.length > 15 ? [`- and ${p.length - 15} more problems`] : []));
  // GitHub drops a summary over one megabyte, and with it the explanation.
  return out.map(l => l.length > 20000 ? l.slice(0, 200) + ' (too long to show)' : l).join('\n').slice(0, 200000) + '\n';
}

/** GitHub workflow commands, each on the line of the file it is about. */
export function annotations(d, sources, bad, file, files = []) {
  const about = files.slice(0, 10).map(x => `::${bad ? 'error' : 'warning'} file=${prop(file({ file: x.path }))},title=Agent permissions::${data(`${x.file} ${x.why}. Read it by hand.`)}`);
  if (!sources.length) return about.concat(d.lifted.length || d.gone.length ? [`::${bad ? 'error' : 'warning'} title=Agent permissions::${data(`Settings that held protections were removed: ${[...d.lifted, ...d.gone].slice(0, 10).join(', ')}.`)}`] : []);
  const level = bad ? 'error' : 'warning';
  const at = text => { for (const s of sources) { const i = (s.raw || '').split('\n').findIndex(l => l.includes(JSON.stringify(text))); if (i >= 0) return [s, i + 1]; } return [sources[0], 1]; };
  const note = (lvl, text, said) => { const [s, line] = at(text); return `::${lvl} file=${prop(file(s))},line=${line},title=Agent permissions::${data(said)}`; };
  const goals = text => [...new Set(d.routes.concat(d.after.routes.filter(r => !r.guess && d.routes.some(x => x.goal === r.goal && x.tier === r.tier))).filter(r => r.rules.some(x => x.text === text)).map(r => title(r).toLowerCase()))];
  return [
    ...about,
    ...(d.lifted.length ? [note(level, '', `Deny or ask rules were taken away: ${d.lifted.slice(0, 10).join(', ')}.`)] : []),
    ...(d.gone.length ? [note(level, d.gone[0].split('.').at(-1), `Protections were taken away or switched: ${d.gone.join(', ')}.`)] : []),
    ...d.because.slice(0, 10).map(t => note(level, t, `${t} makes this newly possible: ${goals(t).join('; ')}.`)),
    ...(d.worse && !d.because.length ? [note(level, '', `The total went from "${VERDICTS[d.before.verdict].word}" to "${VERDICTS[d.after.verdict].word}".`)] : []),
    ...d.more.slice(0, 10).map(t => note(level, t, `${t} opens another route by itself.`)),
    ...d.hidden.slice(0, 10).map(t => note(level, t, `Only a narrower deny or ask rule holds ${t} back, and that is easy to get around.`)),
    ...d.loosens.slice(0, 10).map(k => note(level, k.split('.').at(-1), `"${k}" changed, and the sandbox may contain less than before.`)),
    ...d.runs.slice(0, 10).map(k => note(level, k.replace(/^env\./, ''), `"${k}" changed. It can start programs, so read it by hand.`)),
    ...(d.problems || []).slice(0, 5).map(x => note(level, '', x)),
    ...d.widens.map(k => note(level, k.split('.').at(-1), `"${k}" changed. It can widen access, so read it by hand.`)),
    ...(d.unsure.length ? [note('warning', d.unsure[0], `Sumshell cannot judge ${d.unsure.length === 1 ? 'one new rule' : d.unsure.length + ' new rules'}. See the job summary.`)] : []),
  ];
}
