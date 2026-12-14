Receipt: NOC5662-94A3083E8410 (local SHA-256 verification digest `94a3083e841043979dbb9f0fe0f39db1456959a73a66ca7631c8793bfe35fcbd`; generated in `outputs/receipt.json`)

# DigiPlus IT NOC Assessment

Streaming KPI pipeline + NOC console for the 480-cell campus night-shift handover assessment (`handover_ref`: `NOC-5662`).

## Verified Results (Real Dataset)

Dataset: `data/kpi_5min.csv` (`278,755` KPI rows + header, `2026-12-07T00:00:00Z` to `2026-12-08T23:55:00Z`), `data/cells.csv` (`480` cells), `data/maintenance.csv` (`10` maintenance windows in IST).

| Answer | Metric | Value |
| --- | --- | --- |
| **A1** | Clean readings | `273,276` (`5,479` duplicate rows resolved) |
| **A2** | Total traffic (GB, 2 decimals) | `65200.79` (`65,200,790,528,412` bytes, `86` counter restarts) |
| **A3** | Unplanned incidents | `19` (`27` total merged site incidents: `8` planned, `19` unplanned) |
| **A4** | Mean PRB % (2 decimals) | `42.09` (`271,881` non-empty readings; `1,395` empty excluded) |
| **A5** | Sleeping-cell IDs | `MH2797-3`, `MH2962-1`, `MH2981-3`, `MH6534-3` |
| **A6** | Post-change traffic (`kpi_late.csv`, GB) | `65204.21` (`65,204,207,123,740` bytes; `273,342` post-CR readings) |
| **A7** | Post-change unplanned incidents (`3`-down rule) | `16` (`24` total merged site incidents: `8` planned, `16` unplanned) |

## Change Request (`kpi_late.csv` + 3-Consecutive-Down Rule)

Incremental merge of `data/kpi_late.csv` (`92` rows across `32` cells, `> 2h` late) using **R1** (`ingest_seq` wins) plus updated **3-consecutive-down** incident detection (missing still breaks streaks; baseline `A1`–`A5` preserved in `outputs/canonical.sqlite`, post-CR stored in `outputs/post_cr.sqlite`):

- **Merge breakdown**: `66` gap fills (`30` across `MH5063-1/2/3` at `2026-12-07T14:10Z..14:55Z`; `36` across `MH8307-1/2/3` at `2026-12-08T17:55Z..18:50Z`), `26` R1 replacements at `2026-12-08T23:55Z`, `0` internal duplicates, `0` R1 losers.
- **Incident diff (`27` → `24`, unplanned `19` → `16`)**:
  - Dropped `4` baseline 2-slot unplanned incidents: `MH4121`, `MH7524`, `MH9342`, `MH9983`.
  - Added `1` unplanned site incident from late fill: `MH8307` (`2026-12-08T18:10Z..18:30Z`, `5` slots, cells `MH8307-1/2/3`).
- **`MH8307` validation**: `MH8307-1` and `MH8307-2` are down (`avail_sec=0`) at `18:15`, `18:20`, `18:25`, `18:30 UTC`; `MH8307-3` is down at `18:10`, `18:15`, `18:20`, `18:25`, `18:30 UTC`; all three return at `18:35 UTC` (`avail_sec=300`) with counter restarts (`is_restart=1`: `108,088,414`, `94,478,359`, `93,533,384` bytes) and clean post-recovery deltas through `18:55 UTC`.

Run incremental change request only:

```bash
python -m app.pipeline --change-request-only --late-csv data/kpi_late.csv
```

## Rules Verified (R1–R7)

- **R1 (Duplicates)**: For each `(cell_id, ts)`, the highest `ingest_seq` wins (`5,479` duplicate input rows resolved to `273,276` canonical readings).
- **R2 (2-hour bounded lateness, streaming)**: CSV is streamed in chunks without loading the whole file into RAM. Each worker keeps a bounded 2-hour per-cell buffer (`ts < max_seen - 2h`) and finalizes readings in chronological order (`1:55:00` max observed lateness; `0` rows dropped).
- **R3 (Traffic)**: First reading per cell = `0`; normal delta = `current - previous`; counter restart (`current < previous`) = `current` (`86` restarts); `1 GB = 1,000,000,000 bytes`.
- **R4 (Down definition)**: Only `avail_sec == 0` counts as DOWN (`572` down intervals). Missing rows and partial availability (`0 < avail_sec < 300`) are NOT DOWN.
- **R5 (Incidents & site merge)**: `2+` consecutive `avail_sec == 0` 5-minute intervals create a cell incident (`53` cell-level incidents); missing intervals break the streak. Overlapping incidents on the same site merge into one (`27` site-level incidents).
- **R6 (Maintenance classification)**: `data/maintenance.csv` timestamps (`start_ist`, `end_ist`) are converted from IST (`UTC+05:30`) to UTC. An incident is `planned` only when the full merged incident `[start, end + 5m]` lies inside a maintenance window for that site (`8` planned, `19` unplanned).
- **R7 (PRB vendor contradiction — Data Wins)**:
  - **Wrong dictionary statement**: `"ALPHA and CHARLIE send a percentage. BRAVO sends a ratio from 0 to 1."`
  - **Observed correct interpretation**: `"ALPHA and BRAVO send percentages on a 0–100 scale. CHARLIE sends a 0–1 ratio and must be multiplied by 100."`
  - **What the data proves**: Joining `kpi_5min.csv` with `cells.csv` vendor mappings shows **ALPHA** (`120,250` non-empty rows, `min=0.0`, `max=98.67`, `mean=42.08%`) and **BRAVO** (`112,341` non-empty rows, `min=0.0`, `max=99.50`, `mean=42.07%`) both report `0–100` percentages, whereas **CHARLIE** (`39,290` non-empty rows, `min=0.0`, `max=0.995`, `mean=0.421746`) reports values predominantly `< 1.0` (`100%` in `[0.0, 0.995]`). Multiplying CHARLIE by `100` produces percentage values (`42.17%` vendor mean) and yields the final normalized network mean of **`42.09%`** (excluding `1,395` empty readings).

