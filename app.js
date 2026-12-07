import { parseCSV, toCSV, reconcile, rupees, heuristicInvestigate } from '/lib/engine.js';
import { generateSample } from '/lib/sample.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const files = {};
const results = new Map(); // exception id -> investigation
let state = null, selected = null, llm = false;

const sample = generateSample();
$('#asof').value = sample.asOf;

// ---- agent mode ----
fetch('/api/investigate').then(r => r.json()).then(j => {
  llm = j.llm;
  $('#mode').textContent = j.llm ? `AI agent · ${j.model}` : 'Rule-based mode (no LLM key set)';
  $('#mode').classList.toggle('rules', !j.llm);
}).catch(() => { $('#mode').textContent = 'Offline · rule-based mode'; $('#mode').classList.add('rules'); });

// ---- inputs ----
document.querySelectorAll('.drop').forEach(el => {
  const k = el.dataset.k, input = el.querySelector('input');
  const take = async f => { files[k] = parseCSV(await f.text()); el.classList.add('ok'); el.querySelector('.df').textContent = `✓ ${f.name} · ${files[k].length} rows`; $('#run').disabled = !(files.orders && files.payments && files.settlements); };
  input.addEventListener('change', () => input.files[0] && take(input.files[0]));
  el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('over'); });
  el.addEventListener('dragleave', () => el.classList.remove('over'));
  el.addEventListener('drop', e => { e.preventDefault(); el.classList.remove('over'); e.dataTransfer.files[0] && take(e.dataTransfer.files[0]); });
});
document.querySelectorAll('[data-dl]').forEach(a => a.addEventListener('click', e => { e.preventDefault(); download(`${a.dataset.dl}.csv`, toCSV(sample[a.dataset.dl])); }));
$('#sample').addEventListener('click', () => run(sample));
$('#run').addEventListener('click', () => run(files));
$('#all').addEventListener('click', investigateAll);
$('#export').addEventListener('click', exportCSV);

function download(name, text) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })), download: name });
  a.click(); URL.revokeObjectURL(a.href);
}

