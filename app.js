/* Alora Aesthetics Books — vanilla JS PWA, no build step.
   Talks straight to Supabase (PostgREST + RLS). Admins (by email) manage
   everything; staff get the time clock and their own pay stubs. */
'use strict';

const CFG = window.ALORA_CONFIG;
const REST = `${CFG.SUPABASE_URL}/rest/v1`;
const AUTH = `${CFG.SUPABASE_URL}/auth/v1`;
const T = window.AloraTax;

const $ = (id) => document.getElementById(id);
const state = {
  email: null, isAdmin: false, myStaff: null, tab: null,
  staff: [], settings: null, taxcfg: null,
};

// ----------------------------------------------------------------
// Auth (Supabase password grant + refresh) — same pattern as the Hub
// ----------------------------------------------------------------

const session = {
  get access() { return localStorage.getItem('alora_at'); },
  get refresh() { return localStorage.getItem('alora_rt'); },
  save(s) { localStorage.setItem('alora_at', s.access_token); localStorage.setItem('alora_rt', s.refresh_token); },
  clear() { localStorage.removeItem('alora_at'); localStorage.removeItem('alora_rt'); },
};

async function signIn(email, password) {
  const res = await fetch(`${AUTH}/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: CFG.ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
  });
  if (!res.ok) throw new Error('Incorrect email or password.');
  session.save(await res.json());
}

async function refreshSession() {
  if (!session.refresh) return false;
  const res = await fetch(`${AUTH}/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: CFG.ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: session.refresh }),
  });
  if (!res.ok) { session.clear(); return false; }
  session.save(await res.json());
  return true;
}

async function rest(path, options = {}, retried = false) {
  const headers = {
    apikey: CFG.ANON_KEY,
    Authorization: `Bearer ${session.access}`,
    'Content-Type': 'application/json',
    ...(options.headers ?? {}),
  };
  if (options.method && options.method !== 'GET' && !headers.Prefer) headers.Prefer = 'return=representation';
  const res = await fetch(`${REST}${path}`, { ...options, headers });
  if (res.status === 401 && !retried && (await refreshSession())) return rest(path, options, true);
  if (res.status === 401) { showSignin(); throw new Error('signed out'); }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message ?? err.hint ?? `HTTP ${res.status}`);
  }
  if (res.status === 204) return null;
  return res.json();
}
const rpc = (fn, args = {}) => rest(`/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });

// ----------------------------------------------------------------
// Utilities
// ----------------------------------------------------------------

const fmt$ = (n) => (n < 0 ? '-' : '') + '$' + Math.abs(+n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtD = (d) => new Date(d + (String(d).length === 10 ? 'T12:00' : '')).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const fmtDT = (d) => new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const staffName = (id) => state.staff.find((s) => s.id === id)?.name ?? '—';

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000, toR = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * toR / 2) ** 2 +
    Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin((lng2 - lng1) * toR / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const getPosition = () => new Promise((resolve, reject) =>
  navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 12000 }));

// Minimal CSV parser (quotes, commas, CRLF) → array of rows
function parseCSV(text) {
  const rows = [[]]; let cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { rows[rows.length - 1].push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      rows[rows.length - 1].push(cell); cell = '';
      rows.push([]);
    } else cell += c;
  }
  rows[rows.length - 1].push(cell);
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

// OFX/QFX (US Bank download) → [{date, amount, fitid, name, memo}]
function parseOFX(text) {
  const out = [];
  const blocks = text.split(/<STMTTRN>/i).slice(1);
  const tag = (b, t) => (b.match(new RegExp(`<${t}>([^<\r\n]*)`, 'i')) || [])[1]?.trim();
  for (const b of blocks) {
    const dt = tag(b, 'DTPOSTED') || '';
    out.push({
      date: `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)}`,
      amount: parseFloat(tag(b, 'TRNAMT') || '0'),
      fitid: tag(b, 'FITID'),
      name: tag(b, 'NAME') || tag(b, 'PAYEE') || '',
      memo: tag(b, 'MEMO') || '',
    });
  }
  return out.filter((t) => t.date.length === 10 && !isNaN(t.amount));
}

function download(filename, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  a.download = filename; a.click();
  URL.revokeObjectURL(a.href);
}

function dialog(title, bodyHTML, buttons) {
  const dlg = document.createElement('dialog');
  dlg.innerHTML = `<h2 style="margin-top:0">${esc(title)}</h2><div class="dlg-body">${bodyHTML}</div>
    <div class="row" style="justify-content:flex-end;margin-top:14px" id="dlg-btns"></div>`;
  document.body.appendChild(dlg);
  for (const b of buttons) {
    const btn = document.createElement('button');
    btn.className = b.cls || 'ghost'; btn.textContent = b.label;
    btn.onclick = async () => {
      if (b.onClick && (await b.onClick(dlg)) === false) return; // keep open on validation failure
      dlg.close(); dlg.remove();
    };
    dlg.querySelector('#dlg-btns').appendChild(btn);
  }
  dlg.addEventListener('close', () => dlg.remove());
  dlg.showModal();
  return dlg;
}
const toast = (msg) => {
  const d = document.createElement('div');
  d.textContent = msg;
  d.style.cssText = 'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);background:var(--ink);color:#fff;padding:10px 18px;border-radius:999px;z-index:99;font-size:14px;max-width:90vw';
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 3200);
};

// ----------------------------------------------------------------
// Boot
// ----------------------------------------------------------------

function showSignin() {
  session.clear();
  $('signin').classList.add('show');
  $('hdr').style.display = 'none'; $('main').style.display = 'none'; $('tabbar').style.display = 'none';
}

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  $('si-go').onclick = async () => {
    $('signin-err').textContent = '';
    try {
      await signIn($('si-email').value, $('si-pass').value);
      await enter();
    } catch (e) { $('signin-err').textContent = e.message; }
  };
  $('si-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('si-go').click(); });
  $('signout').onclick = () => { session.clear(); location.reload(); };
  if (session.access && (await refreshSession().catch(() => false))) await enter();
}

async function enter() {
  const payload = JSON.parse(atob(session.access.split('.')[1]));
  state.email = (payload.email || '').toLowerCase();
  state.isAdmin = CFG.ADMIN_EMAILS.includes(state.email);

  const [staff, settings, taxcfgRows] = await Promise.all([
    rest('/alora_staff?select=*&order=name').catch(() => []),
    rest('/alora_payroll_settings?select=*').then((r) => r[0]).catch(() => null),
    state.isAdmin ? rest('/alora_tax_config?select=*').catch(() => []) : Promise.resolve([]),
  ]);
  state.staff = staff;
  state.settings = settings;
  state.myStaff = staff.find((s) => (s.email || '').toLowerCase() === state.email) ?? null;
  if (taxcfgRows.length) {
    state.taxcfg = {};
    for (const r of taxcfgRows) state.taxcfg[r.key] = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
  }

  $('signin').classList.remove('show');
  $('hdr').style.display = 'flex'; $('main').style.display = 'block'; $('tabbar').style.display = 'flex';
  $('who').textContent = state.isAdmin ? `${state.email} · admin` : (state.myStaff?.name ?? state.email);

  if (state.isAdmin && !state.settings) {
    // alora_* tables aren't in the database yet
    $('tabbar').style.display = 'none';
    $('main').innerHTML = `<div class="banner"><b>One-time setup:</b> the Alora tables aren't in the database yet.
      From Terminal, in the Family Hub folder:<br>
      <code style="display:block;background:#fff;border-radius:8px;padding:10px;margin-top:8px">
      npx supabase login<br>npx supabase link --project-ref xbdklcxsvdbesquodzsu<br>npx supabase db push</code>
      <div style="margin-top:8px">Then reload this page.</div></div>`;
    return;
  }
  buildTabs();
  setTab(state.isAdmin ? 'dash' : 'clock');
  if (state.isAdmin) checkDeadlineAlerts();
  if (state.isAdmin) autoSyncBoulevard();
}

// Once a day, on first admin open: pull the latest Boulevard exports so the
// numbers stay current without anyone remembering to. Silent unless something
// actually landed; a missing export URL just means it's not set up yet.
async function autoSyncBoulevard() {
  const today = iso(new Date());
  if (localStorage.getItem('alora_autosync') === today) return;
  localStorage.setItem('alora_autosync', today);
  for (const action of ['sync_sales', 'sync_hours']) {
    try {
      const res = await fetch(`${CFG.SUPABASE_URL}/functions/v1/alora-blvd-sync`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access}`, apikey: CFG.ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const out = await res.json().catch(() => ({}));
      if (res.ok && (out.new_rows > 0 || out.inserted > 0)) {
        toast(action === 'sync_sales' ? `Boulevard: ${out.new_rows} new sale lines synced` : `Boulevard: ${out.inserted} shifts synced`);
        if (state.tab === 'dash') vDash();
      }
    } catch { /* offline or not configured — try again tomorrow */ }
  }
}

const TABS_ADMIN = [
  ['dash', '⌂', 'Home'], ['money', '↔', 'Money'], ['payroll', '$', 'Payroll'],
  ['hours', '◷', 'Hours'], ['taxes', '¶', 'Taxes'], ['more', '⋯', 'More'],
];
const TABS_STAFF = [['clock', '◷', 'Clock'], ['mypay', '$', 'My Pay']];

function buildTabs() {
  const tabs = state.isAdmin ? TABS_ADMIN : TABS_STAFF;
  $('tabbar').innerHTML = tabs.map(([id, ico, label]) =>
    `<button data-tab="${id}"><span class="ico">${ico}</span>${label}</button>`).join('');
  for (const b of $('tabbar').querySelectorAll('button')) b.onclick = () => setTab(b.dataset.tab);
}

function setTab(tab) {
  state.tab = tab;
  for (const b of $('tabbar').querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === tab);
  $('main').innerHTML = '<div class="muted" style="padding:30px;text-align:center">Loading…</div>';
  ({ dash: vDash, money: vMoney, payroll: vPayroll, hours: vHours, taxes: vTaxes, more: vMore, clock: vClock, mypay: vMyPay }[tab])()
    .catch((e) => { $('main').innerHTML = `<div class="banner">${esc(e.message)}</div>`; });
}

