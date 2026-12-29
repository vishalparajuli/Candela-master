// ==========================================================================
// data.js — OHLCV loading, session-aware resampling, indicators & mini DSL
// ==========================================================================

export const TIMEFRAMES = [
  { id: '1m',  label: '1m',  sec: 60 },
  { id: '5m',  label: '5m',  sec: 300 },
  { id: '15m', label: '15m', sec: 900 },
  { id: '30m', label: '30m', sec: 1800 },
  { id: '1h',  label: '1h',  sec: 3600 },
  { id: '4h',  label: '4h',  sec: 14400 },
  { id: '1D',  label: 'D',   sec: 86400 },
  { id: '1W',  label: 'W',   sec: 604800 },
  { id: '1M',  label: 'M',   sec: 2592000 },
];

export const TF_MAP = Object.fromEntries(TIMEFRAMES.map((t) => [t.id, t]));

export const SYMBOL_SPECS = {
  XAUUSD: { symbol: 'XAUUSD', description: 'Gold / US Dollar', type: 'Metal', decimals: 2, tickSize: 0.01, spreadDefault: 0.25 },
  USDIDX: { symbol: 'USDIDX', description: 'US Dollar Index (DXY)', type: 'Index', decimals: 3, tickSize: 0.001, spreadDefault: 0.02 },
};

const nyFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/** Return approximate NY UTC offset in seconds (negative: -18000 EST / -14400 EDT). */
export function nyOffsetSeconds(epochSec) {
  const parts = nyFmt.formatToParts(new Date(epochSec * 1000));
  const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
  let hr = get('hour');
  if (hr === 24) hr = 0;
  const nyAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hr, get('minute'), get('second')) / 1000;
  return Math.round((nyAsUtc - epochSec) / 60) * 60;
}

/**
 * Compute candle bucket start timestamp (UTC epoch seconds) honoring
 * Session variants: 'UTC', 'NY 17:00', 'NY 18:00'.
 */
export function bucketTime(ts, tfId, session = 'UTC') {
  const tf = TF_MAP[tfId] || TF_MAP['4h'];
  if (tf.sec < 86400) {
    // Sub-daily candles align on UTC boundaries (for 4h with NY 17/18 shift)
    if (tfId === '4h' && session !== 'UTC') {
      const nyOff = nyOffsetSeconds(ts);
      const startHr = session === 'NY 18:00' ? 18 : 17;
      const shifted = ts + nyOff - startHr * 3600;
      const b = Math.floor(shifted / 14400) * 14400;
      return b - nyOff + startHr * 3600;
    }
    return Math.floor(ts / tf.sec) * tf.sec;
  }

  if (tfId === '1D') {
    if (session === 'UTC') return Math.floor(ts / 86400) * 86400;
    const nyOff = nyOffsetSeconds(ts);
    const startHr = session === 'NY 18:00' ? 18 : 17;
    const shifted = ts + nyOff - startHr * 3600;
    const dayStart = Math.floor(shifted / 86400) * 86400;
    return dayStart - nyOff + startHr * 3600;
  }

  if (tfId === '1W') {
    const d = new Date(ts * 1000);
    const day = (d.getUTCDay() + 6) % 7; // Monday = 0
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day) / 1000;
  }

  // 1M
  const d = new Date(ts * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
}

/**
 * Resample base bars into target timeframe & session.
 * Never fabricates finer candles than baseSeconds — returns actual resolution flag.
 */
