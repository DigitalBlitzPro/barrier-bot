// One short Anthropic call (no tools). Used for small writing jobs like the scan verdict.
const PRICES = { 'claude-haiku-5-5': { input: 0.1, output: 0.5 }, 'claude-sonnet-5-5': { input: 2, output: 10 } };

// Newer models may think before answering, and that thinking counts against max_tokens. If an answer comes back
// empty because the limit ran out, try once more with four times the room.
async function ask(opts) {
  try { return await askOnce(opts); } catch (e) {
    if (!/empty answer \(stop_reason max_tokens\)/.test(e.message)) throw e;
    return askOnce({ ...opts, maxTokens: Math.min((opts.maxTokens || 400) * 4, 32000) });
  }
}

async function askOnce({ model = 'claude-haiku-5-5', system, prompt, maxTokens = 400, fetchImpl = fetch }) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(maxTokens > 4000 ? 240000 : 90000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Anthropic: HTTP ${res.status} ${json.error?.message || ''}`.trim());
  const text = (json.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  const p = PRICES[model] || { input: 0, output: 0 };
  const usd = ((json.usage?.input_tokens || 0) * p.input + (json.usage?.output_tokens || 0) * p.output) / 1e6;
  // A cut-off answer is never used, even when some text came back.
  if (!text || json.stop_reason === 'max_tokens') throw new Error(`Anthropic: empty answer (stop_reason ${json.stop_reason || 'unknown'})`);
  return { text, usd };
}

module.exports = { ask };