// ----------------------------------------------------------------
// Deadline alerts (in-app banner + local notification)
// ----------------------------------------------------------------

async function checkDeadlineAlerts() {
  try {
    state.dueSoon = await rpc('alora_deadlines_due_soon', { p_days: 14 });
    if (!state.dueSoon.length) return;
    const key = `alora_notified_${iso(new Date())}`;
    if ('Notification' in window && Notification.permission === 'granted' && !localStorage.getItem(key)) {
      localStorage.setItem(key, '1');
      const n = state.dueSoon[0];
      new Notification('Alora Aesthetics — tax deadline', {
        body: `${n.form} (${n.period_label}) due ${fmtD(n.due_date)}` +
          (state.dueSoon.length > 1 ? ` — and ${state.dueSoon.length - 1} more within 14 days` : ''),
        icon: './icons/icon-192.png',
      });
    }
    if (state.tab === 'dash') vDash();
  } catch { /* non-admin or offline */ }
}

// ----------------------------------------------------------------
// Views — Dashboard
// ----------------------------------------------------------------

async function vDash() {
  const now = new Date();
  const mStart = iso(new Date(now.getFullYear(), now.getMonth(), 1));
  const yStart = `${now.getFullYear()}-01-01`;
  const today = iso(now);
  const [txM, txY] = await Promise.all([
    rest('/rpc/alora_ledger_stats', { method: 'POST', body: JSON.stringify({ p_from: mStart, p_to: today }) }),
    rest('/rpc/alora_ledger_stats', { method: 'POST', body: JSON.stringify({ p_from: yStart, p_to: today }) }),
  ]);
  const accounts = await getAccounts();
  const sum = (rows, types) => rows.reduce((a, t) => {
    const acc = accounts.find((x) => x.id === t.account_id);
    return types.includes(acc?.type) ? a + +t.total : a;
  }, 0);
  const revM = sum(txM, ['income']), expM = -sum(txM, ['cogs', 'expense', 'payroll', 'tax']);
  const revY = sum(txY, ['income']), expY = -sum(txY, ['cogs', 'expense', 'payroll', 'tax']);

  const due = state.dueSoon ?? [];
  $('main').innerHTML = `
    ${due.length ? `<div class="banner">⚠ <b>${due.length}</b> tax deadline${due.length > 1 ? 's' : ''} within 14 days —
      ${due.slice(0, 3).map((d) => `${esc(d.form)} (${esc(d.period_label)}) due ${fmtD(d.due_date)}`).join(' · ')}
      <a href="#" id="go-taxes" style="color:var(--warn);font-weight:600"> → Taxes</a></div>` : ''}
    <h2>This month</h2>
    <div class="grid3">
      <div class="stat"><div class="v">${fmt$(revM)}</div><div class="l">Revenue MTD</div></div>
      <div class="stat"><div class="v">${fmt$(expM)}</div><div class="l">Expenses MTD</div></div>
      <div class="stat"><div class="v">${fmt$(revM - expM)}</div><div class="l">Net MTD</div></div>
    </div>
    <h2>Year to date</h2>
    <div class="grid3">
      <div class="stat"><div class="v">${fmt$(revY)}</div><div class="l">Revenue YTD</div></div>
      <div class="stat"><div class="v">${fmt$(expY)}</div><div class="l">Expenses YTD</div></div>
      <div class="stat"><div class="v">${fmt$(revY - expY)}</div><div class="l">Net YTD</div></div>
    </div>
    ${state.myStaff && state.settings?.hours_source !== 'blvd' ? '<h2>Time clock</h2><div class="card" id="punch-card"></div>' : ''}
    <div class="muted" style="margin-top:14px">Numbers come from the categorized ledger (Money tab). Import bank &
    Boulevard activity under More → Imports to keep them current.</div>`;
  if ($('go-taxes')) $('go-taxes').onclick = (e) => { e.preventDefault(); setTab('taxes'); };
  if ($('punch-card')) renderPunchCard($('punch-card'));
}

// ----------------------------------------------------------------
// Views — Money (ledger + P&L + sales)
// ----------------------------------------------------------------

let accountsCache = null;
async function getAccounts() {
  if (!accountsCache) accountsCache = await rest('/alora_accounts?select=*&order=code');
  return accountsCache;
}

function periodRange(kind) {
  const n = new Date();
  const q = Math.floor(n.getMonth() / 3);
  switch (kind) {
    case 'month': return [iso(new Date(n.getFullYear(), n.getMonth(), 1)), iso(n)];
    case 'lastmonth': return [iso(new Date(n.getFullYear(), n.getMonth() - 1, 1)), iso(new Date(n.getFullYear(), n.getMonth(), 0))];
    case 'quarter': return [iso(new Date(n.getFullYear(), q * 3, 1)), iso(n)];
    case 'year': return [`${n.getFullYear()}-01-01`, iso(n)];
    case 'lastyear': return [`${n.getFullYear() - 1}-01-01`, `${n.getFullYear() - 1}-12-31`];
  }
}

async function vMoney(pl = 'month') {
  const accounts = await getAccounts();
  const [from, to] = periodRange(pl);
  // tx list is display-only (recent 400); all sums come from SQL aggregates
  // so totals stay right no matter how many rows the period holds
  const [tx, ledger, [st]] = await Promise.all([
    rest(`/alora_transactions?select=*&txn_date=gte.${from}&txn_date=lte.${to}&order=txn_date.desc&limit=400`),
    rest('/rpc/alora_ledger_stats', { method: 'POST', body: JSON.stringify({ p_from: from, p_to: to }) }),
    rest('/rpc/alora_sales_stats', { method: 'POST', body: JSON.stringify({ p_from: from, p_to: to }) }),
  ]);

  // P&L by account
  const byAcc = {};
  for (const t of ledger) byAcc[t.account_id ?? 0] = (byAcc[t.account_id ?? 0] || 0) + +t.total;
  const groups = [['income', 'Revenue'], ['cogs', 'Cost of goods'], ['expense', 'Operating expenses'], ['payroll', 'Payroll'], ['tax', 'Tax payments']];
  let plHTML = '', totals = {};
  for (const [type, label] of groups) {
    const rows = accounts.filter((a) => a.type === type && byAcc[a.id]);
    const tot = rows.reduce((s, a) => s + byAcc[a.id], 0);
    totals[type] = tot;
    if (rows.length) plHTML += `<tr><td colspan="2" style="font-weight:600;color:var(--taupe)">${label}</td></tr>` +
      rows.map((a) => `<tr><td style="padding-left:20px">${esc(a.name)}</td><td class="num">${fmt$(Math.abs(byAcc[a.id]))}</td></tr>`).join('') +
      `<tr><td class="right" style="font-weight:600">Total ${label.toLowerCase()}</td><td class="num" style="font-weight:600">${fmt$(Math.abs(tot))}</td></tr>`;
  }
  const uncat = byAcc[0] || 0;
  const net = (totals.income || 0) + (totals.cogs || 0) + (totals.expense || 0) + (totals.payroll || 0) + (totals.tax || 0);
  const svc = +st.services, prod = +st.products, tips = +st.tips;
  const other = +st.other, taxCol = +st.tax, lineCount = +st.lines;

  $('main').innerHTML = `
    <h2>Profit &amp; loss</h2>
    <div class="row" style="margin-bottom:10px">
      ${[['month', 'This month'], ['lastmonth', 'Last month'], ['quarter', 'QTD'], ['year', 'YTD'], ['lastyear', 'Last year']]
        .map(([k, l]) => `<button class="small ${k === pl ? 'primary' : 'ghost'}" data-pl="${k}">${l}</button>`).join('')}
      <span class="muted">${fmtD(from)} – ${fmtD(to)}</span>
    </div>
    <div class="card scroll-x"><table>${plHTML}
      ${uncat ? `<tr><td style="color:var(--warn)">Uncategorized</td><td class="num" style="color:var(--warn)">${fmt$(uncat)}</td></tr>` : ''}
      <tr><td style="font-weight:700;font-size:15px">NET ${net >= 0 ? 'PROFIT' : 'LOSS'}</td>
      <td class="num" style="font-weight:700;font-size:15px;color:${net >= 0 ? 'var(--ok)' : 'var(--bad)'}">${fmt$(net)}</td></tr>
    </table></div>

    <h2>Boulevard sales — same period</h2>
    <div class="grid3" style="margin-bottom:10px">
      <div class="stat"><div class="v">${fmt$(svc)}</div><div class="l">Services</div></div>
      <div class="stat"><div class="v">${fmt$(prod)}</div><div class="l">Products</div></div>
      <div class="stat"><div class="v">${fmt$(tips)}</div><div class="l">Tips</div></div>
      <div class="stat"><div class="v">${fmt$(other)}</div><div class="l">Fees / gift cards / other</div></div>
      <div class="stat"><div class="v">${fmt$(taxCol)}</div><div class="l">Sales tax collected</div></div>
      <div class="stat"><div class="v">${lineCount}</div><div class="l">Sale lines</div></div>
    </div>
    <div class="row" style="margin-bottom:10px">
      <button class="ghost small" id="add-sale">+ Sale line</button>
      <button class="ghost small" id="add-txn">+ Transaction</button>
    </div>

    <h2>Ledger</h2>
    <div class="card scroll-x"><table>
      <tr><th>Date</th><th>Description</th><th>Category</th><th>Src</th><th class="num">Amount</th></tr>
      ${tx.map((t) => {
        const acc = accounts.find((a) => a.id === t.account_id);
        return `<tr data-txn="${t.id}">
          <td>${fmtD(t.txn_date)}</td><td>${esc(t.description)}</td>
          <td><select data-cat="${t.id}" style="font-size:13px;padding:4px">
            <option value="">— pick —</option>
            ${accounts.map((a) => `<option value="${a.id}" ${a.id === t.account_id ? 'selected' : ''}>${esc(a.code + ' ' + a.name)}</option>`).join('')}
          </select></td>
          <td><span class="chip dim">${t.source}</span></td>
          <td class="num" style="color:${t.amount >= 0 ? 'var(--ok)' : 'inherit'}">${fmt$(t.amount)}</td></tr>`;
      }).join('') || '<tr><td colspan="5" class="muted">No transactions in this period. Add one or import under More.</td></tr>'}
    </table></div>`;

  for (const b of document.querySelectorAll('[data-pl]')) b.onclick = () => vMoney(b.dataset.pl);
  for (const sel of document.querySelectorAll('[data-cat]')) sel.onchange = async () => {
    await rest(`/alora_transactions?id=eq.${sel.dataset.cat}`, { method: 'PATCH', body: JSON.stringify({ account_id: sel.value || null }) });
    toast('Categorized');
  };
  $('add-txn').onclick = () => dialog('Add transaction', `
      <div class="grid2">
        <label class="f">Date<input type="date" id="tx-date" value="${iso(new Date())}"></label>
        <label class="f">Amount (negative = money out)<input type="number" step="0.01" id="tx-amt"></label>
      </div>
      <label class="f" style="margin-top:8px">Description<input id="tx-desc"></label>
      <label class="f" style="margin-top:8px">Category<select id="tx-acc">
        ${accountsCache.map((a) => `<option value="${a.id}">${esc(a.code + ' ' + a.name)}</option>`).join('')}</select></label>`,
    [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async () => {
      if (!$('tx-amt').value) return false;
      await rest('/alora_transactions', { method: 'POST', body: JSON.stringify({
        txn_date: $('tx-date').value, amount: +$('tx-amt').value, description: $('tx-desc').value,
        account_id: +$('tx-acc').value, source: 'manual', created_by: state.email }) });
      vMoney(pl);
    } }]);
  $('add-sale').onclick = () => dialog('Add sale line', `
      <div class="grid2">
        <label class="f">Date<input type="date" id="sl-date" value="${iso(new Date())}"></label>
        <label class="f">Provider<select id="sl-staff"><option value="">—</option>
          ${state.staff.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
        <label class="f">Service<input id="sl-svc" placeholder="e.g. Botox 40u"></label>
        <label class="f">Service $<input type="number" step="0.01" id="sl-amt" value="0"></label>
        <label class="f">Product $<input type="number" step="0.01" id="sl-prod" value="0"></label>
        <label class="f">Tip $<input type="number" step="0.01" id="sl-tip" value="0"></label>
        <label class="f">Sales tax collected $<input type="number" step="0.01" id="sl-tax" value="0"></label>
        <label class="f">Taxable (KY 6%)<select id="sl-taxable"><option value="true">Yes — cosmetic service</option><option value="false">No — exempt (e.g. facial)</option></select></label>
      </div>`,
    [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async () => {
      await rest('/alora_sales', { method: 'POST', body: JSON.stringify({
        sale_date: $('sl-date').value, staff_id: $('sl-staff').value || null, service: $('sl-svc').value,
        service_amount: +$('sl-amt').value, product_amount: +$('sl-prod').value, tip_amount: +$('sl-tip').value,
        tax_collected: +$('sl-tax').value, taxable: $('sl-taxable').value === 'true', source: 'manual' }) });
      vMoney(pl);
    } }]);
}

