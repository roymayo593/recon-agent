// Checks history is adapted when a conversation moves between providers.
process.env.LLM_API_KEY = 'g'; process.env.GEMINI_API_KEY = 'm'; process.env.LLM_MODEL = 'groq-m'; process.env.GEMINI_MODEL = 'gem-m';
const { investigate } = await import('../lib/agent.js');
const { generateSample } = await import('../lib/sample.js'); const { reconcile } = await import('../lib/engine.js');
const s = generateSample(); const r = reconcile(s, { asOf: s.asOf + 'T23:59:59+05:30' });
const e = r.exceptions.find(x => x.type === 'PENDING_BUT_PAID');
let call = 0;
globalThis.fetch = async (url, init) => {
  const b = JSON.parse(init.body); call++;
  if (call === 1) return { ok: true, json: async () => ({ choices: [{ message: { content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'search_orders', arguments: '{"status":"pending"}' } }] } }] }) };
  if (call === 2) return { ok: false, status: 429, text: async () => 'try again in 9s', headers: { get: () => null } };
  const tc = b.messages.find(m => m.tool_calls)?.tool_calls[0];
  console.log('call', call, 'to', b.model, 'signature on history:', tc?.extra_content?.google?.thought_signature || 'none');
  return { ok: true, json: async () => ({ choices: [{ message: { content: '', tool_calls: [{ id: 't2', type: 'function', function: { name: 'submit_finding', arguments: JSON.stringify({ root_cause: 'x', recommended_action: 'Mark ORD-1027 paid', action_type: 'update_order_status', confidence: 0.9, evidence: [] }) } }] } }] }) };
};
const out = await investigate(e, r.data);
console.log('result:', out.mode, out.model);
