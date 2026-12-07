// Reconciliation engine: shared by the browser UI and the serverless agent.
// Pure functions, no dependencies. All money is handled in paise (integers).

// ---------- CSV ----------
export function parseCSV(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim().toLowerCase().replace(/[\s.]+/g, '_'));
  return rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

export function toCSV(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const esc = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n');
}

// ---------- Normalisation (accepts common Razorpay / spreadsheet header variants) ----------
const pick = (r, ...keys) => { for (const k of keys) if (r[k] !== undefined && r[k] !== '') return r[k]; return ''; };
export const toPaise = v => { const n = parseFloat(String(v).replace(/[₹,\s]/g, '')); return Number.isFinite(n) ? Math.round(n * 100) : 0; };
export const rupees = p => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = v => { const d = new Date(v); return isNaN(d) ? null : d; };
const email = v => String(v || '').trim().toLowerCase();

export function normalize({ orders = [], payments = [], settlements = [] }) {
  return {
    normalized: true,
    orders: orders.map(r => ({
      order_id: pick(r, 'order_id', 'id', 'receipt', 'invoice_id'),
      date: pick(r, 'date', 'created_at', 'order_date'),
      email: email(pick(r, 'customer_email', 'email')),
      customer: pick(r, 'customer', 'customer_name', 'name'),
      amount: toPaise(pick(r, 'amount', 'total', 'order_amount')),
      status: pick(r, 'status', 'payment_status').toLowerCase() || 'pending',
    })).filter(o => o.order_id),
    payments: payments.map(r => ({
      payment_id: pick(r, 'payment_id', 'id', 'entity_id'),
      order_ref: pick(r, 'order_ref', 'receipt', 'notes_order_id', 'merchant_order_id', 'order_receipt'),
      amount: toPaise(pick(r, 'amount')),
      fee: toPaise(pick(r, 'fee', 'fees')),
      tax: toPaise(pick(r, 'tax', 'gst')),
      status: pick(r, 'status').toLowerCase(),
      method: pick(r, 'method'),
      email: email(pick(r, 'email', 'customer_email')),
      created_at: pick(r, 'created_at', 'date'),
    })).filter(p => p.payment_id),
    settlements: settlements.map(r => ({
      settlement_id: pick(r, 'settlement_id'),
      payment_id: pick(r, 'payment_id', 'entity_id'),
      credit: toPaise(pick(r, 'credit', 'amount', 'net_amount')),
      utr: pick(r, 'utr', 'settlement_utr'),
      settled_at: pick(r, 'settled_at', 'date'),
    })).filter(s => s.payment_id),
  };
}

// ---------- Deterministic reconciliation ----------
export const TYPES = {
  PAID_NO_PAYMENT: { sev: 'high', label: 'Marked paid, no payment found' },
  ORPHAN_PAYMENT: { sev: 'high', label: 'Payment with no matching order' },
  DUPLICATE_PAYMENT: { sev: 'high', label: 'Customer charged twice' },
  PENDING_BUT_PAID: { sev: 'high', label: 'Paid, but order still pending' },
  AMOUNT_MISMATCH: { sev: 'medium', label: 'Paid amount ≠ order amount' },
  REFUNDED_BUT_PAID: { sev: 'medium', label: 'Refunded, but order still paid' },
  UNSETTLED: { sev: 'medium', label: 'Captured but not settled' },
  SHORT_SETTLEMENT: { sev: 'medium', label: 'Settled less than expected' },
  UNKNOWN_SETTLEMENT: { sev: 'low', label: 'Settlement for unknown payment' },
};

