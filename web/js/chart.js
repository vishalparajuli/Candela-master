// ==========================================================================
// chart.js — High-DPI HTML5 Canvas charting engine
// ==========================================================================
import { computeOverlaySeries, formatAxisTime, formatFullUtc, formatPrice, formatVol, TF_MAP, toHeikinAshi } from './data.js';

const COLORS = {
  bg: '#0f1014',
  grid: 'rgba(255, 255, 255, 0.045)',
  gridBorder: '#23262e',
  axisText: '#8a91a2',
  axisBold: '#d6dbe6',
  bull: '#66c2a5',
  bear: '#e57373',
  volBull: 'rgba(102, 194, 165, 0.32)',
  volBear: 'rgba(229, 115, 115, 0.32)',
  crosshair: 'rgba(200, 206, 220, 0.35)',
  pillBg: '#272b36',
  pillText: '#edf0f7',
  accent: '#2962ff',
};

const PRICE_AXIS_W = 70;
const TIME_AXIS_H = 24;
const RIGHT_PAD_BARS = 8;

function niceStep(range, targetSteps = 8) {
  if (range <= 0 || !Number.isFinite(range)) return 1;
  const rough = range / targetSteps;
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const frac = rough / pow;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10;
  return nice * pow;
}

export class ChartPaneEngine {
  constructor(paneEl, config, callbacks = {}) {
    this.paneEl = paneEl;
    this.config = config; // { id, symbol, tf, session, style, decimals, indicators, scaleMode, autoScale, showVolume, showOneClick, feedTag, isLive }
    this.cb = callbacks;

    this.canvas = paneEl.querySelector('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.bars = [];
    this.displayBars = [];
    this.overlayCache = [];

    // Viewport state (bar indices, float allows smooth drag)
    this.viewStart = 0;
    this.viewCount = 120;
    this.yMin = 0;
    this.yMax = 1;
    this.manualY = false;

    // Crosshair state
    this.crossX = null;
    this.crossY = null;
    this.crossTime = null;
    this.crossPrice = null;
    this.showLocalCross = false;

    // Interaction state
    this.dragMode = null; // 'pan' | 'yscale' | 'drawing'
    this.dragStartX = 0;
    this.dragStartY = 0;
    this.dragStartView = 0;
    this.dragStartYMin = 0;
    this.dragStartYMax = 0;
    this.needsRender = true;

    // Drawing handler hook (attached by drawings.js)
    this.drawHook = null;

    this._bindEvents();
    this.resize();
  }

  setBars(bars, { preserveView = false } = {}) {
    const prevEnd = this.bars.length - (this.viewStart + this.viewCount);
    this.bars = bars || [];
    this.displayBars = this.config.style === 'heikin' ? toHeikinAshi(this.bars) : this.bars;
    this._rebuildOverlays();

    if (!preserveView || this.bars.length < 5) {
      this.fitDefault();
    } else {
      // Keep right offset anchored neatly when new live bars append
      const maxStart = Math.max(0, this.displayBars.length - this.viewCount + RIGHT_PAD_BARS);
      this.viewStart = Math.max(-10, Math.min(maxStart, this.displayBars.length - this.viewCount - prevEnd));
    }
    this.needsRender = true;
  }

  _rebuildOverlays() {
    this.overlayCache = [];
    const inds = this.config.indicators || [];
    for (const ind of inds) {
      const seriesList = computeOverlaySeries(this.displayBars, ind, this.config.session);
      for (const s of seriesList) this.overlayCache.push(s);
    }
  }

  fitDefault(count = 130) {
    const n = this.displayBars.length;
    this.viewCount = Math.min(Math.max(40, count), Math.max(40, n + RIGHT_PAD_BARS));
    this.viewStart = Math.max(0, n - this.viewCount + RIGHT_PAD_BARS);
    this.manualY = false;
    this.config.autoScale = true;
    this.needsRender = true;
  }

  setRangeBySeconds(seconds) {
    const n = this.displayBars.length;
    if (!n) return;
    if (seconds === null) {
      // All
      this.viewStart = 0;
      this.viewCount = Math.max(20, n + Math.round(n * 0.03));
    } else {
      const lastT = this.displayBars[n - 1].t;
      const cutoff = lastT - seconds;
      let idx = 0;
      for (let i = n - 1; i >= 0; i--) {
        if (this.displayBars[i].t <= cutoff) { idx = i; break; }
      }
      this.viewStart = idx;
      this.viewCount = Math.max(15, n - idx + RIGHT_PAD_BARS);
    }
    this.manualY = false;
    this.needsRender = true;
  }

  jumpToEpoch(epochSec) {
    const n = this.displayBars.length;
    if (!n) return;
    let best = 0;
    for (let i = 0; i < n; i++) {
      if (this.displayBars[i].t >= epochSec) { best = i; break; }
      best = i;
    }
    this.viewStart = Math.max(0, best - Math.floor(this.viewCount * 0.5));
    this.needsRender = true;
  }

  setStyle(style) {
    this.config.style = style;
    this.displayBars = style === 'heikin' ? toHeikinAshi(this.bars) : this.bars;
    this._rebuildOverlays();
    this.needsRender = true;
  }

  refreshOverlays() {
    this._rebuildOverlays();
    this.needsRender = true;
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.paneEl.getBoundingClientRect();
    this.width = Math.max(100, Math.floor(rect.width));
    this.height = Math.max(80, Math.floor(rect.height));
    this.canvas.width = Math.floor(this.width * dpr);
    this.canvas.height = Math.floor(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.plotW = Math.max(40, this.width - PRICE_AXIS_W);
    this.plotH = Math.max(40, this.height - TIME_AXIS_H);
    this.needsRender = true;
  }

  // ---- Coordinate conversions ----
  idxToX(idx) {
    const step = this.plotW / this.viewCount;
    return (idx - this.viewStart + 0.5) * step;
  }
  xToIdx(x) {
    const step = this.plotW / this.viewCount;
    return Math.round(x / step + this.viewStart - 0.5);
  }
  xToFloatIdx(x) {
    const step = this.plotW / this.viewCount;
    return x / step + this.viewStart - 0.5;
  }
  timeToX(ts) {
    if (!this.displayBars.length) return 0;
    const idx = this._binarySearchTime(ts);
    return this.idxToX(idx);
  }
  xToTime(x) {
    const n = this.displayBars.length;
    if (!n) return 0;
    const idx = this.xToIdx(x);
    if (idx < 0) return this.displayBars[0].t + idx * (TF_MAP[this.config.tf]?.sec || 3600);
    if (idx >= n) return this.displayBars[n - 1].t + (idx - n + 1) * (TF_MAP[this.config.tf]?.sec || 3600);
    return this.displayBars[idx].t;
  }
  _binarySearchTime(ts) {
    const b = this.displayBars;
    let lo = 0, hi = b.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (b[mid].t === ts) return mid;
      if (b[mid].t < ts) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, Math.min(b.length - 1, lo));
  }

  _transformY(p) {
    if (this.config.scaleMode === 'log') return Math.log(Math.max(1e-8, p));
    if (this.config.scaleMode === 'percent' && this._basePctPrice) return ((p / this._basePctPrice) - 1) * 100;
    return p;
  }
  _invTransformY(v) {
    if (this.config.scaleMode === 'log') return Math.exp(v);
    if (this.config.scaleMode === 'percent' && this._basePctPrice) return this._basePctPrice * (1 + v / 100);
    return v;
  }
  priceToY(p) {
    const ty = this._transformY(p);
    const tMin = this._transformY(this.yMin);
    const tMax = this._transformY(this.yMax);
    const span = tMax - tMin || 1;
    const norm = (ty - tMin) / span;
    const frac = this.config.invertScale ? norm : 1 - norm;
    return frac * this.plotH;
  }
  yToPrice(y) {
    const frac = y / (this.plotH || 1);
    const norm = this.config.invertScale ? frac : 1 - frac;
    const tMin = this._transformY(this.yMin);
    const tMax = this._transformY(this.yMax);
    return this._invTransformY(tMin + norm * (tMax - tMin));
  }

  _computeAutoY() {
    const n = this.displayBars.length;
    if (!n) return;
    const i0 = Math.max(0, Math.floor(this.viewStart));
    const i1 = Math.min(n - 1, Math.ceil(this.viewStart + this.viewCount));
    if (i1 < i0) return;

    this._basePctPrice = this.displayBars[i0].o;
    let lo = Infinity, hi = -Infinity;
    for (let i = i0; i <= i1; i++) {
      const b = this.displayBars[i];
      if (b.l < lo) lo = b.l;
      if (b.h > hi) hi = b.h;
    }
    for (const s of this.overlayCache) {
      for (let i = i0; i <= i1; i++) {
        const v = s.values[i];
        if (v !== null && v !== undefined && Number.isFinite(v)) {
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
    const pad = (hi - lo) * 0.1 || (hi * 0.005) || 1;
    this.yMin = lo - pad * 0.95; // subtle breathing room above volume
    this.yMax = hi + pad * 0.7;
  }

  setExternalCrosshair(time, price) {
    if (time === null) {
      this.crossTime = null;
      this.crossPrice = null;
    } else {
      this.crossTime = time;
      this.crossPrice = price;
    }
    this.needsRender = true;
  }

  _bindEvents() {
    const onDown = (e) => {
      if (this.cb.onFocus) this.cb.onFocus(this.config.id);
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      // Delegate to drawing tool first if active
      if (this.drawHook && this.drawHook.onMouseDown(this, x, y, e)) {
        this.dragMode = 'drawing';
        return;
      }

      if (x >= this.plotW) {
        this.dragMode = 'yscale';
        this.dragStartY = y;
        this.dragStartYMin = this.yMin;
        this.dragStartYMax = this.yMax;
      } else {
        this.dragMode = 'pan';
        this.dragStartX = x;
        this.dragStartView = this.viewStart;
      }
    };

    const onMove = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (this.dragMode === 'drawing' && this.drawHook) {
        this.drawHook.onMouseMove(this, x, y, e);
        this.needsRender = true;
        return;
      }

      if (this.dragMode === 'pan') {
        const dx = x - this.dragStartX;
        const barsPerPx = this.viewCount / this.plotW;
        this.viewStart = this.dragStartView - dx * barsPerPx;
        const minS = -this.viewCount * 0.6;
        const maxS = Math.max(0, this.displayBars.length - 5);
        this.viewStart = Math.max(minS, Math.min(maxS, this.viewStart));
        if (this.cb.onViewChange) this.cb.onViewChange(this);
        this.needsRender = true;
      } else if (this.dragMode === 'yscale') {
        const dy = y - this.dragStartY;
        const factor = Math.exp(dy * 0.005);
        const mid = (this.dragStartYMin + this.dragStartYMax) / 2;
        const half = ((this.dragStartYMax - this.dragStartYMin) / 2) * factor;
        this.yMin = mid - half;
        this.yMax = mid + half;
        this.manualY = true;
        this.config.autoScale = false;
        this.needsRender = true;
      }

      if (x >= 0 && x <= this.plotW && y >= 0 && y <= this.plotH) {
        this.showLocalCross = true;
        this.crossX = x;
        this.crossY = y;
        const idx = Math.max(0, Math.min(this.displayBars.length - 1, this.xToIdx(x)));
        const bar = this.displayBars[idx];
        const px = this.yToPrice(y);
        if (this.cb.onCrosshair) this.cb.onCrosshair(this, bar ? bar.t : null, px, bar || null);
        if (this.drawHook) this.drawHook.onHover(this, x, y);
      }
      this.needsRender = true;
    };

    const onUp = (e) => {
      if (this.dragMode === 'drawing' && this.drawHook) {
        const rect = this.canvas.getBoundingClientRect();
        this.drawHook.onMouseUp(this, e.clientX - rect.left, e.clientY - rect.top, e);
      }
      this.dragMode = null;
      this.needsRender = true;
    };

    const onLeave = () => {
      this.showLocalCross = false;
      this.crossX = null;
      this.crossY = null;
      if (this.cb.onCrosshair) this.cb.onCrosshair(this, null, null, null);
      this.needsRender = true;
    };

    const onWheel = (e) => {
      e.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(this.plotW, e.clientX - rect.left));
      const anchorBar = this.viewStart + (x / this.plotW) * this.viewCount;
      const zoom = e.deltaY > 0 ? 1.12 : 0.89;
      this.viewCount = Math.max(12, Math.min(Math.max(400, this.displayBars.length * 1.4), this.viewCount * zoom));
      this.viewStart = anchorBar - (x / this.plotW) * this.viewCount;
      if (this.cb.onViewChange) this.cb.onViewChange(this);
      this.needsRender = true;
    };

    const onDblClick = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      if (e.clientX - rect.left >= this.plotW) {
        this.manualY = false;
        this.config.autoScale = true;
        this.needsRender = true;
      }
    };

    this.canvas.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    this.canvas.addEventListener('mouseleave', onLeave);
    this.canvas.addEventListener('wheel', onWheel, { passive: false });
    this.canvas.addEventListener('dblclick', onDblClick);

    this._cleanup = () => {
      this.canvas.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.canvas.removeEventListener('mouseleave', onLeave);
      this.canvas.removeEventListener('wheel', onWheel);
      this.canvas.removeEventListener('dblclick', onDblClick);
    };
  }

  destroy() {
    if (this._cleanup) this._cleanup();
  }

  render() {
    if (!this.needsRender) return;
    this.needsRender = false;
    const ctx = this.ctx;
    const W = this.width, H = this.height;
    const pW = this.plotW, pH = this.plotH;
    const dec = this.config.decimals ?? 2;

    // Background
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, W, H);

    if (!this.displayBars.length) {
      ctx.fillStyle = COLORS.axisText;
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No data loaded for ' + this.config.symbol, pW / 2, pH / 2);
      return;
    }

    if (!this.manualY || this.config.autoScale) this._computeAutoY();

    const n = this.displayBars.length;
    const i0 = Math.max(0, Math.floor(this.viewStart) - 1);
    const i1 = Math.min(n - 1, Math.ceil(this.viewStart + this.viewCount) + 1);
    const stepX = pW / this.viewCount;

    // 1. Horizontal price grid + Y-axis labels
    const yRange = this.yMax - this.yMin;
    const priceStep = niceStep(yRange, Math.max(4, Math.floor(pH / 42)));
    const firstTick = Math.ceil(this.yMin / priceStep) * priceStep;
    const majorStep = priceStep * (priceStep >= 1 ? 5 : 4);

    ctx.lineWidth = 1;
    ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (let p = firstTick; p <= this.yMax; p += priceStep) {
      const y = Math.round(this.priceToY(p)) + 0.5;
      if (y < 6 || y > pH - 4) continue;
      ctx.strokeStyle = COLORS.grid;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(pW, y);
      ctx.stroke();

      const isMajor = Math.abs(Math.round(p / majorStep) * majorStep - p) < priceStep * 0.01;
      ctx.fillStyle = isMajor ? COLORS.axisBold : COLORS.axisText;
      ctx.font = (isMajor ? '600 ' : '400 ') + '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      const label = this.config.scaleMode === 'percent' && this._basePctPrice
        ? (((p / this._basePctPrice) - 1) * 100).toFixed(2) + '%'
        : formatPrice(p, dec);
      ctx.fillText(label, pW + 7, y);
    }

    // 2. Vertical time grid + X-axis labels
    const minPxSpacing = 82;
    const barsPerLabel = Math.max(1, Math.ceil(minPxSpacing / stepX));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '400 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

    for (let i = i0; i <= i1; i++) {
      if (i % barsPerLabel !== 0) continue;
      const x = Math.round(this.idxToX(i)) + 0.5;
      if (x < 24 || x > pW - 24) continue;
      ctx.strokeStyle = COLORS.grid;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, pH);
      ctx.stroke();

      const b = this.displayBars[i];
      const lbl = formatAxisTime(b.t, this.config.tf);
      const isDateBold = !lbl.includes(':');
      ctx.fillStyle = isDateBold ? COLORS.axisBold : COLORS.axisText;
      ctx.font = (isDateBold ? '600 ' : '400 ') + '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(lbl, x, pH + TIME_AXIS_H / 2 + 1);
    }

