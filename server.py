"""
Candela - Zero-dependency Python HTTP + Data API Server.
Serves the local charting UI and exposes:
  - /api/symbols            -> XAUUSD and USDIDX (DXY) metadata + available sources
  - /api/bars               -> OHLCV bars (from local CSVs, portfolio zip, MT5, or public fallback)
  - /api/import             -> POST raw CSV content (MT5/XM/Dukascopy) to save into data/
  - /api/scripts            -> List local strategy/indicator script files
  - /api/scripts/<name>     -> GET / PUT a script file directly on disk
  - /api/mt5/status         -> Check if MetaTrader5 Python package & desktop terminal are live
  - /api/mt5/bars           -> Fetch live/historical bars directly from running MT5 terminal
  - /api/live/quote         -> Quick public price quote fallback (Binance PAXGUSDT / FX)
  - /api/health             -> Health check

Run: python server.py [--port 8765] [--no-browser]
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import mimetypes
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, List, Optional, Tuple

# ---------------------------------------------------------------------------
# Named Constants
# ---------------------------------------------------------------------------
APP_DIR = Path(__file__).resolve().parent
WEB_DIR = APP_DIR / "web"
DATA_DIR = Path(os.environ.get("CANDELA_DATA_DIR", str(APP_DIR / "data")))
WORKSPACE_DIR = APP_DIR.parent
PORTFOLIO_ZIP = WORKSPACE_DIR / "03_Backtests" / "Portfolio" / "bars4h_2018-2026.zip"


def _resolve_scripts_dir() -> Path:
    """Resolve scripts folder via env var, local ./scripts, or first matching strategy subfolder."""
    env_dir = os.environ.get("CANDELA_SCRIPTS_DIR")
    if env_dir:
        return Path(env_dir)
    local_dir = APP_DIR / "scripts"
    if local_dir.exists() and any(local_dir.iterdir()):
        return local_dir
    parent_strat = WORKSPACE_DIR / "01_Strategies"
    if parent_strat.exists():
        best_dir = None
        best_count = 0
        for child in parent_strat.iterdir():
            if child.is_dir():
                cnt = sum(1 for f in child.iterdir() if f.is_file() and f.name.lower().endswith(".txt"))
                if cnt > best_count:
                    best_count = cnt
                    best_dir = child
        if best_dir is not None:
            return best_dir
    return local_dir


STRATEGIES_DIR = _resolve_scripts_dir()

DEFAULT_PORT = 8765
MAX_IMPORT_BYTES = 150 * 1024 * 1024  # 150 MB safety cap for CSV uploads
HTTP_TIMEOUT_SECONDS = 8
ALLOWED_SCRIPT_EXT = (".txt", ".candela", ".pine")

# ICE US Dollar Index formula weights (positive = USD base, negative = USD quote)
DXY_CONSTANT = 50.14348112
DXY_WEIGHTS = {
    "EURUSD": -0.576,
    "USDJPY": 0.136,
    "GBPUSD": -0.119,
    "USDCAD": 0.091,
    "USDSEK": 0.042,
    "USDCHF": 0.036,
}

# Optional MT5 detection (never required to start server)
_MT5_LOCK = threading.Lock()
_MT5_OFFSET_CACHE: Dict[str, float] = {"sec": 0.0, "checked": 0.0}
_YAHOO_TICK_CACHE: Dict[str, object] = {"ts": 0.0, "data": None}
_BINANCE_TICK_CACHE: Dict[str, object] = {"ts": 0.0, "data": None}

try:
    import MetaTrader5 as mt5  # type: ignore

    HAS_MT5_PKG = True
except Exception:
    mt5 = None
    HAS_MT5_PKG = False


# ---------------------------------------------------------------------------
# In-memory bar cache with simple key tracking
# ---------------------------------------------------------------------------
_CACHE_LOCK = threading.Lock()
_BARS_CACHE: Dict[str, Tuple[float, List[dict], dict]] = {}


def _parse_timestamp_to_sec(raw: str, date_part: str = "", time_part: str = "") -> Optional[int]:
    """Parse common MT5 / Dukascopy / TradingView / Unix timestamps into UTC epoch seconds."""
    text = raw.strip()
    if date_part:
        text = f"{date_part.strip()} {time_part.strip()}".strip()
    if not text:
        return None

    # Numeric epoch (seconds or milliseconds)
    if re.fullmatch(r"\d+(\.\d+)?", text):
        val = float(text)
        if val > 1e12:
            val /= 1000.0
        return int(val)

    # Replace common MT5 dot date separators (2024.01.02 04:00:00)
    normalized = text.replace("T", " ").replace("Z", "+00:00")
    if re.match(r"^\d{4}\.\d{2}\.\d{2}", normalized):
        normalized = normalized[:10].replace(".", "-") + normalized[10:]

    # Strip trailing timezone offset manually if Python <3.11 edge case
    formats = (
        "%Y-%m-%d %H:%M:%S%z",
        "%Y-%m-%d %H:%M%z",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d",
        "%Y/%m/%d %H:%M:%S",
        "%Y/%m/%d %H:%M",
        "%Y/%m/%d",
        "%d.%m.%Y %H:%M:%S",
        "%d.%m.%Y %H:%M",
        "%d/%m/%Y %H:%M:%S",
        "%m/%d/%Y %H:%M:%S",
    )
    try:
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.astimezone(timezone.utc).timestamp())
    except ValueError:
        pass

    for fmt in formats:
        try:
            dt = datetime.strptime(normalized, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.astimezone(timezone.utc).timestamp())
        except ValueError:
            continue
    return None


def _parse_ohlcv_csv_text(text: str) -> List[dict]:
    """Parse flexible OHLCV CSV (comma, tab, or semicolon separated; MT5/Dukascopy/generic)."""
    sample = text[:4096]
    delimiter = "\t" if sample.count("\t") > sample.count(",") else (";" if sample.count(";") > sample.count(",") else ",")
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    rows = list(reader)
    if not rows:
        return []

    header_raw = [c.strip().strip("<>").lower() for c in rows[0]]
    has_header = any(k in header_raw for k in ("time", "date", "timestamp", "open", "high", "low", "close"))

    col_map: Dict[str, int] = {}
    start_idx = 0
    if has_header:
        start_idx = 1
        for i, h in enumerate(header_raw):
            if h in ("time", "timestamp", "datetime", "date_time", "t", "gmt time", "utc", "ts_utc", "ts", "time_utc", "epoch"):
                col_map.setdefault("ts", i)
            elif h in ("date",):
                col_map.setdefault("date", i)
            elif h in ("hour", "time_str") or (h == "time" and "date" in col_map):
                col_map.setdefault("time", i)
            elif h in ("open", "o", "bid_open"):
                col_map.setdefault("open", i)
            elif h in ("high", "h", "bid_high"):
                col_map.setdefault("high", i)
            elif h in ("low", "l", "bid_low"):
                col_map.setdefault("low", i)
            elif h in ("close", "c", "bid_close"):
                col_map.setdefault("close", i)
            elif h in ("volume", "vol", "tickvol", "tick_volume", "real_volume", "v"):
                col_map.setdefault("volume", i)
        # MT5 export uses <DATE> and <TIME>
        if "date" in col_map and "ts" in col_map and col_map["ts"] != col_map["date"]:
            col_map["time"] = col_map.pop("ts")
    else:
        # Assume time, open, high, low, close[, volume]
        col_map = {"ts": 0, "open": 1, "high": 2, "low": 3, "close": 4}
        if len(rows[0]) > 5:
            col_map["volume"] = 5

    if not all(k in col_map for k in ("open", "high", "low", "close")):
        return []
    if "ts" not in col_map and "date" not in col_map:
        return []

    bars: List[dict] = []
    for row in rows[start_idx:]:
        if len(row) < 5:
            continue
        try:
            if "date" in col_map:
                d_str = row[col_map["date"]]
                t_str = row[col_map["time"]] if "time" in col_map and col_map["time"] < len(row) else "00:00:00"
                ts = _parse_timestamp_to_sec("", d_str, t_str)
            else:
                ts = _parse_timestamp_to_sec(row[col_map["ts"]])
            if ts is None:
                continue
            o = float(row[col_map["open"]])
            h = float(row[col_map["high"]])
            l = float(row[col_map["low"]])
            c = float(row[col_map["close"]])
            v = 0.0
            if "volume" in col_map and col_map["volume"] < len(row):
                v_raw = row[col_map["volume"]].strip()
                v = float(v_raw) if v_raw else 0.0
            bars.append({"t": ts, "o": o, "h": h, "l": l, "c": c, "v": v})
        except (ValueError, IndexError):
            continue

    # Deduplicate by timestamp and sort ascending
    dedup = {b["t"]: b for b in bars}
    return [dedup[k] for k in sorted(dedup.keys())]


ZIP_SYMBOL_ALIASES = {
    "XAUUSD": ("GOLD", "XAUUSD"),
    "EURUSD": ("EUR", "EURUSD"),
    "USDJPY": ("JPY", "USDJPY"),
    "GBPUSD": ("GBP", "GBPUSD"),
    "USDCAD": ("USDCAD", "CAD"),
    "USDCHF": ("USDCHF", "CHF"),
    "USDSEK": ("USDSEK", "SEK"),
}


def _detect_zip_member(zf: zipfile.ZipFile, symbol_key: str) -> Optional[str]:
    """Find matching CSV inside bars4h_2018-2026.zip for a symbol key."""
    key = symbol_key.upper()
    aliases = ZIP_SYMBOL_ALIASES.get(key, (key,))
    candidates = [n for n in zf.namelist() if n.lower().endswith(".csv")]
    for alias in aliases:
        for name in candidates:
            base = Path(name).stem.upper().replace("_", "").replace("-", "").replace("REF", "")
            if base == alias:
                return name
    for alias in aliases:
        for name in candidates:
            base = Path(name).stem.upper().replace("_", "").replace("-", "").replace("REF", "")
            if alias in base:
                return name
    return None


def _compute_synthetic_dxy_from_zip(zf: zipfile.ZipFile) -> Tuple[List[dict], dict]:
    """Compute ICE DXY from available component pairs in bars4h_2018-2026.zip."""
    series: Dict[str, Dict[int, dict]] = {}
    used_weights: Dict[str, float] = {}

    for pair, weight in DXY_WEIGHTS.items():
        member = _detect_zip_member(zf, pair)
        if not member:
            continue
        with zf.open(member) as f:
            text = f.read().decode("utf-8", errors="replace")
        bars = _parse_ohlcv_csv_text(text)
        if bars:
            series[pair] = {b["t"]: b for b in bars}
            used_weights[pair] = weight

    if len(series) < 4:
        return [], {"source": "NONE", "note": "Insufficient FX pairs in portfolio zip"}

    # Intersect timestamps across all available component pairs
    common_ts = None
    for s in series.values():
        keys = set(s.keys())
        common_ts = keys if common_ts is None else (common_ts & keys)
    if not common_ts:
        return [], {"source": "NONE", "note": "No overlapping timestamps"}

    # Keep exact ICE weights unscaled; when USDSEK is missing (4.2% weight),
    # anchor it with a named constant so DXY level stays accurate (~92-106).
    USDSEK_FALLBACK_PRICE = 10.0
    is_full_ice = len(used_weights) == len(DXY_WEIGHTS)
    missing_pairs = [p for p in DXY_WEIGHTS if p not in used_weights]
    missing_anchor = 1.0
    if "USDSEK" in missing_pairs:
        missing_anchor *= USDSEK_FALLBACK_PRICE ** DXY_WEIGHTS["USDSEK"]

    bars_out: List[dict] = []
    for ts in sorted(common_ts):
        def _calc_val(field: str) -> float:
            val = DXY_CONSTANT * missing_anchor
            for pair, w in used_weights.items():
                px = series[pair][ts][field]
                if px <= 0:
                    return 0.0
                val *= px ** w
            return val

        o = _calc_val("o")
        c = _calc_val("c")
        if o <= 0 or c <= 0:
            continue
        # For true extremes, invert pairs with negative weights
        h_true = DXY_CONSTANT * missing_anchor
        l_true = DXY_CONSTANT * missing_anchor
        for pair, w in used_weights.items():
            b = series[pair][ts]
            h_true *= (b["l"] if w < 0 else b["h"]) ** w
            l_true *= (b["h"] if w < 0 else b["l"]) ** w
        h = max(o, c, h_true)
        l = min(o, c, l_true)
        v = sum(series[pair][ts]["v"] for pair in used_weights)
        bars_out.append({
            "t": ts,
            "o": round(o, 4),
            "h": round(h, 4),
            "l": round(l, 4),
            "c": round(c, 4),
            "v": round(v, 2),
        })

    source_tag = "SYNTH-DXY" if is_full_ice else f"SYNTH-DXY-{len(used_weights)}"
    meta = {
        "source": source_tag,
        "baseTimeframe": "4h",
        "pairsUsed": list(used_weights.keys()),
        "missingPairs": missing_pairs,
        "fullIce": is_full_ice,
        "file": PORTFOLIO_ZIP.name,
    }
    return bars_out, meta


def _find_local_csv_for_symbol(symbol: str) -> Optional[Path]:
    """Find best local CSV in 08_ChartingApp/data/ matching symbol (prefer 1m files)."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    sym = symbol.upper()
    aliases = ("XAUUSD", "GOLD") if sym == "XAUUSD" else ("USDIDX", "DXY", "USDX")
    matches: List[Path] = []
    for p in DATA_DIR.glob("*.csv"):
        up = p.stem.upper()
        if any(a in up for a in aliases):
            matches.append(p)
    if not matches:
        return None
    # Prefer 1m / M1 files, then largest file
    def _rank(p: Path) -> Tuple[int, int]:
        up = p.stem.upper()
        is_1m = 1 if ("1M" in up or "M1" in up) else 0
        return (is_1m, p.stat().st_size)

    matches.sort(key=_rank, reverse=True)
    return matches[0]


