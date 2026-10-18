/* Demo ERP front end: plain JS, no build step. It talks only to the Django backend (/erp/api/*);
   the one exception is PDF downloads, which come straight from the PDF service's signed URLs so the
   browser can stream them, show real progress, and resume with HTTP Range. */
(() => {
'use strict';

// ---------- helpers ----------
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
const now = () => performance.now();
const fmtMs = (ms) => (ms == null ? '–' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`);
const fmtBytes = (n) => (n == null ? '–' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);
const rupees = (paise) => '₹' + (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const pollMs = (etaS) => (etaS == null ? 1000 : clamp((etaS / 4) * 1000, 500, 5000));
const hhmm = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const toast = (m) => { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), 2600); };

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  let json = null;
  try { json = await r.json(); } catch { /* not JSON */ }
  return { status: r.status, ok: r.ok, json };
}

const S = { view: 'invoice', net: 'normal', rows: { invoice: [], po: [] }, sel: new Map(), q: '', tasks: [], cfg: { targetMs: 5000 }, timers: [] };

// ---------- activity: tasks with step timelines ----------
const dirty = new Set();
function touch(t) { dirty.add(t); if (!touch.raf) touch.raf = requestAnimationFrame(flush); }
function flush() {
  touch.raf = 0;
  for (const t of dirty) { const el = $(`[data-task="${t.id}"]`); if (el) { el.className = `task ${t.state}`; el.innerHTML = taskHTML(t); } }
  dirty.clear();
  $('#activity-n').textContent = S.tasks.filter((t) => t.state === 'running').length;
}
function newTask(o) {
  const t = { id: uid().slice(0, 8), start: now(), end: null, state: 'running', banner: null, retries: 0, ...o };
  S.tasks.unshift(t);
  $('#drawer').classList.remove('closed');
  const empty = $('#activity .empty'); if (empty) empty.remove();
  const el = document.createElement('div'); el.dataset.task = t.id; $('#activity').prepend(el);
  touch(t);
  return t;
}
const setStep = (t, key, status, detail) => {
  const s = t.steps.find((x) => x.key === key); if (!s) return;
  if (status === 'active' && s.status !== 'active') s.start = now();
  if ((status === 'done' || status === 'fail') && s.status === 'active') s.ms = now() - s.start;
  s.status = status; if (detail !== undefined) s.detail = detail; touch(t);
};
const finish = (t, ok) => { t.state = ok ? 'done' : 'failed'; t.end = now(); touch(t); loadRecords(); };
const stepsOf = (...pairs) => pairs.map(([key, label]) => ({ key, label, status: 'pending' }));

function dlHTML(d, label) {
  if (!d) return '';
  const pct = d.total ? Math.min(100, (d.received / d.total) * 100) : null;
  const speed = d.firstByteAt && d.received ? d.received / Math.max(0.001, ((d.endAt || now()) - d.firstByteAt) / 1000) : null;
  let note = '';
  if (d.status === 'dropped') note = `<div class="banner warn">Connection dropped at ${fmtBytes(d.droppedAt)} (${Math.round((d.droppedAt / d.total) * 100)}%). Reconnecting…</div>`;
  else if (d.resumedFrom != null) note = `<div class="banner warn" style="background:var(--info-soft);color:var(--info)">Resumed with <span class="mono">Range: bytes=${d.resumedFrom}-</span> (HTTP ${d.resumeStatus || 206}); only the remaining ${fmtBytes((d.total || 0) - d.resumedFrom)} were re-sent.</div>`;
  return `<div class="small muted" style="margin-top:8px">${esc(label)} · ${esc(d.status)}</div>
    <div class="bar ${pct == null ? 'indet' : d.status === 'done' ? 'ok' : ''}"><i style="width:${pct ?? 35}%"></i></div>
    <div class="metric-row">
      <div class="metric"><div class="v">${d.ttfbMs == null ? '…' : fmtMs(d.ttfbMs)}</div><div class="k">first byte of download</div></div>
      <div class="metric"><div class="v">${fmtBytes(d.received)}</div><div class="k">received${d.total ? ' of ' + fmtBytes(d.total) : ''}</div></div>
      <div class="metric"><div class="v">${speed ? fmtBytes(speed) + '/s' : '–'}</div><div class="k">speed</div></div>
    </div>${note}`;
}

function nfrHTML(t) {
  if (t.kind === 'single' && t.firstByteMs != null) {
    const ok = t.firstByteMs <= S.cfg.targetMs;
    return `<div class="nfr ${ok ? 'ok' : 'warn'}">${ok ? '✓' : '!'} Click → first byte of the PDF: <b>${fmtMs(t.firstByteMs)}</b> ${ok ? `(target ${S.cfg.targetMs / 1000} s)` : `— over the ${S.cfg.targetMs / 1000} s target`}</div>`;
  }
  return '';
}

function singleBody(t) {
  const m = t.result;
  return `<div class="steps">${t.steps.map(stepHTML).join('')}</div>
    ${t.banner ? bannerHTML(t.banner) : ''}
    ${dlHTML(t.dl, 'Download')}
    ${nfrHTML(t)}
    ${m ? `<div class="metric-row">
      <div class="metric"><div class="v">${fmtMs(m.snapshotMs)}</div><div class="k">consistent snapshot (Django)</div></div>
      <div class="metric"><div class="v">${fmtMs(m.serviceMs)}</div><div class="k">service call</div></div>
      <div class="metric"><div class="v">${m.rows}</div><div class="k">rows snapshotted</div></div></div>
      <div class="small muted" style="margin-top:6px">Snapshot isolation: ${esc(m.isolation)} · data as of ${esc(hhmm(m.capturedAt))} · content hash <span class="mono">${esc((m.contentHash || '').slice(0, 12))}…</span></div>` : ''}
    ${t.verify ? verifyBannerHTML(t.verify) : ''}
    ${t.blob ? `<div class="task-actions">
      <button class="btn sm primary" data-act="open" data-id="${t.id}">Open PDF</button>
      <button class="btn sm" data-act="save" data-id="${t.id}">Save</button>
      <button class="btn sm" data-act="verify" data-id="${t.id}">Verify this file</button>
      <button class="btn sm danger" data-act="tamper" data-id="${t.id}" title="Flips one byte in the downloaded file, then asks the service to verify it">Tamper &amp; verify</button></div>` : ''}
    ${t.state === 'failed' ? `<div class="task-actions"><button class="btn sm" data-act="retry" data-id="${t.id}">Try again</button></div>` : ''}`;
}

function bulkBody(t) {
  const j = t.job; const c = j?.counts || { queued: 0, running: 0, done: 0, permanentFailed: 0 };
  const settled = c.done + c.permanentFailed; const total = t.total;
  const pct = total ? (settled / total) * 100 : 0;
  const stale = (j?.jobs || []).filter((x) => x.stale).length;
  const bundle = j?.bundle; const dur = (t.end || now()) - t.start;
  const grid = (j?.jobs || []).map((x) => `<i class="${x.status === 'done' ? 'done' : x.status === 'running' ? 'running' : x.status === 'permanent_failed' ? 'failed' : ''} ${x.stale ? 'stale' : ''}" title="${esc(x.docId)} · ${esc(x.status)}${x.stale ? ' · data changed since snapshot' : ''}"></i>`).join('');
  return `<div class="steps">${t.steps.map(stepHTML).join('')}</div>
    ${t.banner ? bannerHTML(t.banner) : ''}
    <div class="metric-row" style="margin-top:4px">
      <div class="metric"><div class="v">${settled} / ${total}</div><div class="k">documents settled</div></div>
      <div class="metric"><div class="v">${c.running}</div><div class="k">rendering</div></div>
      <div class="metric"><div class="v">${c.queued}</div><div class="k">queued</div></div>
      <div class="metric"><div class="v" style="${c.permanentFailed ? 'color:var(--bad)' : ''}">${c.permanentFailed}</div><div class="k">failed</div></div>
    </div>
    <div class="bar ${t.state === 'done' ? 'ok' : ''}" style="margin-top:10px"><i style="width:${pct}%"></i></div>
    <div class="small muted" style="margin-top:4px">${Math.round(pct)}%${j && j.etaSeconds ? ` · service estimates ~${Math.round(j.etaSeconds)} s remaining` : ''}${t.firstDocMs != null ? ` · first document ready after ${fmtMs(t.firstDocMs)}` : ''}${settled && dur > 0 ? ` · ${(settled / (dur / 1000)).toFixed(2)} docs/s` : ''}</div>
    <div class="docgrid">${grid}</div>
    ${stale ? `<div class="banner warn">${stale} document${stale > 1 ? 's' : ''} changed in the ERP after this snapshot. The PDFs show the data as of ${esc(hhmm(t.capturedAt))}, which is what was captured when you clicked.</div>` : ''}
    ${bundle ? bundleHTML(t, bundle) : ''}
    ${t.manifestOpen && t.manifest ? manifestHTML(t.manifest) : ''}
    ${t.state !== 'running' || t.job ? `<div class="task-actions">
      ${j ? `<button class="btn sm" data-act="recheck" data-id="${t.id}">Re-check staleness</button>` : ''}
      ${t.manifest ? `<button class="btn sm" data-act="manifest" data-id="${t.id}">${t.manifestOpen ? 'Hide' : 'Show'} manifest</button>` : ''}
      ${t.state === 'failed' ? `<button class="btn sm" data-act="retry" data-id="${t.id}">Try again</button>` : ''}</div>` : ''}`;
}

function bundleHTML(t, b) {
  if (b.state === 'pending' || b.state === 'building') return `<div class="sep"></div><div class="small muted">ZIP bundle: ${esc(b.state)}…</div><div class="bar indet"><i></i></div>`;
  if (b.state === 'unavailable' || b.state === 'failed') return `<div class="banner bad">ZIP bundle ${esc(b.state)}${b.error ? ': ' + esc(b.error) : ''}. Individual documents are still available from the manifest.</div>`;
  const parts = b.parts || [];
  return `<div class="sep"></div><div class="small"><b>ZIP bundle ready</b> · ${parts.length} part${parts.length > 1 ? 's' : ''} (each ≤ 25 MB so a flaky connection retries a small file)</div>
    <div class="parts">${parts.map((p, i) => {
      const d = t.partDl?.[i];
      return `<div class="part"><div class="part-top"><span>Part ${p.part} of ${p.total} · ${p.documents} docs · ${fmtBytes(p.bytes)}</span>
        <span>${d?.blob ? `<button class="btn sm" data-act="save-part" data-id="${t.id}" data-i="${i}">Save</button>` : `<button class="btn sm primary" data-act="dl-part" data-id="${t.id}" data-i="${i}" ${d && d.status !== 'done' ? 'disabled' : ''}>Download</button>`}</span></div>
        ${d ? dlHTML(d, 'Part download') : ''}<div class="mono muted" style="margin-top:4px">sha256 ${esc(p.sha256.slice(0, 16))}…</div></div>`;
    }).join('')}</div>
    ${parts.length > 1 ? `<div class="task-actions"><button class="btn sm" data-act="dl-all" data-id="${t.id}">Download all parts</button></div>` : ''}`;
}

function manifestHTML(m) {
  return `<div class="sep"></div><div class="small"><b>Manifest</b> — what exists, what failed, which part holds each file</div>
    <div style="max-height:200px;overflow:auto"><table class="data" style="font-size:11.5px"><tr><th>#</th><th>Doc</th><th>Status</th><th>Part</th><th>Size</th></tr>
    ${m.documents.map((d) => `<tr><td>${d.docIndex}</td><td>${esc(d.docId)}</td><td>${esc(d.status)}${d.errorCode ? ' · ' + esc(d.errorCode) : ''}</td><td>${d.part ?? '–'}</td><td>${fmtBytes(d.bytes)}</td></tr>`).join('')}</table></div>`;
}

function stepHTML(s) {
  const n = now();
  const time = s.status === 'active' ? `<span class="time" data-since="${s.start}">${fmtMs(n - s.start)}</span>` : `<span class="time">${s.ms != null ? fmtMs(s.ms) : ''}</span>`;
  return `<div class="step ${s.status}"><span class="dot"></span><span>${esc(s.label)}${s.detail ? ` <span class="muted small">— ${esc(s.detail)}</span>` : ''}</span>${time}</div>`;
}
function bannerHTML(b) {
  return `<div class="banner ${b.kind}">${esc(b.text)}${b.until ? ` <b data-until="${b.until}">${Math.max(0, Math.ceil((b.until - now()) / 1000))}s</b>` : ''}</div>`;
}
function verifyBannerHTML(v) {
  const map = { authentic: ['good', 'Authentic', 'This file is byte-for-byte the document the service issued.'],
    modified: ['badv', 'Modified', 'This file differs from the document that was issued for this QR code.'],
    not_recognised: ['mid', 'Not recognised', 'No document with exactly this content was issued by this service.'],
    unknown_document: ['mid', 'Unknown document', 'The service has no record of this document.'],
    record_integrity_failure: ['badv', 'Ledger integrity failure', 'The ledger entry for this document does not verify.'] };
  const [cls, head, text] = map[v.verdict] || ['mid', v.verdict || 'No answer', ''];
  return `<div class="verdict ${cls}" style="padding:10px 12px"><h4 style="font-size:14px">${esc(v.label ? v.label + ': ' : '')}${head}</h4><div class="small">${esc(text)}</div>
    ${v.ledgerSeq != null ? `<div class="small mono" style="margin-top:4px">ledger #${v.ledgerSeq} · issued ${esc(v.issuedAt || '')}</div>` : ''}</div>`;
}

function taskHTML(t) {
  const el = (t.end || now()) - t.start;
  const label = t.state === 'running' ? 'elapsed' : t.state === 'done' ? 'total' : 'failed after';
  return `<div class="task-head"><div><div class="task-title">${esc(t.title)}</div><div class="task-sub">${esc(t.sub || '')}</div></div>
    <div class="task-timer"><div class="t" data-timer="${t.id}">${fmtMs(el)}</div><div class="l">${label}</div></div></div>
    ${t.kind === 'bulk' ? bulkBody(t) : singleBody(t)}`;
}

// live clocks: running timers, active steps, 429 countdowns
setInterval(() => {
  const n = now();
  for (const t of S.tasks) if (t.state === 'running') { const e = $(`[data-timer="${t.id}"]`); if (e) e.textContent = fmtMs(n - t.start); }
  $$('[data-since]').forEach((e) => (e.textContent = fmtMs(n - Number(e.dataset.since))));
  $$('[data-until]').forEach((e) => (e.textContent = Math.max(0, Math.ceil((Number(e.dataset.until) - n) / 1000)) + 's'));
}, 100);

// ---------- download with progress, simulated network, Range resume ----------
async function download(t, url, slot) {
  const chunks = []; slot.received = 0; slot.total = null; slot.status = 'connecting'; slot.ttfbMs = null; touch(t);
  const t0 = now(); let pending429 = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    const headers = slot.received ? { Range: `bytes=${slot.received}-` } : {};
    const r = await fetch(url, { headers });
    if (slot.received && r.status !== 206) { chunks.length = 0; slot.received = 0; } // server ignored Range: start over
    else if (slot.received) slot.resumeStatus = r.status;
    if (!r.ok) throw new Error(`download failed (HTTP ${r.status})`);
    if (slot.total == null) { const cl = Number(r.headers.get('content-length')); slot.total = cl > 0 ? cl : null; }
    const reader = r.body.getReader(); let aborted = false; slot.status = 'downloading';
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      if (slot.ttfbMs == null) { slot.firstByteAt = now(); slot.ttfbMs = slot.firstByteAt - t0; if (slot.onFirstByte) slot.onFirstByte(); }
      if (S.net === 'normal') { chunks.push(value); slot.received += value.length; touch(t); continue; }
      for (let i = 0; i < value.length; i += 16384) {
        const piece = value.subarray(i, i + 16384); chunks.push(piece); slot.received += piece.length; touch(t);
        await sleep(S.net === 'slow' ? 60 : 30);
        if (S.net === 'flaky' && !slot.dropped && slot.total && slot.received >= slot.total * 0.45) { slot.dropped = true; await reader.cancel(); aborted = true; break; }
      }
      if (aborted) break;
    }
    if (aborted) { slot.status = 'dropped'; slot.droppedAt = slot.received; touch(t); await sleep(1600); slot.resumedFrom = slot.received; slot.status = 'resuming'; touch(t); continue; }
    break;
  }
  void pending429;
  slot.endAt = now(); slot.status = 'done'; slot.doneMs = slot.endAt - t0;
  slot.blob = new Blob(chunks, { type: 'application/pdf' });
  touch(t);
  return slot.blob;
}

// ---------- single document ----------
async function postWithBusyRetry(t, path, body) {
  for (;;) {
    const res = await api(path, { method: 'POST', body: JSON.stringify(body) });
    if (res.status !== 429) return res;
    const wait = Math.max(1, Number(res.json?.retryAfterSeconds) || 5);
    t.retries++;
    t.banner = { kind: 'warn', text: `Service is busy (${res.json?.scope || 'queue'} limit). Retrying with the same Idempotency-Key and the same click-time snapshot in`, until: now() + wait * 1000 };
    touch(t); await sleep(wait * 1000); t.banner = null;
  }
}

async function generateSingle(row) {
  const actionId = 'act-' + uid();
  const t = newTask({ kind: 'single', retry: () => generateSingle(row), actionId, title: `${row.type === 'po' ? 'Purchase order' : 'Tax invoice'} ${row.number}`,
    sub: `${row.party} · ${row.items} line${row.items === 1 ? '' : 's'}${row.heavy ? ' · heavy document' : ''}`,
    steps: stepsOf(['submit', 'Consistent snapshot + submit to PDF service'], ['render', 'Render'], ['dl', 'Download PDF']) });
  try {
    setStep(t, 'submit', 'active');
    const res = await postWithBusyRetry(t, '/erp/api/generate/single', { type: row.type, id: row.id, actionId });
    if (!res.ok) throw new Error(res.json?.message || res.json?.error || `HTTP ${res.status}`);
    const g = res.json;
    t.result = { snapshotMs: g.timings.snapshotMs, serviceMs: g.timings.serviceMs, rows: g.rows, isolation: g.isolation, capturedAt: g.capturedAt, contentHash: g.contentHash };
    setStep(t, 'submit', 'done', `snapshot ${fmtMs(g.timings.snapshotMs)}, service ${fmtMs(g.timings.serviceMs)}${g.snapshotReused ? ', retry reused click-time data' : ''}`);
    let url = g.downloadUrl;
    if (g.state === 'ready') setStep(t, 'render', 'done', 'finished inside the service wait window');
    else {
      setStep(t, 'render', 'active', `queued, ETA ~${Math.round(g.etaSeconds ?? 0)} s`);
      let eta = g.etaSeconds;
      for (;;) {
        await sleep(pollMs(eta));
        const p = await api(`/erp/api/generation/${actionId}`);
        if (p.status === 429) { await sleep((p.json?.retryAfterSeconds || 2) * 1000); continue; }
        if (!p.ok) throw new Error(p.json?.message || p.json?.error || `HTTP ${p.status}`);
        const job = p.json.job; eta = job.etaSeconds;
        const j0 = job.jobs[0];
        if (job.status === 'done' && j0?.downloadUrl) { url = j0.downloadUrl; t.result.contentHash = j0.contentHash; break; }
        if (job.status === 'failed' || job.status === 'partial') throw new Error(j0?.errorCode ? `render failed: ${j0.errorCode}` : 'render failed');
        setStep(t, 'render', 'active', `${job.counts.running ? 'rendering' : 'queued'}, ETA ~${Math.round(eta || 0)} s`);
      }
      setStep(t, 'render', 'done');
    }
    setStep(t, 'dl', 'active', S.net === 'normal' ? '' : S.net === 'slow' ? 'slow connection simulated' : 'connection will drop mid-download');
    t.dl = { onFirstByte: () => { t.firstByteMs = now() - t.start; touch(t); } };
    await download(t, url, t.dl);
    t.blob = t.dl.blob;
    setStep(t, 'dl', 'done', `${fmtBytes(t.dl.total || t.blob.size)}${t.dl.resumedFrom != null ? ', resumed after drop' : ''}`);
    finish(t, true);
  } catch (e) {
    const s = t.steps.find((x) => x.status === 'active'); if (s) setStep(t, s.key, 'fail');
    t.banner = { kind: 'bad', text: e.message }; finish(t, false);
  }
}

// ---------- bulk ----------
async function generateBulk(refs) {
  const actionId = 'act-' + uid();
  const t = newTask({ kind: 'bulk', total: refs.length, retry: () => generateBulk(refs), actionId, title: `Bulk · ${refs.length} document${refs.length > 1 ? 's' : ''}`,
    sub: 'Asynchronous: you can keep working while it renders', partDl: [],
    steps: stepsOf(['submit', 'Consistent snapshot of all records + submit'], ['render', 'Render documents'], ['bundle', 'Build ZIP bundle']) });
  try {
    setStep(t, 'submit', 'active');
    const res = await postWithBusyRetry(t, '/erp/api/generate/bulk', { actionId, items: refs.map((r) => ({ type: r.type, id: r.id })) });
    if (!res.ok) throw new Error(res.json?.message || res.json?.error || `HTTP ${res.status}`);
    const g = res.json; t.capturedAt = g.capturedAt;
    setStep(t, 'submit', 'done', `${g.rows} rows in one ${g.isolation} snapshot, ${fmtMs(g.timings.snapshotMs)}; service ${fmtMs(g.timings.serviceMs)}`);
    setStep(t, 'render', 'active', `ETA ~${Math.round(g.etaSeconds ?? 0)} s`);
    let eta = g.etaSeconds;
    for (;;) {
      await sleep(pollMs(eta));
      const p = await api(`/erp/api/generation/${actionId}`);
      if (p.status === 429) { await sleep((p.json?.retryAfterSeconds || 2) * 1000); continue; }
      if (!p.ok) throw new Error(p.json?.message || p.json?.error || `HTTP ${p.status}`);
      const job = p.json.job; t.job = job; eta = job.etaSeconds;
      const c = job.counts; const settled = c.done + c.permanentFailed;
      if (t.firstDocMs == null && c.done > 0) t.firstDocMs = now() - t.start;
      const active = c.queued + c.running > 0;
      if (active) { setStep(t, 'render', 'active', `${settled}/${t.total}`); continue; }
      setStep(t, 'render', c.permanentFailed === t.total ? 'fail' : 'done', `${c.done} ok${c.permanentFailed ? `, ${c.permanentFailed} failed` : ''}`);
      const b = job.bundle?.state;
      if (b === 'pending' || b === 'building') { setStep(t, 'bundle', 'active'); continue; }
      setStep(t, 'bundle', b === 'ready' ? 'done' : 'fail', b === 'ready' ? `${job.bundle.parts.length} part(s)` : b);
      break;
    }
    const m = await api(`/erp/api/generation/${actionId}/manifest`); if (m.ok) t.manifest = m.json;
    finish(t, t.job.counts.done > 0);
  } catch (e) {
    const s = t.steps.find((x) => x.status === 'active'); if (s) setStep(t, s.key, 'fail');
    t.banner = { kind: 'bad', text: e.message }; finish(t, false);
  }
}

// ---------- verification ----------
async function verifyBytes(buf, expected) {
  const r = await fetch('/erp/api/verify' + (expected ? `?expected=${expected}` : ''), { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: buf });
  return r.json();
}
async function taskVerify(t, tamper) {
  const buf = new Uint8Array(await t.blob.arrayBuffer());
  if (tamper) buf[Math.floor(buf.length / 2)] ^= 0xff;
  t.verify = { verdict: null, label: tamper ? 'One byte flipped' : 'As downloaded' }; touch(t);
  const v = await verifyBytes(buf, t.result?.contentHash);
  t.verify = { ...v, label: tamper ? 'One byte flipped' : 'As downloaded' }; touch(t);
}

// ---------- activity actions ----------
const blobUrl = (b) => URL.createObjectURL(b);
function saveBlob(b, name) { const a = document.createElement('a'); a.href = blobUrl(b); a.download = name; a.click(); }
$('#activity').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-act]'); if (!b) return;
  const t = S.tasks.find((x) => x.id === b.dataset.id); if (!t) return;
  const i = Number(b.dataset.i);
  switch (b.dataset.act) {
    case 'open': window.open(blobUrl(t.blob), '_blank'); break;
    case 'save': saveBlob(t.blob, `${t.title.replace(/\W+/g, '_')}.pdf`); break;
    case 'verify': await taskVerify(t, false); break;
    case 'tamper': await taskVerify(t, true); break;
    case 'retry': t.retry(); break;
    case 'manifest': t.manifestOpen = !t.manifestOpen; touch(t); break;
    case 'recheck': { const p = await api(`/erp/api/generation/${t.actionId}`); if (p.ok) { t.job = p.json.job; touch(t); } break; }
    case 'save-part': saveBlob(t.partDl[i].blob, `bundle-part-${i + 1}.zip`); break;
    case 'dl-part': await downloadPart(t, i); break;
    case 'dl-all': for (let k = 0; k < t.job.bundle.parts.length; k++) if (!t.partDl[k]?.blob) await downloadPart(t, k); break;
  }
});
async function downloadPart(t, i) {
  t.partDl[i] = { status: 'connecting' };
  try { await download(t, t.job.bundle.parts[i].downloadUrl, t.partDl[i]); } catch (e) { t.partDl[i].status = 'failed: ' + e.message; touch(t); }
}
$('#toggle-activity').onclick = () => $('#drawer').classList.toggle('closed');
$('#close-activity').onclick = () => $('#drawer').classList.add('closed');
$('#clear-activity').onclick = () => {
  S.tasks = S.tasks.filter((t) => { if (t.state === 'running') return true; $(`[data-task="${t.id}"]`)?.remove(); return false; });
  if (!S.tasks.length) $('#activity').innerHTML = '<div class="empty">Nothing running. Generate a PDF and watch each step here.</div>';
};
$('#net').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.net = b.dataset.net; $$('#net button').forEach((x) => x.classList.toggle('on', x === b));
  toast({ normal: 'Connection: normal', slow: 'Connection: slow (~270 KB/s) for the next download', flaky: 'Connection: will drop at 45% and resume with Range' }[S.net]);
});

// ---------- records view ----------
async function loadRecords() {
  if (S.view !== 'invoice' && S.view !== 'po') return;
  const r = await api(`/erp/api/records?type=${S.view}&q=${encodeURIComponent(S.q)}`);
  if (r.ok) { S.rows[S.view] = r.json.rows; renderTable(); }
}
const keyOf = (r) => `${r.type}:${r.id}`;
function statusChips(r) {
  const c = [];
  if (r.tooLarge) c.push('<span class="chip bad" title="Over the 3,000-row service limit; will be rejected with a clear error">too large</span>');
  else if (r.heavy) c.push('<span class="chip accent" title="1,000+ lines: renders slower">heavy</span>');
  if (r.stale) c.push('<span class="chip warn" title="Edited after the last PDF was generated">stale PDF</span>');
  else if (r.lastGeneratedAt) c.push(`<span class="chip ok">PDF ${esc(hhmm(r.lastGeneratedAt))}</span>`);
  else c.push('<span class="chip neutral">not generated</span>');
  return c.join(' ');
}
function renderRecords() {
  const isPo = S.view === 'po';
  $('#page').innerHTML = `<div class="page-head"><div><h1>${isPo ? 'Purchase orders' : 'Tax invoices'}</h1><div class="sub">Mock data · generate PDFs and watch the service work in the Activity panel</div></div><div class="grow"></div>
    <input type="search" class="search" id="q" placeholder="Search number or party" value="${esc(S.q)}">
    <button class="btn" id="sel100">Select first 100</button><button class="btn" id="selclear">Clear</button>
    <button class="btn primary" id="bulk-go">Generate PDFs</button></div>
    <div class="card"><div class="tablewrap"><table class="data"><thead><tr><th style="width:34px"><input type="checkbox" id="selall"></th><th>Number</th><th>${isPo ? 'Supplier' : 'Customer'}</th><th class="right">Lines</th><th class="right">Amount</th><th>PDF</th><th class="right">Actions</th></tr></thead><tbody id="tbody"></tbody></table></div></div>`;
  let h; $('#q').oninput = (e) => { S.q = e.target.value; clearTimeout(h); h = setTimeout(loadRecords, 250); };
  $('#sel100').onclick = () => {
    const ok = S.rows[S.view].filter((r) => !r.tooLarge); const skipped = S.rows[S.view].length - ok.length;
    ok.slice(0, 100).forEach((r) => S.sel.set(keyOf(r), r)); renderTable();
    if (skipped) toast(`${skipped} over-limit document${skipped > 1 ? 's' : ''} skipped (select one by hand to see the service reject it clearly)`);
  };
  $('#selclear').onclick = () => { S.sel.clear(); renderTable(); };
  $('#selall').onchange = (e) => { S.rows[S.view].forEach((r) => (e.target.checked ? S.sel.set(keyOf(r), r) : S.sel.delete(keyOf(r)))); renderTable(); };
  $('#bulk-go').onclick = () => {
    const refs = [...S.sel.values()].slice(0, 100);
    if (!refs.length) return toast('Select documents first (up to 100 per bulk request)');
    if (S.sel.size > 100) toast('Bulk requests take up to 100 documents; sending the first 100');
    S.sel.clear(); generateBulk(refs); renderTable();
  };
  renderTable();
}
function renderTable() {
  const tb = $('#tbody'); if (!tb) return;
  tb.innerHTML = S.rows[S.view].map((r) => `<tr class="${S.sel.has(keyOf(r)) ? 'sel' : ''}" data-k="${keyOf(r)}">
    <td><input type="checkbox" data-k="${keyOf(r)}" ${S.sel.has(keyOf(r)) ? 'checked' : ''}></td>
    <td class="num"><b>${esc(r.number)}</b><div class="muted small">${esc(r.date)}</div></td><td>${esc(r.party)}</td><td class="right">${r.items.toLocaleString('en-IN')}</td><td class="right num">${rupees(r.totalPaise)}</td>
    <td>${statusChips(r)}</td>
    <td class="right nowrap"><button class="btn sm primary" data-gen="${keyOf(r)}">PDF</button> <button class="btn sm" data-edit="${keyOf(r)}" title="Changes quantity on line 1, so any earlier PDF becomes stale">Edit</button></td></tr>`).join('') || '<tr><td colspan="7" class="empty">No records</td></tr>';
  const n = S.sel.size; const go = $('#bulk-go'); if (go) go.textContent = n ? `Generate ${Math.min(n, 100)} PDFs` : 'Generate PDFs';
}
$('#page').addEventListener('click', async (ev) => {
  const g = ev.target.closest('[data-gen]'); const ed = ev.target.closest('[data-edit]'); const cb = ev.target.closest('input[type=checkbox][data-k]');
  const row = (k) => S.rows[S.view].find((r) => keyOf(r) === k);
  if (g) generateSingle(row(g.dataset.gen));
  else if (ed) {
    const r = row(ed.dataset.edit);
    const d = await api(`/erp/api/records/${r.type}/${r.id}`); const qty = d.json.firstItems[0]?.qty ?? 1;
    await api(`/erp/api/records/${r.type}/${r.id}`, { method: 'PATCH', body: JSON.stringify({ qtyLine1: qty + 1 }) });
    toast(`${r.number}: line 1 quantity ${qty} → ${qty + 1}`); loadRecords();
  } else if (cb) { const r = row(cb.dataset.k); cb.checked ? S.sel.set(cb.dataset.k, r) : S.sel.delete(cb.dataset.k); renderTable(); }
});

// ---------- stress view ----------
const PRESETS = [
  { name: "The assignment's stated peak", desc: '1,000 single + 10 bulk × 100 per minute, for 10 s', v: { singlesPerMin: 1000, bulkPerMin: 10, bulkSize: 100, seconds: 10 } },
  { name: 'Normal day', desc: '≈ the long-run average demand (about 3 PDFs/min), 60 s', v: { singlesPerMin: 3, bulkPerMin: 0, bulkSize: 100, seconds: 60 } },
  { name: 'Sustained interactive burst', desc: '1,000 single/min for 60 s: shows where 5 s stops holding', v: { singlesPerMin: 1000, bulkPerMin: 0, bulkSize: 100, seconds: 60 } },
  { name: 'Bulk only', desc: '10 bulk requests × 100 documents, 10 s', v: { singlesPerMin: 0, bulkPerMin: 10, bulkSize: 100, seconds: 10 } },
];
const SLIDERS = [['singlesPerMin', 'Single downloads / min', 0, 2000, 1000], ['bulkPerMin', 'Bulk requests / min', 0, 30, 10], ['bulkSize', 'Documents per bulk request', 1, 100, 100], ['seconds', 'Burst duration (s)', 1, 120, 10]];
let stressTimer = null;
function renderStress() {
  $('#page').innerHTML = `<div class="page-head"><div><h1>Stress test</h1><div class="sub">Fires real render requests at the real service from this ERP's backend, then watches the queue absorb and drain them.</div></div></div>
    <div class="grid2"><div class="card pad"><h3>Load</h3><div class="presets">${PRESETS.map((p, i) => `<button class="btn" data-preset="${i}" style="flex-direction:column;align-items:flex-start;gap:0"><b>${esc(p.name)}</b><span class="muted small" style="font-weight:400">${esc(p.desc)}</span></button>`).join('')}</div>
      ${SLIDERS.map(([k, l, a, z, d]) => `<div class="field"><label>${l}</label><div class="row"><input type="range" id="s-${k}" min="${a}" max="${z}" value="${d}"><span class="val" id="v-${k}">${d}</span></div></div>`).join('')}
      <div style="display:flex;gap:8px"><button class="btn primary" id="st-go">Start</button><button class="btn danger" id="st-stop">Stop</button></div>
      <div class="sep"></div><button class="btn" id="st-probe" style="width:100%">Try one download during the burst</button>
      <div class="small muted" style="margin-top:6px">Opens a normal download in the Activity panel so you can see what a real user would experience while the queue is loaded.</div></div>
    <div><div class="stats" id="st-stats"></div><div class="card pad"><h3>Queue depth over time</h3><canvas class="chart" id="st-chart"></canvas>
      <div class="legend"><span><i style="background:var(--accent)"></i>interactive queue</span><span><i style="background:var(--info)"></i>bulk queue</span><span><i style="background:#999"></i>dashed: sync-wait cutoff (50)</span></div>
      <div class="explain" id="st-explain"></div></div></div></div>`;
  SLIDERS.forEach(([k]) => { const s = $(`#s-${k}`); s.oninput = () => ($(`#v-${k}`).textContent = s.value); });
  $$('[data-preset]').forEach((b) => (b.onclick = () => { const v = PRESETS[b.dataset.preset].v; for (const k in v) { $(`#s-${k}`).value = v[k]; $(`#v-${k}`).textContent = v[k]; } }));
  $('#st-go').onclick = async () => {
    const body = {}; SLIDERS.forEach(([k]) => (body[k] = Number($(`#s-${k}`).value)));
    const r = await api('/erp/api/stress/start', { method: 'POST', body: JSON.stringify(body) });
    if (!r.ok) toast(r.json?.error || 'Could not start'); else drawStress(r.json);
  };
  $('#st-stop').onclick = async () => { const r = await api('/erp/api/stress/stop', { method: 'POST', body: '{}' }); if (r.ok) drawStress(r.json); };
  $('#st-probe').onclick = () => { const r = S.rows.invoice[0]; r ? generateSingle(r) : toast('Open Tax invoices once to load records'); };
  const tick = async () => { const r = await api('/erp/api/stress/status'); if (r.ok && S.view === 'stress') drawStress(r.json); };
  tick(); stressTimer = setInterval(tick, 1000);
}
function drawStress(s) {
  const c = s.counts, q = s.queue;
  const card = (k, v, sub, cls = '') => `<div class="stat ${cls}"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${sub || ''}</div></div>`;
  $('#st-stats').innerHTML = [
    card('State', esc(s.state), `${s.elapsedS}s elapsed`),
    card('Interactive queue', q.interactive, `peak ${q.peak}`, q.interactive > 50 ? 'warn' : ''),
    card('Bulk queue', q.bulk, ''),
    card('Render rate', s.renderRatePerMin == null ? '–' : s.renderRatePerMin + '/min', 'measured over the last ~5 s'),
    card('Service answers in', s.answerMs.p50 == null ? '–' : fmtMs(s.answerMs.p50), `p95 ${fmtMs(s.answerMs.p95)} · n=${s.answerMs.n}`),
    card('Click → PDF ready', s.completionMs.p50 == null ? '–' : fmtMs(s.completionMs.p50), `p95 ${fmtMs(s.completionMs.p95)} · sampled n=${s.completionMs.n}`, s.completionMs.p95 > 5000 ? 'bad' : ''),
    card('Told to retry (429)', c.single_busy + c.bulk_busy, `of ${c.single_sent} single, ${c.bulk_sent} bulk sent`, c.single_busy + c.bulk_busy ? 'warn' : ''),
    card('Bulk docs accepted', c.bulk_docs_accepted, `${c.bulk_accepted} requests` + (s.bulkCompletionS.p50 != null ? ` · median ${s.bulkCompletionS.p50}s` : '')),
    card('Drain time', s.drainSeconds == null ? '–' : fmtMs(s.drainSeconds * 1000), 'after arrivals stopped'),
  ].join('');
  const busy = s.state === 'running' || s.state === 'draining';
  $('#st-go').disabled = busy; $('#st-stop').disabled = !busy;
  $('#st-explain').textContent = s.state === 'idle' ? 'Pick a preset and press Start. The queue absorbs arrivals; what degrades under a burst is waiting time, not correctness.'
    : s.state === 'running' ? 'Arrivals are in progress. The queue grows when requests arrive faster than the renderer can finish them.'
    : s.state === 'draining' ? 'Arrivals have stopped; the renderer is working the backlog down. Queued users wait; nothing is lost.'
    : `Finished. ${s.drainSeconds != null ? `The backlog drained ${fmtMs(s.drainSeconds * 1000)} after arrivals stopped.` : ''} Single-download completion p95 above ${fmtMs(5000)} marks the point where a burst can no longer meet the interactive target.`;
  chart(s.series);
}
function chart(series) {
  const cv = $('#st-chart'); if (!cv) return;
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
  const L = 44, B = 22, T = 8, R = 8;
  const maxT = Math.max(10, ...series.map((p) => p[0]));
  const rawY = Math.max(60, ...series.map((p) => Math.max(p[1], p[2]))); const step = [20, 40, 100, 200, 400, 1000, 2000].find((s) => s * 4 >= rawY) || 4000; const maxY = step * 4;
  const x = (t) => L + (t / maxT) * (W - L - R), y = (v) => T + (1 - v / maxY) * (H - T - B);
  g.font = '11px Inter, sans-serif'; g.fillStyle = '#6b6c66'; g.strokeStyle = '#e6e4dc'; g.lineWidth = 1;
  for (let i = 0; i <= 4; i++) { const v = (maxY / 4) * i; g.beginPath(); g.moveTo(L, y(v)); g.lineTo(W - R, y(v)); g.stroke(); g.fillText(Math.round(v), 6, y(v) + 4); }
  for (let i = 0; i <= 5; i++) { const t = (maxT / 5) * i; g.fillText(Math.round(t) + 's', x(t) - 8, H - 6); }
  g.setLineDash([5, 4]); g.strokeStyle = '#999'; g.beginPath(); g.moveTo(L, y(50)); g.lineTo(W - R, y(50)); g.stroke(); g.setLineDash([]);
  const line = (idx, col) => { if (series.length < 2) return; g.strokeStyle = col; g.lineWidth = 2; g.beginPath(); series.forEach((p, i) => (i ? g.lineTo(x(p[0]), y(p[idx])) : g.moveTo(x(p[0]), y(p[idx])))); g.stroke(); };
  line(2, '#2f6fb4'); line(1, '#db613f');
}

// ---------- service health ----------
let opsTimer = null;
function renderOps() {
  $('#page').innerHTML = `<div class="page-head"><div><h1>Service health</h1><div class="sub">What the monolith's ops dashboard would poll: queue, throughput, and the tamper-evidence ledger.</div></div></div>
    <div class="stats" id="ops-stats"></div>
    <div class="card pad"><h3>Where things live</h3><div class="small">Browser → <b>Django (this app)</b> → PDF service (token never reaches the browser) → Postgres queue → Chromium worker. Downloads come from a time-limited signed URL on <span class="mono">${esc($('#svc-url').textContent)}</span>, so the PDF bytes never pass through Django.</div></div>`;
  const tick = async () => {
    const r = await api('/erp/api/ops?audit=1'); if (!r.ok || S.view !== 'ops') return; const o = r.json;
    const card = (k, v, s, c = '') => `<div class="stat ${c}"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s || ''}</div></div>`;
    $('#ops-stats').innerHTML = !o.reachable ? card('PDF service', 'unreachable', 'the ERP keeps working; only PDF generation is affected', 'bad') : [
      card('PDF service', 'reachable', `metrics call ${fmtMs(o.latencyMs)}`, 'ok'),
      card('Interactive queue', o.queue.interactive, ''), card('Bulk queue', o.queue.bulk, ''),
      card('Rendered, last hour', o.rendered1h, ''), card('Failed, last hour', o.failed1h, '', o.failed1h ? 'bad' : ''),
      o.ledger ? card('Ledger', o.ledger.intact ? 'intact' : 'BROKEN', `${o.ledger.entries} entries, hash-chained` + (o.ledger.firstBrokenSeq ? ` · first break #${o.ledger.firstBrokenSeq}` : ''), o.ledger.intact ? 'ok' : 'bad') : '',
    ].join('');
  };
  tick(); opsTimer = setInterval(tick, 3000);
}

// ---------- verify view ----------
function renderVerify() {
  $('#page').innerHTML = `<div class="page-head"><div><h1>Verify a PDF</h1><div class="sub">Anyone can check a file against the service's ledger. Drop a PDF you downloaded earlier, then try one you edited.</div></div></div>
    <div class="card pad" style="max-width:720px"><div class="dropzone" id="dz">Drop a PDF here, or click to choose<input type="file" id="vf" accept="application/pdf" hidden></div>
    <div class="field" style="margin-top:14px"><label>Content hash from the QR code (optional)</label><input type="text" id="vh" class="mono" placeholder="64 hex characters. With it, the answer is 'authentic' or 'modified' for that document"></div>
    <div id="vres"></div></div>`;
  const dz = $('#dz'), f = $('#vf');
  dz.onclick = () => f.click();
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('over'); }; dz.ondragleave = () => dz.classList.remove('over');
  dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove('over'); run(e.dataTransfer.files[0]); };
  f.onchange = () => run(f.files[0]);
  async function run(file) {
    if (!file) return;
    $('#vres').innerHTML = '<div class="bar indet" style="margin-top:14px"><i></i></div>';
    const v = await verifyBytes(await file.arrayBuffer(), ($('#vh').value || '').trim() || null);
    $('#vres').innerHTML = verifyBannerHTML(v).replace('padding:10px 12px', 'padding:14px 16px; margin-top:14px') + `<dl class="kv"><dt>File</dt><dd>${esc(file.name)} (${fmtBytes(file.size)})</dd><dt>SHA-256</dt><dd class="mono">${esc(v.sha256 || '')}</dd>${v.issuedSha256 ? `<dt>Issued SHA-256</dt><dd class="mono">${esc(v.issuedSha256)}</dd>` : ''}${v.templateVersion ? `<dt>Template</dt><dd>${esc(v.templateVersion)}</dd>` : ''}</dl>`;
  }
}

// ---------- navigation ----------
function go(view) {
  clearInterval(stressTimer); clearInterval(opsTimer);
  S.view = view;
  $$('.nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === view));
  if (view === 'invoice' || view === 'po') { renderRecords(); loadRecords(); }
  else if (view === 'stress') renderStress(); else if (view === 'ops') renderOps(); else renderVerify();
}
$$('.nav a').forEach((a) => (a.onclick = () => go(a.dataset.view)));

(async () => {
  const c = await api('/erp/api/config'); if (c.ok) { S.cfg = c.json; $('#company').textContent = c.json.company; }
  go('invoice');
})();
})();
