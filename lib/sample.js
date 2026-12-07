// Generates a realistic month of D2C store data with planted reconciliation problems.
// Seeded, so the demo is identical every time.

function rng(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

const FIRST = ['Aarav', 'Priya', 'Rohan', 'Ananya', 'Vikram', 'Sneha', 'Arjun', 'Kavya', 'Rahul', 'Meera', 'Ishaan', 'Diya', 'Karan', 'Nisha', 'Aditya', 'Pooja', 'Siddharth', 'Riya', 'Varun', 'Tanvi'];
const LAST = ['Sharma', 'Iyer', 'Patel', 'Reddy', 'Nair', 'Gupta', 'Singh', 'Menon', 'Das', 'Kulkarni'];
const PRICES = [499, 799, 1299, 1499, 1999, 2499, 3499, 4999];
const METHODS = ['upi', 'upi', 'upi', 'card', 'netbanking', 'wallet'];

export function generateSample(asOf = '2026-11-30') {
  const r = rng(42);
  const pickA = a => a[Math.floor(r() * a.length)];
  const end = new Date(asOf + 'T18:00:00+05:30');
  const iso = d => d.toISOString().replace('.000Z', 'Z');
  const orders = [], payments = [], settlements = [];
  const AL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const payId = () => 'pay_' + Array.from({ length: 14 }, () => AL[Math.floor(r() * AL.length)]).join('');
  const setId = d => 'setl_' + d.toISOString().slice(0, 10).replace(/-/g, '');
  const fee = a => Math.round(a * 0.02 * 100) / 100, tax = a => Math.round(fee(a) * 0.18 * 100) / 100;

  const N = 64;
  for (let i = 0; i < N; i++) {
    const f = pickA(FIRST), l = pickA(LAST);
    const date = new Date(end - (30 - (i * 30) / N) * 864e5 - r() * 36e5 * 8);
    orders.push({ order_id: `ORD-${1001 + i}`, date: iso(date), customer: `${f} ${l}`, customer_email: `${f}.${l}${i % 7}@gmail.com`.toLowerCase(), amount: pickA(PRICES), status: 'paid' });
  }

  const pay = (o, extra = {}) => {
    const created = new Date(new Date(o.date).getTime() + 60e3 * (1 + r() * 5));
    const p = { payment_id: payId(), order_ref: o.order_id, amount: o.amount, fee: fee(o.amount), tax: tax(o.amount), status: 'captured', method: pickA(METHODS), email: o.customer_email, created_at: iso(created), ...extra };
    payments.push(p);
    return p;
  };
  const settle = (p, extra = {}) => {
    const sd = new Date(new Date(p.created_at).getTime() + 2 * 864e5);
    sd.setUTCHours(6, 30, 0, 0);
    if (sd > end) return;
    settlements.push({ settlement_id: setId(sd), payment_id: p.payment_id, credit: +(p.amount - p.fee - p.tax).toFixed(2), utr: 'UTIB' + sd.toISOString().slice(2, 10).replace(/-/g, '') + String(Math.floor(r() * 1e6)).padStart(6, '0'), settled_at: iso(sd), ...extra });
  };

  // Planted problems, keyed by order index
  const plant = {
    3: 'orphan_link', 9: 'failed_marked_paid', 14: 'duplicate', 20: 'partial', 26: 'webhook_missed',
    31: 'refunded', 37: 'unsettled', 43: 'short_settle', 49: 'offline', 55: 'overpaid', 58: 'duplicate',
  };
  orders.forEach((o, i) => {
    const kind = plant[i];
    if (kind === 'orphan_link') { const p = pay(o, { order_ref: '' }); settle(p); return; }
    if (kind === 'failed_marked_paid') { pay(o, { status: 'failed', fee: 0, tax: 0 }); return; }
    if (kind === 'duplicate') { const a = pay(o); settle(a); const b = pay(o); b.created_at = iso(new Date(new Date(a.created_at).getTime() + 47e3)); settle(b); return; }
    if (kind === 'partial') { const p = pay(o, { amount: o.amount - 500 }); p.fee = fee(p.amount); p.tax = tax(p.amount); settle(p); return; }
    if (kind === 'webhook_missed') { o.status = 'pending'; const p = pay(o); settle(p); return; }
    if (kind === 'refunded') { pay(o, { status: 'refunded' }); return; }
    if (kind === 'unsettled') { pay(o); return; }
    if (kind === 'short_settle') { const p = pay(o); settle(p, { credit: +(p.amount - p.fee - p.tax - 250).toFixed(2) }); return; }
    if (kind === 'offline') return;
    if (kind === 'overpaid') { const p = pay(o, { amount: o.amount + 200 }); p.fee = fee(p.amount); p.tax = tax(p.amount); settle(p); return; }
    const p = pay(o); settle(p);
  });
  // A stray payment with a typo'd receipt: the customer paid again for an order that was already paid
  const o = orders[40];
  const stray = { payment_id: payId(), order_ref: 'ORD-10411', amount: o.amount, fee: fee(o.amount), tax: tax(o.amount), status: 'captured', method: 'upi', email: o.customer_email, created_at: iso(new Date(new Date(o.date).getTime() + 864e5 + 2 * 36e5)) };
  payments.push(stray); settle(stray);
  // A couple of normal pending orders with no payment (not a problem)
  orders.push({ order_id: `ORD-${1001 + N}`, date: iso(new Date(end - 864e5)), customer: 'Neha Joshi', customer_email: 'neha.joshi@gmail.com', amount: 999, status: 'pending' });
  orders.push({ order_id: `ORD-${1002 + N}`, date: iso(new Date(end - 2 * 864e5)), customer: 'Manoj Rao', customer_email: 'manoj.rao@gmail.com', amount: 1499, status: 'cancelled' });
  payments.sort((a, b) => a.created_at.localeCompare(b.created_at));
  return { orders, payments, settlements, asOf };
}
