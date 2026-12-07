# Recon Agent

**Live demo: https://recon-agent-ai.vercel.app** (click "Try it with sample data")

**An AI agent that reconciles a Razorpay merchant's books, then investigates every mismatch and tells you how to fix it.**

Every month, D2C founders and finance teams export three files (their order book, the Razorpay payments report and the settlement report) and spend hours in spreadsheets working out why the numbers don't tie. Recon Agent does it in seconds:

1. **Deterministic matcher (in the browser):** matches orders ↔ payments ↔ settlements to the paisa and flags nine kinds of exception: marked-paid-but-unpaid, orphan payments, double charges, partial or over-payments, missed webhooks, refunds not reflected in the books, unsettled captures past T+3, short settlements, and unknown settlement rows.
2. **Investigation agent (serverless):** an LLM gets read-only tools over the data (`get_order`, `get_payment`, `search_payments`, `search_orders`, `payments_for_order`, `get_settlement_for_payment`, `settlement_batch`) and runs a tool-calling loop until it can submit a structured finding: root cause, action type, exact fix, confidence, evidence and a ready-to-send message for the customer or Razorpay support.

The sample dataset hides 11 realistic problems. One of them is a payment whose receipt was typo'd (`ORD-10411`). The agent finds the real order by email and amount, sees that it was *already paid*, and concludes the customer paid twice, so it drafts the refund.

## Why it's built this way
- **Matching is code, not AI.** It's exact, fast, free and auditable. The LLM is used only where judgement is needed: connecting evidence across records.
- **The agent can't hallucinate IDs.** It only sees what tools return, and its output is schema-constrained through a `submit_finding` tool.
- **A verifier checks every finding before it's shown.** IDs must exist, and a payment can't be linked to an order that's already paid (that would hide a double charge). Rejected findings go back to the agent with the reason. In testing this caught a real mistake: the model saw the typo'd receipt and wanted to *link* the payment, the verifier pointed out the order was already paid, and the agent corrected itself to *refund*.
- **Built for free-tier limits.** Records the agent always needs are preloaded (saving 2–3 LLM round trips). On a rate limit it waits the few seconds the provider asks, then falls back to the next free model. Repeat investigations are cached.
- **It never breaks the demo.** With no API key, or when it hits a free-tier rate limit, a rule-based investigator produces the same shape of answer.
- **Costs ₹0.** Static site plus one Vercel function on the Hobby plan, with any OpenAI-compatible free-tier LLM.

## Run locally
```bash
node scripts/dev.js            # http://localhost:3000 (rule-based mode)
LLM_API_KEY=... node scripts/dev.js   # agent mode
node scripts/test.js && node scripts/test-agent.js
```

## Configure the LLM (all free tiers)
| Provider | `LLM_BASE_URL` | `LLM_MODEL` |
|---|---|---|
| Groq (default) | `https://api.groq.com/openai/v1` | auto-picked from `/models` (e.g. `openai/gpt-oss-120b`) |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.5-flash` |

Set `LLM_API_KEY` (and optionally the other two) as environment variables in Vercel. If `LLM_MODEL` is unset, the server lists the provider's models and picks the strongest tool-calling one, so a retired free-tier model never breaks the app.

## With 10 more hours
Pull data straight from the Razorpay API (Payments, Settlements Recon) instead of CSVs, one-click actions (refund, payment link, order update) behind human approval, learn merchant-specific patterns across months, and stream the agent's steps live.
