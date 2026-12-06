// Pure 7-bit ASCII VIP Founder Surface for Universal Instruction Custody & Given/When/Then Acceptance
// Served at GET /instructions on https://live.meridianlabs.cloud (zero polling, zero loopback).

export const INSTRUCTIONS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Meridian - Instruction Custody &amp; Given/When/Then Acceptance</title>
<style>
  :root{--bg:#0b0f17;--card:#121926;--bd:#1f2a3d;--tx:#e8eef9;--mut:#8fa0bd;--good:#22c55e;--warn:#f59e0b;--bad:#ef4444;--ac:#38bdf8}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--tx);font:14px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif}
  header{display:flex;align-items:center;justify-content:space-between;padding:16px 24px;border-bottom:1px solid var(--bd);background:var(--card)}
  .title{font-size:18px;font-weight:700;letter-spacing:.02em}
  .nav a,.nav button{color:var(--tx);text-decoration:none;background:#192335;border:1px solid var(--bd);border-radius:8px;padding:6px 12px;margin-left:8px;cursor:pointer;font-size:12px}
  main{max-width:1280px;margin:0 auto;padding:24px;display:grid;gap:20px}
  .banner{padding:14px 18px;border-radius:10px;border:1px solid var(--bd);background:var(--card);font-weight:600}
  .banner.ok{border-color:var(--good);color:var(--good)}
  .banner.gap{border-color:var(--warn);color:var(--warn)}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:16px}
  .k{color:var(--mut);font-size:11px;text-transform:uppercase;letter-spacing:.06em}
  .v{font-size:26px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{padding:8px 10px;border-bottom:1px solid var(--bd);text-align:left;vertical-align:top}
  th{color:var(--mut);font-size:11px;text-transform:uppercase;letter-spacing:.05em}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600}
  .pill.good{background:rgba(34,197,94,.16);color:var(--good)}
  .pill.warn{background:rgba(245,158,11,.16);color:var(--warn)}
  .pill.bad{background:rgba(239,68,68,.16);color:var(--bad)}
  details summary{cursor:pointer;color:var(--ac)}
  .gwt{margin:8px 0 0;padding:10px;background:#0d1420;border:1px solid var(--bd);border-radius:8px}
</style>
</head>
<body>
<header>
  <div class="title">Meridian &middot; Universal Instruction Custody (Given/When/Then)</div>
  <div class="nav">
    <a href="/">AEI Founder Surface</a>
    <a href="/trace">Track and trace</a>
    <a href="/registry">Capability Registry</a>
    <button id="refreshBtn" type="button">Refresh</button>
  </div>
</header>
<main>
  <div class="k" id="liveStamp">CONNECTING</div>
  <div class="banner gap" id="verdictBanner">Loading live Instruction Custody state from EstateLiveStateDO...</div>
  <section class="card">
    <div class="k">Say it here: every prompt typed on this surface enters the ledger verbatim</div>
    <textarea id="capText" rows="4" style="width:100%" aria-label="Founder instruction"></textarea>
    <div><button id="capGo" type="button">Capture instruction</button> <span id="capOut" class="mono" role="status"></span></div>
  </section>
  <section class="kpis">
    <div class="card"><div class="k">Instructions Captured</div><div class="v" id="kInst">-</div></div>
    <div class="card"><div class="k">Scenarios Verified</div><div class="v" id="kScen">0 / 0</div></div>
    <div class="card"><div class="k">Missing Prod Checks</div><div class="v" id="kMiss">-</div></div>
    <div class="card"><div class="k">Surface Enforcement</div><div class="v" id="kSurf">0 / 10</div></div>
    <div class="card"><div class="k">Unaccounted Requirements</div><div class="v" id="kUnacc">-</div></div>
    <div class="card"><div class="k">Settled Without Effect / Self-Verified / Independence Unproven</div><div class="v" id="kBreach">0 / 0</div></div>
    <div class="card"><div class="k">Requirements Without Work Packet</div><div class="v" id="kW">-</div></div>
    <div class="card"><div class="k">Without Action / Action Unmerged</div><div class="v" id="kAct">0 / 0</div></div>
    <div class="card"><div class="k">Adversarial Scenarios Missing Or Altered</div><div class="v" id="kAdv">-</div></div>
    <div class="card"><div class="k">Decisions Without Memory</div><div class="v" id="kDec">0 of 0</div></div>
    <div class="card"><div class="k">First-Shot Success (#9230)</div><div class="v" id="kFirstShot">-</div></div>
    <div class="card"><div class="k">Mean Shots / Verified</div><div class="v" id="kMeanShots">-</div></div>
    <div class="card"><div class="k">Unchanged Retries Blocked</div><div class="v" id="kUnchangedBlk">-</div></div>
    <div class="card"><div class="k">Over-10 Seal Blocks</div><div class="v" id="kOver10Blk">-</div></div>
  </section>
  <section class="card">
    <div class="k">9-Stage Instruction-to-Yield Lifecycle (#9172 / #8415) &amp; Minimum-Shot Law (#9230)</div>
    <div id="lifecycleFunnel" class="mono" style="margin-top:8px">Loading 9-stage lifecycle funnel...</div>
    <div id="shotExceptions" class="mono" style="margin-top:6px;color:var(--mut)">Loading optimisation exceptions &amp; pending Founder Seals...</div>
  </section>
  <section class="card">
    <div class="k">Cross-Surface &amp; Third-Party Provider Enforcement Coverage (Unenforced Surfaces Never Hidden)</div>
    <table>
      <thead><tr><th>Surface</th><th>Provider</th><th>Kind</th><th>Status</th><th>Door / Falsifier</th></tr></thead>
      <tbody id="surfBody"></tbody>
    </table>
  </section>
  <section class="card">
    <div class="k">Formalized Founder Instructions &amp; Executable Given/When/Then Scenarios</div>
    <table>
      <thead><tr><th>Instruction</th><th>Surface / Provider</th><th>Status</th><th>Scenarios</th><th>Verbatim Prompt &amp; Given/When/Then</th></tr></thead>
      <tbody id="instBody"></tbody>
    </table>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

async function loadCustody() {
  try {
    const res = await fetch('/api/instructions/summary', { credentials: 'same-origin' });
    if (!res.ok) {
      $('verdictBanner').className = 'banner gap';
      $('verdictBanner').textContent = 'Sign in at / with Face ID or Bearer token to view live Instruction Custody (HTTP ' + res.status + ').';
      return;
    }
    const d = await res.json();
    const ok = Boolean(d.estate_wide_certified);
    $('verdictBanner').className = 'banner ' + (ok ? 'ok' : 'gap');
    $('verdictBanner').textContent = ok
      ? 'ESTATE-WIDE CERTIFIED: all instructions verified with independent production receipts and every surface enforced.'
      : 'OPEN GAPS: ' + d.missing_production_checks + ' missing production checks, ' + d.unresolved_source_coverage + ' unresolved surface-coverage checks, ' + d.instructions_needing_clarification + ' awaiting clarification.';
    $('kInst').textContent = String(d.instructions_total || 0);
    $('kScen').textContent = (d.scenarios_verified || 0) + ' / ' + (d.scenarios_total || 0);
    $('kMiss').textContent = String(d.missing_production_checks || 0);
    $('kSurf').textContent = (d.surfaces_enforced || 0) + ' / ' + (d.surfaces_total || 0);
    const c = d.conservation || {};
    $('kUnacc').textContent = String(c.requirements_unaccounted || 0) + ' of ' + String(c.requirements_total || 0);
    $('kBreach').textContent = (c.requirements_settled_without_effect || 0) + ' / ' + (c.requirements_self_verified || 0) + ' / ' + (c.requirements_independence_unproven || 0);
    $('kW').textContent = String(c.requirements_without_work_packet || 0);
    $('kAct').textContent = (c.requirements_without_action || 0) + ' / ' + (c.requirements_action_unmerged || 0);
    $('kAdv').textContent = String(c.requirements_adversarial_gap || 0);
    $('kDec').textContent = (c.decisions_without_memory || 0) + ' of ' + (c.decisions_total || 0);
    const sl = d.shot_law || {};
    $('kFirstShot').textContent = sl.first_shot_success_rate != null ? Math.round(sl.first_shot_success_rate * 100) + '%' : '-';
    $('kMeanShots').textContent = sl.mean_shots_per_verified != null ? String(sl.mean_shots_per_verified) : '-';
    $('kUnchangedBlk').textContent = String(sl.unchanged_retries_blocked || 0);
    $('kOver10Blk').textContent = String(sl.unauthorised_over_10_blocked || 0);
    const lf = d.lifecycle_funnel || {};
    const stages = ['CAPTURED','UNDERSTOOD','PLANNED','ASSIGNED','EXECUTING','DELIVERED','VERIFIED','YIELD_MEASURED','SETTLED'];
    $('lifecycleFunnel').textContent = stages.map((st) => st + ': ' + String(lf[st] || 0)).join(' | ');
    $('shotExceptions').textContent = 'Optimisation exceptions (>10 shots): ' + String((d.optimisation_exceptions || []).length) + ' | Pending Founder Seals (#9504): ' + String((d.pending_founder_seals || []).length);

    $('surfBody').innerHTML = (d.surfaces || []).map((s) =>
      '<tr><td class="mono">' + esc(s.surface_id) + '</td><td>' + esc(s.provider) + '</td><td>' + esc(s.kind) + '</td>' +
      '<td><span class="pill ' + (s.status === 'ENFORCED' ? 'good' : (s.status === 'PARTIAL' ? 'warn' : 'bad')) + '">' + esc(s.status) + '</span></td>' +
      '<td class="mono">' + esc(s.door || s.notes || '-') + '</td></tr>'
    ).join('');

    const list = d.recent_instructions || [];
    $('instBody').innerHTML = list.length ? list.map((inst) => {
      const r = inst.readiness || {};
      const scHtml = (inst.scenarios || []).map((sc) =>
        '<div class="gwt"><div class="mono"><strong>' + esc(sc.id) + '</strong> [' + esc(sc.status) + '] ' + esc(sc.kind) + '</div>' +
        '<div><em>Quote:</em> "' + esc(sc.source_quote) + '"</div>' +
        '<div><strong>Given:</strong> ' + esc(sc.given) + '</div>' +
        '<div><strong>When:</strong> ' + esc(sc.when) + '</div>' +
        '<div><strong>Then:</strong> ' + esc(sc.then) + '</div></div>'
      ).join('');
      const ambHtml = inst.ambiguity && inst.ambiguity.ambiguous
        ? '<div class="pill warn">Question: ' + esc(inst.ambiguity.question) + '</div>'
        : '';
      return '<tr><td class="mono">' + esc(inst.instruction_id) + '<br>' + esc(String(inst.verbatim_sha256 || '').slice(0, 12)) + '</td>' +
        '<td class="mono">' + esc(inst.surface) + '<br>' + esc(inst.provider) + '</td>' +
        '<td><span class="pill ' + (inst.status === 'VERIFIED' ? 'good' : (inst.status === 'NEEDS_CLARIFICATION' ? 'warn' : 'bad')) + '">' + esc(inst.status) + '</span></td>' +
        '<td class="mono">' + (r.verified_scenarios || 0) + ' / ' + (r.total_scenarios || 0) + '</td>' +
        '<td><div>' + esc(inst.verbatim_text) + '</div>' + ambHtml + '<details><summary>View ' + (inst.scenarios || []).length + ' executable Given/When/Then scenarios</summary>' + scHtml + '</details></td></tr>';
    }).join('') : '<tr><td colspan="5" class="mono">No founder instructions recorded yet.</td></tr>';
  } catch (err) {
    $('verdictBanner').textContent = 'Error loading Instruction Custody: ' + String(err);
  }
}
$('capGo').addEventListener('click', async () => {
  const text = $('capText').value;
  if (!text.trim()) { $('capOut').textContent = 'Nothing to capture.'; return; }
  $('capGo').disabled = true; $('capOut').textContent = 'Capturing...';
  try {
    const r = await fetch('/api/instructions/founder', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    const d = await r.json();
    if (r.ok) { $('capOut').textContent = 'Captured ' + d.instruction_id + ' sha256 ' + String(d.verbatim_sha256).slice(0, 12) + ' with ' + d.scenarios + ' scenarios' + (d.deduplicated ? ' (already in the ledger)' : ''); $('capText').value = ''; loadCustody(); }
    else { $('capOut').textContent = 'Refused ' + r.status + ': ' + (d.error || 'unknown'); }
  } catch (err) { $('capOut').textContent = 'Failed: ' + String(err); }
  $('capGo').disabled = false;
});
$('refreshBtn').addEventListener('click', loadCustody);
// Realtime: the worker pushes a message on every instruction change; reload on it (coalesced), reconnect if the socket drops.
let pushTimer = null, wsOpened = false;
function stamp(state) { const el = $('liveStamp'); if (el) el.textContent = state + ' ' + new Date().toISOString().slice(11, 19) + 'Z'; }
function connectLive() {
  try {
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/ws');
    ws.onopen = () => { wsOpened = true; stamp('LIVE'); };
    ws.onmessage = () => { if (!pushTimer) pushTimer = setTimeout(() => { pushTimer = null; loadCustody().then(() => stamp('LIVE')); }, 700); };
    ws.onclose = () => { stamp('RECONNECTING'); if (wsOpened) setTimeout(connectLive, 4000); };
  } catch (_) { stamp('NOT LIVE'); }
}
loadCustody();
connectLive();
</script>
</body>
</html>`;
