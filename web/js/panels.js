// ==========================================================================
// panels.js — Right Sidebar (Watchlist/Alerts/Layers/Paper/Notifications)
//             & Expandable Right Drawers (Script Editor & Backtest)
// ==========================================================================
import { calcEMA, formatPrice, parseScriptPreview, SYMBOL_SPECS } from './data.js';

export function runQuickEmaBacktest(bars, fastLen = 20, slowLen = 50, capital = 1000, units = 1, spread = 0.25, slip = 0.05) {
  if (!bars || bars.length < Math.max(fastLen, slowLen) + 5) {
    return { error: 'Not enough bars on active chart for backtest.' };
  }
  const fast = calcEMA(bars, fastLen);
  const slow = calcEMA(bars, slowLen);
  let pos = null;
  let equity = capital;
  let peak = capital;
  let maxDd = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  const trades = [];

  for (let i = 1; i < bars.length; i++) {
    const pf = fast[i - 1], ps = slow[i - 1], cf = fast[i], cs = slow[i];
    if (pf === null || ps === null || cf === null || cs === null) continue;
    const crossUp = pf <= ps && cf > cs;
    const crossDn = pf >= ps && cf < cs;
    const px = bars[i].c;

    if (crossUp && (!pos || pos.side === 'short')) {
      if (pos) {
        const pnl = (pos.entry - (px + spread * 0.5 + slip)) * pos.units;
        equity += pnl;
        if (pnl >= 0) { grossProfit += pnl; wins++; } else grossLoss += Math.abs(pnl);
        trades.push({ side: 'Short', entryTime: pos.t, entry: pos.entry, exitTime: bars[i].t, exit: px, pnl });
      }
      pos = { side: 'long', entry: px + spread * 0.5 + slip, t: bars[i].t, units };
    } else if (crossDn && (!pos || pos.side === 'long')) {
      if (pos) {
        const pnl = ((px - spread * 0.5 - slip) - pos.entry) * pos.units;
        equity += pnl;
        if (pnl >= 0) { grossProfit += pnl; wins++; } else grossLoss += Math.abs(pnl);
        trades.push({ side: 'Long', entryTime: pos.t, entry: pos.entry, exitTime: bars[i].t, exit: px, pnl });
      }
      pos = { side: 'short', entry: px - spread * 0.5 - slip, t: bars[i].t, units };
    }

    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const netPnl = equity - capital;
  const pf = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : 0);
  const wr = trades.length ? (wins / trades.length) * 100 : 0;
  return { trades, netPnl, equity, pf, wr, maxDd, barsTested: bars.length };
}

export function renderWatchlist(container, app) {
  const rowsHtml = ['XAUUSD', 'USDIDX'].map((sym) => {
    const spec = SYMBOL_SPECS[sym];
    const data = app.getLatestQuote(sym);
    const active = app.activePane()?.config.symbol === sym;
    const chgCls = (data.chgPct || 0) >= 0 ? 'up' : 'dn';
    const src = data.source || '—';
    return `
      <div class="wl-row ${active ? 'active' : ''}" data-sym="${sym}">
        <div class="wl-sym">
          <span class="sym-dot ${sym === 'XAUUSD' ? 'gold' : 'usd'}"></span>
          <div><strong>${sym}</strong><small>${spec.description} · ${src}</small></div>
        </div>
        <div class="wl-px">${data.price !== null ? formatPrice(data.price, spec.decimals) : '—'}</div>
        <div class="wl-chg ${chgCls}">${data.chgPct !== null ? ((data.chgPct >= 0 ? '+' : '') + data.chgPct.toFixed(2) + '%') : '—'}</div>
      </div>`;
  }).join('');

  container.innerHTML = `
    <div class="wl-head"><span>Symbol</span><span style="text-align:right">Last</span><span style="text-align:right">Chg%</span></div>
    <div class="wl-group">V1 Core Symbols (2)</div>
    ${rowsHtml}
    <div class="card" style="margin-top:8px;">
      <div class="kv-row"><span>MT5 Bridge</span><strong id="wlMt5Status" style="color:var(--text-dim)">Checking…</strong></div>
      <div class="kv-row"><span>Data Folder</span><small style="color:var(--text-muted)">08_ChartingApp/data/</small></div>
      <button class="btn-ghost" id="wlImportBtn">Import XM / Dukascopy CSV</button>
    </div>`;

  container.querySelectorAll('.wl-row').forEach((el) => {
    el.addEventListener('click', () => app.switchActiveSymbol(el.dataset.sym));
  });
  container.querySelector('#wlImportBtn')?.addEventListener('click', () => app.openCsvImport());

  // Async MT5 status peek
  fetch('/api/mt5/status').then((r) => r.json()).then((st) => {
    const el = container.querySelector('#wlMt5Status');
    if (!el) return;
    el.textContent = st.available ? 'Connected' : 'Off (optional)';
    el.style.color = st.available ? 'var(--bull)' : 'var(--text-muted)';
  }).catch(() => {});
}