def _infer_base_tf_sec(bars: List[dict]) -> int:
    """Infer base timeframe in seconds from median gap across first 120 bars."""
    if len(bars) < 2:
        return 14400
    diffs = sorted(bars[i]["t"] - bars[i - 1]["t"] for i in range(1, min(len(bars), 200)) if bars[i]["t"] > bars[i - 1]["t"])
    if not diffs:
        return 14400
    med = diffs[len(diffs) // 2]
    for std in (60, 120, 180, 300, 600, 900, 1800, 3600, 14400, 86400):
        if med <= std * 1.15:
            return std
    return 86400


def _tf_sec_to_label(sec: int) -> str:
    return {
        60: "1m", 120: "2m", 180: "3m", 300: "5m", 600: "10m",
        900: "15m", 1800: "30m", 3600: "1h", 14400: "4h", 86400: "1D",
    }.get(sec, f"{sec // 60}m")


def load_symbol_bars(symbol: str) -> Tuple[List[dict], dict]:
    """Load base OHLCV bars for XAUUSD or USDIDX with caching."""
    sym = symbol.upper()
    if sym not in ("XAUUSD", "USDIDX"):
        return [], {"source": "NONE", "error": f"V1 supports XAUUSD and USDIDX only (got {sym})"}

    # Check local CSV override first (higher priority than 4h zip!)
    local_csv = _find_local_csv_for_symbol(sym)
    cache_key = f"{sym}:{local_csv.name if local_csv else 'ZIP'}"
    mtime = local_csv.stat().st_mtime if local_csv else (PORTFOLIO_ZIP.stat().st_mtime if PORTFOLIO_ZIP.exists() else 0.0)

    with _CACHE_LOCK:
        cached = _BARS_CACHE.get(cache_key)
        if cached and cached[0] == mtime:
            return cached[1], cached[2]

    bars: List[dict] = []
    meta: dict = {"symbol": sym, "source": "NONE", "baseTimeframe": "4h"}

    if local_csv is not None:
        text = local_csv.read_text(encoding="utf-8", errors="replace")
        bars = _parse_ohlcv_csv_text(text)
        tf_sec = _infer_base_tf_sec(bars)
        meta = {
            "symbol": sym,
            "source": "LOCAL-CSV",
            "baseTimeframe": _tf_sec_to_label(tf_sec),
            "baseSeconds": tf_sec,
            "file": local_csv.name,
            "barsCount": len(bars),
        }
    elif PORTFOLIO_ZIP.exists():
        with zipfile.ZipFile(PORTFOLIO_ZIP, "r") as zf:
            if sym == "XAUUSD":
                member = _detect_zip_member(zf, "XAUUSD")
                if member:
                    text = zf.open(member).read().decode("utf-8", errors="replace")
                    bars = _parse_ohlcv_csv_text(text)
                    tf_sec = _infer_base_tf_sec(bars)
                    meta = {
                        "symbol": sym,
                        "source": "REF-4H",
                        "baseTimeframe": _tf_sec_to_label(tf_sec),
                        "baseSeconds": tf_sec,
                        "file": f"{PORTFOLIO_ZIP.name}:{member}",
                        "barsCount": len(bars),
                    }
            else:
                bars, meta = _compute_synthetic_dxy_from_zip(zf)
                meta["symbol"] = sym
                meta["baseSeconds"] = _infer_base_tf_sec(bars)
                meta["barsCount"] = len(bars)

    if bars:
        meta["firstTime"] = bars[0]["t"]
        meta["lastTime"] = bars[-1]["t"]
        with _CACHE_LOCK:
            _BARS_CACHE[cache_key] = (mtime, bars, meta)

    return bars, meta


def _safe_script_path(name: str) -> Optional[Path]:
    """Resolve a script filename safely inside the configured scripts directory."""
    clean = os.path.basename(urllib.parse.unquote(name)).strip()
    if not clean or ".." in clean or "/" in clean or "\\" in clean:
        return None
    if not clean.lower().endswith(ALLOWED_SCRIPT_EXT):
        return None
    candidate = (STRATEGIES_DIR / clean).resolve()
    try:
        candidate.relative_to(STRATEGIES_DIR.resolve())
    except ValueError:
        return None
    return candidate


def _fetch_binance_xau_klines(interval: str = "5m", limit: int = 1000) -> Tuple[Optional[List[dict]], Optional[str], Optional[str]]:
    """Fetch public gold klines from Binance Futures XAUUSDT (fallback: Spot PAXGUSDT)."""
    allowed = {"1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "1d"}
    iv = interval.lower() if interval.lower() in allowed else "5m"
    lim = max(50, min(int(limit), 1000))
    endpoints = (
        ("BINANCE-XAUUSDT", f"https://fapi.binance.com/fapi/v1/klines?symbol=XAUUSDT&interval={iv}&limit={lim}"),
        ("BINANCE-PAXGUSDT", f"https://api.binance.com/api/v3/klines?symbol=PAXGUSDT&interval={iv}&limit={lim}"),
    )
    last_err = ""
    for src_tag, url in endpoints:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Candela/1.0"})
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
                raw = json.loads(resp.read().decode("utf-8"))
            bars = [
                {
                    "t": int(r[0] // 1000),
                    "o": float(r[1]),
                    "h": float(r[2]),
                    "l": float(r[3]),
                    "c": float(r[4]),
                    "v": float(r[5]),
                }
                for r in raw
            ]
            if bars:
                return bars, src_tag, None
        except Exception as exc:
            last_err = str(exc)
    return None, None, last_err or "Binance unavailable"


def _fetch_binance_xau_tick() -> Optional[dict]:
    """Fetch live public XAUUSDT perp tick (cached 1s)."""
    now = time.time()
    if _BINANCE_TICK_CACHE["data"] and now - float(_BINANCE_TICK_CACHE["ts"]) < 1.0:
        return _BINANCE_TICK_CACHE["data"]  # type: ignore
    for src_tag, url in (
        ("BINANCE-XAUUSDT", "https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=XAUUSDT"),
        ("BINANCE-PAXGUSDT", "https://api.binance.com/api/v3/ticker/bookTicker?symbol=PAXGUSDT"),
    ):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Candela/1.0"})
            with urllib.request.urlopen(req, timeout=4) as resp:
                j = json.loads(resp.read().decode("utf-8"))
            bid = float(j["bidPrice"])
            ask = float(j["askPrice"])
            if bid > 0 and ask > 0:
                out = {
                    "bid": bid,
                    "ask": ask,
                    "price": round((bid + ask) / 2, 2),
                    "spread": round(ask - bid, 2),
                    "time": int(now),
                    "source": src_tag,
                }
                _BINANCE_TICK_CACHE["ts"] = now
                _BINANCE_TICK_CACHE["data"] = out
                return out
        except Exception:
            continue
    return None


def _fetch_yahoo_dxy_bars(tf: str = "15m") -> Tuple[Optional[List[dict]], Optional[str]]:
    """Fetch free DXY (DX-Y.NYB) OHLC bars from Yahoo Finance public chart API."""
    cfg = {
        "1m": ("1m", "5d"),
        "5m": ("5m", "30d"),
        "15m": ("15m", "60d"),
        "30m": ("30m", "60d"),
        "1h": ("60m", "1y"),
        "4h": ("60m", "2y"),
        "1D": ("1d", "5y"),
        "1W": ("1wk", "10y"),
        "1M": ("1mo", "max"),
    }.get(tf, ("15m", "60d"))
    iv, rng = cfg
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval={iv}&range={rng}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        res = payload["chart"]["result"][0]
        timestamps = res.get("timestamp") or []
        q = res["indicators"]["quote"][0]
        opens, highs, lows, closes = q.get("open", []), q.get("high", []), q.get("low", []), q.get("close", [])
        vols = q.get("volume", []) or [0] * len(timestamps)
        bars: List[dict] = []
        for i, ts in enumerate(timestamps):
            o, h, l, c = opens[i], highs[i], lows[i], closes[i]
            if o is None or h is None or l is None or c is None:
                continue
            bars.append({"t": int(ts), "o": round(float(o), 4), "h": round(float(h), 4), "l": round(float(l), 4), "c": round(float(c), 4), "v": float(vols[i] or 0)})
        # Aggregate 60m -> 4h cleanly on UTC clock boundaries
        if tf == "4h" and bars:
            agg: Dict[int, dict] = {}
            for b in bars:
                key = (b["t"] // 14400) * 14400
                cur = agg.get(key)
                if cur is None:
                    agg[key] = {"t": key, "o": b["o"], "h": b["h"], "l": b["l"], "c": b["c"], "v": b["v"]}
                else:
                    cur["h"] = max(cur["h"], b["h"])
                    cur["l"] = min(cur["l"], b["l"])
                    cur["c"] = b["c"]
                    cur["v"] += b["v"]
            bars = [agg[k] for k in sorted(agg.keys())]
        # Ensure latest live regularMarketPrice is reflected on last candle
        meta_px = res.get("meta", {}).get("regularMarketPrice")
        if bars and meta_px is not None:
            px = round(float(meta_px), 4)
            bars[-1]["c"] = px
            bars[-1]["h"] = max(bars[-1]["h"], px)
            bars[-1]["l"] = min(bars[-1]["l"], px)
        return bars if bars else None, None
    except Exception as exc:
        return None, str(exc)


def _fetch_yahoo_dxy_tick() -> Optional[dict]:
    """Fetch live DXY quote (cached 3s to avoid rate limits)."""
    now = time.time()
    if _YAHOO_TICK_CACHE["data"] and now - float(_YAHOO_TICK_CACHE["ts"]) < 3.0:
        return _YAHOO_TICK_CACHE["data"]  # type: ignore
    url = "https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1m&range=1d"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        meta = payload["chart"]["result"][0]["meta"]
        px = float(meta["regularMarketPrice"])
        prev = float(meta.get("chartPreviousClose") or px)
        t_val = int(meta.get("regularMarketTime") or now)
        out = {
            "bid": round(px - 0.005, 3),
            "ask": round(px + 0.005, 3),
            "price": round(px, 3),
            "prevClose": round(prev, 3),
            "spread": 0.01,
            "time": t_val,
            "source": "YAHOO-DXY",
        }
        _YAHOO_TICK_CACHE["ts"] = now
        _YAHOO_TICK_CACHE["data"] = out
        return out
    except Exception:
        return None


def _mt5_ensure_init() -> bool:
    if not HAS_MT5_PKG:
        return False
    return bool(mt5.initialize())


def _find_mt5_symbol(logical_sym: str, allow_futures: bool = False) -> Optional[str]:
    """Find best active MT5 symbol with live quotes (handles XM GOLD.i#, XAUUSD, spot USDX)."""
    preferred = (
        ("GOLD.i#", "GOLD", "XAUUSD", "XAUUSDm", "XAUUSDmicro", "GOLDmicro", "GOLD24-7.i#")
        if logical_sym == "XAUUSD"
        else (("USDX", "USDX.i#", "DXY", "USDIDX", "USDX-MAR27", "USDX-JUN27", "DX") if allow_futures else ("USDX", "USDX.i#", "DXY", "USDIDX"))
    )
    for name in preferred:
        if mt5.symbol_info(name):
            mt5.symbol_select(name, True)
            tk = mt5.symbol_info_tick(name)
            if tk and (tk.bid > 0 or tk.ask > 0):
                return name
    # Fallback scan for any live spot matching symbol (never mix futures into cash index)
    if logical_sym == "USDIDX" and not allow_futures:
        return None
    keys = ("XAUUSD", "GOLD") if logical_sym == "XAUUSD" else ("USDX", "DXY", "USDIDX")
    for s in (mt5.symbols_get() or []):
        up = s.name.upper()
        if any(k in up for k in keys) and not any(skip in up for skip in ("MINING", "CORP", "BARRICK", "KINROSS", "FIELD", "OCEAN", "SANDSTORM", "SACHS")):
            mt5.symbol_select(s.name, True)
            tk = mt5.symbol_info_tick(s.name)
            if tk and (tk.bid > 0 or tk.ask > 0):
                return s.name
    return None


def _mt5_server_offset_sec(sym_name: str) -> int:
    """Compute MT5 broker server time offset relative to UTC (e.g., XM = +7200s EET / +10800s EEST)."""
    now = time.time()
    if now - float(_MT5_OFFSET_CACHE["checked"]) < 60.0:
        return int(_MT5_OFFSET_CACHE["sec"])
    tk = mt5.symbol_info_tick(sym_name)
    if tk and tk.time > 0:
        off = int(round((tk.time - now) / 1800.0) * 1800)
        # Guard against stale closed-market ticks (>12h)
        if abs(off) <= 14400:
            _MT5_OFFSET_CACHE["sec"] = off
            _MT5_OFFSET_CACHE["checked"] = now
            return off
    return int(_MT5_OFFSET_CACHE["sec"])


def _mt5_status() -> dict:
    if not HAS_MT5_PKG:
        return {"available": False, "reason": "Python package 'MetaTrader5' is not installed (optional)."}
    with _MT5_LOCK:
        try:
            if not _mt5_ensure_init():
                return {"available": False, "reason": f"MT5 terminal not running: {mt5.last_error()}"}
            info = mt5.terminal_info()
            acct = mt5.account_info()
            gold_sym = _find_mt5_symbol("XAUUSD")
            dxy_sym = _find_mt5_symbol("USDIDX")
            return {
                "available": True,
                "connected": bool(info and info.connected),
                "broker": acct.company if acct else "",
                "server": acct.server if acct else "",
                "goldSymbol": gold_sym,
                "dxySymbol": dxy_sym,
            }
        except Exception as exc:
            return {"available": False, "reason": str(exc)}


def _mt5_tick(logical_sym: str, allow_futures: bool = False) -> Optional[dict]:
    if not HAS_MT5_PKG:
        return None
    with _MT5_LOCK:
        try:
            if not _mt5_ensure_init():
                return None
            found = _find_mt5_symbol(logical_sym, allow_futures=allow_futures)
            if not found:
                return None
            tk = mt5.symbol_info_tick(found)
            if not tk or (tk.bid <= 0 and tk.ask <= 0):
                return None
            off = _mt5_server_offset_sec(found)
            bid = float(tk.bid or tk.ask)
            ask = float(tk.ask or tk.bid)
            dec = 2 if logical_sym == "XAUUSD" else 3
            return {
                "bid": round(bid, dec),
                "ask": round(ask, dec),
                "price": round((bid + ask) / 2, dec),
                "spread": round(ask - bid, dec),
                "time": int(tk.time - off),
                "mt5Symbol": found,
                "source": f"XM-MT5 ({found})",
            }
        except Exception:
            return None


def _mt5_bars(symbol: str, timeframe: str, count: int) -> Tuple[Optional[List[dict]], Optional[dict], Optional[str]]:
    if not HAS_MT5_PKG:
        return None, None, "MetaTrader5 package not installed"
    with _MT5_LOCK:
        try:
            if not _mt5_ensure_init():
                return None, None, f"MT5 init failed: {mt5.last_error()}"
            tf_map = {
                "1m": mt5.TIMEFRAME_M1, "2m": mt5.TIMEFRAME_M2, "3m": mt5.TIMEFRAME_M3,
                "5m": mt5.TIMEFRAME_M5, "15m": mt5.TIMEFRAME_M15, "30m": mt5.TIMEFRAME_M30,
                "1h": mt5.TIMEFRAME_H1, "4h": mt5.TIMEFRAME_H4, "1D": mt5.TIMEFRAME_D1,
                "1W": mt5.TIMEFRAME_W1, "1M": mt5.TIMEFRAME_MN1,
            }
            mt5_tf = tf_map.get(timeframe, mt5.TIMEFRAME_M5)
            found = _find_mt5_symbol(symbol)
            if not found:
                return None, None, f"No live MT5 symbol found for {symbol}"
            mt5.symbol_select(found, True)
            rates = mt5.copy_rates_from_pos(found, mt5_tf, 0, max(50, min(int(count), 50000)))
            if rates is None or len(rates) == 0:
                return None, None, f"MT5 returned no rates for {found}: {mt5.last_error()}"
            off = _mt5_server_offset_sec(found)
            tf_sec = {"1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1D": 86400, "1W": 604800, "1M": 2592000}.get(timeframe, 300)
            bars = [
                {
                    "t": int(r["time"]) - off,
                    "o": float(r["open"]),
                    "h": float(r["high"]),
                    "l": float(r["low"]),
                    "c": float(r["close"]),
                    "v": float(r["tick_volume"]),
                }
                for r in rates
            ]
            return bars, {
                "symbol": symbol,
                "mt5Symbol": found,
                "source": f"XM-MT5 ({found})",
                "baseTimeframe": timeframe,
                "baseSeconds": tf_sec,
                "barsCount": len(bars),
                "serverOffsetSec": off,
                "live": True,
            }, None
        except Exception as exc:
            return None, None, str(exc)


def _load_live_bars_auto(symbol: str, tf: str, provider: str = "auto", count: int = 3000) -> Tuple[List[dict], dict]:
    """Smart live bar loader: XM MT5 first (exact broker feed), then free public feeds, then local archive."""
    sym = symbol.upper()
    tf_sec = {"1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1D": 86400, "1W": 604800, "1M": 2592000}.get(tf, 300)

    if sym == "XAUUSD":
        if provider in ("auto", "mt5"):
            bars, meta, _ = _mt5_bars("XAUUSD", tf, count)
            if bars and meta:
                return bars, meta
        if provider in ("auto", "public", "binance"):
            bars, src_tag, _ = _fetch_binance_xau_klines(tf, 1000)
            if bars and src_tag:
                return bars, {"symbol": sym, "source": src_tag, "baseTimeframe": tf, "baseSeconds": tf_sec, "barsCount": len(bars), "live": True}
    else:
        if provider in ("auto", "mt5"):
            bars, meta, _ = _mt5_bars("USDIDX", tf, count)
            if bars and meta:
                return bars, meta
        if provider in ("auto", "public", "yahoo"):
            bars, _ = _fetch_yahoo_dxy_bars(tf)
            if bars:
                return bars, {"symbol": sym, "source": "YAHOO-DXY", "baseTimeframe": tf, "baseSeconds": tf_sec, "barsCount": len(bars), "live": True}

    # Final fallback: local archive
    bars, meta = load_symbol_bars(sym)
    meta = dict(meta)
    meta["live"] = False
    return bars, meta


class CandelaHandler(SimpleHTTPRequestHandler):
    """Serves static UI files from web/ and JSON API endpoints."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def log_message(self, fmt: str, *args) -> None:
        # Keep console crisp and readable
        print(f"[{datetime.now().strftime('%H:%M:%S')}] {self.address_string()} {fmt % args}")

    def _send_json(self, payload: dict, status: int = 200) -> None:
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            self._send_json({"ok": True, "hasMt5Pkg": HAS_MT5_PKG, "portfolioZip": PORTFOLIO_ZIP.exists(), "strategiesDir": STRATEGIES_DIR.exists()})
            return

        if path == "/api/symbols":
            gold_bars, gold_meta = load_symbol_bars("XAUUSD")
            dxy_bars, dxy_meta = load_symbol_bars("USDIDX")
            self._send_json({
                "symbols": [
                    {
                        "symbol": "XAUUSD",
                        "description": "Gold / US Dollar",
                        "type": "Metal",
                        "tickSize": 0.01,
                        "decimals": 2,
                        "sessions": ["UTC", "NY 17:00", "NY 18:00"],
                        "meta": gold_meta,
                        "lastPrice": gold_bars[-1]["c"] if gold_bars else None,
                        "prevClose": gold_bars[-2]["c"] if len(gold_bars) >= 2 else None,
                    },
                    {
                        "symbol": "USDIDX",
                        "description": "US Dollar Index (DXY)",
                        "type": "Index",
                        "tickSize": 0.001,
                        "decimals": 3,
                        "sessions": ["UTC", "NY 17:00"],
                        "meta": dxy_meta,
                        "lastPrice": dxy_bars[-1]["c"] if dxy_bars else None,
                        "prevClose": dxy_bars[-2]["c"] if len(dxy_bars) >= 2 else None,
                    },
                ]
            })
            return

        if path == "/api/bars":
            symbol = qs.get("symbol", ["XAUUSD"])[0].upper()
            bars, meta = load_symbol_bars(symbol)
            if not bars:
                self._send_json({"bars": [], "meta": meta}, status=404)
                return
            self._send_json({"bars": bars, "meta": meta})
            return

        if path == "/api/scripts":
            files = []
            if STRATEGIES_DIR.exists():
                for p in sorted(STRATEGIES_DIR.iterdir()):
                    if p.is_file() and p.name.lower().endswith(ALLOWED_SCRIPT_EXT):
                        st = p.stat()
                        files.append({"name": p.name, "size": st.st_size, "mtime": int(st.st_mtime)})
            self._send_json({"dir": str(STRATEGIES_DIR), "scripts": files})
            return

        if path.startswith("/api/scripts/"):
            name = path[len("/api/scripts/"):]
            target = _safe_script_path(name)
            if not target or not target.exists():
                self._send_json({"error": "Script not found"}, status=404)
                return
            content = target.read_text(encoding="utf-8", errors="replace")
            st = target.stat()
            self._send_json({"name": target.name, "content": content, "mtime": int(st.st_mtime)})
            return

        if path == "/api/mt5/status":
            self._send_json(_mt5_status())
            return

        if path == "/api/mt5/bars":
            symbol = qs.get("symbol", ["XAUUSD"])[0].upper()
            tf = qs.get("tf", ["1h"])[0]
            count = int(qs.get("count", ["5000"])[0])
            bars, meta, err = _mt5_bars(symbol, tf, count)
            if err:
                self._send_json({"error": err}, status=503)
                return
            self._send_json({"bars": bars, "meta": meta})
            return

        if path == "/api/live/bars":
            symbol = qs.get("symbol", ["XAUUSD"])[0].upper()
            tf = qs.get("tf", ["5m"])[0]
            provider = qs.get("provider", ["auto"])[0].lower()
            count = int(qs.get("count", ["3000"])[0])
            bars, meta = _load_live_bars_auto(symbol, tf, provider, count)
            if not bars:
                self._send_json({"bars": [], "meta": meta}, status=404)
                return
            self._send_json({"bars": bars, "meta": meta})
            return

        if path == "/api/live/tick":
            provider = qs.get("provider", ["auto"])[0].lower()
            gold = None
            dxy = None
            if provider in ("auto", "mt5"):
                gold = _mt5_tick("XAUUSD")
                dxy = _mt5_tick("USDIDX")
            if gold is None and provider in ("auto", "public", "binance"):
                gold = _fetch_binance_xau_tick()
            if dxy is None and provider in ("auto", "public", "yahoo"):
                dxy = _fetch_yahoo_dxy_tick()
            self._send_json({"XAUUSD": gold, "USDIDX": dxy, "serverTime": int(time.time())})
            return

        if path == "/api/live/binance":
            iv = qs.get("interval", ["5m"])[0]
            limit = int(qs.get("limit", ["500"])[0])
            bars, src_tag, err = _fetch_binance_xau_klines(iv, limit)
            if err or not bars:
                self._send_json({"error": err or "Unavailable"}, status=502)
                return
            self._send_json({"bars": bars, "meta": {"symbol": "XAUUSD", "source": src_tag, "baseTimeframe": iv, "live": True}})
            return

        # Serve static files cleanly with SPA fallback to index.html
        if path == "/":
            self.path = "/index.html"
        return super().do_GET()

    def do_PUT(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/scripts/"):
            name = parsed.path[len("/api/scripts/"):]
            target = _safe_script_path(name)
            if not target:
                self._send_json({"error": "Invalid script filename"}, status=400)
                return
            length = int(self.headers.get("Content-Length", "0"))
            if length > 2 * 1024 * 1024:
                self._send_json({"error": "Script too large"}, status=413)
                return
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            content = body.get("content", "")
            # Preserve Windows CRLF line endings
            content_crlf = content.replace("\r\n", "\n").replace("\n", "\r\n")
            STRATEGIES_DIR.mkdir(parents=True, exist_ok=True)
            target.write_text(content_crlf, encoding="utf-8")
            self._send_json({"ok": True, "name": target.name, "mtime": int(target.stat().st_mtime)})
            return
        self._send_json({"error": "Not found"}, status=404)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/import":
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_IMPORT_BYTES:
                self._send_json({"error": "Invalid upload size"}, status=400)
                return
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            symbol = str(body.get("symbol", "XAUUSD")).upper()
            if symbol not in ("XAUUSD", "USDIDX"):
                self._send_json({"error": "V1 supports XAUUSD or USDIDX only"}, status=400)
                return
            filename = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(body.get("filename", f"{symbol}_custom.csv")))
            if not filename.lower().endswith(".csv"):
                filename += ".csv"
            csv_text = str(body.get("csv", ""))
            parsed_bars = _parse_ohlcv_csv_text(csv_text)
            if len(parsed_bars) < 2:
                self._send_json({"error": "Could not parse OHLCV bars from CSV. Expected time/date, open, high, low, close columns."}, status=400)
                return
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            out_path = DATA_DIR / f"{symbol}_{filename}" if symbol not in filename.upper() else DATA_DIR / filename
            out_path.write_text(csv_text, encoding="utf-8")
            # Invalidate cache
            with _CACHE_LOCK:
                _BARS_CACHE.clear()
            tf_sec = _infer_base_tf_sec(parsed_bars)
            self._send_json({
                "ok": True,
                "savedAs": out_path.name,
                "barsCount": len(parsed_bars),
                "baseTimeframe": _tf_sec_to_label(tf_sec),
                "firstTime": parsed_bars[0]["t"],
                "lastTime": parsed_bars[-1]["t"],
            })
            return
        self._send_json({"error": "Not found"}, status=404)


def main() -> None:
    parser = argparse.ArgumentParser(description="Candela Charting Server")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    mimetypes.add_type("application/javascript", ".js")

    server = ThreadingHTTPServer(("127.0.0.1", args.port), CandelaHandler)
    url = f"http://127.0.0.1:{args.port}/"
    print("=" * 60)
    print(f"  Candela Charting Platform running at {url}")
    print(f"  Portfolio ZIP : {'FOUND' if PORTFOLIO_ZIP.exists() else 'MISSING'} ({PORTFOLIO_ZIP})")
    print(f"  Strategies Dir: {'FOUND' if STRATEGIES_DIR.exists() else 'MISSING'} ({STRATEGIES_DIR})")
    print(f"  MT5 Python Pkg: {'AVAILABLE' if HAS_MT5_PKG else 'not installed (optional)'}")
    print("=" * 60)
    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        server.server_close()


if __name__ == "__main__":
    main()
