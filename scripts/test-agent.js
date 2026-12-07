// Exercises the LLM tool loop against a scripted fake model (no network, no key needed).
import { generateSample } from '../lib/sample.js';
import { reconcile } from '../lib/engine.js';
process.env.LLM_API_KEY = 'fake';
process.env.LLM_MODEL = 'fake-model'; delete process.env.GEMINI_API_KEY;
const { investigate } = await import('../lib/agent.js');
const s = generateSample();
const r = reconcile(s, { asOf: s.asOf + 'T23:59:00+05:30' });
const e = r.exceptions.find(x => x.type === 'ORPHAN_PAYMENT');
let n = 0;
const script = [
  { tool_calls: [{ id: 'a', type: 'function', function: { name: 'get_payment', arguments: JSON.stringify({ payment_id: e.refs.payment_id }) } }] },
  { tool_calls: [{ id: 'b', type: 'function', function: { name: 'search_orders', arguments: '{"email":"x@y.z"}' } }] },
  { tool_calls: [{ id: 'c', type: 'function', function: { name: 'submit_finding', arguments: JSON.stringify({ root_cause: 'test', recommended_action: 'do x', action_type: 'refund_payment', confidence: 1.4, evidence: ['e'] }) } }] },
];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  if (n > 0) console.log('  tool result seen by model:', body.messages.at(-1).content.slice(0, 80));
  return { ok: true, json: async () => ({ choices: [{ message: script[n++] }] }) };
};
const out = await investigate(e, r.data);
console.log(JSON.stringify({ mode: out.mode, steps: out.trace.map(t => t.tool), finding: out.finding }, null, 1));
// rate-limit fallback
globalThis.fetch = async () => ({ ok: false, status: 429, text: async () => 'rate limited' });
const fb = await investigate(r.exceptions.find(x => x.type === 'SHORT_SETTLEMENT'), r.data);
console.log('fallback:', fb.mode, '|', fb.note);