export function renderAlerts(container, app) {
  const list = app.state.alerts || [];
  const pane = app.activePane();
  const defPrice = pane?.bars.length ? pane.bars[pane.bars.length - 1].c : 0;

  container.innerHTML = `
    <div class="card">
      <label class="field-label">Symbol
        <select id="alSym" class="field-select">
          <option value="XAUUSD" ${pane?.config.symbol === 'XAUUSD' ? 'selected' : ''}>XAUUSD</option>
          <option value="USDIDX" ${pane?.config.symbol === 'USDIDX' ? 'selected' : ''}>USDIDX</option>
        </select>
      </label>
      <div class="btn-row">
        <select id="alCond" class="field-select">
          <option value="above">Crosses above</option>
          <option value="below">Crosses below</option>
        </select>
        <input id="alPrice" class="field-input" type="number" step="0.01" value="${defPrice ? defPrice.toFixed(pane?.config.decimals || 2) : ''}" />
      </div>
      <button id="alCreate" class="btn-primary">Create local alert</button>
    </div>
    ${list.length ? list.map((a) => `
      <div class="layer-row">
        <div class="layer-meta">
          <strong>${a.symbol} ${a.cond === 'above' ? '≥' : '≤'} ${a.price}</strong>
          <small>${a.triggered ? 'Triggered' : 'Watching'}</small>
        </div>
        <button class="icon-btn xs" data-del="${a.id}" title="Remove">×</button>
      </div>`).join('') : '<div class="empty-note">No price alerts yet. Alerts run locally while the app is open.</div>'}`;

  container.querySelector('#alCreate')?.addEventListener('click', () => {
    const symbol = container.querySelector('#alSym').value;
    const cond = container.querySelector('#alCond').value;
    const price = Number(container.querySelector('#alPrice').value);
    if (!Number.isFinite(price) || price <= 0) return;
    app.addAlert({ id: 'a_' + Date.now(), symbol, cond, price, triggered: false });
    renderAlerts(container, app);
  });
  container.querySelectorAll('[data-del]').forEach((b) => {
    b.addEventListener('click', () => { app.removeAlert(b.dataset.del); renderAlerts(container, app); });
  });
}

export function renderLayers(container, app) {
  const pane = app.activePane();
  if (!pane) return;
  const inds = pane.config.indicators || [];
  const draws = app.drawings.drawings.filter((d) =>
    app.drawings.syncBySymbol ? d.symbol === pane.config.symbol : d.paneId === pane.config.id
  );
  container.innerHTML = `
    <div class="wl-group">Pane ${pane.config.id} · ${pane.config.symbol} (${pane.config.tf})</div>
    <div class="layer-row"><div class="layer-meta"><strong>Price Series (${pane.config.style})</strong><small>${pane.bars.length.toLocaleString()} bars · ${pane.config.feedTag}</small></div></div>
    <div class="wl-group">Indicators (${inds.length})</div>
    ${inds.length ? inds.map((ind) => `
      <div class="layer-row">
        <div class="layer-meta"><strong>${ind.label || ind.type.toUpperCase()}</strong><small>${ind.fromScript ? 'From script' : 'Overlay'}</small></div>
        <button class="icon-btn xs" data-rm-ind="${ind.id}" title="Remove">×</button>
      </div>`).join('') : '<div class="empty-note">No indicators active. Click fx in top bar or Run a script.</div>'}
    <div class="wl-group">Drawings (${draws.length})</div>
    ${draws.length ? draws.map((d) => `
      <div class="layer-row">
        <div class="layer-meta"><strong>${d.type.toUpperCase()} ${d.text ? '· ' + d.text : ''}</strong><small>${d.symbol} @ ${formatPrice(d.p1.p, pane.config.decimals)}</small></div>
        <button class="icon-btn xs" data-rm-draw="${d.id}" title="Delete">×</button>
      </div>`).join('') : '<div class="empty-note">No drawings on this symbol.</div>'}`;

  container.querySelectorAll('[data-rm-ind]').forEach((b) => b.addEventListener('click', () => {
    pane.config.indicators = pane.config.indicators.filter((i) => i.id !== b.dataset.rmInd);
    pane.refreshOverlays();
    app.updateLegend(pane);
    renderLayers(container, app);
  }));
  container.querySelectorAll('[data-rm-draw]').forEach((b) => b.addEventListener('click', () => {
    app.drawings.removeById(b.dataset.rmDraw);
    app.renderAll();
    renderLayers(container, app);
  }));
}

