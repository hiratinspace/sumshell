// Asks Claude for a draft or an explanation. It takes only the person's words and rules and writes the prompt itself,
// and returns only short, checked fields, so it is of little use for anything else. The Claude API key lives only in the server's ANTHROPIC_API_KEY setting, never in the page or the code.
import { checkList, factsOf, tidyDraft, tidyTold, draftPrompt, explainPrompt } from '../lib/core.js';
const MODEL = 'claude-haiku-5-5', seen = new Map();
// A soft brake for each server copy. The hard limit is the spend limit on the Claude Console workspace that owns the key.
function tooMany(ip, now = Date.now()) { const l = (seen.get(ip) || []).filter(t => now - t < 60000); l.push(now); if (seen.size > 5000) seen.clear(); seen.set(ip, l); return l.length > 12; }
const str = (x, n) => typeof x === 'string' && x.length <= n;
export default async function handler(req, res) {
  const no = (code, error) => res.status(code).json({ error });
  res.setHeader('cache-control', 'no-store');
  if (req.method !== 'POST') return no(405, 'POST only');
  if (!/^application\/json/.test(req.headers['content-type'] || '') || req.headers['sec-fetch-site'] !== 'same-origin') return no(403, 'Not from this page');
  if (tooMany(String(req.headers['x-real-ip'] || ''))) return no(429, 'Too many requests');
  let b; try { b = req.body; } catch { return no(400, 'Bad request'); }
  let prompt, found;
  if (b?.kind === 'draft' && str(b.text, 4000) && b.text.trim()) prompt = draftPrompt(b.text);
  else if (b?.kind === 'explain' && str(b.text, 4000) && Array.isArray(b.rules) && b.rules.length <= 60 && b.rules.every(r => str(r, 200)) && b.rules.join('').length <= 6000) {
    try { found = checkList(b.rules, { ms: 2000 }); } catch { return no(422, 'Too long to check completely'); }
    prompt = explainPrompt(b.text || b.rules.join('\n'), factsOf(found));
  }
  else return no(400, 'Bad request');
  const key = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (!key) return no(503, 'AI is not set up');
  try {
    const r = await fetch((process.env.ASK_URL || 'https://api.anthropic.com') + '/v1/messages', { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' }, body: JSON.stringify({ model: MODEL, max_tokens: 5000, output_config: { effort: 'low' }, messages: [{ role: 'user', content: prompt }] }), signal: AbortSignal.timeout(45000) });
    if (!r.ok) { console.error('claude', r.status, (await r.json().catch(() => null))?.error?.type); return no(r.status === 429 ? 429 : 502, 'The AI did not answer'); }
    const reply = await r.json();
    if (reply.stop_reason !== 'end_turn') { console.error('claude stopped', reply.stop_reason); return no(502, 'The AI did not answer'); }
    const t = reply.content.filter(c => c.type === 'text').map(c => c.text).join('');
    const said = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    // Only checked fields go back, never the model's reply as it came.
    return res.status(200).json(found ? tidyTold(said, found) : tidyDraft(said));
  } catch (e) { console.error('ask', e.name); return no(502, 'The AI did not answer'); }
}