// ----------------------------------------------------------------
// Views — Payroll
// ----------------------------------------------------------------

async function vPayroll() {
  const st = state.settings;
  const periods = T.payPeriods(st.anchor_date, st.frequency, st.pay_lag_days,
    new Date(Date.now() + 45 * 86400000)).slice(-8).reverse();
  const runs = await rest('/alora_payroll_runs?select=*,alora_pay_stubs(gross,net)&order=period_start.desc&limit=30');

  $('main').innerHTML = `
    <h2>Payroll</h2>
    <div class="muted" style="margin-bottom:10px">${st.frequency} · periods anchored ${fmtD(st.anchor_date)} ·
      pay date ${st.pay_lag_days} days after period end · <a href="#" id="pr-settings">change in Settings</a></div>
    <div class="card scroll-x"><table>
      <tr><th>Period</th><th>Pay date</th><th>Status</th><th class="num">Gross</th><th class="num">Net</th><th></th></tr>
      ${periods.map((p) => {
        const run = runs.find((r) => r.period_start === iso(p.start));
        const gross = run ? run.alora_pay_stubs.reduce((s, x) => s + +x.gross, 0) : 0;
        const net = run ? run.alora_pay_stubs.reduce((s, x) => s + +x.net, 0) : 0;
        return `<tr>
          <td>${fmtD(iso(p.start))} – ${fmtD(iso(p.end))}</td>
          <td>${fmtD(iso(p.payDate))}</td>
          <td>${run ? `<span class="chip ${run.status === 'finalized' ? 'ok' : 'warn'}">${run.status}</span>` : '<span class="chip dim">no run</span>'}</td>
          <td class="num">${run ? fmt$(gross) : ''}</td><td class="num">${run ? fmt$(net) : ''}</td>
          <td>${run
            ? `<button class="ghost small" data-open-run="${run.id}">Open</button>`
            : (p.end <= new Date() ? `<button class="primary small" data-new-run="${iso(p.start)}|${iso(p.end)}|${iso(p.payDate)}">Run payroll</button>` : '<span class="muted">future</span>')}
          </td></tr>`;
      }).join('')}
    </table></div>
    <div id="run-detail"></div>`;
  $('pr-settings').onclick = (e) => { e.preventDefault(); setTab('more'); };
  for (const b of document.querySelectorAll('[data-new-run]')) b.onclick = () => {
    const [s, e2, p] = b.dataset.newRun.split('|');
    createRun(s, e2, p);
  };
  for (const b of document.querySelectorAll('[data-open-run]')) b.onclick = () => openRun(b.dataset.openRun);
}

async function createRun(pStart, pEnd, payDate) {
  const [run] = await rest('/alora_payroll_runs', { method: 'POST', body: JSON.stringify({
    period_start: pStart, period_end: pEnd, pay_date: payDate, created_by: state.email }) });
  // build stubs from time clock + sales for each active staff member
  const [entries, comp, priorStubs] = await Promise.all([
    rest(`/alora_time_entries?select=*&clock_in=gte.${pStart}T00:00:00&clock_in=lte.${pEnd}T23:59:59`),
    rest('/rpc/alora_staff_comp', { method: 'POST', body: JSON.stringify({ p_from: pStart, p_to: pEnd }) }),
    rest(`/alora_pay_stubs?select=staff_id,gross,alora_payroll_runs!inner(pay_date)&alora_payroll_runs.pay_date=gte.${payDate.slice(0, 4)}-01-01&alora_payroll_runs.pay_date=lt.${payDate}`),
  ]);
  const stubs = [];
  for (const s of state.staff.filter((x) => x.active)) {
    const mine = entries.filter((t) => t.staff_id === s.id);
    const { hours, otHours } = T.splitOvertime(mine);
    const myComp = comp.find((x) => x.staff_id === s.id);
    const commission = Math.round((myComp?.services ?? 0) * s.commission_rate * 100) / 100;
    const tips = Math.round((+(myComp?.tips ?? 0)) * 100) / 100;
    const ytdGross = priorStubs.filter((x) => x.staff_id === s.id).reduce((a, x) => a + +x.gross, 0);
    if (!hours && !otHours && !commission && !tips) continue;
    const cfg = { ...state.taxcfg, tips_fed_wh: state.settings.tips_fed_wh };
    const stub = T.computeStub(cfg, s, {
      hours, otHours, hourlyRate: +s.hourly_rate, commission, tips, otherPay: 0,
      frequency: state.settings.frequency,
      ytd: { gross: ytdGross, ssWages: ytdGross, futaWages: ytdGross, sutaWages: ytdGross },
    });
    stubs.push({ ...stub, run_id: run.id, staff_id: s.id });
  }
  if (stubs.length) await rest('/alora_pay_stubs', { method: 'POST', body: JSON.stringify(stubs) });
  toast(`Draft run created — ${stubs.length} pay stub${stubs.length === 1 ? '' : 's'}`);
  openRun(run.id);
}