export function renderPaper(container, app) {
  const paper = app.state.paper;
  const pane = app.activePane();
  const sym = pane?.config.symbol || 'XAUUSD';
  const quote = app.getLatestQuote(sym);
  const dec = SYMBOL_SPECS[sym].decimals;
  const unreal = paper.positions.reduce((acc, p) => {
    const q = app.getLatestQuote(p.symbol).price;
    if (q === null) return acc;
    const mult = p.symbol === 'XAUUSD' ? 1 : 100;
    return acc + (p.side === 'buy' ? (q - p.entry) : (p.entry - q)) * p.lots * mult;
  }, 0);
  const equity = paper.balance + unreal;

  container.innerHTML = `
    <div class="card">
      <div class="kv-row"><span>Account</span><strong>Paper USD (Local)</strong></div>
      <div class="kv-row"><span>Balance</span><strong>$${paper.balance.toFixed(2)}</strong></div>
      <div class="kv-row"><span>Unrealized P&amp;L</span><strong class="${unreal >= 0 ? 'up' : 'dn'}">${unreal >= 0 ? '+' : ''}$${unreal.toFixed(2)}</strong></div>
      <div class="kv-row"><span>Equity</span><strong>$${equity.toFixed(2)}</strong></div>
    </div>
    <div class="card">
      <label class="field-label">Active Symbol: <strong style="color:var(--text)">${sym}</strong> (${quote.price !== null ? formatPrice(quote.price, dec) : '—'})</label>
      <label class="field-label">Size (oz / units)
        <input id="ppLots" class="field-input" type="number" step="0.01" min="0.01" value="${paper.qty.toFixed(2)}" />
      </label>
      <div class="btn-row">
        <button id="ppSell" class="btn-bear">SELL ${sym}</button>
        <button id="ppBuy" class="btn-bull">BUY ${sym}</button>
      </div>
      <button id="ppReset" class="btn-ghost">Reset $100.00 Paper Balance</button>
    </div>
    <div class="wl-group">Open Positions (${paper.positions.length})</div>
    ${paper.positions.length ? paper.positions.map((p) => {
      const q = app.getLatestQuote(p.symbol).price ?? p.entry;
      const mult = p.symbol === 'XAUUSD' ? 1 : 100;
      const pnl = (p.side === 'buy' ? (q - p.entry) : (p.entry - q)) * p.lots * mult;
      return `
        <div class="layer-row">
          <div class="layer-meta">
            <strong>${p.side.toUpperCase()} ${p.symbol} (${p.lots})</strong>
            <small>@ ${formatPrice(p.entry, SYMBOL_SPECS[p.symbol].decimals)} · <span class="${pnl >= 0 ? 'up' : 'dn'}">${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}</span></small>
          </div>
          <button class="btn-ghost" style="height:22px;padding:0 7px;font-size:10px;" data-close-pos="${p.id}">Close</button>
        </div>`;
    }).join('') : '<div class="empty-note">No open paper positions.</div>'}`;

  const getQty = () => Math.max(0.01, Number(container.querySelector('#ppLots').value) || 0.01);
  container.querySelector('#ppBuy')?.addEventListener('click', () => { paper.qty = getQty(); app.openPaperTrade(sym, 'buy', paper.qty); renderPaper(container, app); });
  container.querySelector('#ppSell')?.addEventListener('click', () => { paper.qty = getQty(); app.openPaperTrade(sym, 'sell', paper.qty); renderPaper(container, app); });
  container.querySelector('#ppReset')?.addEventListener('click', () => {
    paper.balance = 100; paper.positions = []; paper.closed = [];
    app.saveState(); app.renderAll(); renderPaper(container, app);
  });
  container.querySelectorAll('[data-close-pos]').forEach((b) => b.addEventListener('click', () => {
    app.closePaperTrade(b.dataset.closePos);
    renderPaper(container, app);
  }));
}

export function renderNotifications(container, app) {
  const logs = app.state.notifications || [];
  container.innerHTML = logs.length
    ? logs.slice().reverse().map((n) => `
      <div class="layer-row">
        <div class="layer-meta"><strong>${n.text}</strong><small>${n.time}</small></div>
      </div>`).join('')
    : '<div class="empty-note">All quiet — events, imports, and alert triggers show here.</div>';
}

