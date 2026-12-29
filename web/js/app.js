// ==========================================================================
// app.js — Candela Orchestrator (XAUUSD + USDIDX, Multi-Pane Shell)
// ==========================================================================
import { ChartPaneEngine } from './chart.js';
import { formatPrice, resampleBars, SYMBOL_SPECS, TF_MAP, TIMEFRAMES } from './data.js';
import { DrawingManager } from './drawings.js';
import {
  renderAlerts,
  renderBacktestDrawer,
  renderLayers,
  renderNotifications,
  renderPaper,
  renderScriptDrawer,
  renderWatchlist,
} from './panels.js';

const STATE_KEY = 'candela_state_v2';

class CandelaApp {
  constructor() {
    this.rawData = {
      XAUUSD: { bars: [], meta: { source: '—', baseSeconds: 14400 } },
      USDIDX: { bars: [], meta: { source: '—', baseSeconds: 14400 } },
    };
    this.paneBars = {}; // live per-pane exact-TF bars cache
    this.liveQuotes = { XAUUSD: null, USDIDX: null };
    this.feedMode = 'auto'; // 'auto' (MT5 + Yahoo DXY) | 'public' (Binance XAUUSDT + Yahoo DXY) | 'local'
    this.liveTimer = null;
    this.liveEnabled = true;

    this.state = this._loadState();
    this.panes = [];
    this.activePaneId = 1;
    this.activeSidebar = null;
    this.activeDrawer = null;

    this.drawings = new DrawingManager(() => {
      this.renderAll();
      if (this.activeSidebar === 'layers') this._refreshSidebar();
    });

    this._init();
  }

  _defaultState() {
    return {
      layout: 3, // default 3-pane layout
      linkCrosshair: true,
      linkTime: false,
      showOneClick: true,
      session: 'UTC',
      alerts: [],
      notifications: [],
      paper: { balance: 100, qty: 1.0, positions: [], closed: [] },
      paneConfigs: [
        { id: 1, symbol: 'XAUUSD', tf: '5m', style: 'candles', scaleMode: 'regular', autoScale: true, invertScale: false, showVolume: true, indicators: [{ id: 'ema20', type: 'ema', len: 20, color: '#457b9d', width: 1.4, label: 'EMA 20' }, { id: 'ema200', type: 'ema', len: 200, color: '#9ca3af', width: 1.6, label: 'EMA 200' }] },
        { id: 2, symbol: 'XAUUSD', tf: '4h', style: 'candles', scaleMode: 'regular', autoScale: true, invertScale: false, showVolume: true, indicators: [] },
        { id: 3, symbol: 'USDIDX', tf: '15m', style: 'candles', scaleMode: 'regular', autoScale: true, invertScale: false, showVolume: true, indicators: [{ id: 'ema50', type: 'ema', len: 50, color: '#64b5f6', width: 1.4, label: 'EMA 50' }] },
        { id: 4, symbol: 'USDIDX', tf: '1D', style: 'candles', scaleMode: 'regular', autoScale: true, invertScale: false, showVolume: true, indicators: [] },
      ],
    };
  }