export function reconcile(raw, { asOf = new Date(), settlementDays = 3 } = {}) {
  const d = raw.normalized ? raw : normalize(raw);
  const asOfD = new Date(asOf);
  const ordersById = new Map(d.orders.map(o => [o.order_id, o]));
  const payById = new Map(d.payments.map(p => [p.payment_id, p]));
  const setByPay = new Map(d.settlements.map(s => [s.payment_id, s]));
  const payByOrder = new Map();
  for (const p of d.payments) {
    if (!p.order_ref || !ordersById.has(p.order_ref)) continue;
    if (!payByOrder.has(p.order_ref)) payByOrder.set(p.order_ref, []);
    payByOrder.get(p.order_ref).push(p);
  }

  const ex = [];
  const add = (type, refs, amount, detail) =>
    ex.push({ id: `${type}:${refs.order_id || ''}:${refs.payment_id || ''}:${refs.settlement_id || ''}`, type, severity: TYPES[type].sev, title: TYPES[type].label, refs, amount_at_risk: amount, detail });

  let matched = 0;
  for (const o of d.orders) {
    const ps = payByOrder.get(o.order_id) || [];
    const captured = ps.filter(p => p.status === 'captured');
    const refunded = ps.filter(p => p.status === 'refunded');
    const sum = captured.reduce((a, p) => a + p.amount, 0);
    if (o.status === 'cancelled') continue;
    if (o.status === 'paid') {
      if (!captured.length && refunded.length) add('REFUNDED_BUT_PAID', { order_id: o.order_id, payment_id: refunded[0].payment_id }, o.amount, `Order ${o.order_id} is marked paid but its payment ${refunded[0].payment_id} was refunded.`);
      else if (!captured.length) add('PAID_NO_PAYMENT', { order_id: o.order_id }, o.amount, `Order ${o.order_id} (${rupees(o.amount)}) is marked paid but no captured payment references it.`);
      else if (captured.length > 1) add('DUPLICATE_PAYMENT', { order_id: o.order_id, payment_id: captured.map(p => p.payment_id).join('|') }, sum - o.amount, `Order ${o.order_id} has ${captured.length} captured payments totalling ${rupees(sum)} for an order of ${rupees(o.amount)}.`);
      else if (sum !== o.amount) add('AMOUNT_MISMATCH', { order_id: o.order_id, payment_id: captured[0].payment_id }, Math.abs(o.amount - sum), `Order ${o.order_id} is ${rupees(o.amount)} but payment ${captured[0].payment_id} captured ${rupees(sum)}.`);
      else matched++;
    } else if (captured.length) {
      add('PENDING_BUT_PAID', { order_id: o.order_id, payment_id: captured[0].payment_id }, sum, `Order ${o.order_id} is "${o.status}" but payment ${captured[0].payment_id} captured ${rupees(sum)}. The customer has paid and may be waiting.`);
    }
  }

  for (const p of d.payments) {
    if (p.status !== 'captured') continue;
    if (!p.order_ref || !ordersById.has(p.order_ref))
      add('ORPHAN_PAYMENT', { payment_id: p.payment_id }, p.amount, `Payment ${p.payment_id} (${rupees(p.amount)}, ${p.email || 'no email'}) has ${p.order_ref ? `order_ref "${p.order_ref}" which doesn't exist` : 'no order reference'}.`);
    const s = setByPay.get(p.payment_id);
    const created = day(p.created_at);
    if (!s) {
      if (created && (asOfD - created) / 864e5 > settlementDays)
        add('UNSETTLED', { payment_id: p.payment_id, order_id: p.order_ref }, p.amount, `Payment ${p.payment_id} was captured ${Math.floor((asOfD - created) / 864e5)} days ago and has no settlement (expected T+${settlementDays}).`);
    } else {
      const expected = p.amount - p.fee - p.tax;
      if (Math.abs(s.credit - expected) > 100)
        add('SHORT_SETTLEMENT', { payment_id: p.payment_id, settlement_id: s.settlement_id, order_id: p.order_ref }, expected - s.credit, `Payment ${p.payment_id}: expected credit ${rupees(expected)} (amount − fee − tax) but settlement ${s.settlement_id} credited ${rupees(s.credit)}.`);
    }
  }
  for (const s of d.settlements)
    if (!payById.has(s.payment_id)) add('UNKNOWN_SETTLEMENT', { settlement_id: s.settlement_id, payment_id: s.payment_id }, s.credit, `Settlement ${s.settlement_id} credits ${rupees(s.credit)} for payment ${s.payment_id}, which is not in the payments export.`);

  const order = { high: 0, medium: 1, low: 2 };
  ex.sort((a, b) => order[a.severity] - order[b.severity] || b.amount_at_risk - a.amount_at_risk);
  return {
    data: d,
    exceptions: ex,
    summary: {
      orders: d.orders.length, payments: d.payments.length, settlements: d.settlements.length,
      matched, exceptions: ex.length,
      at_risk: ex.reduce((a, e) => a + Math.max(0, e.amount_at_risk), 0),
      gross: d.payments.filter(p => p.status === 'captured').reduce((a, p) => a + p.amount, 0),
    },
  };
}

// ---------- Agent tools (operate on normalised data) ----------
const within = (a, b, days) => { const x = day(a), y = day(b); return x && y && Math.abs(x - y) / 864e5 <= days; };
const fmtO = o => o && { ...o, amount: o.amount / 100 };
const fmtP = p => p && { ...p, amount: p.amount / 100, fee: p.fee / 100, tax: p.tax / 100 };
const fmtS = s => s && { ...s, credit: s.credit / 100 };

export function makeTools(d) {
  const orderIds = new Set(d.orders.map(o => o.order_id));
  return {
    get_order: ({ order_id }) => {
      const o = d.orders.find(x => x.order_id === order_id);
      if (!o) return { error: 'not found' };
      const paid_by = d.payments.filter(p => p.order_ref === order_id && p.status === 'captured').map(p => p.payment_id);
      return { ...fmtO(o), paid_by };
    },
    get_payment: ({ payment_id }) => fmtP(d.payments.find(p => p.payment_id === payment_id)) || { error: 'not found' },
    get_settlement_for_payment: ({ payment_id }) => fmtS(d.settlements.find(s => s.payment_id === payment_id)) || { error: 'no settlement row for this payment' },
    payments_for_order: ({ order_id }) => d.payments.filter(p => p.order_ref === order_id).map(fmtP),
    search_payments: ({ email: e, amount, near_date, days = 2, unlinked_only = false, status }) =>
      d.payments.filter(p =>
        (!e || p.email === String(e).toLowerCase()) &&
        (amount == null || Math.abs(p.amount - Math.round(amount * 100)) <= 100) &&
        (!near_date || within(p.created_at, near_date, days)) &&
        (!status || p.status === status) &&
        (!unlinked_only || !p.order_ref || !orderIds.has(p.order_ref))).slice(0, 10).map(fmtP),
    search_orders: ({ email: e, amount, near_date, days = 3, status }) =>
      d.orders.filter(o =>
        (!e || o.email === String(e).toLowerCase()) &&
        (amount == null || Math.abs(o.amount - Math.round(amount * 100)) <= 100) &&
        (!near_date || within(o.date, near_date, days)) &&
        (!status || o.status === status)).slice(0, 10).map(o => ({ ...fmtO(o), paid_by: d.payments.filter(p => p.order_ref === o.order_id && p.status === 'captured').map(p => p.payment_id) })),
    settlement_batch: ({ settlement_id }) => {
      const rows = d.settlements.filter(s => s.settlement_id === settlement_id);
      return { settlement_id, rows: rows.length, total_credit: rows.reduce((a, s) => a + s.credit, 0) / 100, items: rows.slice(0, 20).map(fmtS) };
    },
  };
}

export const TOOL_SCHEMAS = [
  ['get_order', 'Fetch one order from the merchant\'s books by order_id. paid_by lists captured payments referencing it.', { order_id: { type: 'string' } }, ['order_id']],
  ['get_payment', 'Fetch one Razorpay payment by payment_id.', { payment_id: { type: 'string' } }, ['payment_id']],
  ['get_settlement_for_payment', 'Fetch the settlement row for a payment, if any.', { payment_id: { type: 'string' } }, ['payment_id']],
  ['payments_for_order', 'All payments (any status) whose order_ref is this order_id.', { order_id: { type: 'string' } }, ['order_id']],
  ['search_payments', 'Search payments by customer email, amount in rupees (±₹1), and/or date window. Use unlinked_only to find payments not tied to a known order.', { email: { type: 'string' }, amount: { type: 'number' }, near_date: { type: 'string' }, days: { type: 'number' }, unlinked_only: { type: 'boolean' }, status: { type: 'string', enum: ['captured', 'failed', 'refunded', 'authorized'] } }, []],
  ['search_orders', 'Search orders by customer email, amount in rupees (±₹1), date window and/or status.', { email: { type: 'string' }, amount: { type: 'number' }, near_date: { type: 'string' }, days: { type: 'number' }, status: { type: 'string' } }, []],
  ['settlement_batch', 'Summarise all rows in a settlement batch (useful to spot refund/chargeback adjustments).', { settlement_id: { type: 'string' } }, ['settlement_id']],
].map(([name, description, properties, required]) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } }));