// ---------------- EXPANDABLE RIGHT DRAWER: SCRIPT EDITOR ----------------
export async function renderScriptDrawer(container, app) {
  container.innerHTML = `
    <div class="script-toolbar">
      <select id="scSelect" class="field-select"><option>Loading scripts…</option></select>
      <button id="scSave" class="btn-ghost" title="Save directly to disk">Save</button>
      <button id="scRun" class="btn-primary" title="Parse & plot overlays on active chart">Add to chart</button>
    </div>
    <div class="editor-wrap">
      <div id="scGutter" class="editor-gutter">1</div>
      <textarea id="scEditor" class="editor-textarea" spellcheck="false" placeholder="// Load a local strategy or indicator script"></textarea>
    </div>
    <div id="scLogs" class="script-logs">Ready. Connected directly to your local scripts folder.</div>
    <div class="script-status">
      <span id="scMeta">Phase 1 Preview Runner (EMA / SMA / VWAP) · Full AST VM in Phase 3</span>
      <span id="scCursor">Line 1, Col 1</span>
    </div>`;

  const sel = container.querySelector('#scSelect');
  const ed = container.querySelector('#scEditor');
  const gut = container.querySelector('#scGutter');
  const logs = container.querySelector('#scLogs');
  const curEl = container.querySelector('#scCursor');

  const syncGutter = () => {
    const lines = ed.value.split('\n').length;
    gut.textContent = Array.from({ length: lines }, (_, i) => i + 1).join('\n');
  };
  const updateCursor = () => {
    const pos = ed.selectionStart || 0;
    const before = ed.value.slice(0, pos).split('\n');
    curEl.textContent = `Line ${before.length}, Col ${before[before.length - 1].length + 1}`;
  };
  ed.addEventListener('input', syncGutter);
  ed.addEventListener('scroll', () => { gut.scrollTop = ed.scrollTop; });
  ed.addEventListener('click', updateCursor);
  ed.addEventListener('keyup', updateCursor);

  const loadScript = async (name) => {
    if (!name) return;
    const r = await fetch(`/api/scripts/${encodeURIComponent(name)}`);
    if (!r.ok) { logs.innerHTML = `<span class="err">Failed to read ${name}</span>`; return; }
    const data = await r.json();
    ed.value = data.content;
    syncGutter();
    logs.innerHTML = `<span class="ok">Loaded</span> ${data.name} (${data.content.split('\n').length} lines from disk)`;
  };

  try {
    const r = await fetch('/api/scripts');
    const data = await r.json();
    const list = data.scripts || [];
    if (!list.length) {
      sel.innerHTML = '<option value="">No scripts found</option>';
    } else {
      sel.innerHTML = list.map((s) => `<option value="${s.name}">${s.name}</option>`).join('');
      const preferred = list.find((s) => s.name.startsWith('09_')) || list[0];
      sel.value = preferred.name;
      await loadScript(preferred.name);
    }
  } catch (err) {
    sel.innerHTML = '<option value="">API offline</option>';
    logs.innerHTML = `<span class="err">Could not fetch /api/scripts: ${err.message}</span>`;
  }

  sel.addEventListener('change', () => loadScript(sel.value));

  container.querySelector('#scSave').addEventListener('click', async () => {
    const name = sel.value;
    if (!name) return;
    const r = await fetch(`/api/scripts/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: ed.value }),
    });
    const out = await r.json();
    logs.innerHTML = out.ok
      ? `<span class="ok">Saved</span> ${out.name} directly to disk`
      : `<span class="err">Save failed: ${out.error}</span>`;
  });

  container.querySelector('#scRun').addEventListener('click', () => {
    const pane = app.activePane();
    if (!pane) return;
    const parsed = parseScriptPreview(ed.value);
    pane.config.indicators = pane.config.indicators.filter((i) => !i.fromScript);
    for (const ov of parsed.overlays) {
      // Avoid duplicating identical EMA/SMA/VWAP already on the pane
      const dup = pane.config.indicators.some((i) => i.type === ov.type && (i.len || 0) === (ov.len || 0));
      if (!dup) pane.config.indicators.push(ov);
    }
    pane.refreshOverlays();
    app.updateLegend(pane);
    logs.innerHTML = `<span class="ok">Parsed "${parsed.title}"</span> (${parsed.isStrategy ? 'strategy' : 'indicator'}) — plotted ${parsed.overlays.length} overlay(s): ${parsed.overlays.map((o) => o.label).join(', ') || 'none detected in Phase 1 preview'}.`;
  });
}

// ---------------- EXPANDABLE RIGHT DRAWER: BACKTEST ----------------
export function renderBacktestDrawer(container, app) {
  const pane = app.activePane();
  const sym = pane?.config.symbol || 'XAUUSD';
  const defSpread = SYMBOL_SPECS[sym]?.spreadDefault ?? 0.25;

  container.innerHTML = `
    <div class="card">
      <div style="font-weight:600;font-size:13px;">Backtest Runner — ${sym} · ${pane?.config.tf || '4h'}</div>
      <div style="font-size:11px;color:var(--text-muted);line-height:1.45;">
        Source: <strong>${pane?.config.feedTag || '—'}</strong> (${pane?.bars.length.toLocaleString() || 0} real bars, zero synthetic interpolation).
        Phase 1 runs an instant EMA-cross baseline check; upcoming phases add full script strategies + real <code>1m</code> fill audit + sensitivity heatmap.
      </div>
    </div>
    <div class="card">
      <div class="btn-row">
        <label class="field-label">Fast EMA<input id="btFast" class="field-input" type="number" value="20" min="2" /></label>
        <label class="field-label">Slow EMA<input id="btSlow" class="field-input" type="number" value="50" min="3" /></label>
      </div>
      <div class="btn-row">
        <label class="field-label">Capital (USD)<input id="btCap" class="field-input" type="number" value="100" min="10" /></label>
        <label class="field-label">Units (oz)<input id="btUnits" class="field-input" type="number" step="0.01" value="0.05" min="0.01" /></label>
      </div>
      <div class="btn-row">
        <label class="field-label">Spread (price)<input id="btSpread" class="field-input" type="number" step="0.01" value="${defSpread}" /></label>
        <label class="field-label">Slippage (price)<input id="btSlip" class="field-input" type="number" step="0.01" value="0.05" /></label>
      </div>
      <button id="btRun" class="btn-primary">Run test on active chart</button>
    </div>
    <div id="btResults"><div class="empty-note">Click <strong>Run test on active chart</strong> to inspect net PnL, profit factor, drawdown, and trade list on your real bars.</div></div>`;

  container.querySelector('#btRun').addEventListener('click', () => {
    const p = app.activePane();
    const resEl = container.querySelector('#btResults');
    if (!p || !p.bars.length) { resEl.innerHTML = '<div class="empty-note">No bars loaded.</div>'; return; }
    const out = runQuickEmaBacktest(
      p.bars,
      Number(container.querySelector('#btFast').value),
      Number(container.querySelector('#btSlow').value),
      Number(container.querySelector('#btCap').value),
      Number(container.querySelector('#btUnits').value),
      Number(container.querySelector('#btSpread').value),
      Number(container.querySelector('#btSlip').value)
    );
    if (out.error) { resEl.innerHTML = `<div class="empty-note">${out.error}</div>`; return; }
    const cls = out.netPnl >= 0 ? 'up' : 'dn';
    const recent = out.trades.slice(-60).reverse();
    const fmtUsd = (v) => (v < 0 ? `-$${Math.abs(v).toFixed(2)}` : `+$${v.toFixed(2)}`);
    resEl.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><small>Net PnL</small><strong class="${cls}">${fmtUsd(out.netPnl)}</strong></div>
        <div class="kpi-card"><small>Profit Factor</small><strong>${Number.isFinite(out.pf) ? out.pf.toFixed(2) : '∞'}</strong></div>
        <div class="kpi-card"><small>Win Rate (${out.trades.length} trades)</small><strong>${out.wr.toFixed(1)}%</strong></div>
        <div class="kpi-card"><small>Max Drawdown</small><strong class="dn">${out.maxDd.toFixed(2)}%</strong></div>
      </div>
      <div class="wl-group">Recent Trades (${recent.length} of ${out.trades.length}) · ${out.barsTested.toLocaleString()} bars</div>
      <table class="bt-table">
        <thead><tr><th>Side</th><th>Entry</th><th>Exit</th><th>PnL</th></tr></thead>
        <tbody>
          ${recent.map((t) => `<tr><td>${t.side}</td><td>${formatPrice(t.entry, p.config.decimals)}</td><td>${formatPrice(t.exit, p.config.decimals)}</td><td class="${t.pnl >= 0 ? 'up' : 'dn'}">${fmtUsd(t.pnl)}</td></tr>`).join('')}
        </tbody>
      </table>`;
  });
}