export function resampleBars(baseBars, baseSec, tfId, session = 'UTC') {
  if (!baseBars || !baseBars.length) return { bars: [], upsampled: false };
  const target = TF_MAP[tfId] || TF_MAP['4h'];
  if (target.sec < baseSec) {
    return { bars: baseBars, upsampled: true };
  }
  if (target.sec === baseSec && session === 'UTC') {
    return { bars: baseBars, upsampled: false };
  }
  const out = [];
  let cur = null;
  let curKey = null;
  for (let i = 0; i < baseBars.length; i++) {
    const b = baseBars[i];
    const key = bucketTime(b.t, tfId, session);
    if (curKey !== key) {
      if (cur) out.push(cur);
      curKey = key;
      cur = { t: key, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 };
    } else {
      if (b.h > cur.h) cur.h = b.h;
      if (b.l < cur.l) cur.l = b.l;
      cur.c = b.c;
      cur.v += b.v || 0;
    }
  }
  if (cur) out.push(cur);
  return { bars: out, upsampled: false };
}

/** Heikin Ashi candle transformation */
export function toHeikinAshi(bars) {
  const out = [];
  let prevO = null;
  let prevC = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const haC = (b.o + b.h + b.l + b.c) / 4;
    const haO = prevO === null ? (b.o + b.c) / 2 : (prevO + prevC) / 2;
    const haH = Math.max(b.h, haO, haC);
    const haL = Math.min(b.l, haO, haC);
    out.push({ t: b.t, o: haO, h: haH, l: haL, c: haC, v: b.v });
    prevO = haO;
    prevC = haC;
  }
  return out;
}