export const ACTIONS = ['link_payment_to_order', 'refund_payment', 'request_balance', 'update_order_status', 'raise_razorpay_ticket', 'contact_customer', 'verify_manually', 'no_action'];

// ---------- Rule-based investigator (runs when no LLM key is configured) ----------
export function heuristicInvestigate(e, d) {
  const T = makeTools(d), trace = [];
  const call = (tool, args) => { const result = T[tool](args); trace.push({ tool, args, result }); return result; };
  const f = (root_cause, recommended_action, action_type, confidence, draft_message = '', evidence = []) => ({ root_cause, recommended_action, action_type, confidence, draft_message, evidence });
  const r = e.refs;
  let finding;
  switch (e.type) {
    case 'PAID_NO_PAYMENT': {
      const o = call('get_order', { order_id: r.order_id });
      const cand = call('search_payments', { email: o.email, amount: o.amount, near_date: o.date, days: 2, unlinked_only: true, status: 'captured' });
      if (cand.length === 1) { finding = f(`Payment ${cand[0].payment_id} from the same customer for the same amount was captured without an order reference.`, `Link ${cand[0].payment_id} to ${o.order_id} (and add the receipt to future Razorpay orders so this doesn't recur).`, 'link_payment_to_order', 0.9, '', [`Same email ${o.email}`, `Same amount ₹${o.amount}`, `Within 2 days`]); break; }
      const failed = call('payments_for_order', { order_id: r.order_id }).filter(p => p.status === 'failed');
      if (failed.length) { finding = f(`The only payment attempt (${failed[0].payment_id}) failed, but the order was marked paid anyway, probably on the redirect rather than the webhook.`, 'Hold fulfilment, mark the order pending and send the customer a fresh payment link. Switch order status updates to the payment.captured webhook.', 'update_order_status', 0.85, `Hi ${o.customer || 'there'}, your payment for order ${o.order_id} didn't go through. Here's a fresh link to complete it: <payment link>. Sorry for the trouble!`, [`${failed[0].payment_id} status=failed`]); break; }
      finding = f('No payment matches by reference, email or amount. The order may have been paid off-platform (cash/UPI to bank) or marked paid by mistake.', 'Check the bank statement for an off-platform credit. If there is none, revert the order to pending.', 'verify_manually', 0.5, '', ['No candidate payments found']);
      break;
    }
    case 'ORPHAN_PAYMENT': {
      const p = call('get_payment', { payment_id: r.payment_id });
      const cand = call('search_orders', { email: p.email, amount: p.amount, near_date: p.created_at, days: 3 });
      if (cand.length === 1) {
        const already = call('payments_for_order', { order_id: cand[0].order_id }).filter(x => x.status === 'captured' && x.payment_id !== p.payment_id);
        if (already.length) { finding = f(`Matches order ${cand[0].order_id} (same customer and amount${p.order_ref ? `, and "${p.order_ref}" looks like a typo of it` : ''}), but that order was already paid by ${already[0].payment_id}. The customer paid twice.`, `Refund ${p.payment_id} (₹${p.amount}).`, 'refund_payment', 0.85, `Hi, it looks like you paid twice for order ${cand[0].order_id}. We've refunded the extra ₹${p.amount} (ref ${p.payment_id}). It should reach you in 5–7 working days.`, [`${already[0].payment_id} already captured for ${cand[0].order_id}`, `email ${p.email}`, `amount ₹${p.amount}`]); break; }
        finding = f(`Matches order ${cand[0].order_id}: same customer, amount and date. The receipt was missing or mistyped on the Razorpay order.`, `Link ${p.payment_id} to ${cand[0].order_id}${cand[0].status !== 'paid' ? ' and mark it paid' : ''}.`, 'link_payment_to_order', 0.9, '', [`email ${p.email}`, `amount ₹${p.amount}`]); break;
      }
      if (cand.length > 1) { finding = f(`${cand.length} orders could match this payment, so it can't be decided automatically.`, `Ask the customer which order this payment was for: ${cand.map(c => c.order_id).join(', ')}.`, 'contact_customer', 0.5, `Hi, we received ₹${p.amount} from you (ref ${p.payment_id}). Could you confirm which order this was for?`); break; }
      const byEmail = call('search_orders', { email: p.email });
      finding = byEmail.length
        ? f(`The customer has orders, but none for ₹${p.amount}. This may be a partial or advance payment.`, `Confirm with the customer. Possible orders: ${byEmail.map(o => o.order_id).join(', ')}.`, 'contact_customer', 0.55, `Hi, we received ₹${p.amount} from you (ref ${p.payment_id}) but couldn't match it to an order. Could you tell us what it was for?`)
        : f('Money was received from a customer with no order on record.', 'Contact the customer. If no order exists, refund the payment.', 'refund_payment', 0.6, `Hi, we received ₹${p.amount} (ref ${p.payment_id}) but can't find a matching order. Could you confirm what it was for? If it was a mistake we'll refund it right away.`);
      break;
    }
    case 'DUPLICATE_PAYMENT': {
      const ps = call('payments_for_order', { order_id: r.order_id }).filter(p => p.status === 'captured');
      const extra = ps.slice(1);
      finding = f(`The customer was charged ${ps.length} times for one order, probably from a double click or a retry after a timeout.`, `Refund ${extra.map(p => p.payment_id).join(', ')} (₹${extra.reduce((a, p) => a + p.amount, 0)}).`, 'refund_payment', 0.92, `Hi, you were charged twice for order ${r.order_id}. We've refunded the extra ₹${extra.reduce((a, p) => a + p.amount, 0)}. It should reach you in 5–7 working days.`, ps.map(p => `${p.payment_id} @ ${p.created_at}`));
      break;
    }
    case 'AMOUNT_MISMATCH': {
      const o = call('get_order', { order_id: r.order_id }); const p = call('get_payment', { payment_id: r.payment_id });
      const diff = +(o.amount - p.amount).toFixed(2);
      finding = diff > 0
        ? f(`The customer paid ₹${p.amount} against ₹${o.amount}, leaving ₹${diff} short (a partial payment, or the order was edited after the link was sent).`, `Request the balance of ₹${diff} with a new payment link.`, 'request_balance', 0.8, `Hi ${o.customer || ''}, thanks for your payment for order ${o.order_id}. ₹${diff} is still due. Here's a link for the balance: <payment link>.`)
        : f(`The customer overpaid by ₹${-diff}.`, `Refund ₹${-diff} from ${p.payment_id} (partial refund).`, 'refund_payment', 0.8, `Hi ${o.customer || ''}, you paid ₹${-diff} more than your order total. We've refunded the difference.`);
      break;
    }
    case 'PENDING_BUT_PAID': {
      const o = call('get_order', { order_id: r.order_id }); call('get_payment', { payment_id: r.payment_id });
      finding = f('The payment was captured but the order never got updated, most likely a missed or failed webhook.', `Mark ${o.order_id} as paid and fulfil it. Check the payment.captured webhook delivery logs.`, 'update_order_status', 0.9, `Hi ${o.customer || ''}, we've received your payment for order ${o.order_id}. It's being processed now. Sorry for the delay!`);
      break;
    }
    case 'REFUNDED_BUT_PAID':
      call('get_order', { order_id: r.order_id }); call('get_payment', { payment_id: r.payment_id });
      finding = f('The payment was refunded but the order still shows paid, so revenue is overstated.', `Mark ${r.order_id} as refunded/cancelled and check whether goods were already shipped.`, 'update_order_status', 0.88);
      break;
    case 'UNSETTLED': {
      const p = call('get_payment', { payment_id: r.payment_id }); call('get_settlement_for_payment', { payment_id: r.payment_id });
      finding = f(`Captured on ${p.created_at.slice(0, 10)} but missing from settlements past the T+3 window. It may be on hold (risk review or KYC) or in a later batch.`, `Check the payment's settlement status in the Razorpay Dashboard. If it's still pending, raise a support ticket citing ${p.payment_id}.`, 'raise_razorpay_ticket', 0.7, `Hello Razorpay Support, payment ${p.payment_id} (₹${p.amount}) was captured on ${p.created_at.slice(0, 10)} and hasn't been settled yet. Could you share the reason and the expected settlement date?`);
      break;
    }
    case 'SHORT_SETTLEMENT': {
      const p = call('get_payment', { payment_id: r.payment_id }); const s = call('get_settlement_for_payment', { payment_id: r.payment_id });
      const b = call('settlement_batch', { settlement_id: r.settlement_id });
      const gap = +(p.amount - p.fee - p.tax - s.credit).toFixed(2);
      finding = f(`₹${gap} less was credited than amount − fee − tax. Possible causes: an unreported fee change, a refund or chargeback adjusted against this payment, or a fee charged twice.`, `Raise a ticket with Razorpay quoting ${p.payment_id} and UTR ${s.utr}, asking for the deduction breakup.`, 'raise_razorpay_ticket', 0.7, `Hello Razorpay Support, for payment ${p.payment_id} (₹${p.amount}, fee ₹${p.fee}, tax ₹${p.tax}) we expected ₹${(p.amount - p.fee - p.tax).toFixed(2)} but received ₹${s.credit} in settlement ${s.settlement_id} (UTR ${s.utr}). Could you share the breakup of the ₹${gap} difference?`, [`batch has ${b.rows} rows`]);
      break;
    }
    default:
      finding = f('A settlement references a payment missing from the payments export, probably because the export\'s date range is too narrow.', 'Re-export payments with a wider date range and re-run.', 'verify_manually', 0.6);
  }
  return { mode: 'rules', trace, finding };
}