    // Clip to plot area for series & volume
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, pW, pH);
    ctx.clip();

    // 3. Volume Histogram (anchored bottom 20% of pane)
    if (this.config.showVolume !== false) {
      let maxVol = 0;
      for (let i = i0; i <= i1; i++) {
        if ((this.displayBars[i].v || 0) > maxVol) maxVol = this.displayBars[i].v;
      }
      if (maxVol > 0) {
        const volH = pH * 0.22;
        const barW = Math.max(1, stepX * 0.72);
        for (let i = i0; i <= i1; i++) {
          const b = this.displayBars[i];
          const h = ((b.v || 0) / maxVol) * volH;
          if (h < 0.5) continue;
          const x = this.idxToX(i) - barW / 2;
          ctx.fillStyle = b.c >= b.o ? COLORS.volBull : COLORS.volBear;
          ctx.fillRect(x, pH - h, barW, h);
        }
      }
    }

    // 4. Price Series
    const style = this.config.style || 'candles';
    const bodyW = Math.max(1, Math.min(18, stepX * 0.68));
    if (style === 'line' || style === 'area') {
      ctx.beginPath();
      let started = false;
      let firstX = 0, lastX = 0;
      for (let i = i0; i <= i1; i++) {
        const x = this.idxToX(i);
        const y = this.priceToY(this.displayBars[i].c);
        if (!started) { ctx.moveTo(x, y); firstX = x; started = true; }
        else ctx.lineTo(x, y);
        lastX = x;
      }
      ctx.strokeStyle = COLORS.bull;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      if (style === 'area' && started) {
        ctx.lineTo(lastX, pH);
        ctx.lineTo(firstX, pH);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, 0, 0, pH);
        grad.addColorStop(0, 'rgba(102, 194, 165, 0.26)');
        grad.addColorStop(1, 'rgba(102, 194, 165, 0.01)');
        ctx.fillStyle = grad;
        ctx.fill();
      }
    } else if (style === 'bars') {
      ctx.lineWidth = Math.max(1, Math.min(2, stepX * 0.2));
      const tickW = Math.max(2, bodyW * 0.48);
      for (let i = i0; i <= i1; i++) {
        const b = this.displayBars[i];
        const x = this.idxToX(i);
        const yO = this.priceToY(b.o), yH = this.priceToY(b.h), yL = this.priceToY(b.l), yC = this.priceToY(b.c);
        ctx.strokeStyle = b.c >= b.o ? COLORS.bull : COLORS.bear;
        ctx.beginPath();
        ctx.moveTo(x, yH); ctx.lineTo(x, yL);
        ctx.moveTo(x - tickW, yO); ctx.lineTo(x, yO);
        ctx.moveTo(x, yC); ctx.lineTo(x + tickW, yC);
        ctx.stroke();
      }
    } else {
      // Candles / Hollow / Heikin Ashi
      const hollow = style === 'hollow';
      for (let i = i0; i <= i1; i++) {
        const b = this.displayBars[i];
        const bull = b.c >= b.o;
        const col = bull ? COLORS.bull : COLORS.bear;
        const x = Math.round(this.idxToX(i));
        const yO = this.priceToY(b.o), yH = this.priceToY(b.h), yL = this.priceToY(b.l), yC = this.priceToY(b.c);
        // Wick
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x + 0.5, yH);
        ctx.lineTo(x + 0.5, yL);
        ctx.stroke();
        // Body
        const top = Math.min(yO, yC);
        const bh = Math.max(1, Math.abs(yC - yO));
        const bx = Math.round(x - bodyW / 2);
        const bw = Math.max(1, Math.round(bodyW));
        if (hollow && bull) {
          ctx.fillStyle = COLORS.bg;
          ctx.fillRect(bx, top, bw, bh);
          ctx.strokeStyle = col;
          ctx.strokeRect(bx + 0.5, top + 0.5, Math.max(0.5, bw - 1), Math.max(0.5, bh - 1));
        } else {
          ctx.fillStyle = col;
          ctx.fillRect(bx, top, bw, bh);
        }
      }
    }

    // 5. Indicator Overlays
    for (const s of this.overlayCache) {
      ctx.beginPath();
      let started = false;
      for (let i = i0; i <= i1; i++) {
        const v = s.values[i];
        if (v === null || v === undefined || !Number.isFinite(v)) { started = false; continue; }
        const x = this.idxToX(i);
        const y = this.priceToY(v);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = s.color || '#4fc3f7';
      ctx.lineWidth = s.width || 1.4;
      ctx.stroke();
    }

    // 6. Paper-trade active position entry/SL/TP lines (if provided)
    if (this.cb.getPositions) {
      const positions = this.cb.getPositions(this.config.symbol);
      for (const pos of positions) {
        const y = this.priceToY(pos.entry);
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = pos.side === 'buy' ? '#4d94ff' : '#ef5350';
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(pW, y); ctx.stroke();
        ctx.restore();
        ctx.fillStyle = pos.side === 'buy' ? '#2962ff' : '#ef5350';
        ctx.fillRect(pW - 118, y - 9, 114, 18);
        ctx.fillStyle = '#fff';
        ctx.font = '600 10px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(`${pos.side.toUpperCase()} ${pos.lots.toFixed(2)} @ ${formatPrice(pos.entry, dec)}`, pW - 8, y);
      }
    }

    // 7. Interactive Drawings Layer
    if (this.drawHook) this.drawHook.render(this, ctx);

    // 8. Live Last Price dotted line
    const lastBar = this.bars[this.bars.length - 1];
    if (lastBar) {
      const ly = Math.round(this.priceToY(lastBar.c)) + 0.5;
      const lastCol = lastBar.c >= lastBar.o ? COLORS.bull : COLORS.bear;
      if (ly >= 0 && ly <= pH) {
        ctx.save();
        ctx.setLineDash([2, 3]);
        ctx.strokeStyle = lastCol;
        ctx.globalAlpha = 0.7;
        ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(pW, ly); ctx.stroke();
        ctx.restore();
      }
    }

    ctx.restore(); // end plot clip

    // Axis separator lines
    ctx.strokeStyle = COLORS.gridBorder;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pW + 0.5, 0); ctx.lineTo(pW + 0.5, H);
    ctx.moveTo(0, pH + 0.5); ctx.lineTo(W, pH + 0.5);
    ctx.stroke();

    // Right-axis Last Price Pill + Countdown timer
    if (lastBar) {
      const ly = Math.max(12, Math.min(pH - 22, this.priceToY(lastBar.c)));
      const lastCol = lastBar.c >= lastBar.o ? COLORS.bull : COLORS.bear;
      const pillH = this.config.isLive ? 30 : 18;
      ctx.fillStyle = lastCol;
      ctx.fillRect(pW + 1, ly - 9, PRICE_AXIS_W - 2, pillH);
      ctx.fillStyle = '#0f1014';
      ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(formatPrice(lastBar.c, dec), pW + 6, ly);

      if (this.config.isLive) {
        const tfSec = TF_MAP[this.config.tf]?.sec || 300;
        const nowSec = Math.floor(Date.now() / 1000);
        const rem = Math.max(0, tfSec - (nowSec % tfSec));
        const h = Math.floor(rem / 3600);
        const m = Math.floor((rem % 3600) / 60);
        const s = rem % 60;
        const cd = h > 0
          ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
          : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.fillText(cd, pW + 6, ly + 13);
      }

      // Volume badge on bottom of Y-axis
      if (this.config.showVolume !== false && lastBar.v > 0) {
        const vy = pH - 9;
        ctx.fillStyle = lastBar.c >= lastBar.o ? COLORS.bull : COLORS.bear;
        ctx.fillRect(pW + 1, vy - 8, PRICE_AXIS_W - 2, 16);
        ctx.fillStyle = '#0f1014';
        ctx.font = '700 10px sans-serif';
        ctx.fillText(formatVol(lastBar.v), pW + 6, vy);
      }
    }

    // 9. Crosshair (local OR synced external time)
    let cx = this.showLocalCross ? this.crossX : null;
    let cy = this.showLocalCross ? this.crossY : null;
    let cTime = null;
    let cPrice = null;

    if (this.showLocalCross && cx !== null && cy !== null) {
      cTime = this.xToTime(cx);
      cPrice = this.yToPrice(cy);
    } else if (this.crossTime !== null) {
      const tx = this.timeToX(this.crossTime);
      if (tx >= 0 && tx <= pW) {
        cx = tx;
        cTime = this.crossTime;
        if (this.crossPrice !== null && this.crossPrice >= this.yMin && this.crossPrice <= this.yMax) {
          cy = this.priceToY(this.crossPrice);
          cPrice = this.crossPrice;
        }
      }
    }

    if (cx !== null || cy !== null) {
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = COLORS.crosshair;
      ctx.lineWidth = 1;
      if (cx !== null) { ctx.beginPath(); ctx.moveTo(Math.round(cx) + 0.5, 0); ctx.lineTo(Math.round(cx) + 0.5, pH); ctx.stroke(); }
      if (cy !== null) { ctx.beginPath(); ctx.moveTo(0, Math.round(cy) + 0.5); ctx.lineTo(pW, Math.round(cy) + 0.5); ctx.stroke(); }
      ctx.restore();

      if (cy !== null && cPrice !== null) {
        ctx.fillStyle = COLORS.pillBg;
        ctx.fillRect(pW + 1, cy - 9, PRICE_AXIS_W - 2, 18);
        ctx.fillStyle = COLORS.pillText;
        ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(formatPrice(cPrice, dec), pW + 6, cy);
      }
      if (cx !== null && cTime !== null) {
        const txt = formatFullUtc(cTime);
        ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        const tw = ctx.measureText(txt).width + 14;
        const bx = Math.max(2, Math.min(pW - tw - 2, cx - tw / 2));
        ctx.fillStyle = COLORS.pillBg;
        ctx.fillRect(bx, pH + 3, tw, 18);
        ctx.fillStyle = COLORS.pillText;
        ctx.textAlign = 'center';
        ctx.fillText(txt, bx + tw / 2, pH + 12.5);
      }
    }
  }

  toPngDataUrl() {
    return this.canvas.toDataURL('image/png');
  }
}
