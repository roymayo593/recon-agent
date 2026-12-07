// LLM investigation agent: a tool-calling loop over the merchant's data,
// with a verifier that checks every finding against the data before accepting it.
// Uses free-tier OpenAI-compatible providers (Groq and/or Google Gemini).
import { createHash } from 'node:crypto';
import { makeTools, TOOL_SCHEMAS, ACTIONS, heuristicInvestigate } from './engine.js';

// Providers are tried in order. Each is optional; with none configured the app runs the
// rule-based investigator. All are OpenAI-compatible and have free tiers.
export const config = () => {
  const providers = [];
  if (process.env.LLM_API_KEY) providers.push({ name: 'groq', key: process.env.LLM_API_KEY, base: (process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''), pin: process.env.LLM_MODEL || '' });
  if (process.env.GEMINI_API_KEY) providers.push({ name: 'gemini', key: process.env.GEMINI_API_KEY, base: 'https://generativelanguage.googleapis.com/v1beta/openai', pin: process.env.GEMINI_MODEL || '' });
  return { providers, key: providers.length ? 'set' : '' };
};

// Free-tier model catalogues change often. Unless a model is pinned, ask each provider which
// models exist and rank the tool-calling ones we recognise.
const PREFERRED = [/gpt-oss-120b/, /kimi-k2/, /llama-4-maverick/, /qwen3.*(235|32)b/, /^gemini-[\d.]+-flash$/, /^gemini-[\d.]+-flash-lite$/, /llama-3\.3-70b/, /llama-4-scout/, /gpt-oss-20b/, /70b/];
const verNum = id => parseFloat((id.match(/gemini-([\d.]+)/) || [])[1] || 0);
let cachedModels = null;
async function listModels(p) {
  if (p.pin) return [p.pin];
  const r = await fetch(`${p.base}/models`, { headers: { authorization: `Bearer ${p.key}` } });
  const ids = ((await r.json()).data || []).filter(m => m.active !== false).map(m => String(m.id).replace(/^models\//, ''));
  const usable = ids.filter(id => !/whisper|tts|guard|embed|vision|audio|image|compound|safeguard|preview|exp|live|thinking/i.test(id)).sort((a, b) => verNum(b) - verNum(a));
  const ranked = [];
  // Best match per family, so e.g. Gemini contributes one 'flash' and one 'flash-lite' (separate quotas).
  for (const re of PREFERRED) { const id = usable.find(x => re.test(x) && !ranked.includes(x)); if (id) ranked.push(id); }
  return ranked.slice(0, 2);
}
// Returns [{ provider, model }] best-first, interleaving providers so a rate limit on one
// provider falls through to the other's best model before a weaker one.
export async function resolveModels(cfg = config()) {
  if (cachedModels) return cachedModels;
  const lists = await Promise.all(cfg.providers.map(async p => {
    try { return (await listModels(p)).map(model => ({ p, model })); }
    catch (e) { console.error('[agent] model lookup failed', p.name, String(e.message || e)); return []; }
  }));
  const out = [];
  for (let i = 0; i < 2; i++) for (const l of lists) if (l[i]) out.push(l[i]);
  if (out.length) cachedModels = out;
  return out;
}
export const modelNames = list => list.map(x => x.model);

const SUBMIT = {
  type: 'function',
  function: {
    name: 'submit_finding',
    description: 'Submit your final diagnosis once you have enough evidence. A verifier checks it against the data and may send it back.',
    parameters: {
      type: 'object',
      properties: {
        root_cause: { type: 'string', description: 'What actually happened, in 1-2 plain sentences a finance person understands.' },
        recommended_action: { type: 'string', description: 'The concrete next step, naming exact IDs and rupee amounts.' },
        action_type: { type: 'string', enum: ACTIONS },
        target_order_id: { type: 'string', description: 'For link_payment_to_order / update_order_status: the order acted on.' },
        target_payment_id: { type: 'string', description: 'For link_payment_to_order / refund_payment: the payment acted on.' },
        confidence: { type: 'number', description: '0 to 1. Lower it when evidence is circumstantial or there are several candidates.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'Short facts from tool results that support the diagnosis.' },
        draft_message: { type: 'string', description: 'Required for refund_payment, request_balance, contact_customer (message to the customer, by first name if known) and raise_razorpay_ticket (message to Razorpay support quoting IDs/UTR). Short, warm, ready to send.' },
      },
      required: ['root_cause', 'recommended_action', 'action_type', 'confidence', 'evidence'],
    },
  },
};

const SYSTEM = `You are a payments reconciliation analyst for an Indian D2C merchant that collects payments through Razorpay.
A deterministic matcher compared the order book, the Razorpay payments export and the settlement report, and flagged one exception. Investigate it and find the root cause.
Rules:
- Use tools to pull real records. Never invent IDs, amounts or dates.
- Common causes: payment captured without/with a typo'd order reference, double charge from a retry, partial payment, a webhook that never updated the order, a refund not reflected in the books, a settlement on hold, a deduction netted from a settlement.
- If a payment has no order: search orders by email and amount near the payment date. If you find a candidate, check its paid_by field. If it is already paid by ANOTHER captured payment, this is a double charge, so refund. Don't link.
- Usually 2-5 tool calls are enough. Amounts are in rupees (₹).
- Finish with submit_finding: plain language, exact IDs and amounts, and a draft_message whenever a customer or Razorpay must be contacted.`;

// A conversation can move between providers mid-investigation (on rate limits). Gemini
// requires a thought_signature on earlier tool calls; for history it didn't produce, Google
// documents a placeholder that skips validation. Other providers reject the extra field.
function forProvider(p, messages) {
  return messages.map(m => {
    if (m.role !== 'assistant' || !m.tool_calls) return m;
    const tool_calls = m.tool_calls.map(tc => {
      if (p.name === 'gemini') return tc.extra_content?.google?.thought_signature ? tc : { ...tc, extra_content: { google: { thought_signature: 'skip_thought_signature_validator' } } };
      const { extra_content, ...rest } = tc; return rest;
    });
    return { ...m, tool_calls };
  });
}

async function chat({ p, model }, messages, tools, signal) {
  messages = forProvider(p, messages);
  const res = await fetch(`${p.base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0.1, max_tokens: 1500 }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  }).catch(e => { if (signal.aborted) throw e; const err = new Error(`LLM ${p.name}/${model} timed out`); err.status = 504; throw err; });
  if (!res.ok) {
    const t = await res.text();
    const err = new Error(`LLM ${p.name}/${model} ${res.status}: ${t.slice(0, 300)}`);
    err.status = res.status;
    err.retryAfter = Number(res.headers?.get?.('retry-after')) || Number((t.match(/try again in ([\d.]+)s/i) || t.match(/retry in ([\d.]+)s/i) || [])[1]) || 20;
    throw err;
  }
  return (await res.json()).choices[0].message;
}

// Free tiers limit tokens per minute per model. When one model is rate-limited, remember
// until when (shared across requests on this instance) and use the next model. If every
// model is cooling down, wait for the soonest one, within a budget so a request never hangs.
const coolUntil = new Map();
async function chatWithFallback(state, messages, tools, signal) {
  for (;;) {
    const now = Date.now();
    const live = state.models.filter(m => !state.skip.has(m.model));
    if (!live.length) { const e = new Error('no model accepted the request'); e.status = 400; throw e; }
    const ready = live.find(m => (coolUntil.get(m.model) || 0) <= now);
    if (!ready) {
      const wait = Math.min(...live.map(m => coolUntil.get(m.model))) - now + 250;
      if (state.waitedMs + wait > 12_000) { const e = new Error('all models rate-limited'); e.status = 429; throw e; }
      state.waitedMs += wait;
      await new Promise(r => setTimeout(r, wait));
      continue;
    }
    try {
      const msg = await chat(ready, messages, tools, signal);
      state.used = ready.model;
      return msg;
    } catch (e) {
      if (e.status === 429) { coolUntil.set(ready.model, Date.now() + e.retryAfter * 1000); console.error('[agent]', ready.model, 'rate-limited for', e.retryAfter, 's'); continue; }
      console.error('[agent]', String(e.message).slice(0, 300));
      if (e.status === 404) { cachedModels = null; coolUntil.set(ready.model, Date.now() + 300_000); continue; }
      if (e.status >= 500) { coolUntil.set(ready.model, Date.now() + 30_000); continue; }
      if (e.status === 400 || e.status === 422) { state.skip.add(ready.model); continue; } // this request only
      throw e;
    }
  }
}

// Checks a finding against the data. Returns a list of problems (empty = accepted).
export function verify(f, d) {
  const problems = [];
  const payIds = new Set(d.payments.map(p => p.payment_id));
  const orderIds = new Set(d.orders.map(o => o.order_id));
  const text = `${f.recommended_action || ''} ${f.root_cause || ''}`;
  for (const id of text.match(/pay_[A-Za-z0-9]+/g) || []) if (!payIds.has(id)) problems.push(`${id} does not exist in the payments data.`);
  const knownRefs = new Set(d.payments.map(p => p.order_ref));
  for (const id of new Set(f.recommended_action.match(/\bORD-\d+\b/g) || [])) if (!orderIds.has(id) && !knownRefs.has(id)) problems.push(`Order ${id} does not exist in the order book.`);
  if (f.target_order_id && !orderIds.has(f.target_order_id)) problems.push(`target_order_id ${f.target_order_id} does not exist in the order book.`);
  if (f.action_type === 'link_payment_to_order' && f.target_order_id) {
    const paidBy = d.payments.filter(p => p.order_ref === f.target_order_id && p.status === 'captured' && p.payment_id !== f.target_payment_id);
    if (paidBy.length) problems.push(`Order ${f.target_order_id} is already fully paid by ${paidBy.map(p => p.payment_id).join(', ')}. Linking another payment would hide a double charge.`);
    const o = d.orders.find(x => x.order_id === f.target_order_id), p = d.payments.find(x => x.payment_id === f.target_payment_id);
    if (o && p && Math.abs(o.amount - p.amount) > 100) problems.push(`Amounts differ: order ₹${o.amount / 100} vs payment ₹${p.amount / 100}.`);
  }
  if (f.action_type === 'refund_payment' && f.target_payment_id) {
    const p = d.payments.find(x => x.payment_id === f.target_payment_id);
    if (p && p.status !== 'captured') problems.push(`${p.payment_id} has status "${p.status}", so it can't be refunded.`);
  }
  return problems;
}

// Records the agent would always fetch first. Loading them up front saves 2-3 LLM round
// trips (and most of the free-tier token budget); the agent still uses tools to dig further.
function prefetch(e, T, trace) {
  const calls = [];
  for (const pid of (e.refs.payment_id || '').split('|').filter(Boolean)) calls.push(['get_payment', { payment_id: pid }], ['get_settlement_for_payment', { payment_id: pid }]);
  if (e.refs.order_id) calls.push(['get_order', { order_id: e.refs.order_id }], ['payments_for_order', { order_id: e.refs.order_id }]);
  return calls.map(([tool, args]) => { const result = T[tool](args); trace.push({ tool, args, result, auto: true }); return { tool, args, result }; });
}

const cache = new Map();
const MAX_CACHE = 300;

export async function investigate(exception, data, opts = {}) {
  const key = createHash('sha1').update(JSON.stringify([exception.id, data])).digest('hex');
  if (cache.has(key)) return { ...cache.get(key), cached: true };
  const out = await run(exception, data, opts);
  if (out.mode === 'llm') { if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value); cache.set(key, out); }
  return out;
}

async function run(exception, data, { maxSteps = 8 } = {}) {
  const cfg = config();
  if (!cfg.key) return heuristicInvestigate(exception, data);
  const models = await resolveModels(cfg);
  if (!models.length) return { ...heuristicInvestigate(exception, data), note: 'No usable LLM model found, so this shows the rule-based result.' };
  const state = { models, waitedMs: 0, used: null, skip: new Set() };
  const T = makeTools(data);
  const trace = [];
  const pre = prefetch(exception, T, trace);
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `Exception:\n${JSON.stringify({ type: exception.type, detail: exception.detail, refs: exception.refs, amount_at_risk_rupees: exception.amount_at_risk / 100 })}\n\nAlready fetched:\n${pre.map(p => `${p.tool}(${JSON.stringify(p.args)}) = ${JSON.stringify(p.result)}`).join('\n')}` },
  ];
  const tools = [...TOOL_SCHEMAS, SUBMIT];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 40_000);
  let rejections = 0;
  try {
    for (let step = 0; step < maxSteps; step++) {
      const msg = await chatWithFallback(state, messages, tools, ctrl.signal);
      messages.push({ role: 'assistant', content: msg.content || '', ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) });
      if (!msg.tool_calls?.length) {
        messages.push({ role: 'user', content: 'Call submit_finding now with your diagnosis.' });
        continue;
      }
      for (const tc of msg.tool_calls) {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* keep empty */ }
        if (tc.function.name === 'submit_finding') {
          args.confidence = Math.max(0, Math.min(1, Number(args.confidence) || 0));
          if (!ACTIONS.includes(args.action_type)) args.action_type = 'verify_manually';
          const problems = verify(args, data);
          if (problems.length && rejections < 2) {
            rejections++;
            trace.push({ tool: 'verifier', args: { action_type: args.action_type, target_order_id: args.target_order_id, target_payment_id: args.target_payment_id }, result: { rejected: true, problems } });
            messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ rejected: true, problems, instruction: 'Re-check the evidence and submit a corrected finding.' }) });
            continue;
          }
          if (rejections) trace.push({ tool: 'verifier', args: {}, result: problems.length ? { accepted: false, problems } : { accepted: true } });
          if (problems.length) { args.confidence = Math.min(args.confidence, 0.4); args.evidence = [...(args.evidence || []), ...problems.map(p => `⚠ ${p}`)]; }
          return { mode: 'llm', model: state.used, trace, finding: { draft_message: '', evidence: [], ...args } };
        }
        const fn = T[tc.function.name];
        const result = fn ? fn(args) : { error: `unknown tool ${tc.function.name}` };
        trace.push({ tool: tc.function.name, args, result });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 4000) });
      }
    }
    const fb = heuristicInvestigate(exception, data);
    return { ...fb, mode: 'rules', note: 'Agent hit its step limit, so this shows the rule-based result.', trace: [...trace, ...fb.trace] };
  } catch (e) {
    console.error('[agent]', e.status || '', String(e.message || e).slice(0, 500));
    const fb = heuristicInvestigate(exception, data);
    return { ...fb, note: `LLM unavailable (${e.status === 429 ? 'free-tier rate limit' : e.name === 'AbortError' ? 'timeout' : 'error'}), so this shows the rule-based result.` };
  } finally {
    clearTimeout(timer);
  }
}
