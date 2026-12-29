// ==========================================================================
// drawings.js — Interactive Canvas Drawing Layer with Undo/Redo & Persistence
// ==========================================================================
import { formatPrice } from './data.js';

const STORAGE_KEY = 'candela_drawings_v1';
const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

export class DrawingManager {
  constructor(onChange = () => {}) {
    this.onChange = onChange;
    this.tool = 'cross';
    this.magnet = false;
    this.stayOn = false;
    this.locked = false;
    this.hidden = false;
    this.syncBySymbol = true;

    this.drawings = this._load(); // array of drawing objects
    this.undoStack = [];
    this.redoStack = [];

    this.draft = null;
    this.measureBox = null;
  }

  _load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.drawings)); } catch {}
    this.onChange();
  }

  _snapshot() {
    this.undoStack.push(JSON.stringify(this.drawings));
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
  }

  undo() {
    if (!this.undoStack.length) return false;
    this.redoStack.push(JSON.stringify(this.drawings));
    this.drawings = JSON.parse(this.undoStack.pop());
    this._save();
    return true;
  }

  redo() {
    if (!this.redoStack.length) return false;
    this.undoStack.push(JSON.stringify(this.drawings));
    this.drawings = JSON.parse(this.redoStack.pop());
    this._save();
    return true;
  }

  clearForPane(pane) {
    this._snapshot();
    this.drawings = this.drawings.filter((d) => {
      if (this.syncBySymbol) return d.symbol !== pane.config.symbol;
      return d.paneId !== pane.config.id;
    });
    this._save();
  }

  removeById(id) {
    this._snapshot();
    this.drawings = this.drawings.filter((d) => d.id !== id);
    this._save();
  }

  _forPane(pane) {
    if (this.hidden) return [];
    return this.drawings.filter((d) =>
      this.syncBySymbol ? d.symbol === pane.config.symbol : d.paneId === pane.config.id
    );
  }

  _snapPoint(pane, x, y) {
    let time = pane.xToTime(x);
    let price = pane.yToPrice(y);
    if (this.magnet && pane.displayBars.length) {
      const idx = Math.max(0, Math.min(pane.displayBars.length - 1, pane.xToIdx(x)));
      const b = pane.displayBars[idx];
      time = b.t;
      const candidates = [b.o, b.h, b.l, b.c];
      let best = price, bestDist = Infinity;
      for (const c of candidates) {
        const d = Math.abs(pane.priceToY(c) - y);
        if (d < bestDist) { bestDist = d; best = c; }
      }
      price = best;
    }
    return { t: time, p: price };
  }

  onMouseDown(pane, x, y) {
    if (x >= pane.plotW || y >= pane.plotH) return false;
    if (this.tool === 'cross' || this.locked) return false;

    const pt = this._snapPoint(pane, x, y);

    if (this.tool === 'measure') {
      this.measureBox = { paneId: pane.config.id, p1: pt, p2: pt };
      return true;
    }

    if (this.tool === 'hline' || this.tool === 'vline') {
      this._snapshot();
      this.drawings.push({
        id: 'd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        type: this.tool,
        symbol: pane.config.symbol,
        paneId: pane.config.id,
        p1: pt,
        p2: pt,
        color: '#64b5f6',
      });
      this._save();
      if (!this.stayOn) this._resetTool();
      return true;
    }

    if (this.tool === 'text') {
      const label = window.prompt('Text annotation:', '');
      if (label && label.trim()) {
        this._snapshot();
        this.drawings.push({
          id: 'd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          type: 'text',
          symbol: pane.config.symbol,
          paneId: pane.config.id,
          p1: pt,
          p2: pt,
          text: label.trim(),
          color: '#e4e7ee',
        });
        this._save();
      }
      if (!this.stayOn) this._resetTool();
      return true;
    }

    // Two-point tools: trend, ray, rect, fib, longpos, shortpos
    this.draft = {
      id: 'd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      type: this.tool,
      symbol: pane.config.symbol,
      paneId: pane.config.id,
      p1: pt,
      p2: pt,
      color: this.tool === 'rect' ? '#457b9d' : this.tool === 'fib' ? '#f59e0b' : '#64b5f6',
    };
    return true;
  }

  onMouseMove(pane, x, y) {
    const pt = this._snapPoint(pane, Math.min(pane.plotW, Math.max(0, x)), Math.min(pane.plotH, Math.max(0, y)));
    if (this.measureBox && this.measureBox.paneId === pane.config.id) {
      this.measureBox.p2 = pt;
    }
    if (this.draft) {
      this.draft.p2 = pt;
    }
  }

  onHover() {
    // Reserved for future handle-hit testing
  }

  onMouseUp(pane) {
    if (this.measureBox) {
      this.measureBox = null;
      return;
    }
    if (this.draft) {
      const moved = this.draft.p1.t !== this.draft.p2.t || this.draft.p1.p !== this.draft.p2.p;
      if (moved) {
        this._snapshot();
        this.drawings.push(this.draft);
        this._save();
      }
      this.draft = null;
      if (!this.stayOn) this._resetTool();
    }
  }

  _resetTool() {
    this.tool = 'cross';
    document.querySelectorAll('.rail-btn[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === 'cross'));
  }

  render(pane, ctx) {
    const list = this._forPane(pane);
    for (const d of list) this._drawOne(pane, ctx, d, false);
    if (this.draft && this.draft.paneId === pane.config.id) this._drawOne(pane, ctx, this.draft, true);
    if (this.measureBox && this.measureBox.paneId === pane.config.id) this._drawMeasure(pane, ctx, this.measureBox);
  }

  _drawOne(pane, ctx, d, isDraft) {
    const dec = pane.config.decimals ?? 2;
    const x1 = pane.timeToX(d.p1.t), y1 = pane.priceToY(d.p1.p);
    const x2 = pane.timeToX(d.p2.t), y2 = pane.priceToY(d.p2.p);

    ctx.save();
    if (isDraft) ctx.globalAlpha = 0.85;

    if (d.type === 'hline') {
      ctx.strokeStyle = d.color || '#64b5f6';
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(0, y1); ctx.lineTo(pane.plotW, y1); ctx.stroke();
      ctx.fillStyle = d.color || '#64b5f6';
      ctx.font = '600 10px sans-serif';
      ctx.fillText(formatPrice(d.p1.p, dec), 8, y1 - 5);
    } else if (d.type === 'vline') {
      ctx.strokeStyle = d.color || '#64b5f6';
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(x1, 0); ctx.lineTo(x1, pane.plotH); ctx.stroke();
    } else if (d.type === 'trend' || d.type === 'ray') {
      ctx.strokeStyle = d.color || '#64b5f6';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      if (d.type === 'ray' && Math.abs(x2 - x1) > 1) {
        const slope = (y2 - y1) / (x2 - x1);
        const endX = x2 > x1 ? pane.plotW : 0;
        ctx.lineTo(endX, y1 + slope * (endX - x1));
      } else {
        ctx.lineTo(x2, y2);
      }
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(x1, y1, 3, 0, Math.PI * 2); ctx.arc(x2, y2, 3, 0, Math.PI * 2); ctx.fill();
    } else if (d.type === 'rect') {
      const left = Math.min(x1, x2), top = Math.min(y1, y2);
      const w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
      ctx.fillStyle = 'rgba(69, 123, 157, 0.20)';
      ctx.fillRect(left, top, w, h);
      ctx.strokeStyle = 'rgba(100, 181, 246, 0.72)';
      ctx.lineWidth = 1.1;
      ctx.strokeRect(left, top, w, h);
    } else if (d.type === 'fib') {
      const left = Math.min(x1, x2), right = Math.max(x1, x2);
      const spanP = d.p2.p - d.p1.p;
      ctx.font = '600 10px sans-serif';
      for (const lv of FIB_LEVELS) {
        const p = d.p1.p + spanP * lv;
        const y = pane.priceToY(p);
        const accent = lv === 0.5 || lv === 0.618;
        ctx.strokeStyle = accent ? '#f59e0b' : 'rgba(180, 188, 204, 0.55)';
        ctx.lineWidth = accent ? 1.4 : 1;
        ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(Math.max(right, left + 80), y); ctx.stroke();
        ctx.fillStyle = accent ? '#f59e0b' : '#b4bccc';
        ctx.fillText(`${lv.toFixed(3)} (${formatPrice(p, dec)})`, left + 4, y - 4);
      }
    } else if (d.type === 'longpos' || d.type === 'shortpos') {
      const isLong = d.type === 'longpos';
      const entryP = d.p1.p;
      const risk = Math.max(pane.config.decimals === 3 ? 0.05 : 0.5, Math.abs(d.p2.p - d.p1.p));
      const slP = isLong ? entryP - risk : entryP + risk;
      const tpP = isLong ? entryP + risk * 2 : entryP - risk * 2;
      const left = Math.min(x1, x2), w = Math.max(70, Math.abs(x2 - x1));
      const yE = pane.priceToY(entryP), ySL = pane.priceToY(slP), yTP = pane.priceToY(tpP);
      // TP box
      ctx.fillStyle = 'rgba(38, 166, 154, 0.24)';
      ctx.fillRect(left, Math.min(yE, yTP), w, Math.abs(yTP - yE));
      // SL box
      ctx.fillStyle = 'rgba(239, 83, 80, 0.24)';
      ctx.fillRect(left, Math.min(yE, ySL), w, Math.abs(ySL - yE));
      // Entry line
      ctx.strokeStyle = '#d1d4dc';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(left, yE); ctx.lineTo(left + w, yE); ctx.stroke();
      ctx.font = '600 10px sans-serif';
      ctx.fillStyle = '#66c2a5';
      ctx.fillText(`TP 2R: ${formatPrice(tpP, dec)}`, left + 6, Math.min(yE, yTP) + 12);
      ctx.fillStyle = '#e57373';
      ctx.fillText(`SL 1R: ${formatPrice(slP, dec)}`, left + 6, Math.max(yE, ySL) - 6);
    } else if (d.type === 'text') {
      ctx.fillStyle = d.color || '#e4e7ee';
      ctx.font = '600 12px sans-serif';
      ctx.fillText(d.text || '', x1, y1);
    }

    ctx.restore();
  }

  _drawMeasure(pane, ctx, m) {
    const x1 = pane.timeToX(m.p1.t), y1 = pane.priceToY(m.p1.p);
    const x2 = pane.timeToX(m.p2.t), y2 = pane.priceToY(m.p2.p);
    const diff = m.p2.p - m.p1.p;
    const pct = m.p1.p ? (diff / m.p1.p) * 100 : 0;
    const barsDiff = Math.abs(pane._binarySearchTime(m.p2.t) - pane._binarySearchTime(m.p1.t));
    const up = diff >= 0;
    const dec = pane.config.decimals ?? 2;

    ctx.save();
    ctx.fillStyle = up ? 'rgba(38, 166, 154, 0.16)' : 'rgba(239, 83, 80, 0.16)';
    ctx.strokeStyle = up ? '#66c2a5' : '#e57373';
    ctx.lineWidth = 1;
    ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
    ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));

    const label = `${up ? '+' : ''}${formatPrice(diff, dec)} (${up ? '+' : ''}${pct.toFixed(2)}%) · ${barsDiff} bars`;
    ctx.font = '600 11px sans-serif';
    const tw = ctx.measureText(label).width + 14;
    const bx = Math.max(4, Math.min(pane.plotW - tw - 4, (x1 + x2) / 2 - tw / 2));
    const by = Math.max(6, Math.min(pane.plotH - 28, Math.min(y1, y2) - 26));
    ctx.fillStyle = up ? '#1f7a6f' : '#a83c3a';
    ctx.fillRect(bx, by, tw, 22);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + tw / 2, by + 11);
    ctx.restore();
  }
}