async function openRun(runId) {
  const [run] = await rest(`/alora_payroll_runs?id=eq.${runId}&select=*,alora_pay_stubs(*)`);
  const stubs = run.alora_pay_stubs.sort((a, b) => staffName(a.staff_id).localeCompare(staffName(b.staff_id)));
  const tot = (f) => stubs.reduce((s, x) => s + +x[f], 0);
  const draft = run.status === 'draft';

  $('run-detail').innerHTML = `
    <h2>Run ${fmtD(run.period_start)} – ${fmtD(run.period_end)}
      <span class="chip ${draft ? 'warn' : 'ok'}">${run.status}</span></h2>
    <div class="row" style="margin-bottom:10px">
      ${draft ? `<button class="primary small" id="run-finalize">Finalize run</button>
                 <button class="danger small" id="run-delete">Delete draft</button>` : ''}
      <button class="ghost small" id="run-export">Export CSV</button>
      <span class="muted">Pay date ${fmtD(run.pay_date)}</span>
    </div>
    <div class="card scroll-x"><table>
      <tr><th>Staff</th><th class="num">Hrs</th><th class="num">OT</th><th class="num">Commission</th>
      <th class="num">Tips</th><th class="num">Gross</th><th class="num">Fed</th><th class="num">SS</th>
      <th class="num">Medicare</th><th class="num">KY 3.5%</th><th class="num">BG 2%</th><th class="num">WCPS 0.5%</th>
      <th class="num">Net</th><th></th></tr>
      ${stubs.map((x) => `<tr>
        <td>${esc(staffName(x.staff_id))}</td>
        <td class="num">${x.hours}</td><td class="num">${x.ot_hours}</td>
        <td class="num">${fmt$(x.commission)}</td><td class="num">${fmt$(x.tips)}</td>
        <td class="num" style="font-weight:600">${fmt$(x.gross)}</td>
        <td class="num">${fmt$(x.fed_wh)}</td><td class="num">${fmt$(x.ss_ee)}</td>
        <td class="num">${fmt$(x.medicare_ee)}</td><td class="num">${fmt$(x.ky_wh)}</td>
        <td class="num">${fmt$(x.bg_wh)}</td><td class="num">${fmt$(x.wcps_wh)}</td>
        <td class="num" style="font-weight:600;color:var(--ok)">${fmt$(x.net)}</td>
        <td>${draft ? `<button class="ghost small" data-edit-stub="${x.id}">Edit</button>` : ''}</td></tr>`).join('')}
      <tr style="font-weight:700"><td>Totals</td><td class="num">${tot('hours')}</td><td class="num">${tot('ot_hours')}</td>
        <td class="num">${fmt$(tot('commission'))}</td><td class="num">${fmt$(tot('tips'))}</td>
        <td class="num">${fmt$(tot('gross'))}</td><td class="num">${fmt$(tot('fed_wh'))}</td>
        <td class="num">${fmt$(tot('ss_ee'))}</td><td class="num">${fmt$(tot('medicare_ee'))}</td>
        <td class="num">${fmt$(tot('ky_wh'))}</td><td class="num">${fmt$(tot('bg_wh'))}</td>
        <td class="num">${fmt$(tot('wcps_wh'))}</td><td class="num">${fmt$(tot('net'))}</td><td></td></tr>
    </table></div>
    <div class="card">
      <h3>Employer cost this run</h3>
      <div class="grid3">
        <div class="stat"><div class="v">${fmt$(tot('ss_er') + tot('medicare_er'))}</div><div class="l">FICA match</div></div>
        <div class="stat"><div class="v">${fmt$(tot('futa'))}</div><div class="l">FUTA accrual</div></div>
        <div class="stat"><div class="v">${fmt$(tot('suta'))}</div><div class="l">KY SUTA + SCUF</div></div>
        <div class="stat"><div class="v">${fmt$(tot('gross') + tot('ss_er') + tot('medicare_er') + tot('futa') + tot('suta'))}</div><div class="l">Total cost</div></div>
      </div>
      <div class="muted" style="margin-top:8px">Tips are always FICA-taxed. Federal income-tax withholding on tips is
      ${state.settings.tips_fed_wh ? 'ON' : 'OFF (2025 federal tip-deduction law)'} — change in Settings.</div>
    </div>
    <div id="stub-detail"></div>`;

  if (draft) {
    $('run-finalize').onclick = async () => {
      await rest(`/alora_payroll_runs?id=eq.${runId}`, { method: 'PATCH', body: JSON.stringify({ status: 'finalized' }) });
      toast('Run finalized — stubs are now visible to staff');
      vPayroll();
    };
    $('run-delete').onclick = async () => {
      if (!confirm('Delete this draft run and its stubs?')) return;
      await rest(`/alora_payroll_runs?id=eq.${runId}`, { method: 'DELETE' });
      $('run-detail').innerHTML = '';
      vPayroll();
    };
    for (const b of document.querySelectorAll('[data-edit-stub]')) b.onclick = () => editStub(runId, stubs.find((x) => x.id === b.dataset.editStub));
  }
  $('run-export').onclick = () => {
    const head = 'staff,hours,ot_hours,regular,overtime,commission,tips,other,gross,fed_wh,ss_ee,medicare_ee,ky_wh,bg_wh,wcps_wh,net,ss_er,medicare_er,futa,suta';
    const lines = stubs.map((x) => [staffName(x.staff_id), x.hours, x.ot_hours, x.regular_pay, x.overtime_pay,
      x.commission, x.tips, x.other_pay, x.gross, x.fed_wh, x.ss_ee, x.medicare_ee, x.ky_wh, x.bg_wh, x.wcps_wh,
      x.net, x.ss_er, x.medicare_er, x.futa, x.suta].join(','));
    download(`alora-payroll-${run.period_start}.csv`, [head, ...lines].join('\n'));
  };
}

function editStub(runId, stub) {
  const s = state.staff.find((x) => x.id === stub.staff_id);
  dialog(`Edit stub — ${s.name}`, `
    <div class="grid2">
      <label class="f">Hours<input type="number" step="0.01" id="es-h" value="${stub.hours}"></label>
      <label class="f">OT hours<input type="number" step="0.01" id="es-ot" value="${stub.ot_hours}"></label>
      <label class="f">Hourly rate<input type="number" step="0.01" id="es-rate" value="${stub.hourly_rate}"></label>
      <label class="f">Commission $<input type="number" step="0.01" id="es-com" value="${stub.commission}"></label>
      <label class="f">Tips $<input type="number" step="0.01" id="es-tip" value="${stub.tips}"></label>
      <label class="f">Other pay $<input type="number" step="0.01" id="es-oth" value="${stub.other_pay}"></label>
    </div>
    <div class="muted" style="margin-top:8px">Taxes recompute automatically on save.</div>`,
    [{ label: 'Cancel' }, { label: 'Recompute & save', cls: 'primary', onClick: async () => {
      const cfg = { ...state.taxcfg, tips_fed_wh: state.settings.tips_fed_wh };
      const next = T.computeStub(cfg, s, {
        hours: +$('es-h').value, otHours: +$('es-ot').value, hourlyRate: +$('es-rate').value,
        commission: +$('es-com').value, tips: +$('es-tip').value, otherPay: +$('es-oth').value,
        frequency: state.settings.frequency,
        ytd: { gross: +stub.ytd_gross_before, ssWages: +stub.ytd_gross_before, futaWages: +stub.ytd_gross_before, sutaWages: +stub.ytd_gross_before },
      });
      await rest(`/alora_pay_stubs?id=eq.${stub.id}`, { method: 'PATCH', body: JSON.stringify(next) });
      openRun(runId);
    } }]);
}

// ----------------------------------------------------------------
// Views — Hours (admin time entries)
// ----------------------------------------------------------------