// ---- reconcile ----
function run(raw) {
  results.clear(); selected = null;
  state = reconcile(raw, { asOf: $('#asof').value + 'T23:59:59+05:30' });
  const s = state.summary;
  $('#results').hidden = false;
  $('#s-orders').textContent = s.orders;
  $('#s-matched').textContent = Math.round((s.matched / Math.max(1, s.orders)) * 100) + '%';
  $('#s-ex').textContent = s.exceptions;
  $('#s-risk').textContent = rupees(s.at_risk).replace('.00', '');
  renderList();
  $('#panel').innerHTML = `<div class="empty">${s.exceptions ? 'Pick an exception to see the agent investigate it.' : '🎉 Everything reconciles. Nothing to investigate.'}</div>`;
  $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderList() {
  $('#exlist').innerHTML = state.exceptions.map(e => {
    const r = results.get(e.id);
    const status = r === 'running' ? '<span class="st run">● investigating</span>' : r ? `<span class="st">✓ ${esc(r.finding.action_type.replace(/_/g, ' '))}</span>` : '';
    const ids = [e.refs.order_id, e.refs.payment_id?.split('|')[0], e.refs.settlement_id].filter(Boolean).join(' · ');
    return `<div class="ex ${selected === e.id ? 'sel' : ''}" data-id="${esc(e.id)}">
      <span class="t">${esc(e.title)}</span><span class="a">${rupees(Math.abs(e.amount_at_risk)).replace('.00', '')}</span>
      <span class="m"><span class="sev ${e.severity}">${e.severity}</span>${esc(ids)} ${status}</span></div>`;
  }).join('');
  document.querySelectorAll('.ex').forEach(el => el.addEventListener('click', () => open(el.dataset.id)));
}

// ---- investigation ----
async function callAgent(e) {
  try {
    const res = await fetch('/api/investigate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ exception: e, data: state.data }) });
    if (!res.ok) throw new Error(await res.text());
    return await res.json();
  } catch (err) {
    return { ...heuristicInvestigate(e, state.data), note: 'Agent API unreachable, so this ran the rule-based investigator in your browser.' };
  }
}

async function investigate(e) {
  if (results.get(e.id) && results.get(e.id) !== 'running') return results.get(e.id);
  results.set(e.id, 'running'); renderList();
  const out = await callAgent(e);
  results.set(e.id, out); renderList();
  return out;
}

async function open(id) {
  selected = id; renderList();
  const e = state.exceptions.find(x => x.id === id);
  const p = $('#panel');
  p.innerHTML = `<div class="ph"><h3>${esc(e.title)}</h3><p>${esc(e.detail)}</p></div>
    <div class="sect">Agent trace</div><div class="trace" id="trace"></div>
    <div class="thinking" id="think"><span class="dot"></span>${llm ? 'Agent is investigating (free-tier LLM, can take 5–20 s)…' : 'Investigating…'}</div><div id="fnd"></div>`;
  if (matchMedia('(max-width: 900px)').matches) p.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const cached = results.get(id);
  const out = cached && cached !== 'running' ? cached : await investigate(e);
  if (selected !== id) return;
  const tr = $('#trace');
  for (const [i, s] of out.trace.entries()) {
    if (!cached || cached === 'running') await new Promise(r => setTimeout(r, 260));
    if (selected !== id) return;
    const n = s.tool === 'verifier' ? (s.result.rejected ? '✗ sent back to agent' : s.result.accepted === false ? '⚠ flagged' : '✓ accepted')
      : Array.isArray(s.result) ? `${s.result.length} result${s.result.length === 1 ? '' : 's'}` : s.result?.error ? 'not found' : 'found';
    const label = s.tool === 'verifier' ? 'verifier: check finding against data' : `${s.tool}(${Object.entries(s.args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')})`;
    tr.insertAdjacentHTML('beforeend', `<details class="step ${s.tool === 'verifier' ? (s.result.rejected ? 'vbad' : 'vok') : ''} ${s.auto ? 'auto' : ''}"><summary><span class="n">${i + 1}</span>${esc(label)}${s.auto ? ' <span class="tag">preloaded</span>' : ''}<span class="r">${esc(n)}</span></summary><pre>${esc(JSON.stringify(s.result, null, 2))}</pre></details>`);
  }
  $('#think').remove();
  const f = out.finding;
  $('#fnd').innerHTML = `<div class="sect">Diagnosis <span class="tag">· ${out.mode === 'llm' ? esc(out.model) : 'rule-based'}${out.cached ? ' · cached' : ''}</span></div>
    <div class="finding">
      <p class="rc">${esc(f.root_cause)}</p>
      <div class="act"><b>${esc(f.action_type.replace(/_/g, ' '))}</b><span>${esc(f.recommended_action)}</span></div>
      <div class="conf">Confidence <span class="bar"><i style="width:${Math.round(f.confidence * 100)}%"></i></span>${Math.round(f.confidence * 100)}%</div>
      ${f.evidence?.length ? `<ul class="ev">${f.evidence.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    </div>
    ${f.draft_message ? `<div class="sect">Draft message</div><div class="msg"><button class="btn sm" id="copy">Copy</button>${esc(f.draft_message)}</div>` : ''}
    ${out.note ? `<div class="note">${esc(out.note)}</div>` : ''}`;
  $('#copy')?.addEventListener('click', ev => { navigator.clipboard.writeText(f.draft_message); ev.target.textContent = 'Copied ✓'; });
}

async function investigateAll() {
  const btn = $('#all'); btn.disabled = true;
  const todo = state.exceptions.filter(e => !results.get(e.id));
  for (const [i, e] of todo.entries()) {
    btn.textContent = `Investigating ${i + 1}/${todo.length}…`;
    await investigate(e);
    if (selected === e.id) open(e.id);
  }
  btn.textContent = 'Investigate all'; btn.disabled = false;
}

function exportCSV() {
  download('reconciliation-findings.csv', toCSV(state.exceptions.map(e => {
    const r = results.get(e.id); const f = r && r !== 'running' ? r.finding : {};
    return { severity: e.severity, issue: e.title, order_id: e.refs.order_id || '', payment_id: e.refs.payment_id || '', settlement_id: e.refs.settlement_id || '', amount_at_risk: (e.amount_at_risk / 100).toFixed(2), detail: e.detail, root_cause: f.root_cause || '', action: f.action_type || '', recommended_action: f.recommended_action || '', confidence: f.confidence ?? '', draft_message: f.draft_message || '' };
  })));
}