## Sleeping-Cell Evidence

Conservative Day-1 vs Day-2 same-time comparison excluding the `4` decommissioned cells (`MH1053-3`, `MH2209-1`, `MH5294-1`, `MH6856-3`) and short night-time idle noise (`<= 10` slots): requires `>= 12` consecutive available intervals (`avail_sec > 0`) with `0` traffic on Day 2, with at least half of the same-time Day-1 intervals present and all present Day-1 comparison intervals available and carrying positive traffic:

| Cell ID | Site | Vendor | Silent Window (UTC) | Consecutive Slots | Day-1 Same-Time Baseline |
| --- | --- | --- | --- | --- | --- |
| `MH2797-3` | `MH2797` | `ALPHA` | `2026-12-08T05:40Z` → `10:25Z` | `58` (`290 min`) | `58 of 58` same-time Day-1 intervals active & available, `10.08 GB` (`173.81 MB/slot` avg) |
| `MH2962-1` | `MH2962` | `ALPHA` | `2026-12-08T06:15Z` → `10:35Z` | `53` (`265 min`) | `50 of 53` same-time Day-1 intervals active & available (3 missing), `13.62 GB` (`272.44 MB/slot` avg) |
| `MH2981-3` | `MH2981` | `BRAVO` | `2026-12-08T10:50Z` → `15:25Z` | `56` (`280 min`) | `56 of 56` same-time Day-1 intervals active & available, `19.15 GB` (`341.99 MB/slot` avg) |
| `MH6534-3` | `MH6534` | `BRAVO` | `2026-12-08T10:45Z` → `13:20Z` | `32` (`160 min`) | `32 of 32` same-time Day-1 intervals active & available, `18.64 GB` (`582.61 MB/slot` avg) |

## Benchmark: 1 vs 4 Workers (Real 278,755-Row Dataset)

Command:

```bash
python -m app.pipeline --csv data/kpi_5min.csv --benchmark
```

Measured results (`outputs/benchmark_1.json`, `outputs/benchmark_4.json`):

| Workers | Input Rows | Elapsed (s) | Throughput (rows/sec) |
| --- | --- | --- | --- |
| `1` | `278,755` | `103.214653` | `2,700.73` |
| `4` | `278,755` | `36.67337` | `7,601.02` |

## Pipeline & Console Commands

Install dependencies:

```bash
python -m venv .venv
# Windows PowerShell
.venv\Scripts\Activate.ps1
# macOS/Linux
# source .venv/bin/activate
pip install -r requirements.txt
```

Run the streaming pipeline (4 workers):

```bash
python -m app.pipeline --csv data/kpi_5min.csv --workers 4
```

Start the NOC console & API:

```bash
python -m uvicorn app.api:app --host 127.0.0.1 --port 8000
```

Open `http://127.0.0.1:8000` in a browser. The console displays the A1–A5 summary cards, the 480-cell time-slider map, all 27 merged site incidents (`planned` vs `unplanned`), and the 4 sleeping-cell suspects with Day-1 vs Day-2 evidence.

## API Contract (`handover_ref`)

Every JSON response from `app/api.py` (including normal routes `/api/health`, `/api/summary`, `/api/incidents`, `/api/sleeping-cells`, `/api/cells`, `/api/timeline`, `/api/result` and error responses `400`, `404`, `422`, `500`, `503`) includes top-level:

```json
{"handover_ref": "NOC-5662"}
```

## Outputs & Private Data Protection

- Private assessment inputs (`data/kpi_5min.csv`, `data/kpi_late.csv`, `data/cells.csv`, `data/maintenance.csv`) and generated local artifacts (`outputs/result.json`, `outputs/receipt.json`, `outputs/canonical.sqlite`, `outputs/post_cr.sqlite`, `outputs/benchmark_*.json`, `outputs/workers/`) are gitignored and never committed.
- `outputs/result.json` contains `A1`–`A7`, `dictionary_contradiction`, `sleeping_cells` evidence, `incidents`, `change_request` diff & MH8307 validation, `cells`, `summary`, and `benchmarks`.
- `outputs/receipt.json` records the SHA-256 verification digest and receipt token for `A1`–`A7`.

## Tests

Run:

```bash
python -m pytest -v
```

All tests run exclusively inside `pytest`'s `tmp_path` and never touch `data/` or `outputs/`. Coverage includes duplicate resolution (`ingest_seq`), late-arrival 2-hour watermark & chronological ordering, traffic deltas & counter restarts, missing != down, outage streaks & missing breaks, same-site incident merging, IST-to-UTC maintenance classification, PRB vendor normalization & empty exclusion, sleeping-cell detection & decommissioned exclusion, and `handover_ref` across normal and error API responses.
