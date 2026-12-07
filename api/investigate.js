import { investigate, config, resolveModels, modelNames } from '../lib/agent.js';

const MAX_ROWS = 20000;

export default async function handler(req, res) {
  if (req.method === 'GET') {
    const c = config();
    const models = modelNames(c.key ? await resolveModels(c) : []);
    return res.status(200).json({ llm: models.length > 0, model: models[0] || null, fallbacks: models.slice(1) });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const { exception, data } = body;
  if (!exception?.type || !data?.orders || !data?.payments || !data?.settlements)
    return res.status(400).json({ error: 'expected { exception, data: { orders, payments, settlements } }' });
  if (data.orders.length + data.payments.length + data.settlements.length > MAX_ROWS)
    return res.status(413).json({ error: `demo limit is ${MAX_ROWS} rows` });
  try {
    res.status(200).json(await investigate(exception, data));
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
}