async function vHours(staffId) {
  staffId = staffId || state.staff[0]?.id;
  if (!staffId) { $('main').innerHTML = '<div class="banner">Add staff first (More → Staff).</div>'; return; }
  const from = iso(new Date(Date.now() - 45 * 86400000));
  const entries = await rest(`/alora_time_entries?staff_id=eq.${staffId}&clock_in=gte.${from}T00:00:00&order=clock_in.desc`);
  const hrs = (t) => t.clock_out ? ((new Date(t.clock_out) - new Date(t.clock_in)) / 3600000).toFixed(2) : '';

  $('main').innerHTML = `
    <h2>Hours</h2>
    <div class="row" style="margin-bottom:10px">
      <select id="hrs-staff">${state.staff.map((s) => `<option value="${s.id}" ${s.id === staffId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
      <button class="ghost small" id="hrs-add">+ Manual entry</button>
      <span class="muted">last 45 days · ${entries.filter((t) => t.clock_out).reduce((a, t) => a + +hrs(t), 0).toFixed(1)} h total</span>
    </div>
    <div class="card scroll-x"><table>
      <tr><th>In</th><th>Out</th><th class="num">Hours</th><th>Source</th><th>Location</th><th></th></tr>
      ${entries.map((t) => `<tr>
        <td>${fmtDT(t.clock_in)}</td>
        <td>${t.clock_out ? fmtDT(t.clock_out) : '<span class="chip warn">open</span>'}</td>
        <td class="num">${hrs(t)}</td>
        <td><span class="chip dim">${t.source}</span>${t.note ? ` <span class="muted">${esc(t.note)}</span>` : ''}</td>
        <td class="muted">${t.in_lat ? `${t.in_lat.toFixed(4)}, ${t.in_lng.toFixed(4)}` : '—'}</td>
        <td class="row">
          ${!t.clock_out ? `<button class="ghost small" data-close-punch="${t.id}">Close now</button>` : ''}
          <button class="danger small" data-del-punch="${t.id}">✕</button></td></tr>`).join('')
        || '<tr><td colspan="6" class="muted">No entries.</td></tr>'}
    </table></div>`;

  $('hrs-staff').onchange = () => vHours($('hrs-staff').value);
  $('hrs-add').onclick = () => dialog('Manual time entry', `
      <div class="grid2">
        <label class="f">Clock in<input type="datetime-local" id="me-in"></label>
        <label class="f">Clock out<input type="datetime-local" id="me-out"></label>
      </div>
      <label class="f" style="margin-top:8px">Note<input id="me-note" placeholder="reason for manual entry"></label>`,
    [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async () => {
      if (!$('me-in').value) return false;
      await rest('/alora_time_entries', { method: 'POST', body: JSON.stringify({
        staff_id: staffId, clock_in: new Date($('me-in').value).toISOString(),
        clock_out: $('me-out').value ? new Date($('me-out').value).toISOString() : null,
        source: 'manual', entered_by: state.email, note: $('me-note').value }) });
      vHours(staffId);
    } }]);
  for (const b of document.querySelectorAll('[data-close-punch]')) b.onclick = async () => {
    await rest(`/alora_time_entries?id=eq.${b.dataset.closePunch}`, { method: 'PATCH', body: JSON.stringify({ clock_out: new Date().toISOString() }) });
    vHours(staffId);
  };
  for (const b of document.querySelectorAll('[data-del-punch]')) b.onclick = async () => {
    if (!confirm('Delete this time entry?')) return;
    await rest(`/alora_time_entries?id=eq.${b.dataset.delPunch}`, { method: 'DELETE' });
    vHours(staffId);
  };
}

// ----------------------------------------------------------------
// Views — Taxes (calendar + compliance + config)
// ----------------------------------------------------------------

function deadlinePeriodRange(d) {
  const qm = d.period_label.match(/^(\d{4}) Q(\d)$/);
  if (qm) { const y = +qm[1], q = +qm[2]; return [iso(new Date(y, (q - 1) * 3, 1)), iso(new Date(y, q * 3, 0))]; }
  if (/^\d{4}$/.test(d.period_label)) return [`${d.period_label}-01-01`, `${d.period_label}-12-31`];
  const mm = new Date(d.period_label.replace(' ', ' 1, ')); // "Jun 2026" → "Jun 1, 2026"
  if (!isNaN(mm)) return [iso(new Date(mm.getFullYear(), mm.getMonth(), 1)), iso(new Date(mm.getFullYear(), mm.getMonth() + 1, 0))];
  return null;
}

async function estimateDeadline(d, stubs) {
  const range = deadlinePeriodRange(d);
  if (!range) return null;
  const inRange = (x, f) => x[f] >= range[0] && x[f] <= range[1];
  const S = stubs.filter((x) => inRange(x, 'pay_date'));
  const sum = (f) => S.reduce((a, x) => a + +x[f], 0);
  switch (d.form) {
    case '941': case '941 deposit':
      return sum('fed_wh') + sum('ss_ee') + sum('ss_er') + sum('medicare_ee') + sum('medicare_er');
    case 'K-1': return sum('ky_wh');
    case 'UI-3': return sum('suta');
    case '940': return sum('futa');
    case 'Withholding': return d.jurisdiction === 'bgky' ? sum('bg_wh') : sum('wcps_wh');
    case 'Sales & Use': // aggregate in SQL — the sales table outgrew client paging
      return +(await rest('/rpc/alora_sales_tax_range',
        { method: 'POST', body: JSON.stringify({ p_from: range[0], p_to: range[1] }) }));
    default: return null;
  }
}

async function vTaxes() {
  const today = iso(new Date());
  const yStart = `${new Date().getFullYear()}-01-01`;
  const [deadlines, payments, stubs] = await Promise.all([
    rest(`/alora_tax_deadlines?select=*&due_date=gte.${iso(new Date(Date.now() - 45 * 86400000))}&order=due_date&limit=60`),
    rest(`/alora_tax_payments?select=*&order=paid_date.desc&limit=200`),
    rest('/alora_pay_stubs?select=fed_wh,ss_ee,ss_er,medicare_ee,medicare_er,ky_wh,bg_wh,wcps_wh,suta,futa,alora_payroll_runs!inner(pay_date,status)&alora_payroll_runs.status=eq.finalized')
      .then((rows) => rows.map((r) => ({ ...r, pay_date: r.alora_payroll_runs.pay_date }))),
  ]);

  const JUR = { federal: 'Federal', kentucky: 'Kentucky', bgky: 'City of Bowling Green', wcps: 'Warren Co. Schools' };
  const upcoming = deadlines.filter((d) => d.status === 'upcoming');
  const rows = [];
  for (const d of upcoming) {
    const est = await estimateDeadline(d, stubs);
    const days = Math.ceil((new Date(d.due_date) - new Date(today)) / 86400000);
    rows.push({ d, est, days });
  }
  rows.sort((a, b) => a.days - b.days);

  const ytdByJur = {};
  for (const p of payments.filter((p) => p.paid_date >= yStart)) ytdByJur[p.jurisdiction] = (ytdByJur[p.jurisdiction] || 0) + +p.amount;

  $('main').innerHTML = `
    <h2>Filing calendar</h2>
    <div class="row" style="margin-bottom:10px">
      <button class="ghost small" id="tx-gen">Generate ${new Date().getFullYear() + 1} deadlines</button>
      <button class="ghost small" id="tx-notif">${'Notification' in window && Notification.permission === 'granted' ? '🔔 Notifications on' : 'Enable notifications'}</button>
    </div>
    <div class="card scroll-x"><table>
      <tr><th>Due</th><th></th><th>Jurisdiction</th><th>Form</th><th>Period</th><th class="num">Est. owed</th><th></th></tr>
      ${rows.map(({ d, est, days }) => `<tr>
        <td>${fmtD(d.due_date)}</td>
        <td>${days < 0 ? '<span class="chip bad">overdue</span>' : days <= 14 ? `<span class="chip warn">${days}d</span>` : `<span class="chip dim">${days}d</span>`}</td>
        <td>${JUR[d.jurisdiction]}</td><td>${esc(d.form)}</td><td>${esc(d.period_label)}</td>
        <td class="num">${est != null && est > 0 ? fmt$(est) : '<span class="muted">—</span>'}</td>
        <td class="row"><button class="primary small" data-pay-dl="${d.id}">Record payment</button>
            <button class="ghost small" data-file-dl="${d.id}">Filed / N.A.</button></td></tr>`).join('')
        || '<tr><td colspan="7" class="muted">Nothing upcoming — generate a year above.</td></tr>'}
    </table></div>
    <div class="muted" style="margin-bottom:14px">Estimates come from finalized payroll runs and imported sales.
    A deadline with an estimate but no recorded payment is what's missing.</div>

    <h2>Compliance — payments log</h2>
    <div class="grid3" style="margin-bottom:10px">
      ${Object.entries(JUR).map(([k, l]) =>
        `<div class="stat"><div class="v">${fmt$(ytdByJur[k] || 0)}</div><div class="l">${l} YTD</div></div>`).join('')}
    </div>
    <div class="card scroll-x"><table>
      <tr><th>Paid</th><th>Jurisdiction</th><th>Form</th><th>Period</th><th class="num">Amount</th><th>Confirmation</th></tr>
      ${payments.map((p) => `<tr><td>${fmtD(p.paid_date)}</td><td>${JUR[p.jurisdiction]}</td>
        <td>${esc(p.form)}</td><td>${esc(p.period_label)}</td><td class="num">${fmt$(p.amount)}</td>
        <td class="muted">${esc(p.confirmation || '')}</td></tr>`).join('')
        || '<tr><td colspan="6" class="muted">No payments recorded yet.</td></tr>'}
    </table></div>

    <h2>Tax rates (editable)</h2>
    <div class="card scroll-x"><table id="cfg-table">
      <tr><th>Setting</th><th>Value</th><th>Note</th></tr>
      ${Object.entries(state.taxcfg).map(([k, v]) => `<tr>
        <td style="min-width:160px">${esc(k)}</td>
        <td><input data-cfg="${k}" value='${esc(JSON.stringify(v))}' style="font-size:13px;min-width:130px;max-width:340px;width:100%"></td>
        <td class="muted"></td></tr>`).join('')}
    </table>
    <div class="row" style="margin-top:10px"><button class="primary small" id="cfg-save">Save rates</button>
    <span class="muted">Seeded with 2026 values (KY 3.5%, BG 2%, WCPS 0.5%, KY sales 6%). Re-verify every January.</span></div></div>`;

  $('tx-gen').onclick = async () => {
    const n = await rpc('alora_generate_deadlines', { p_year: new Date().getFullYear() + 1 });
    toast(`${n} deadlines added`); vTaxes();
  };
  $('tx-notif').onclick = async () => {
    const p = await Notification.requestPermission();
    toast(p === 'granted' ? 'Notifications enabled — you\'ll get a heads-up 14 days out' : 'Notifications blocked');
    vTaxes();
  };
  for (const b of document.querySelectorAll('[data-pay-dl]')) b.onclick = () => {
    const row = rows.find((r) => r.d.id === b.dataset.payDl);
    recordPayment(row.d, row.est);
  };
  for (const b of document.querySelectorAll('[data-file-dl]')) b.onclick = async () => {
    await rest(`/alora_tax_deadlines?id=eq.${b.dataset.fileDl}`, { method: 'PATCH', body: JSON.stringify({ status: 'filed' }) });
    vTaxes();
  };
  $('cfg-save').onclick = async () => {
    for (const inp of document.querySelectorAll('[data-cfg]')) {
      let val;
      try { val = JSON.parse(inp.value); } catch { toast(`Invalid value for ${inp.dataset.cfg}`); return; }
      await rest(`/alora_tax_config?key=eq.${inp.dataset.cfg}`, { method: 'PATCH', body: JSON.stringify({ value: val, updated_at: new Date().toISOString() }) });
      state.taxcfg[inp.dataset.cfg] = val;
    }
    toast('Rates saved');
  };
}

function recordPayment(d, est) {
  dialog(`Record payment — ${d.form} (${d.period_label})`, `
    <div class="grid2">
      <label class="f">Date paid<input type="date" id="tp-date" value="${iso(new Date())}"></label>
      <label class="f">Amount<input type="number" step="0.01" id="tp-amt" value="${est ? est.toFixed(2) : ''}"></label>
      <label class="f">Method<input id="tp-method" placeholder="EFTPS / OneStop / check…"></label>
      <label class="f">Confirmation #<input id="tp-conf"></label>
    </div>`,
    [{ label: 'Cancel' }, { label: 'Save & mark paid', cls: 'primary', onClick: async () => {
      if (!$('tp-amt').value) return false;
      await rest('/alora_tax_payments', { method: 'POST', body: JSON.stringify({
        deadline_id: d.id, jurisdiction: d.jurisdiction, form: d.form, period_label: d.period_label,
        paid_date: $('tp-date').value, amount: +$('tp-amt').value, method: $('tp-method').value,
        confirmation: $('tp-conf').value, created_by: state.email }) });
      await rest(`/alora_tax_deadlines?id=eq.${d.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'paid' }) });
      // mirror into the ledger so P&L includes it
      const accounts = await getAccounts();
      const accCode = { federal: '8100', kentucky: '8200', bgky: '8300', wcps: '8400' }[d.jurisdiction];
      const acc = accounts.find((a) => a.code === accCode);
      await rest('/alora_transactions', { method: 'POST', body: JSON.stringify({
        txn_date: $('tp-date').value, amount: -Math.abs(+$('tp-amt').value),
        description: `Tax payment — ${d.form} ${d.period_label}`, account_id: acc?.id, source: 'manual', created_by: state.email }) });
      vTaxes();
    } }]);
}

// ----------------------------------------------------------------
// Views — More (imports, staff, settings)
// ----------------------------------------------------------------

