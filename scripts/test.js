import { generateSample } from '../lib/sample.js';
import { reconcile, normalize, heuristicInvestigate, parseCSV, toCSV, rupees } from '../lib/engine.js';
const s = generateSample();
// round-trip through CSV to test parsing + normalisation
const raw = { orders: parseCSV(toCSV(s.orders)), payments: parseCSV(toCSV(s.payments)), settlements: parseCSV(toCSV(s.settlements)) };
const r = reconcile(raw, { asOf: s.asOf + 'T23:59:00+05:30' });
console.log(r.summary, rupees(r.summary.at_risk));
for (const e of r.exceptions) {
  const inv = heuristicInvestigate(e, r.data);
  console.log(`[${e.severity}] ${e.type} ${JSON.stringify(e.refs)}\n   -> ${inv.finding.action_type} (${inv.finding.confidence}) ${inv.finding.root_cause}`);
}
