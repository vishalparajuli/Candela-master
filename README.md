# Candela

A lightweight, local-first multi-pane charting and strategy-research platform for **`XAUUSD`** and **`USDIDX` (`DXY`)**.

- Zero `npm` dependencies — pure ES modules + high-DPI HTML5 Canvas + Python stdlib server.
- Multi-pane layout (`1` / `2` / `3` / `4` panes), synced crosshair, volume histogram, live price pill & countdown, one-click paper-trading pills.
- Drawing tools (`Trendline`, `Ray`, `Horizontal/Vertical Line`, `Fib Retracement`, `Rectangle`, `Long/Short R:R`, `Text`, `Measure`, Magnet snap, Undo/Redo, local persistence).
- Right-side **Script editor** (local `.txt` / `.candela` files) and **Backtest** panel.
- Flexible data stack: local CSV/ZIP history (`08_ChartingApp/data/`), `UTC` / `NY 17:00` / `NY 18:00` session aggregation, optional MetaTrader 5 desktop bridge, and public Binance `PAXGUSDT` WebSocket fallback.

## Quick Start
1. Double-click **`START.bat`** (or run `python server.py --port 8765`).
2. Opens `http://127.0.0.1:8765/` automatically.

## Adding Your Own Historical Data
Drop any `XAUUSD` or `USDIDX`/`DXY` OHLCV CSV (MT5, XM, Dukascopy, or generic format) into `data/`, or click **Import CSV** in the top bar. Local `1m` CSVs automatically take priority over coarser archive data.

## Optional Environment Variables
- `CANDELA_SCRIPTS_DIR` — path to your local strategy scripts directory (defaults to `./scripts`).
- `CANDELA_DATA_DIR` — path to your local CSV data directory (defaults to `./data`).

## Keyboard Shortcuts
- `Ctrl+/` — Command palette
- `Alt+T` — Trendline
- `Alt+H` — Horizontal line
- `Alt+V` — Vertical line
- `Alt+F` — Fib retracement
- `Alt+Shift+R` — Rectangle
- `Esc` — Back to Crosshair
- `Ctrl+Z` / `Ctrl+Y` — Undo / Redo drawing

## License
MIT License — see [LICENSE](LICENSE).
