import { generateSample } from '../lib/sample.js';
import { reconcile } from '../lib/engine.js';
import { verify } from '../lib/agent.js';
const s = generateSample(); const { data: d } = reconcile(s, { asOf: s.asOf + 'T23:59:59+05:30' });
const stray = d.payments.find(p => p.order_ref === 'ORD-10411');
const cases = {
  'wrong link (already paid)': { action_type: 'link_payment_to_order', target_order_id: 'ORD-1041', target_payment_id: stray.payment_id, recommended_action: `Link ${stray.payment_id} to ORD-1041 (typo ORD-10411).`, root_cause: 'typo' },
  'correct refund': { action_type: 'refund_payment', target_payment_id: stray.payment_id, recommended_action: `Refund ${stray.payment_id}; ORD-1041 already paid.`, root_cause: 'Receipt ORD-10411 is a typo of ORD-1041.' },
  'hallucinated id': { action_type: 'refund_payment', recommended_action: 'Refund pay_FAKE123 for ORD-9999.', root_cause: '' },
};
for (const [k, f] of Object.entries(cases)) console.log(k, '→', verify(f, d));