  _loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
      if (saved && Array.isArray(saved.paneConfigs)) return { ...this._defaultState(), ...saved };
    } catch {}
    return this._defaultState();
  }

  saveState() {
    try {
      this.state.paneConfigs = this.state.paneConfigs.map((c) => ({ ...c }));
      localStorage.setItem(STATE_KEY, JSON.stringify(this.state));
    } catch {}
  }

  notify(text) {
    const t = new Date().toISOString().slice(11, 19) + ' UTC';
    this.state.notifications.push({ text, time: t });
    if (this.state.notifications.length > 40) this.state.notifications.shift();
    if (this.activeSidebar === 'notifications') this._refreshSidebar();
  }

  async _init() {
    this._bindGlobalControls();
    this._startClock();
    this._buildPanes();
    this._startLoop();

    // Auto-start live feeds immediately (XM MT5 first, free Binance/Yahoo fallback, archive fallback)
    this.feedMode = this.state.feedMode || 'auto';
    this.liveEnabled = this.feedMode !== 'local';
    await this.loadAllPanesData(false);
    this._syncTopBar();
    this._updateStatusLine();
    if (this.liveEnabled) this._startLivePolling();

    window.addEventListener('resize', () => this.panes.forEach((p) => p.resize()));
  }

  async loadAllPanesData(preserveView = false) {
    if (this.feedMode === 'local') {
      await Promise.all([this.loadSymbol('XAUUSD'), this.loadSymbol('USDIDX')]);
      this.paneBars = {};
      this.rebuildAllSeries(preserveView);
      this._updateLivePill();
      return;
    }

    await Promise.all(this.panes.map((p) => this.loadPaneLive(p, preserveView)));
    await this._pollLiveTicks();
    this._updateLivePill();
  }

  async loadPaneLive(pane, preserveView = false) {
    const sym = pane.config.symbol;
    const tf = pane.config.tf;
    try {
      const res = await fetch(`/api/live/bars?symbol=${encodeURIComponent(sym)}&tf=${encodeURIComponent(tf)}&provider=${encodeURIComponent(this.feedMode)}&count=3000`);
      const data = await res.json();
      if (res.ok && data.bars?.length) {
        this.paneBars[pane.config.id] = { bars: data.bars, meta: data.meta || {} };
        pane.config.session = this.state.session;
        pane.config.decimals = SYMBOL_SPECS[sym]?.decimals ?? 2;
        pane.config.isLive = Boolean(data.meta?.live);
        pane.config.feedTag = data.meta?.source || 'LIVE';
        pane.setBars(data.bars, { preserveView });
        this.updateLegend(pane, null);
        // Mirror latest bar meta for watchlist fallback
        this.rawData[sym] = { bars: data.bars, meta: data.meta || {} };
        return;
      }
    } catch (err) {
      this.notify(`Live bars error (${sym} ${tf}): ${err.message}`);
    }
    // Fallback to local archive
    await this.loadSymbol(sym);
    this._rebuildPaneSeries(pane, preserveView);
  }

  _updateLivePill() {
    const pill = document.getElementById('btnLiveFeed');
    const lbl = document.getElementById('liveFeedLabel');
    if (this.feedMode === 'local') {
      pill.classList.remove('online', 'error');
      lbl.textContent = 'Local History';
      return;
    }
    const gSrc = this.liveQuotes.XAUUSD?.source || this.rawData.XAUUSD?.meta?.source || '';
    const dSrc = this.liveQuotes.USDIDX?.source || this.rawData.USDIDX?.meta?.source || '';
    const isRealLive = Boolean(this.liveQuotes.XAUUSD || this.liveQuotes.USDIDX);
    pill.classList.toggle('online', isRealLive);
    pill.classList.toggle('error', !isRealLive);
    const shortG = gSrc.includes('XM-MT5') ? 'XM-MT5' : (gSrc.includes('BINANCE') ? 'Binance' : 'Gold');
    const shortD = dSrc.includes('XM-MT5') ? 'MT5' : (dSrc.includes('YAHOO') ? 'DXY' : '');
    lbl.textContent = isRealLive ? `Live · ${shortG}${shortD ? ' / ' + shortD : ''}` : 'Connecting…';
  }

  _startLivePolling() {
    this._stopLivePolling();
    this.liveTimer = setInterval(() => this._pollLiveTicks(), 1500);
  }

  _stopLivePolling() {
    if (this.liveTimer) { clearInterval(this.liveTimer); this.liveTimer = null; }
  }

  async _pollLiveTicks() {
    if (!this.liveEnabled) return;
    try {
      const r = await fetch(`/api/live/tick?provider=${encodeURIComponent(this.feedMode)}`);
      if (!r.ok) return;
      const ticks = await r.json();
      let updated = false;
      for (const sym of ['XAUUSD', 'USDIDX']) {
        const tk = ticks[sym];
        if (!tk || !Number.isFinite(tk.price)) continue;
        this.liveQuotes[sym] = tk;
        this._checkAlerts(sym, tk.price);
        this._applyTickToPanes(sym, tk);
        updated = true;
      }
      if (updated) {
        this._updateLivePill();
        this._updateStatusLine();
        if (this.activeSidebar === 'watchlist' || this.activeSidebar === 'paper') this._refreshSidebar();
      }
    } catch {}
  }

  _applyTickToPanes(sym, tk) {
    for (const p of this.panes) {
      if (p.config.symbol !== sym || !p.bars.length) continue;
      // Never mix a tick from a different feed/basis (e.g., futures vs cash DXY) into loaded bars
      if (p.config.feedTag && tk.source && p.config.feedTag !== tk.source) continue;
      const tfSec = TF_MAP[p.config.tf]?.sec || 300;
      const bucket = Math.floor(tk.time / tfSec) * tfSec;
      const last = p.bars[p.bars.length - 1];
      const px = tk.price;
      if (bucket > last.t) {
        p.bars.push({ t: bucket, o: px, h: px, l: px, c: px, v: 1 });
        p.setBars(p.bars, { preserveView: true });
      } else {
        last.c = px;
        if (px > last.h) last.h = px;
        if (px < last.l) last.l = px;
        p.needsRender = true;
      }
      p.config.isLive = true;
      p.config.feedTag = tk.source;
      this.updateLegend(p, null);
    }
  }

  async loadSymbol(sym) {
    try {
      const res = await fetch(`/api/bars?symbol=${encodeURIComponent(sym)}`);
      const data = await res.json();
      if (res.ok && data.bars?.length) {
        this.rawData[sym] = { bars: data.bars, meta: data.meta || {} };
        this.notify(`Loaded ${sym}: ${data.bars.length.toLocaleString()} bars (${data.meta?.source})`);
      } else {
        this.notify(`No local data found for ${sym}. Drop a CSV into 08_ChartingApp/data/`);
      }
    } catch (err) {
      this.notify(`Failed to load ${sym}: ${err.message}`);
    }
  }

  getLatestQuote(sym) {
    const live = this.liveQuotes[sym];
    const entry = this.rawData[sym];
    const bars = entry?.bars || [];
    const prev = bars.length > 1 ? bars[bars.length - 2].c : (live?.prevClose ?? (bars[0]?.c || null));
    if (live && this.liveEnabled) {
      const chg = prev ? live.price - prev : 0;
      const chgPct = prev ? (chg / prev) * 100 : 0;
      return { price: live.price, bid: live.bid, ask: live.ask, spread: live.spread, chg, chgPct, source: live.source };
    }
    if (!bars.length) return { price: null, bid: null, ask: null, chg: null, chgPct: null, source: entry?.meta?.source || 'NONE' };
    const last = bars[bars.length - 1];
    const chg = prev ? last.c - prev : 0;
    const chgPct = prev ? (chg / prev) * 100 : 0;
    return { price: last.c, bid: last.c, ask: last.c, chg, chgPct, source: entry.meta?.source || 'LOCAL' };
  }

  _buildPanes() {
    this.panes.forEach((p) => p.destroy());
    this.panes = [];
    const grid = document.getElementById('chartGrid');
    grid.className = `chart-grid layout-${this.state.layout}`;
    grid.innerHTML = '';

    const count = this.state.layout;
    for (let i = 0; i < count; i++) {
      const cfg = this.state.paneConfigs[i];
      cfg.decimals = SYMBOL_SPECS[cfg.symbol]?.decimals ?? 2;
      cfg.session = this.state.session;
      cfg.feedTag = this.rawData[cfg.symbol]?.meta?.source || 'LOCAL';
      cfg.isLive = cfg.symbol === 'XAUUSD' && this.liveEnabled;

      const el = document.createElement('section');
      el.className = `chart-pane ${cfg.id === this.activePaneId ? 'active' : ''}`;
      el.dataset.paneId = cfg.id;
      el.innerHTML = `
        <div class="pane-legend" id="legend-${cfg.id}"></div>
        <canvas></canvas>
        <button class="pane-scale-gear" title="Scale settings" data-scale-pane="${cfg.id}">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1"/></svg>
        </button>`;
      grid.appendChild(el);

      const engine = new ChartPaneEngine(el, cfg, {
        onFocus: (id) => this.focusPane(id),
        onCrosshair: (src, time, price, bar) => this._handleCrosshair(src, time, price, bar),
        onViewChange: (src) => {
          if (this.state.linkTime) {
            for (const other of this.panes) {
              if (other !== src) { other.viewStart = src.viewStart; other.viewCount = src.viewCount; other.needsRender = true; }
            }
          }
        },
        getPositions: (sym) => this.state.paper.positions.filter((p) => p.symbol === sym),
      });
      engine.drawHook = this.drawings;
      el.querySelector('[data-scale-pane]').addEventListener('click', (e) => {
        e.stopPropagation();
        this._openScalePopover(e.currentTarget, engine);
      });
      this.panes.push(engine);
    }

    if (!this.panes.some((p) => p.config.id === this.activePaneId)) {
      this.activePaneId = this.panes[0]?.config.id || 1;
    }
    this.rebuildAllSeries(false);
  }

  activePane() {
    return this.panes.find((p) => p.config.id === this.activePaneId) || this.panes[0] || null;
  }

  focusPane(id) {
    this.activePaneId = id;
    this.panes.forEach((p) => p.paneEl.classList.toggle('active', p.config.id === id));
    this._syncTopBar();
    if (this.activeSidebar === 'layers' || this.activeSidebar === 'paper' || this.activeSidebar === 'watchlist') this._refreshSidebar();
  }

  rebuildAllSeries(preserveView = true) {
    for (const p of this.panes) this._rebuildPaneSeries(p, preserveView);
  }

  _rebuildPaneSeries(pane, preserveView = true) {
    const raw = this.rawData[pane.config.symbol];
    const baseSec = raw?.meta?.baseSeconds || 14400;
    const { bars, upsampled } = resampleBars(raw?.bars || [], baseSec, pane.config.tf, this.state.session);
    pane.config.session = this.state.session;
    pane.config.decimals = SYMBOL_SPECS[pane.config.symbol]?.decimals ?? 2;
    pane.config.isLive = pane.config.symbol === 'XAUUSD' && this.liveEnabled;
    const srcTag = pane.config.isLive ? 'BINANCE-PAXG' : (raw?.meta?.source || 'LOCAL');
    pane.config.feedTag = upsampled ? `${srcTag} (base ${raw?.meta?.baseTimeframe || '4h'})` : srcTag;
    pane.setBars(bars, { preserveView });
    this.updateLegend(pane, null);
  }

  updateLegend(pane, hoverBar = null) {
    const el = document.getElementById(`legend-${pane.config.id}`);
    if (!el) return;
    const spec = SYMBOL_SPECS[pane.config.symbol];
    const dec = spec.decimals;
    const bar = hoverBar || pane.bars[pane.bars.length - 1];
    const prev = pane.bars.length > 1 ? pane.bars[pane.bars.length - 2] : bar;
    const chg = bar && prev ? bar.c - prev.c : 0;
    const chgPct = bar && prev && prev.c ? (chg / prev.c) * 100 : 0;
    const dirCls = bar && bar.c >= bar.o ? 'up' : 'dn';
    const liveTk = this.liveEnabled ? this.liveQuotes[pane.config.symbol] : null;
    const spread = spec.spreadDefault;
    const bid = liveTk?.bid ?? (bar ? bar.c - spread * 0.5 : null);
    const ask = liveTk?.ask ?? (bar ? bar.c + spread * 0.5 : null);

    const indsHtml = (pane.config.indicators || []).map((ind) =>
      `<span class="legend-ind-chip"><span class="dot" style="background:${ind.color || '#64b5f6'}"></span>${ind.label || ind.type}<span class="x" data-rm="${ind.id}">×</span></span>`
    ).join('');

    el.innerHTML = `
      <div class="legend-row">
        <span class="legend-title">
          <span class="sym-dot ${pane.config.symbol === 'XAUUSD' ? 'gold' : 'usd'}"></span>
          ${spec.description}
        </span>
        <span class="legend-tf">${pane.config.tf} · ${this.state.session}</span>
        <span class="legend-status-dot"></span>
        <span class="legend-feed ${pane.config.isLive ? 'live' : ''}">${pane.config.feedTag}</span>
      </div>
      ${bar ? `
      <div class="legend-row">
        <span class="legend-ohlc">
          <span><b>O</b><em class="${dirCls}">${formatPrice(bar.o, dec)}</em></span>
          <span><b>H</b><em class="${dirCls}">${formatPrice(bar.h, dec)}</em></span>
          <span><b>L</b><em class="${dirCls}">${formatPrice(bar.l, dec)}</em></span>
          <span><b>C</b><em class="${dirCls}">${formatPrice(bar.c, dec)}</em></span>
        </span>
        <span class="legend-chg ${chg >= 0 ? 'up' : 'dn'}">${chg >= 0 ? '+' : ''}${formatPrice(chg, dec)} (${chg >= 0 ? '+' : ''}${chgPct.toFixed(2)}%)</span>
      </div>` : ''}
      ${this.state.showOneClick && bid !== null ? `
      <div class="oneclick-bar">
        <button class="oc-btn oc-sell" data-oc="sell"><span class="lbl">SELL</span><span class="px">${formatPrice(bid, dec)}</span></button>
        <div class="oc-qty">
          <button data-q="-1">−</button>
          <span>${this.state.paper.qty.toFixed(2)}</span>
          <button data-q="1">+</button>
        </div>
        <button class="oc-btn oc-buy" data-oc="buy"><span class="lbl">BUY</span><span class="px">${formatPrice(ask, dec)}</span></button>
      </div>` : ''}
      ${indsHtml ? `<div class="legend-ind-row">${indsHtml}</div>` : ''}`;

    // Wire chip delete & one-click buttons
    el.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      pane.config.indicators = pane.config.indicators.filter((i) => i.id !== b.dataset.rm);
      pane.refreshOverlays();
      this.updateLegend(pane);
    }));
    el.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const delta = Number(b.dataset.q) * (this.state.paper.qty >= 1 ? 0.5 : 0.05);
      this.state.paper.qty = Math.max(0.01, Math.round((this.state.paper.qty + delta) * 100) / 100);
      this.panes.forEach((p) => this.updateLegend(p));
      this.saveState();
    }));
    el.querySelectorAll('[data-oc]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      this.openPaperTrade(pane.config.symbol, b.dataset.oc, this.state.paper.qty);
    }));
  }

  _handleCrosshair(src, time, price, bar) {
    this.updateLegend(src, bar);
    if (!this.state.linkCrosshair) return;
    for (const other of this.panes) {
      if (other !== src) {
        const sameSym = other.config.symbol === src.config.symbol;
        other.setExternalCrosshair(time, sameSym ? price : null);
      }
    }
  }

  async switchActiveSymbol(sym) {
    const p = this.activePane();
    if (!p) return;
    p.config.symbol = sym;
    if (this.liveEnabled) await this.loadPaneLive(p, false);
    else this._rebuildPaneSeries(p, false);
    this._syncTopBar();
    this.saveState();
    if (this.activeSidebar) this._refreshSidebar();
  }

  async switchActiveTf(tfId) {
    const p = this.activePane();
    if (!p) return;
    p.config.tf = tfId;
    if (this.liveEnabled) await this.loadPaneLive(p, false);
    else this._rebuildPaneSeries(p, false);
    this._syncTopBar();
    this.saveState();
  }

  openPaperTrade(sym, side, lots) {
    const q = this.getLatestQuote(sym).price;
    if (q === null) return;
    const spread = SYMBOL_SPECS[sym].spreadDefault;
    const fill = side === 'buy' ? q + spread * 0.5 : q - spread * 0.5;
    this.state.paper.positions.push({ id: 'p_' + Date.now(), symbol: sym, side, lots, entry: fill, time: Date.now() });
    this.notify(`Paper ${side.toUpperCase()} ${lots.toFixed(2)} ${sym} @ ${formatPrice(fill, SYMBOL_SPECS[sym].decimals)}`);
    this.saveState();
    this.renderAll();
    if (this.activeSidebar === 'paper') this._refreshSidebar();
  }

  closePaperTrade(id) {
    const idx = this.state.paper.positions.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const pos = this.state.paper.positions[idx];
    const q = this.getLatestQuote(pos.symbol).price ?? pos.entry;
    const mult = pos.symbol === 'XAUUSD' ? 1 : 100;
    const pnl = (pos.side === 'buy' ? (q - pos.entry) : (pos.entry - q)) * pos.lots * mult;
    this.state.paper.balance += pnl;
    this.state.paper.closed.push({ ...pos, exit: q, pnl });
    this.state.paper.positions.splice(idx, 1);
    this.notify(`Closed ${pos.side.toUpperCase()} ${pos.symbol}: ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`);
    this.saveState();
    this.renderAll();
  }

  addAlert(a) { this.state.alerts.push(a); this.saveState(); }
  removeAlert(id) { this.state.alerts = this.state.alerts.filter((a) => a.id !== id); this.saveState(); }

  _checkAlerts(sym, price) {
    for (const a of this.state.alerts) {
      if (a.triggered || a.symbol !== sym) continue;
      if ((a.cond === 'above' && price >= a.price) || (a.cond === 'below' && price <= a.price)) {
        a.triggered = true;
        this.notify(`ALERT: ${a.symbol} hit ${a.price} (${a.cond})`);
        this.saveState();
        if (this.activeSidebar === 'alerts') this._refreshSidebar();
      }
    }
  }

  // ---- Live Feed Mode Picker ----
  async setFeedMode(mode) {
    this.feedMode = mode;
    this.state.feedMode = mode;
    this.liveEnabled = mode !== 'local';
    this.saveState();
    if (this.liveEnabled) {
      await this.loadAllPanesData(false);
      this._startLivePolling();
    } else {
      this._stopLivePolling();
      this.liveQuotes = { XAUUSD: null, USDIDX: null };
      await this.loadAllPanesData(false);
    }
    this._updateStatusLine();
  }

  async toggleLiveFeed(anchorEl) {
    if (!anchorEl) {
      await this.setFeedMode(this.feedMode === 'local' ? 'auto' : 'local');
      return;
    }
    const pop = this._openPopover(anchorEl, `
      <div class="pop-title">Live Data Source</div>
      <button class="pop-item ${this.feedMode === 'auto' ? 'active' : ''}" data-fm="auto">Auto Live<small>XM MT5 + Yahoo DXY</small></button>
      <button class="pop-item ${this.feedMode === 'public' ? 'active' : ''}" data-fm="public">Free Public Live<small>Binance XAUUSDT + Yahoo DXY</small></button>
      <div class="pop-sep"></div>
      <button class="pop-item ${this.feedMode === 'local' ? 'active' : ''}" data-fm="local">Local Archive<small>2018–2026 zip / CSV</small></button>`);
    pop.querySelectorAll('[data-fm]').forEach((b) => b.onclick = () => {
      this.setFeedMode(b.dataset.fm);
      this._closePopover();
    });
  }

  _syncTopBar() {
    const p = this.activePane();
    if (!p) return;
    document.getElementById('topSymText').textContent = p.config.symbol;
    document.getElementById('topSymDot').className = `sym-dot ${p.config.symbol === 'XAUUSD' ? 'gold' : 'usd'}`;
    document.getElementById('topSessBadge').textContent = this.state.session;
    document.getElementById('btnSessionLabel').textContent = this.state.session;
    document.querySelectorAll('#tfGroup .tf-btn').forEach((b) => b.classList.toggle('active', b.dataset.tf === p.config.tf));
  }

  _updateStatusLine() {
    const g = this.rawData.XAUUSD.meta;
    const d = this.rawData.USDIDX.meta;
    document.getElementById('statusFeedInfo').textContent = `XAUUSD: ${g.source || '—'} (${g.baseTimeframe || '—'}) · USDIDX: ${d.source || '—'}`;
  }

  renderAll() {
    this.panes.forEach((p) => { p.needsRender = true; });
  }

  _startLoop() {
    const tick = () => {
      for (const p of this.panes) p.render();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  _startClock() {
    const upd = () => {
      const s = new Date().toISOString().slice(11, 19) + ' UTC';
      document.getElementById('utcClock').textContent = s;
      // Redraw live countdown pills once per second
      if (this.liveEnabled) {
        this.panes.forEach((p) => { if (p.config.isLive) p.needsRender = true; });
      }
    };
    upd();
    setInterval(upd, 1000);
  }

  // ---- Sidebars & Drawers ----
  _toggleSidebar(panel) {
    const sb = document.getElementById('rightSidebar');
    if (this.activeSidebar === panel) {
      this.activeSidebar = null;
      sb.classList.add('hidden');
    } else {
      this.activeSidebar = panel;
      sb.classList.remove('hidden');
      this._refreshSidebar();
    }
    document.querySelectorAll('.panel-icon[data-panel]').forEach((b) => b.classList.toggle('active', b.dataset.panel === this.activeSidebar));
    setTimeout(() => this.panes.forEach((p) => p.resize()), 30);
  }

  _refreshSidebar() {
    const titles = { watchlist: 'Watchlist', alerts: 'Alerts', layers: 'Layers and values', paper: 'Paper trading', notifications: 'Notifications' };
    document.getElementById('sidebarTitle').textContent = titles[this.activeSidebar] || '';
    const body = document.getElementById('sidebarBody');
    if (this.activeSidebar === 'watchlist') renderWatchlist(body, this);
    else if (this.activeSidebar === 'alerts') renderAlerts(body, this);
    else if (this.activeSidebar === 'layers') renderLayers(body, this);
    else if (this.activeSidebar === 'paper') renderPaper(body, this);
    else if (this.activeSidebar === 'notifications') renderNotifications(body, this);
  }

  _toggleDrawer(drawer) {
    const dr = document.getElementById('rightDrawer');
    if (this.activeDrawer === drawer) {
      this.activeDrawer = null;
      dr.classList.add('hidden');
      dr.classList.remove('full');
    } else {
      this.activeDrawer = drawer;
      // Auto-fold docked sidebar on standard laptop widths so charts stay readable
      if (window.innerWidth < 1600 && this.activeSidebar) {
        this.activeSidebar = null;
        document.getElementById('rightSidebar').classList.add('hidden');
        document.querySelectorAll('.panel-icon[data-panel]').forEach((b) => b.classList.remove('active'));
      }
      dr.classList.remove('hidden');
      document.getElementById('drawerTitle').textContent = drawer === 'script' ? 'Script editor' : 'Backtest';
      const body = document.getElementById('drawerBody');
      if (drawer === 'script') renderScriptDrawer(body, this);
      else renderBacktestDrawer(body, this);
    }
    document.querySelectorAll('.panel-icon[data-drawer]').forEach((b) => b.classList.toggle('active', b.dataset.drawer === this.activeDrawer));
    setTimeout(() => this.panes.forEach((p) => p.resize()), 30);
  }

  // ---- Popovers & Modals ----
  _closePopover() { document.getElementById('popoverRoot').innerHTML = ''; }
  _openPopover(anchor, itemsHtml) {
    this._closePopover();
    const pop = document.createElement('div');
    pop.className = 'popover';
    pop.innerHTML = itemsHtml;
    document.getElementById('popoverRoot').appendChild(pop);
    const rect = anchor.getBoundingClientRect();
    pop.style.top = Math.min(window.innerHeight - pop.offsetHeight - 8, rect.bottom + 4) + 'px';
    pop.style.left = Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, rect.left)) + 'px';
    setTimeout(() => {
      const dismiss = (ev) => { if (!pop.contains(ev.target)) { this._closePopover(); window.removeEventListener('mousedown', dismiss); } };
      window.addEventListener('mousedown', dismiss);
    }, 10);
    return pop;
  }

  _openScalePopover(anchor, pane) {
    const pop = this._openPopover(anchor, `
      <div class="pop-title">Price Scale</div>
      <button class="pop-item ${pane.config.autoScale ? 'active' : ''}" data-sc="auto">Auto fit</button>
      <button class="pop-item ${pane.config.scaleMode === 'regular' ? 'active' : ''}" data-sc="regular">Regular</button>
      <button class="pop-item ${pane.config.scaleMode === 'log' ? 'active' : ''}" data-sc="log">Logarithmic</button>
      <button class="pop-item ${pane.config.scaleMode === 'percent' ? 'active' : ''}" data-sc="percent">Percent</button>
      <div class="pop-sep"></div>
      <button class="pop-item ${pane.config.invertScale ? 'active' : ''}" data-sc="invert">Invert scale</button>
      <button class="pop-item ${pane.config.showVolume ? 'active' : ''}" data-sc="vol">Show volume</button>`);
    pop.querySelectorAll('[data-sc]').forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.sc;
      if (k === 'auto') { pane.manualY = false; pane.config.autoScale = true; }
      else if (k === 'invert') pane.config.invertScale = !pane.config.invertScale;
      else if (k === 'vol') pane.config.showVolume = !pane.config.showVolume;
      else pane.config.scaleMode = k;
      pane.needsRender = true;
      this.saveState();
      this._closePopover();
    }));
  }

  openCsvImport() {
    const modal = document.getElementById('modalRoot');
    modal.classList.remove('hidden');
    modal.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head"><span>Import XM / MT5 / Dukascopy CSV</span><button class="icon-btn xs" id="mdClose">×</button></div>
          <div class="modal-body">
            <div style="color:var(--text-dim);font-size:12px;line-height:1.5;">
              Saves your real <code>1m</code> / OHLCV CSV into <code>08_ChartingApp/data/</code>. Once saved, it automatically overrides the <code>4h</code> portfolio zip with full resolution.
            </div>
            <label class="field-label">Target Symbol
              <select id="impSym" class="field-select"><option value="XAUUSD">XAUUSD (Gold)</option><option value="USDIDX">USDIDX (DXY)</option></select>
            </label>
            <input id="impFile" type="file" accept=".csv,.txt" class="field-input" style="padding:5px;" />
            <div id="impMsg" style="font-size:11px;color:var(--text-dim);"></div>
            <button id="impGo" class="btn-primary">Upload &amp; Load</button>
          </div>
        </div>
      </div>`;
    modal.querySelector('#mdClose').onclick = () => modal.classList.add('hidden');
    modal.querySelector('#impGo').onclick = async () => {
      const f = modal.querySelector('#impFile').files[0];
      const msg = modal.querySelector('#impMsg');
      if (!f) { msg.textContent = 'Choose a CSV file first.'; return; }
      msg.textContent = 'Reading and importing…';
      const csv = await f.text();
      const sym = modal.querySelector('#impSym').value;
      const r = await fetch('/api/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: sym, filename: f.name, csv }),
      });
      const out = await r.json();
      if (!r.ok) { msg.innerHTML = `<span class="dn">${out.error}</span>`; return; }
      msg.innerHTML = `<span class="up">Saved ${out.savedAs} (${out.barsCount.toLocaleString()} ${out.baseTimeframe} bars)</span>`;
      await this.loadSymbol(sym);
      this.rebuildAllSeries(false);
      this._updateStatusLine();
      setTimeout(() => modal.classList.add('hidden'), 900);
    };
  }

  _bindGlobalControls() {
    // Symbol switcher
    document.getElementById('btnSymbol').addEventListener('click', (e) => {
      const pop = this._openPopover(e.currentTarget, `
        <div class="pop-title">V1 Symbols</div>
        <button class="pop-item" data-s="XAUUSD"><span><strong>XAUUSD</strong> · Gold / US Dollar</span><small>Metal</small></button>
        <button class="pop-item" data-s="USDIDX"><span><strong>USDIDX</strong> · US Dollar Index</span><small>Index</small></button>`);
      pop.querySelectorAll('[data-s]').forEach((b) => b.onclick = () => { this.switchActiveSymbol(b.dataset.s); this._closePopover(); });
    });

    // Toggle one-click pills
    document.getElementById('btnCompare').addEventListener('click', () => {
      this.state.showOneClick = !this.state.showOneClick;
      this.panes.forEach((p) => this.updateLegend(p));
      this.saveState();
    });

    // Timeframes
    document.querySelectorAll('#tfGroup .tf-btn').forEach((b) => b.addEventListener('click', () => this.switchActiveTf(b.dataset.tf)));
    document.getElementById('btnTfMore').addEventListener('click', (e) => {
      const pop = this._openPopover(e.currentTarget, TIMEFRAMES.map((t) => `<button class="pop-item" data-tf="${t.id}">${t.id}<small>${t.label}</small></button>`).join(''));
      pop.querySelectorAll('[data-tf]').forEach((b) => b.onclick = () => { this.switchActiveTf(b.dataset.tf); this._closePopover(); });
    });

    // Chart style
    document.getElementById('btnChartType').addEventListener('click', (e) => {
      const styles = [['candles', 'Candles'], ['hollow', 'Hollow candles'], ['bars', 'Bars'], ['line', 'Line'], ['area', 'Area'], ['heikin', 'Heikin Ashi']];
      const cur = this.activePane()?.config.style;
      const pop = this._openPopover(e.currentTarget, styles.map(([k, lbl]) => `<button class="pop-item ${cur === k ? 'active' : ''}" data-st="${k}">${lbl}</button>`).join(''));
      pop.querySelectorAll('[data-st]').forEach((b) => b.onclick = () => {
        const p = this.activePane();
        if (p) { p.setStyle(b.dataset.st); this.updateLegend(p); this.saveState(); }
        this._closePopover();
      });
    });

    // Indicators quick add
    document.getElementById('btnIndicators').addEventListener('click', (e) => {
      const presets = [
        { id: 'ema20', type: 'ema', len: 20, color: '#457b9d', width: 1.4, label: 'EMA 20' },
        { id: 'ema50', type: 'ema', len: 50, color: '#f59e0b', width: 1.4, label: 'EMA 50' },
        { id: 'ema200', type: 'ema', len: 200, color: '#9ca3af', width: 1.8, label: 'EMA 200' },
        { id: 'sma18', type: 'sma', len: 18, color: '#26a69a', width: 1.5, label: 'SMA 18' },
        { id: 'vwap', type: 'vwap', color: '#ffca28', width: 1.6, label: 'VWAP (Daily)' },
        { id: 'bb20', type: 'bb', len: 20, mult: 2, label: 'Bollinger (20,2)' },
      ];
      const pop = this._openPopover(e.currentTarget, `<div class="pop-title">Add Overlay</div>` + presets.map((p, idx) => `<button class="pop-item" data-pi="${idx}">${p.label}</button>`).join(''));
      pop.querySelectorAll('[data-pi]').forEach((b) => b.onclick = () => {
        const p = this.activePane();
        const preset = presets[Number(b.dataset.pi)];
        if (p && !p.config.indicators.some((i) => i.id === preset.id)) {
          p.config.indicators.push({ ...preset });
          p.refreshOverlays();
          this.updateLegend(p);
          this.saveState();
        }
        this._closePopover();
      });
    });

    // Session boundary switcher (UTC / NY 17:00 / NY 18:00)
    document.getElementById('btnSession').addEventListener('click', (e) => {
      const opts = [
        ['UTC', '00:00 UTC'],
        ['NY 17:00', '17:00 NY (FX brokers)'],
        ['NY 18:00', '18:00 NY (post-break)'],
      ];
      const pop = this._openPopover(e.currentTarget, `<div class="pop-title">Candle Open Boundary</div>` + opts.map(([k, desc]) =>
        `<button class="pop-item ${this.state.session === k ? 'active' : ''}" data-ss="${k}">${k}<small>${desc}</small></button>`).join(''));
      pop.querySelectorAll('[data-ss]').forEach((b) => b.onclick = () => {
        this.state.session = b.dataset.ss;
        this.rebuildAllSeries(false);
        this._syncTopBar();
        this.saveState();
        this._closePopover();
      });
    });

    // Undo / Redo / Live / Import
    document.getElementById('btnUndo').onclick = () => this.drawings.undo();
    document.getElementById('btnRedo').onclick = () => this.drawings.redo();
    document.getElementById('btnLiveFeed').onclick = (e) => this.toggleLiveFeed(e.currentTarget);
    document.getElementById('btnImportCsv').onclick = () => this.openCsvImport();

    // Grid layout switcher
    document.getElementById('btnGrid').addEventListener('click', (e) => {
      const pop = this._openPopover(e.currentTarget, `
        <div class="pop-title">Chart Grid</div>
        <button class="pop-item ${this.state.layout === 1 ? 'active' : ''}" data-gl="1">1 Pane (Full)</button>
        <button class="pop-item ${this.state.layout === 2 ? 'active' : ''}" data-gl="2">2 Panes (Split)</button>
        <button class="pop-item ${this.state.layout === 3 ? 'active' : ''}" data-gl="3">3 Panes (Default)</button>
        <button class="pop-item ${this.state.layout === 4 ? 'active' : ''}" data-gl="4">4 Panes (2×2)</button>
        <div class="pop-sep"></div>
        <div class="pop-title">Link Charts</div>
        <button class="pop-item ${this.state.linkCrosshair ? 'active' : ''}" data-lk="cross">Sync Crosshair</button>
        <button class="pop-item ${this.state.linkTime ? 'active' : ''}" data-lk="time">Sync Time Range</button>`);
      pop.querySelectorAll('[data-gl]').forEach((b) => b.onclick = () => {
        this.state.layout = Number(b.dataset.gl);
        this._buildPanes();
        if (this.liveEnabled) this.loadAllPanesData(false);
        this.saveState();
        this._closePopover();
      });
      pop.querySelectorAll('[data-lk]').forEach((b) => b.onclick = () => {
        if (b.dataset.lk === 'cross') this.state.linkCrosshair = !this.state.linkCrosshair;
        if (b.dataset.lk === 'time') this.state.linkTime = !this.state.linkTime;
        this.saveState();
        this._closePopover();
      });
    });

    // Layout quick reset / Menu
    document.getElementById('btnLayout').addEventListener('click', (e) => {
      const pop = this._openPopover(e.currentTarget, `
        <button class="pop-item" data-ly="csv">Download active CSV</button>
        <button class="pop-item" data-ly="reset">Reset workspace defaults</button>`);
      pop.querySelector('[data-ly="csv"]').onclick = () => { this._downloadActiveCsv(); this._closePopover(); };
      pop.querySelector('[data-ly="reset"]').onclick = () => { localStorage.removeItem(STATE_KEY); location.reload(); };
    });

    document.getElementById('btnMenu').addEventListener('click', (e) => {
      const pop = this._openPopover(e.currentTarget, `
        <div class="pop-title">Candela</div>
        <button class="pop-item" data-m="import">Import CSV data…</button>
        <button class="pop-item" data-m="scripts">Open Script editor</button>
        <button class="pop-item" data-m="bt">Open Backtest</button>
        <button class="pop-item" data-m="wl">Toggle Watchlist</button>`);
      pop.querySelector('[data-m="import"]').onclick = () => { this.openCsvImport(); this._closePopover(); };
      pop.querySelector('[data-m="scripts"]').onclick = () => { this._toggleDrawer('script'); this._closePopover(); };
      pop.querySelector('[data-m="bt"]').onclick = () => { this._toggleDrawer('backtest'); this._closePopover(); };
      pop.querySelector('[data-m="wl"]').onclick = () => { this._toggleSidebar('watchlist'); this._closePopover(); };
    });

    document.getElementById('btnFullscreen').onclick = () => {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
      else document.exitFullscreen?.();
    };
    document.getElementById('btnScreenshot').onclick = () => {
      const p = this.activePane();
      if (!p) return;
      const a = document.createElement('a');
      a.download = `${p.config.symbol}_${p.config.tf}_${Date.now()}.png`;
      a.href = p.toPngDataUrl();
      a.click();
    };
    document.getElementById('btnSettings').onclick = () => {
      this.state.showOneClick = !this.state.showOneClick;
      this.panes.forEach((p) => this.updateLegend(p));
      this.notify(`One-click trading pills ${this.state.showOneClick ? 'shown' : 'hidden'}.`);
      this.saveState();
    };
    document.getElementById('btnPalette').onclick = () => this._openPalette();

    // Left drawing rail
    document.querySelectorAll('.rail-btn[data-tool]').forEach((b) => b.addEventListener('click', () => {
      this.drawings.tool = b.dataset.tool;
      document.querySelectorAll('.rail-btn[data-tool]').forEach((x) => x.classList.toggle('active', x === b));
    }));
    document.getElementById('btnZoomFit').onclick = () => this.activePane()?.fitDefault();
    document.getElementById('btnMagnet').onclick = (e) => { this.drawings.magnet = !this.drawings.magnet; e.currentTarget.classList.toggle('active', this.drawings.magnet); };
    document.getElementById('btnStayDraw').onclick = (e) => { this.drawings.stayOn = !this.drawings.stayOn; e.currentTarget.classList.toggle('active', this.drawings.stayOn); };
    document.getElementById('btnLockDraw').onclick = (e) => { this.drawings.locked = !this.drawings.locked; e.currentTarget.classList.toggle('active', this.drawings.locked); };
    document.getElementById('btnHideDraw').onclick = (e) => { this.drawings.hidden = !this.drawings.hidden; e.currentTarget.classList.toggle('active', this.drawings.hidden); this.renderAll(); };
    document.getElementById('btnSyncDraw').onclick = (e) => { this.drawings.syncBySymbol = !this.drawings.syncBySymbol; e.currentTarget.classList.toggle('active', this.drawings.syncBySymbol); this.renderAll(); };
    document.getElementById('btnClearDraw').onclick = () => { const p = this.activePane(); if (p) this.drawings.clearForPane(p); };

    // Bottom range bar
    const rangeSec = { '1D': 86400, '5D': 5 * 86400, '1M': 30 * 86400, '3M': 90 * 86400, '6M': 180 * 86400, '1Y': 365 * 86400, '5Y': 5 * 365 * 86400, 'All': null };
    document.querySelectorAll('#rangeTabs button[data-range]').forEach((b) => b.addEventListener('click', () => {
      document.querySelectorAll('#rangeTabs button[data-range]').forEach((x) => x.classList.toggle('active', x === b));
      const r = b.dataset.range;
      let sec = rangeSec[r];
      if (r === 'YTD') {
        const now = new Date();
        sec = Math.floor((now - Date.UTC(now.getUTCFullYear(), 0, 1)) / 1000);
      }
      this.activePane()?.setRangeBySeconds(sec);
    }));
    document.getElementById('btnJumpDate').onclick = () => {
      const val = window.prompt('Jump to date (YYYY-MM-DD UTC):', '2025-01-01');
      if (!val) return;
      const ms = Date.parse(val + 'T00:00:00Z');
      if (Number.isFinite(ms)) this.activePane()?.jumpToEpoch(ms / 1000);
    };

    // Far-right panel rail
    document.querySelectorAll('.panel-icon[data-panel]').forEach((b) => b.onclick = () => this._toggleSidebar(b.dataset.panel));
    document.querySelectorAll('.panel-icon[data-drawer]').forEach((b) => b.onclick = () => this._toggleDrawer(b.dataset.drawer));
    document.getElementById('btnCloseSidebar').onclick = () => this._toggleSidebar(this.activeSidebar);
    document.getElementById('btnCloseDrawer').onclick = () => this._toggleDrawer(this.activeDrawer);
    document.getElementById('btnDrawerFull').onclick = () => {
      document.getElementById('rightDrawer').classList.toggle('full');
      setTimeout(() => this.panes.forEach((p) => p.resize()), 30);
    };

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
      if (e.key === 'Escape') { this.drawings.tool = 'cross'; document.querySelectorAll('.rail-btn[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === 'cross')); }
      if (e.ctrlKey && e.key.toLowerCase() === 'z') { e.preventDefault(); this.drawings.undo(); }
      if (e.ctrlKey && e.key.toLowerCase() === 'y') { e.preventDefault(); this.drawings.redo(); }
      if (e.ctrlKey && e.key === '/') { e.preventDefault(); this._openPalette(); }
      if (e.altKey && e.key.toLowerCase() === 't') this._pickTool('trend');
      if (e.altKey && e.key.toLowerCase() === 'h') this._pickTool('hline');
      if (e.altKey && e.key.toLowerCase() === 'v') this._pickTool('vline');
      if (e.altKey && e.key.toLowerCase() === 'f') this._pickTool('fib');
      if (e.altKey && e.shiftKey && e.key.toLowerCase() === 'r') this._pickTool('rect');
    });
  }

  _pickTool(t) {
    this.drawings.tool = t;
    document.querySelectorAll('.rail-btn[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  }

  _openPalette() {
    const modal = document.getElementById('modalRoot');
    modal.classList.remove('hidden');
    const actions = [
      ['Switch to XAUUSD', () => this.switchActiveSymbol('XAUUSD')],
      ['Switch to USDIDX (DXY)', () => this.switchActiveSymbol('USDIDX')],
      ['Open Script Editor', () => this._toggleDrawer('script')],
      ['Open Backtest Panel', () => this._toggleDrawer('backtest')],
      ['Toggle Watchlist', () => this._toggleSidebar('watchlist')],
      ['Toggle Live Feed (Binance PAXG)', () => this.toggleLiveFeed()],
      ['Import XM / Dukascopy CSV', () => this.openCsvImport()],
      ['Layout: 1 Pane', () => { this.state.layout = 1; this._buildPanes(); }],
      ['Layout: 3 Panes (Default)', () => { this.state.layout = 3; this._buildPanes(); }],
    ];
    modal.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-box">
          <div class="modal-head"><span>Command Palette</span><button class="icon-btn xs" id="mdClose">×</button></div>
          <div class="modal-body">
            ${actions.map(([lbl], i) => `<button class="pop-item" data-act="${i}">${lbl}</button>`).join('')}
          </div>
        </div>
      </div>`;
    modal.querySelector('#mdClose').onclick = () => modal.classList.add('hidden');
    modal.querySelector('.modal-backdrop').addEventListener('click', (e) => { if (e.target.classList.contains('modal-backdrop')) modal.classList.add('hidden'); });
    modal.querySelectorAll('[data-act]').forEach((b) => b.onclick = () => { actions[Number(b.dataset.act)][1](); modal.classList.add('hidden'); });
  }

  _downloadActiveCsv() {
    const p = this.activePane();
    if (!p || !p.bars.length) return;
    const rows = ['time,open,high,low,close,volume', ...p.bars.map((b) => `${new Date(b.t * 1000).toISOString()},${b.o},${b.h},${b.l},${b.c},${b.v || 0}`)];
    const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${p.config.symbol}_${p.config.tf}.csv`;
    a.click();
  }
}

window.addEventListener('DOMContentLoaded', () => { window.__candela = new CandelaApp(); });