// ---------------- Built-in Indicator Calculations ----------------
export function calcSMA(bars, len) {
  const n = Math.max(1, Math.round(len));
  const out = new Array(bars.length).fill(null);
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += bars[i].c;
    if (i >= n) sum -= bars[i - n].c;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

export function calcEMA(bars, len) {
  const n = Math.max(1, Math.round(len));
  const out = new Array(bars.length).fill(null);
  if (bars.length < n) return out;
  const k = 2 / (n + 1);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += bars[i].c;
  let prev = sum / n;
  out[n - 1] = prev;
  for (let i = n; i < bars.length; i++) {
    prev = bars[i].c * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function calcATR(bars, len = 14) {
  const n = Math.max(1, Math.round(len));
  const out = new Array(bars.length).fill(null);
  let trSum = 0;
  let prevAtr = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const pc = i > 0 ? bars[i - 1].c : b.o;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    if (i < n) {
      trSum += tr;
      if (i === n - 1) {
        prevAtr = trSum / n;
        out[i] = prevAtr;
      }
    } else {
      prevAtr = (prevAtr * (n - 1) + tr) / n;
      out[i] = prevAtr;
    }
  }
  return out;
}

export function calcVWAP(bars, session = 'UTC') {
  const out = new Array(bars.length).fill(null);
  let cumPV = 0;
  let cumV = 0;
  let prevDay = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const dayKey = bucketTime(b.t, '1D', session);
    if (dayKey !== prevDay) {
      cumPV = 0;
      cumV = 0;
      prevDay = dayKey;
    }
    const tp = (b.h + b.l + b.c) / 3;
    const v = b.v > 0 ? b.v : 1;
    cumPV += tp * v;
    cumV += v;
    out[i] = cumPV / cumV;
  }
  return out;
}

export function calcBollinger(bars, len = 20, mult = 2.0) {
  const mid = calcSMA(bars, len);
  const up = new Array(bars.length).fill(null);
  const dn = new Array(bars.length).fill(null);
  for (let i = len - 1; i < bars.length; i++) {
    let sumSq = 0;
    for (let j = i - len + 1; j <= i; j++) {
      const d = bars[j].c - mid[i];
      sumSq += d * d;
    }
    const sd = Math.sqrt(sumSq / len);
    up[i] = mid[i] + mult * sd;
    dn[i] = mid[i] - mult * sd;
  }
  return { mid, up, dn };
}

export function computeOverlaySeries(bars, indicator, session = 'UTC') {
  if (indicator.type === 'ema') return [{ name: `EMA ${indicator.len}`, color: indicator.color, width: indicator.width || 1.5, values: calcEMA(bars, indicator.len) }];
  if (indicator.type === 'sma') return [{ name: `SMA ${indicator.len}`, color: indicator.color, width: indicator.width || 1.5, values: calcSMA(bars, indicator.len) }];
  if (indicator.type === 'vwap') return [{ name: 'VWAP', color: indicator.color || '#f59e0b', width: 1.6, values: calcVWAP(bars, session) }];
  if (indicator.type === 'bb') {
    const bb = calcBollinger(bars, indicator.len || 20, indicator.mult || 2);
    return [
      { name: `BB Up`, color: 'rgba(100,149,237,0.6)', width: 1, values: bb.up },
      { name: `BB Mid`, color: '#6495ed', width: 1.2, values: bb.mid },
      { name: `BB Dn`, color: 'rgba(100,149,237,0.6)', width: 1, values: bb.dn },
    ];
  }
  return [];
}

/**
 * Lightweight Phase 1 preview parser for strategy/indicator script files.
 * Extracts title, input.int defaults, and ema/sma/vwap plots so scripts
 * can immediately render core overlays while the full AST VM is built.
 */
export function parseScriptPreview(source) {
  const titleMatch = source.match(/(?:indicator|strategy)\s*\(\s*['"]([^'"]+)['"]/);
  const title = titleMatch ? titleMatch[1] : 'Custom Script';

  const ints = {};
  const inputRe = /(\w+)\s*=\s*input\.int\s*\(\s*(\d+)/g;
  let m;
  while ((m = inputRe.exec(source)) !== null) {
    ints[m[1]] = Number(m[2]);
  }

  const overlays = [];
  const palette = ['#4fc3f7', '#f59e0b', '#a78bfa', '#26a69a', '#ef5350'];
  let colorIdx = 0;

  const fnRe = /(\w+)\s*=\s*(ema|sma)\s*\(\s*close\s*,\s*([a-zA-Z0-9_]+)\s*\)/g;
  while ((m = fnRe.exec(source)) !== null) {
    const kind = m[2];
    const arg = m[3];
    const len = /^\d+$/.test(arg) ? Number(arg) : (ints[arg] || null);
    if (len && len >= 2 && len <= 1000) {
      overlays.push({
        id: `script-${m[1]}-${colorIdx}`,
        type: kind,
        len,
        color: palette[colorIdx % palette.length],
        width: len >= 100 ? 2 : 1.4,
        fromScript: true,
        label: `${kind.toUpperCase()} ${len}`,
      });
      colorIdx++;
    }
  }

  const hasVwap = /\bvwap\s*\(/.test(source);
  if (hasVwap) {
    overlays.push({ id: 'script-vwap', type: 'vwap', color: '#f59e0b', width: 1.5, fromScript: true, label: 'VWAP' });
  }

  return { title, ints, overlays, isStrategy: /^\s*strategy\s*\(/m.test(source) };
}

/** Generate clean synthetic bars only if backend has zero data (never called silently). */
export function formatPrice(val, decimals = 2) {
  if (val === null || val === undefined || Number.isNaN(val)) return '—';
  return Number(val).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function formatVol(v) {
  if (!v) return '0';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(2) + 'K';
  return v >= 100 ? v.toFixed(0) : v.toFixed(2);
}

export function formatAxisTime(ts, tfId) {
  const d = new Date(ts * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const day = d.getUTCDate();
  if (tfId === '1D' || tfId === '1W' || tfId === '1M') {
    if (d.getUTCMonth() === 0 && day <= 7) return String(d.getUTCFullYear());
    return `${day} ${mon}`;
  }
  if (hh === '00' && mm === '00') return day === 1 ? `${mon}` : String(day);
  return `${hh}:${mm}`;
}

export function formatFullUtc(ts) {
  const d = new Date(ts * 1000);
  const wd = d.toLocaleString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const yr = String(d.getUTCFullYear()).slice(-2);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${wd} ${d.getUTCDate()} ${mon} '${yr}  ${hh}:${mm}`;
}