async function vMore() {
  const st = state.settings;
  $('main').innerHTML = `
    <h2>Imports</h2>
    <div class="grid2">
      <div class="card">
        <h3>US Bank — business checking</h3>
        <p class="muted">Online banking → Account activity → Download (CSV or Quicken/OFX).
        Re-importing the same file is safe — duplicates are skipped.</p>
        <input type="file" id="imp-bank" accept=".csv,.ofx,.qfx,.txt" style="margin-top:8px">
      </div>
      <div class="card">
        <h3>Boulevard — sales export</h3>
        <p class="muted">Boulevard dashboard → Reports → Sales (detail) → Export CSV.
        You'll map the columns once; the mapping is remembered.</p>
        <input type="file" id="imp-blvd" accept=".csv" style="margin-top:8px">
      </div>
    </div>
    <div class="card" style="margin-top:10px">
      <h3>Boulevard — auto-sync</h3>
      <p class="muted">Pulls sales and the staff time clock straight from Boulevard's recurring report
      exports. Runs by itself once a day when you open the app; the buttons force it now.
      Sales dedupe by Sale ID; hours replace the covered days, so fix shifts in Boulevard and re-sync.</p>
      <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:8px">
        <button class="primary small" id="bs-sync">Sync sales now</button>
        <button class="primary small" id="bh-sync">Sync hours now</button>
        <button class="ghost small" id="bh-seturl">Set export URLs</button>
        <button class="ghost small" id="bh-setup">One-time API setup</button>
      </div>
      <div class="muted" id="bh-msg" style="margin-top:6px;min-height:18px"></div>
    </div>
    <div id="imp-out"></div>

    <h2>Staff</h2>
    <div class="card scroll-x">
      <button class="primary small" id="staff-add" style="margin-bottom:8px">+ Staff member</button>
      <table><tr><th>Name</th><th>Email (login)</th><th class="num">Rate</th><th class="num">Comm %</th><th>W-4</th><th>Local</th><th></th></tr>
      ${state.staff.map((s) => `<tr style="${s.active ? '' : 'opacity:.5'}">
        <td>${esc(s.name)}${s.active ? '' : ' <span class="chip dim">inactive</span>'}</td>
        <td class="muted">${esc(s.email || '—')}</td>
        <td class="num">${fmt$(s.hourly_rate)}/h</td>
        <td class="num">${(s.commission_rate * 100).toFixed(1)}%</td>
        <td class="muted">${s.filing_status}${s.w4_step2 ? ' ·2j' : ''}</td>
        <td class="muted">${s.works_in_bg ? 'BG' : ''}${s.warren_resident ? ' WCPS' : ''}</td>
        <td><button class="ghost small" data-edit-staff="${s.id}">Edit</button></td></tr>`).join('')}
      </table>
    </div>

    <h2>Payroll & clinic settings</h2>
    <div class="card">
      <div class="grid2">
        <label class="f">First pay period starts<input type="date" id="set-anchor" value="${st.anchor_date}"></label>
        <label class="f">Frequency<select id="set-freq">
          ${['weekly', 'biweekly', 'semimonthly', 'monthly'].map((f) => `<option ${f === st.frequency ? 'selected' : ''}>${f}</option>`).join('')}
        </select></label>
        <label class="f">Hours tracking source<select id="set-hours-src">
          <option value="app" ${st.hours_source !== 'blvd' ? 'selected' : ''}>App clock in/out (punch button)</option>
          <option value="blvd" ${st.hours_source === 'blvd' ? 'selected' : ''}>Boulevard time clock (sync)</option>
        </select></label>
        <label class="f">Pay date lag (days after period end)<input type="number" id="set-lag" value="${st.pay_lag_days}"></label>
        <label class="f">Withhold federal income tax on tips?<select id="set-tips">
          <option value="false" ${!st.tips_fed_wh ? 'selected' : ''}>No (2025 tip-deduction law)</option>
          <option value="true" ${st.tips_fed_wh ? 'selected' : ''}>Yes</option></select></label>
        <label class="f">Clock-in geofence radius (m)<input type="number" id="set-fence" value="${st.geofence_m}"></label>
        <label class="f">Clinic location<button class="ghost small" id="set-loc" style="margin-top:2px">
          ${st.clinic_lat ? `${st.clinic_lat.toFixed(4)}, ${st.clinic_lng.toFixed(4)} — update` : 'Set to my current location'}</button></label>
      </div>
      <button class="primary small" id="set-save" style="margin-top:10px">Save settings</button>
      <div class="muted" style="margin-top:8px">FICA always applies to tips regardless of the tip toggle — the toggle
      only affects federal income-tax withholding estimates.</div>
    </div>`;

  $('imp-bank').onchange = () => importBank($('imp-bank').files[0]);
  $('imp-blvd').onchange = () => importBoulevard($('imp-blvd').files[0]);

  const blvdSync = async (payload) => {
    try {
      const res = await fetch(`${CFG.SUPABASE_URL}/functions/v1/alora-blvd-sync`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access}`, apikey: CFG.ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      return out;
    } catch (e) { toast(e.message); return null; }
  };
  $('bh-sync').onclick = async () => {
    $('bh-msg').textContent = 'Syncing hours…';
    const out = await blvdSync({ action: 'sync_hours' });
    $('bh-msg').textContent = out
      ? `✓ ${out.inserted} shifts synced, ${out.replaced} replaced` +
        (out.unmatched.length ? ` — no staff match for: ${out.unmatched.join(', ')} (add them under Staff, then re-sync)` : '')
      : '';
  };
  $('bs-sync').onclick = async () => {
    $('bh-msg').textContent = 'Syncing sales…';
    const out = await blvdSync({ action: 'sync_sales' });
    $('bh-msg').textContent = out
      ? `✓ sales ${out.window[0]} → ${out.window[1]}: ${out.new_rows} new lines (${out.rows - out.new_rows} already in)`
      : '';
  };
  $('bh-seturl').onclick = () => dialog('Boulevard export URLs', `
    <p class="muted">Paste the signed fileUrl of each recurring report export — it always serves the latest CSV.
    Leave one blank to keep what's saved.</p>
    <label class="f">Sales export URL<input id="bs-url" placeholder="https://dashboard.boulevard.io/api/2020-01/report_exports/…"></label>
    <label class="f">Hours export URL<input id="bh-url" placeholder="https://dashboard.boulevard.io/api/2020-01/report_exports/…"></label>`,
    [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async () => {
      let ok = true;
      if ($('bs-url').value.trim()) ok = !!(await blvdSync({ action: 'set_url', kind: 'sales', url: $('bs-url').value.trim() })) && ok;
      if ($('bh-url').value.trim()) ok = !!(await blvdSync({ action: 'set_url', kind: 'hours', url: $('bh-url').value.trim() })) && ok;
      if (ok) toast('Saved — tap the sync buttons to test');
      return ok;
    } }]);
  $('bh-setup').onclick = () => dialog('Boulevard API setup (one time)', `
    <p class="muted">Requires Boulevard <b>Enterprise API access</b> (ask Boulevard support to enable it).
    Build each report in Boulevard's dashboard first — sales: the line-item report you already use
    (Sale ID, Sale Date, Staff, Sale Type, Net Sales, Sales Tax); hours: staff name + clock in/out —
    then copy each report's ID from the browser URL bar while viewing it. Leave an ID blank to skip it.</p>
    <div class="grid2">
      <label class="f">API key<input id="ba-key" autocomplete="off"></label>
      <label class="f">API secret<input id="ba-sec" autocomplete="off"></label>
      <label class="f">Business ID<input id="ba-biz"></label>
      <label class="f">Sales report ID<input id="ba-rep-sales"></label>
      <label class="f">Hours report ID<input id="ba-rep-hours"></label>
    </div>
    <p class="muted">Creates daily-refreshing exports and saves their signed URLs — after this the app
    keeps itself current (auto-sync on open, or the sync buttons).</p>`,
    [{ label: 'Cancel' }, { label: 'Create daily exports', cls: 'primary', onClick: async () => {
      const base = { api_key: $('ba-key').value.trim(), secret_key: $('ba-sec').value.trim(),
        business_id: $('ba-biz').value.trim() };
      let ok = true, made = [];
      for (const [kind, id] of [['sales', $('ba-rep-sales').value.trim()], ['hours', $('ba-rep-hours').value.trim()]]) {
        if (!id) continue;
        const out = await blvdSync({ action: 'create_export', kind, ...base, report_id: id,
          date_attribute: kind === 'sales' ? 'Sale Date' : 'Date' });
        if (out) made.push(`${kind}: "${out.report_name}"`); else ok = false;
      }
      if (made.length) toast(`Daily export created — ${made.join(' · ')}`);
      return ok && made.length > 0;
    } }]);

  $('staff-add').onclick = () => editStaff(null);
  for (const b of document.querySelectorAll('[data-edit-staff]')) b.onclick = () => editStaff(state.staff.find((s) => s.id === b.dataset.editStaff));
  $('set-loc').onclick = async () => {
    try {
      const pos = await getPosition();
      state._loc = { clinic_lat: pos.coords.latitude, clinic_lng: pos.coords.longitude };
      $('set-loc').textContent = `${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)} — captured`;
    } catch { toast('Could not get location'); }
  };
  $('set-save').onclick = async () => {
    const body = {
      anchor_date: $('set-anchor').value, frequency: $('set-freq').value,
      pay_lag_days: +$('set-lag').value, tips_fed_wh: $('set-tips').value === 'true',
      hours_source: $('set-hours-src').value,
      geofence_m: +$('set-fence').value, ...(state._loc || {}),
    };
    [state.settings] = await rest('/alora_payroll_settings?id=eq.true', { method: 'PATCH', body: JSON.stringify(body) });
    toast('Settings saved');
  };
}

function editStaff(s) {
  const v = (f, d = '') => s ? (s[f] ?? d) : d;
  dialog(s ? `Edit — ${s.name}` : 'New staff member', `
    <div class="grid2">
      <label class="f">Name<input id="st-name" value="${esc(v('name'))}"></label>
      <label class="f">Email (their sign-in)<input id="st-email" value="${esc(v('email'))}"></label>
      <label class="f">Hourly rate<input type="number" step="0.01" id="st-rate" value="${v('hourly_rate', 0)}"></label>
      <label class="f">Commission % of services<input type="number" step="0.1" id="st-comm" value="${(v('commission_rate', 0) * 100).toFixed(1)}"></label>
      <label class="f">Hire date<input type="date" id="st-hire" value="${v('hire_date') || ''}"></label>
      <label class="f">Active<select id="st-active"><option value="true" ${v('active', true) ? 'selected' : ''}>Yes</option><option value="false" ${v('active', true) ? '' : 'selected'}>No</option></select></label>
    </div>
    <h3>W-4 (federal withholding)</h3>
    <div class="grid2">
      <label class="f">Filing status<select id="st-fs">
        ${[['single', 'Single / MFS'], ['married', 'Married filing jointly'], ['head', 'Head of household']]
          .map(([k, l]) => `<option value="${k}" ${v('filing_status', 'single') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="f">Step 2 checked (two jobs)<select id="st-s2"><option value="false" ${v('w4_step2') ? '' : 'selected'}>No</option><option value="true" ${v('w4_step2') ? 'selected' : ''}>Yes</option></select></label>
      <label class="f">Step 3 dependents credit ($/yr)<input type="number" id="st-dep" value="${v('w4_dependents', 0)}"></label>
      <label class="f">Step 4a other income ($/yr)<input type="number" id="st-oi" value="${v('w4_other_income', 0)}"></label>
      <label class="f">Step 4b deductions ($/yr)<input type="number" id="st-ded" value="${v('w4_deductions', 0)}"></label>
      <label class="f">Step 4c extra withholding ($/payday)<input type="number" step="0.01" id="st-x" value="${v('w4_extra_wh', 0)}"></label>
    </div>
    <h3>Local taxes</h3>
    <div class="grid2">
      <label class="f">Works in Bowling Green city (2%)<select id="st-bg"><option value="true" ${v('works_in_bg', true) ? 'selected' : ''}>Yes</option><option value="false" ${v('works_in_bg', true) ? '' : 'selected'}>No</option></select></label>
      <label class="f">Warren Co. resident (0.5% WCPS)<select id="st-wc"><option value="true" ${v('warren_resident', true) ? 'selected' : ''}>Yes</option><option value="false" ${v('warren_resident', true) ? '' : 'selected'}>No</option></select></label>
    </div>
    <h3>Phone login (for clock in/out)</h3>
    <div class="grid2">
      <label class="f">Starter password (8+ characters)<input id="st-pass" type="text" autocomplete="off" placeholder="e.g. Alora2026!"></label>
      <div class="row" style="align-items:flex-end;gap:6px;padding-bottom:4px">
        <button class="primary small" id="st-mklogin" type="button">Create login</button>
        <button class="ghost small" id="st-repass" type="button">Reset password</button>
      </div>
    </div>
    <div class="muted" id="st-login-msg">Uses the Email field above. Create it once, share the password, and they sign in at the app link — the clock in/out button is on their Home screen.</div>`,
    [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async () => {
      if (!$('st-name').value.trim()) return false;
      const body = {
        name: $('st-name').value.trim(), email: $('st-email').value.trim().toLowerCase() || null,
        hourly_rate: +$('st-rate').value, commission_rate: +$('st-comm').value / 100,
        hire_date: $('st-hire').value || null, active: $('st-active').value === 'true',
        filing_status: $('st-fs').value, w4_step2: $('st-s2').value === 'true',
        w4_dependents: +$('st-dep').value, w4_other_income: +$('st-oi').value,
        w4_deductions: +$('st-ded').value, w4_extra_wh: +$('st-x').value,
        works_in_bg: $('st-bg').value === 'true', warren_resident: $('st-wc').value === 'true',
      };
      if (s) await rest(`/alora_staff?id=eq.${s.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      else await rest('/alora_staff', { method: 'POST', body: JSON.stringify(body) });
      state.staff = await rest('/alora_staff?select=*&order=name');
      vMore();
    } }]);
  const loginCall = async (action) => {
    const email = $('st-email').value.trim().toLowerCase();
    const pass = $('st-pass').value;
    if (!email) { $('st-login-msg').textContent = '⚠ Fill in the Email field first.'; return; }
    if (pass.length < 8) { $('st-login-msg').textContent = '⚠ Password must be at least 8 characters.'; return; }
    $('st-login-msg').textContent = 'Working…';
    try {
      const res = await fetch(`${CFG.SUPABASE_URL}/functions/v1/alora-admin`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access}`, apikey: CFG.ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, staff_id: s?.id, email, password: pass }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      $('st-login-msg').textContent = action === 'create_login'
        ? `✓ Login created for ${email} — share the password with them, then Save.`
        : `✓ Password reset for ${email}.`;
    } catch (e) { $('st-login-msg').textContent = `⚠ ${e.message}`; }
  };
  $('st-mklogin').onclick = () => loginCall('create_login');
  $('st-repass').onclick = () => loginCall('reset_password');
}

// ----------------------------------------------------------------
// Imports
// ----------------------------------------------------------------

async function importBank(file) {
  if (!file) return;
  const text = await file.text();
  let txns;
  if (/<OFX|<STMTTRN/i.test(text)) {
    txns = parseOFX(text).map((t) => ({ txn_date: t.date, amount: t.amount, description: t.name, memo: t.memo, external_id: t.fitid }));
  } else {
    const rows = parseCSV(text);
    const head = rows[0].map((h) => h.toLowerCase());
    const col = (...names) => head.findIndex((h) => names.some((n) => h.includes(n)));
    const iDate = col('date'), iAmt = col('amount'), iName = col('name', 'description', 'transaction'), iMemo = col('memo');
    if (iDate < 0 || iAmt < 0) { toast('Could not find Date/Amount columns in this CSV'); return; }
    txns = rows.slice(1).map((r) => ({
      txn_date: normDate(r[iDate]), amount: parseFloat(String(r[iAmt]).replace(/[$,]/g, '')),
      description: r[iName] ?? '', memo: iMemo >= 0 ? r[iMemo] : null, external_id: null,
    })).filter((t) => t.txn_date && !isNaN(t.amount));
  }
  let added = 0;
  for (const t of txns) {
    t.source = 'usbank'; t.created_by = state.email;
    t.import_hash = await sha256(`usbank|${t.external_id ?? ''}|${t.txn_date}|${t.amount}|${t.description}`);
    try {
      await rest('/alora_transactions', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(t) });
      added++;
    } catch (e) { if (!/duplicate|409|unique/i.test(e.message)) throw e; }
  }
  await rest('/alora_import_batches', { method: 'POST', body: JSON.stringify({
    source: 'usbank', filename: file.name, row_count: txns.length, new_rows: added, imported_by: state.email }) });
  $('imp-out').innerHTML = `<div class="banner" style="background:#e4eee4;border-color:#bcd4bc;color:var(--ok)">
    US Bank: ${txns.length} rows read, <b>${added} new</b> imported (${txns.length - added} already present).
    Categorize them on the Money tab.</div>`;
}

const normDate = (s) => {
  s = String(s).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
};

async function importBoulevard(file) {
  if (!file) return;
  const rows = parseCSV(await file.text());
  const head = rows[0];
  const saved = JSON.parse(localStorage.getItem('alora_blvd_map') || 'null');
  const fields = [['date', 'Sale date *'], ['saleid', 'Sale ID'], ['staff', 'Staff / provider'], ['client', 'Client'],
    ['service', 'Service name'], ['prodname', 'Product name'],
    ['type', 'Sale type (row-typed exports)'], ['amount', 'Amount (with Sale type)'],
    ['svc_amt', 'Service amount (column-split exports)'], ['prod_amt', 'Product amount'],
    ['tip', 'Tip amount'], ['tax', 'Sales tax collected']];
  // exact header match wins over contains-match so e.g. "sales tax" beats
  // "product sales tax" and "service name" beats "location name"
  const guess = (key) => {
    const hints = { date: ['sale date', 'date'], saleid: ['sale id', 'order id', 'invoice'],
      staff: ['staff', 'provider', 'employee'], client: ['client', 'customer'],
      service: ['service name', 'service description', 'item name', 'service'],
      prodname: ['product name'], type: ['sale type', 'line type', 'item type'],
      amount: ['net sales', 'net amount', 'amount', 'total'],
      svc_amt: ['gross service sales', 'net service sales', 'service sales', 'services sales', 'service amount', 'service total', 'subtotal'],
      prod_amt: ['gross retail product sales', 'retail product sales', 'product sales', 'products sales', 'product amount'],
      tip: ['tip sales', 'tip amount', 'gratuity amount'], tax: ['sales tax', 'tax'] }[key];
    const lower = head.map((h) => h.toLowerCase().trim().replace(/^﻿/, ''));
    for (const n of hints) { const i = lower.indexOf(n); if (i >= 0) return i; }
    for (const n of hints) { const i = lower.findIndex((h) => h.includes(n)); if (i >= 0) return i; }
    return -1;
  };
  dialog('Map Boulevard columns', `
    <p class="muted">Found ${rows.length - 1} rows. Match each field to a column from your export:</p>
    <div class="grid2">${fields.map(([key, label]) => `
      <label class="f">${label}<select id="bm-${key}">
        <option value="-1">— none —</option>
        ${head.map((h, i) => `<option value="${i}" ${(saved?.[key] ?? guess(key)) === i ? 'selected' : ''}>${esc(h)}</option>`).join('')}
      </select></label>`).join('')}
    </div>`,
    [{ label: 'Cancel' }, { label: `Import ${rows.length - 1} rows`, cls: 'primary', onClick: async () => {
      const map = {};
      for (const [key] of fields) map[key] = +$(`bm-${key}`).value;
      if (map.date < 0) { toast('Sale date column is required'); return false; }
      localStorage.setItem('alora_blvd_map', JSON.stringify(map));
      const get = (r, k) => map[k] >= 0 ? r[map[k]] : '';
      const num = (r, k) => parseFloat(String(get(r, k)).replace(/[$,]/g, '')) || 0;
      let added = 0, n = 0;
      const seenKeys = new Map(); // occurrence counter: identical lines within a sale stay distinct
      for (const r of rows.slice(1)) {
        const sale_date = normDate(get(r, 'date'));
        if (!sale_date) continue;
        n++;
        const staffName2 = String(get(r, 'staff')).trim().toLowerCase();
        const staff = state.staff.find((s) => s.name.toLowerCase() === staffName2 || staffName2.includes(s.name.toLowerCase().split(' ')[0]));
        // Two Boulevard export shapes:
        //  A. row-typed (Sale Type column: service / product / gratuity / fee /
        //     gift_card…) with one amount column — bucket the amount by type;
        //  B. column-split (separate service/product/tip amount columns).
        const saleType = map.type >= 0 ? String(get(r, 'type')).trim().toLowerCase() : '';
        let svc = 0, prod = 0, tip = 0, other = 0;
        if (map.type >= 0 && map.amount >= 0) {
          const amt = num(r, 'amount');
          if (/service|treatment/.test(saleType)) svc = amt;
          else if (/product|retail/.test(saleType)) prod = amt;
          else if (/grat|tip/.test(saleType)) tip = amt;
          else other = amt;   // fee, gift_card, account_balance, adjustments…
        } else {
          svc = num(r, 'svc_amt'); prod = num(r, 'prod_amt'); tip = num(r, 'tip');
        }
        const desc = String(get(r, 'service') || get(r, 'prodname') || saleType || '').trim();
        // With a Sale ID the dedup key survives column reorders/renames in
        // future exports; without one, fall back to hashing the whole row.
        const saleId = String(get(r, 'saleid')).trim();
        let key = saleId
          ? `blvd|${saleId}|${desc}|${svc}|${prod}|${tip}|${other}|${num(r, 'tax')}`
          : `blvd|${sale_date}|${r.join('|')}`;
        const dup = (seenKeys.get(key) || 0) + 1;
        seenKeys.set(key, dup);
        if (dup > 1) key += `#${dup}`;
        const body = {
          sale_date, staff_id: staff?.id ?? null, client_ref: get(r, 'client'), service: desc,
          service_amount: svc, product_amount: prod,
          tip_amount: tip, other_amount: other, tax_collected: num(r, 'tax'),
          taxable: num(r, 'tax') > 0, source: 'boulevard',
          external_id: saleId || null,
          import_hash: await sha256(key),
        };
        try {
          await rest('/alora_sales', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(body) });
          added++;
        } catch (e) { if (!/duplicate|409|unique/i.test(e.message)) throw e; }
      }
      await rest('/alora_import_batches', { method: 'POST', body: JSON.stringify({
        source: 'boulevard', filename: file.name, row_count: n, new_rows: added, imported_by: state.email }) });
      $('imp-out').innerHTML = `<div class="banner" style="background:#e4eee4;border-color:#bcd4bc;color:var(--ok)">
        Boulevard: ${n} rows read, <b>${added} new</b> imported (${n - added} duplicates skipped).</div>`;
    } }]);
}

// ----------------------------------------------------------------
// Staff views — time clock + my pay
// ----------------------------------------------------------------

async function renderPunchCard(el) {
  const open = (await rest(`/alora_time_entries?staff_id=eq.${state.myStaff.id}&clock_out=is.null&order=clock_in.desc&limit=1`))[0];
  el.innerHTML = `
    <button class="punchbtn ${open ? 'out' : ''}" id="punch">${open ? 'CLOCK OUT' : 'CLOCK IN'}</button>
    <div class="muted" style="text-align:center">${open ? `On the clock since ${fmtDT(open.clock_in)}` : 'Location is recorded with each punch'}</div>
    <div id="punch-msg" class="muted" style="text-align:center;min-height:18px"></div>`;
  $('punch').onclick = async () => {
    $('punch').disabled = true;
    $('punch-msg').textContent = 'Getting location…';
    let coords = {};
    try {
      const pos = await getPosition();
      coords = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
    } catch { /* record punch anyway; note it */ }
    const st = state.settings;
    let note = coords.lat ? null : 'no location available';
    if (coords.lat && st?.clinic_lat) {
      const dist = haversineM(coords.lat, coords.lng, st.clinic_lat, st.clinic_lng);
      if (dist > (st.geofence_m || 250)) note = `⚠ ${Math.round(dist)}m from clinic`;
    }
    try {
      if (open) {
        await rest(`/alora_time_entries?id=eq.${open.id}`, { method: 'PATCH', body: JSON.stringify({
          clock_out: new Date().toISOString(), out_lat: coords.lat, out_lng: coords.lng, out_accuracy: coords.acc,
          note: [open.note, note].filter(Boolean).join(' · ') || null }) });
        toast('Clocked out');
      } else {
        await rest('/alora_time_entries', { method: 'POST', body: JSON.stringify({
          staff_id: state.myStaff.id, clock_in: new Date().toISOString(),
          in_lat: coords.lat, in_lng: coords.lng, in_accuracy: coords.acc,
          source: 'geo', entered_by: state.email, note }) });
        toast('Clocked in' + (note ? ` — ${note}` : ''));
      }
    } catch (e) { toast(e.message); }
    if (state.tab === 'clock') vClock(); else renderPunchCard(el);
  };
}

async function vClock() {
  if (!state.myStaff) {
    $('main').innerHTML = '<div class="banner">Your login isn\'t linked to a staff profile yet — ask an admin to add your email under More → Staff.</div>';
    return;
  }
  const st = state.settings;
  const periods = st ? T.payPeriods(st.anchor_date, st.frequency, st.pay_lag_days, new Date()) : [];
  const cur = periods[periods.length - 1];
  const from = cur ? iso(cur.start) : iso(new Date(Date.now() - 14 * 86400000));
  const entries = await rest(`/alora_time_entries?staff_id=eq.${state.myStaff.id}&clock_in=gte.${from}T00:00:00&order=clock_in.desc`);
  const done = entries.filter((t) => t.clock_out);
  const totalH = done.reduce((a, t) => a + (new Date(t.clock_out) - new Date(t.clock_in)) / 3600000, 0);

  $('main').innerHTML = `
    <h2 style="text-align:center">Hi, ${esc(state.myStaff.name.split(' ')[0])}</h2>
    <div class="card" id="punch-card"></div>
    <h2>This pay period ${cur ? `<span class="muted" style="font-size:13px">${fmtD(iso(cur.start))} – ${fmtD(iso(cur.end))}</span>` : ''}</h2>
    <div class="grid2" style="margin-bottom:10px">
      <div class="stat"><div class="v">${totalH.toFixed(1)} h</div><div class="l">Hours worked</div></div>
      <div class="stat"><div class="v">${entries.length}</div><div class="l">Punches</div></div>
    </div>
    <div class="card scroll-x"><table>
      <tr><th>In</th><th>Out</th><th class="num">Hours</th></tr>
      ${entries.map((t) => `<tr><td>${fmtDT(t.clock_in)}</td>
        <td>${t.clock_out ? fmtDT(t.clock_out) : '<span class="chip warn">open</span>'}</td>
        <td class="num">${t.clock_out ? ((new Date(t.clock_out) - new Date(t.clock_in)) / 3600000).toFixed(2) : ''}</td></tr>`).join('')
        || '<tr><td colspan="3" class="muted">No punches yet.</td></tr>'}
    </table></div>`;
  renderPunchCard($('punch-card'));
}

async function vMyPay() {
  if (!state.myStaff) { $('main').innerHTML = '<div class="banner">Your login isn\'t linked to a staff profile yet — ask an admin.</div>'; return; }
  const stubs = (await rest(`/alora_pay_stubs?select=*,alora_payroll_runs!inner(period_start,period_end,pay_date,status)&staff_id=eq.${state.myStaff?.id}&alora_payroll_runs.status=eq.finalized&limit=60`))
    .sort((a, b) => b.alora_payroll_runs.pay_date.localeCompare(a.alora_payroll_runs.pay_date));
  $('main').innerHTML = `
    <h2>My pay stubs</h2>
    ${stubs.map((x) => `<div class="card">
      <div class="row"><b class="grow">${fmtD(x.alora_payroll_runs.period_start)} – ${fmtD(x.alora_payroll_runs.period_end)}</b>
        <span class="muted">paid ${fmtD(x.alora_payroll_runs.pay_date)}</span></div>
      <div class="scroll-x"><table>
        <tr><td>Hours ${x.hours}${x.ot_hours > 0 ? ` + ${x.ot_hours} OT` : ''} @ ${fmt$(x.hourly_rate)}</td><td class="num">${fmt$(+x.regular_pay + +x.overtime_pay)}</td></tr>
        ${+x.commission ? `<tr><td>Commission</td><td class="num">${fmt$(x.commission)}</td></tr>` : ''}
        ${+x.tips ? `<tr><td>Tips</td><td class="num">${fmt$(x.tips)}</td></tr>` : ''}
        ${+x.other_pay ? `<tr><td>Other</td><td class="num">${fmt$(x.other_pay)}</td></tr>` : ''}
        <tr><td><b>Gross</b></td><td class="num"><b>${fmt$(x.gross)}</b></td></tr>
        <tr><td>Federal withholding</td><td class="num">−${fmt$(x.fed_wh)}</td></tr>
        <tr><td>Social Security</td><td class="num">−${fmt$(x.ss_ee)}</td></tr>
        <tr><td>Medicare</td><td class="num">−${fmt$(x.medicare_ee)}</td></tr>
        <tr><td>Kentucky</td><td class="num">−${fmt$(x.ky_wh)}</td></tr>
        ${+x.bg_wh ? `<tr><td>City of Bowling Green</td><td class="num">−${fmt$(x.bg_wh)}</td></tr>` : ''}
        ${+x.wcps_wh ? `<tr><td>Warren Co. Schools</td><td class="num">−${fmt$(x.wcps_wh)}</td></tr>` : ''}
        <tr><td><b>Net pay</b></td><td class="num" style="color:var(--ok)"><b>${fmt$(x.net)}</b></td></tr>
      </table></div></div>`).join('') || '<div class="muted">No finalized pay stubs yet.</div>'}`;
}

boot();
