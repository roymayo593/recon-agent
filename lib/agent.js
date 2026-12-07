// LLM investigation agent: a tool-calling loop over the merchant's data.
// Works with any OpenAI-compatible endpoint. Defaults target Groq's free tier;
// Google Gemini's free tier works too (see README).
import { makeTools, TOOL_SCHEMAS, ACTIONS, heuristicInvestigate } from './engine.js';

export const config = () => ({
  key: process.env.LLM_API_KEY || '',
  base: (process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
  model: process.env.LLM_MODEL || 'llama-3.3-70b-versatile',
});

const SUBMIT = {
  type: 'function',
  function: {
    name: 'submit_finding',
    description: 'Submit your final diagnosis. Call exactly once, when you have enough evidence.',
    parameters: {
      type: 'object',
      properties: {
        root_cause: { type: 'string', description: 'What actually happened, in 1-2 plain sentences a finance person understands.' },
        recommended_action: { type: 'string', description: 'The concrete next step, naming exact IDs and rupee amounts.' },
        action_type: { type: 'string', enum: ACTIONS },
        confidence: { type: 'number', description: '0 to 1. Lower it when evidence is circumstantial or there are several candidates.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'Short facts from tool results that support the diagnosis.' },
        draft_message: { type: 'string', description: 'If someone must be contacted (customer or Razorpay support), a ready-to-send message. Otherwise empty.' },
      },
      required: ['root_cause', 'recommended_action', 'action_type', 'confidence', 'evidence'],
    },
  },
};

const SYSTEM = `You are a payments reconciliation analyst for an Indian D2C merchant that collects payments through Razorpay.
A deterministic matcher has already compared three sources (the merchant's order book, the Razorpay payments export and the Razorpay settlement report) and flagged one exception. Your job is to investigate it and find the root cause.

How to work:
- Start from the IDs in the exception. Use tools to pull the actual records. Never invent IDs, amounts or dates; only use what tools return.
- Look for the explanation that ties the evidence together. Common causes: payment captured without a receipt/order reference, a typo'd receipt, a double charge from a retry, a partial payment, a webhook that never updated the order, a refund not reflected in the books, a settlement on hold, or a deduction (refund/chargeback/fee) netted from a settlement.
- When a payment has no order, search by customer email and amount near the payment date. When you find a candidate order, check whether it is ALREADY paid by another payment, because that means a double charge.
- Be efficient: usually 2-5 tool calls are enough.
- Amounts in tool results are in rupees (₹).
- Finish by calling submit_finding. Keep the language plain and specific, and include exact IDs and amounts in the action.`;

async function chat(cfg, messages, tools, signal) {
  const res = await fetch(`${cfg.base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({ model: cfg.model, messages, tools, tool_choice: 'auto', temperature: 0.1, max_tokens: 1200 }),
    signal,
  });
  if (!res.ok) {
    const t = await res.text();
    const err = new Error(`LLM ${res.status}: ${t.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return (await res.json()).choices[0].message;
}

export async function investigate(exception, data, { maxSteps = 8 } = {}) {
  const cfg = config();
  if (!cfg.key) return heuristicInvestigate(exception, data);
  const T = makeTools(data);
  const trace = [];
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `Exception flagged by the matcher:\n${JSON.stringify({ type: exception.type, title: exception.title, detail: exception.detail, refs: exception.refs, amount_at_risk_rupees: exception.amount_at_risk / 100 }, null, 2)}` },
  ];
  const tools = [...TOOL_SCHEMAS, SUBMIT];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 50_000);
  try {
    for (let step = 0; step < maxSteps; step++) {
      const msg = await chat(cfg, messages, tools, ctrl.signal);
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
          return { mode: 'llm', model: cfg.model, trace, finding: { draft_message: '', evidence: [], ...args } };
        }
        const fn = T[tc.function.name];
        const result = fn ? fn(args) : { error: `unknown tool ${tc.function.name}` };
        trace.push({ tool: tc.function.name, args, result });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 6000) });
      }
    }
    // Ran out of steps: fall back but keep the trace
    const fb = heuristicInvestigate(exception, data);
    return { ...fb, mode: 'rules', note: 'Agent hit its step limit, so this shows the rule-based result.', trace: [...trace, ...fb.trace] };
  } catch (e) {
    // Rate limit or provider outage: degrade gracefully instead of failing the demo
    const fb = heuristicInvestigate(exception, data);
    return { ...fb, note: `LLM unavailable (${e.status === 429 ? 'free-tier rate limit' : e.name === 'AbortError' ? 'timeout' : 'error'}), so this shows the rule-based result.` };
  } finally {
    clearTimeout(timer);
  }
}
