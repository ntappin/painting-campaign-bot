// The mapping page. Plain HTML and JS, no build step.
export const PAGE_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link your backlog sheet</title>
<style>
  :root { --bg:#f6f5f2; --card:#fff; --ink:#1d1d1f; --muted:#6b6b70; --line:#e2e0db; --accent:#3b5bdb; --bad:#c92a2a; --good:#2b8a3e; --warn:#fff3bf; }
  @media (prefers-color-scheme: dark) { :root { --bg:#161618; --card:#202024; --ink:#ececf1; --muted:#9a9aa3; --line:#34343a; --accent:#748ffc; --bad:#ff8787; --good:#69db7c; --warn:#3d3510; } }
  * { box-sizing: border-box; }
  body { margin:0; font:16px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; background:var(--bg); color:var(--ink); }
  main { max-width: 760px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 1.5rem; margin: 8px 0 4px; }
  h2 { font-size: 1.1rem; margin: 0 0 8px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px; margin:14px 0; }
  .muted { color:var(--muted); font-size:.92rem; }
  label { display:block; font-weight:600; margin:10px 0 4px; }
  input, select, button { font:inherit; color:inherit; }
  input, select { width:100%; padding:10px; border:1px solid var(--line); border-radius:8px; background:var(--bg); }
  button { background:var(--accent); color:#fff; border:0; border-radius:8px; padding:11px 18px; font-weight:600; cursor:pointer; margin-top:12px; }
  button:disabled { opacity:.5; cursor:default; }
  code { background:var(--bg); padding:2px 6px; border-radius:6px; word-break:break-all; }
  .row { display:grid; grid-template-columns: 1fr 1fr; gap:10px; }
  .fields { display:grid; grid-template-columns: 1fr; gap:4px; }
  @media (min-width: 600px) { .fields { grid-template-columns: 1fr 1fr; gap: 4px 16px; } }
  .scroll { overflow-x:auto; border:1px solid var(--line); border-radius:8px; }
  table { border-collapse:collapse; font-size:.85rem; width:100%; }
  th, td { padding:6px 8px; border-bottom:1px solid var(--line); text-align:left; white-space:nowrap; max-width:220px; overflow:hidden; text-overflow:ellipsis; }
  th { background:var(--bg); position:sticky; top:0; }
  .stage-row { display:grid; grid-template-columns: 1fr 1.2fr; gap:10px; align-items:center; padding:6px 0; border-bottom:1px solid var(--line); }
  .stage-row.unknown { background:var(--warn); border-radius:6px; padding:6px; }
  .count { color:var(--muted); font-size:.85rem; }
  .msg { padding:10px 12px; border-radius:8px; margin-top:12px; }
  .msg.err { border:1px solid var(--bad); color:var(--bad); }
  .msg.ok { border:1px solid var(--good); color:var(--good); }
  .hide { display:none; }
</style>
</head>
<body>
<main>
  <h1>Link your backlog sheet</h1>
  <p class="muted" id="hello">Loading…</p>
  <div id="fatal" class="msg err hide"></div>

  <section class="card hide" id="step1">
    <h2>1. Share your sheet</h2>
    <p>In Google Sheets, click <b>Share</b> and add this email as a <b>Viewer</b>:</p>
    <p><code id="botEmail"></code></p>
    <p class="muted">The bot only reads your sheet. It never changes it.</p>
    <label for="sheet">Paste your sheet link</label>
    <input id="sheet" placeholder="https://docs.google.com/spreadsheets/d/…" autocomplete="off">
    <button id="load">Read my sheet</button>
    <div id="loadMsg" class="msg hide"></div>
  </section>

  <section class="card hide" id="step2">
    <h2>2. Pick the tab and header row</h2>
    <div class="row">
      <div><label for="tab">Tab</label><select id="tab"></select></div>
      <div><label for="headerRow">Header row</label><input id="headerRow" type="number" min="1"></div>
    </div>
    <div class="scroll" style="margin-top:12px; max-height:260px"><table id="preview"></table></div>
    <p class="muted">Showing the first 5 rows under your headers.</p>
  </section>

  <section class="card hide" id="step3">
    <h2>3. Which column is which?</h2>
    <p class="muted">We made a guess. Fix anything that's wrong.</p>
    <div class="fields" id="fields"></div>
  </section>

  <section class="card hide" id="step4">
    <h2>4. Match your stage words</h2>
    <p class="muted">These are the words in your stage column. Pick the stage each one means. Yellow ones need you.</p>
    <div id="stages"></div>
  </section>

  <section class="card hide" id="step5">
    <button id="save">Save and sync now</button>
    <div id="saveMsg" class="msg hide"></div>
  </section>
</main>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const token = new URLSearchParams(location.search).get('t') || '';
  const FIELD_LABELS = {
    name: ['Model or unit name', true],
    faction: ['Army or faction', false],
    count: ['Number of models', false],
    stage: ['Stage', true],
    row_key: ['Your own ID column', false],
  };
  const FIELD_HELP = {
    count: 'Leave as "none" if each row is one model.',
    row_key: 'Only if you keep a unique ID per row. It lets you rename rows safely.',
  };
  let me, sheet, stageMap = {}, guesses = {};

  async function api(path, body) {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-map-token': token },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({ error: 'Bad reply from server.' }));
    if (!res.ok) throw new Error(data.error || 'Something went wrong.');
    return data;
  }
  function show(el, on = true) { el.classList.toggle('hide', !on); }
  function msg(el, text, ok) { el.textContent = text; el.className = 'msg ' + (ok ? 'ok' : 'err'); show(el, !!text); }
  function norm(v) { return String(v ?? '').normalize('NFKC').trim().toLowerCase().replace(/\\s+/g, ' '); }
  function colIndex(letter) { let n = 0; for (const ch of letter) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; }
  function el(tag, attrs = {}, text) { const e = document.createElement(tag); Object.assign(e, attrs); if (text != null) e.textContent = text; return e; }

  async function start() {
    if (!token) { msg($('fatal'), 'This page needs your personal link. Run /sheet in Discord.'); $('hello').textContent = ''; return; }
    try { me = await api('/api/me'); } catch (e) { msg($('fatal'), e.message); $('hello').textContent = ''; return; }
    $('hello').textContent = 'Hi ' + me.name + '. This links your Google Sheet to the campaign. It syncs every 15 minutes.';
    $('botEmail').textContent = me.botEmail;
    show($('step1'));
    if (me.source) {
      $('sheet').value = 'https://docs.google.com/spreadsheets/d/' + me.source.spreadsheet_id;
      stageMap = { ...me.stageMap };
      let status = 'Your sheet is linked. Last sync: ' + (me.source.last_synced_at ? new Date(me.source.last_synced_at).toLocaleString() : 'not yet') + '.';
      if (me.source.last_error) status += ' ' + me.source.last_error;
      msg($('loadMsg'), status, !me.source.last_error);
      load(me.source.tab_name, me.source.header_row);
    }
  }

  async function load(tab, headerRow) {
    $('load').disabled = true;
    try {
      sheet = await api('/api/preview', { sheet: $('sheet').value, tab, headerRow });
      stageMap = { ...sheet.savedStages, ...stageMap };
      if (!me.source || me.source.spreadsheet_id !== sheet.spreadsheetId) show($('loadMsg'), false);
      renderTabs(); renderPreview(); renderFields(); await renderStages();
      ['step2', 'step3', 'step4', 'step5'].forEach((id) => show($(id)));
    } catch (e) {
      msg($('loadMsg'), e.message);
    } finally { $('load').disabled = false; }
  }

  function renderTabs() {
    $('tab').replaceChildren(...sheet.tabs.map((t) => el('option', { value: t, selected: t === sheet.tab }, t)));
    $('headerRow').value = sheet.headerRow;
  }

  function renderPreview() {
    const head = el('tr');
    head.append(...sheet.columns.map((c) => el('th', {}, c.letter + ': ' + (c.header || '—'))));
    const rows = sheet.rows.slice(0, 5).map((r) => {
      const tr = el('tr');
      tr.append(...sheet.columns.map((_, i) => el('td', {}, r[i] ?? '')));
      return tr;
    });
    $('preview').replaceChildren(head, ...rows);
  }

  function renderFields() {
    const box = $('fields'); box.replaceChildren();
    for (const f of me.fields) {
      const [label, required] = FIELD_LABELS[f];
      const wrap = el('div');
      wrap.append(el('label', { htmlFor: 'f_' + f }, label + (required ? '' : ' (optional)')));
      const sel = el('select', { id: 'f_' + f });
      sel.append(el('option', { value: '' }, required ? 'Pick a column' : 'none'));
      for (const c of sheet.columns) sel.append(el('option', { value: c.letter, selected: sheet.columnMap[f] === c.letter }, c.letter + ': ' + (c.header || '(no header)')));
      sel.onchange = () => { sheet.columnMap[f] = sel.value || undefined; if (f === 'stage' || f === 'name') renderStages(); };
      wrap.append(sel);
      if (FIELD_HELP[f]) wrap.append(el('div', { className: 'muted' }, FIELD_HELP[f]));
      box.append(wrap);
    }
  }

  async function renderStages() {
    const box = $('stages'); box.replaceChildren();
    const sc = sheet.columnMap.stage, nc = sheet.columnMap.name;
    if (!sc || !nc) { box.append(el('p', { className: 'muted' }, 'Pick the name and stage columns first.')); return; }
    const si = colIndex(sc), ni = colIndex(nc);
    const counts = new Map();
    for (const r of sheet.rows) {
      if (!String(r[ni] ?? '').trim()) continue;
      const v = norm(r[si]);
      counts.set(v, (counts.get(v) || 0) + 1);
    }
    const values = [...counts.keys()];
    const need = values.filter((v) => !(v in guesses));
    if (need.length) Object.assign(guesses, (await api('/api/guess-stages', { values: need })).guesses);
    values.sort((a, b) => counts.get(b) - counts.get(a));
    for (const v of values) {
      if (!(v in stageMap) && guesses[v]) stageMap[v] = guesses[v];
      const known = v in stageMap;
      const wasUnknown = (me.unknowns || []).some((u) => u.column_name === 'stage' && u.raw_value === v);
      const row = el('div', { className: 'stage-row' + (!known || wasUnknown ? ' unknown' : '') });
      const left = el('div');
      left.append(el('div', {}, v || '(blank)'), el('div', { className: 'count' }, counts.get(v) + (counts.get(v) === 1 ? ' row' : ' rows')));
      const sel = el('select'); sel.setAttribute('aria-label', 'Stage for ' + (v || 'blank'));
      sel.append(el('option', { value: '' }, 'Pick a stage'));
      for (const s of me.stages) sel.append(el('option', { value: s.id, selected: stageMap[v] === s.id }, s.id + '. ' + s.name));
      sel.onchange = () => { if (sel.value) stageMap[v] = Number(sel.value); else delete stageMap[v]; row.classList.toggle('unknown', !sel.value); };
      row.append(left, sel);
      box.append(row);
    }
    if (!values.length) box.append(el('p', { className: 'muted' }, 'No rows found under the header.'));
  }

  $('load').onclick = () => load();
  $('tab').onchange = () => load($('tab').value);
  $('headerRow').onchange = () => load($('tab').value, Number($('headerRow').value));

  $('save').onclick = async () => {
    $('save').disabled = true;
    msg($('saveMsg'), '');
    try {
      const out = await api('/api/save', {
        spreadsheetId: sheet.spreadsheetId, tab: sheet.tab, headerRow: sheet.headerRow,
        columnMap: sheet.columnMap, stageMap,
      });
      const s = out.sync;
      if (s && !s.ok) msg($('saveMsg'), 'Saved, but the sync hit a problem: ' + s.error);
      else msg($('saveMsg'), 'Saved and synced. ' + (s ? s.rowsRead + ' rows read, ' + s.rowsChanged + ' changed.' : '') + ' You can close this page.', true);
    } catch (e) {
      msg($('saveMsg'), e.message);
    } finally { $('save').disabled = false; }
  };

  start();
})();
</script>
</body>
</html>`;
