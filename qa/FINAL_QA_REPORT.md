# DigiPlus NOC — Final QA & Release Audit

## 1. Executive Summary
Overall status: **PASS**

The DigiPlus NOC streaming pipeline, SQLite canonical store, FastAPI REST API, and 8-view Obsidian NOC Console were audited end-to-end against the real 278,755-row dataset, expanded edge-case unit tests, API schema/latency checks, and headless Chromium Playwright visual & functional verification. All P0/P1/P2 findings discovered during diagnostics were fixed and re-verified.

## 2. Test Environment
- **OS**: Windows (PowerShell)
- **Python**: `3.11.9` (`fastapi 0.162.0`, `uvicorn 0.52.4`, `pytest 8.4.2`, `httpx 0.28.1`, `playwright 1.64.1`)
- **Node**: `v24.13.1` (`node --check` verified)
- **Browser**: Headless Chromium `156.0.8078.4` (`1440×900` desktop & `1024×768` responsive)
- **Ports**: `8010` (QA Uvicorn instance), standard console port `8000`

## 3. Backend Test Results
- `python -m pytest -v`: **13 passed, 0 failed** (`5.91 s`)
- All fixtures execute inside `pytest` `tmp_path` without touching `data/`.

## 4. Pipeline Test Results
- Tested deterministically across `1`, `2`, and `4` workers against `data/kpi_5min.csv` (`278,755` rows), `data/cells.csv` (`480` cells), and `data/maintenance.csv` (`10` IST windows).
- All worker counts produced identical canonical outputs and answers.

## 5. Data Validation

| Metric | Expected | Actual | Status |
| --- | --- | --- | --- |
| A1 — Clean readings | `273,276` | `273,276` | PASS |
| A2 — Total traffic | `65,200.79 GB` | `65,200.79 GB` | PASS |
| A3 — Unplanned incidents | `19` | `19` | PASS |
| A4 — Mean PRB % | `42.09%` | `42.09%` | PASS |
| A5 — Sleeping cells | `MH2797-3`, `MH2962-1`, `MH2981-3`, `MH6534-3` | `MH2797-3`, `MH2962-1`, `MH2981-3`, `MH6534-3` | PASS |
| Merged site incidents | `27` (`8` planned, `19` unplanned) | `27` (`8` planned, `19` unplanned) | PASS |
| Duplicate rows resolved | `5,479` | `5,479` | PASS |
| Late rows dropped | `0` | `0` (`1:55:00` max lateness) | PASS |
| Counter restarts | `86` | `86` | PASS |
| Empty PRB excluded | `1,395` | `1,395` (`271,881` non-empty) | PASS |

## 6. Expanded Edge-Case Tests

| Test | Result | Notes |
| --- | --- | --- |
| `test_fixture_pipeline_end_to_end` | PASS | Full pipeline on 2-day synthetic fixture |
| `test_duplicate_winner_and_traffic_rules` | PASS | R1 highest `ingest_seq`, R3 first=0, delta, restart |
| `test_late_rows_watermark_and_chronological_order` | PASS | Out-of-order <=2h accepted & sorted |
| `test_exact_2h_boundary_and_just_beyond_2h_lateness` | PASS | Exact 2h accepted; 2h05m dropped |
| `test_multiple_restarts_and_missing_between_readings` | PASS | Consecutive counter restarts + missing slot |
| `test_outage_streaks_missing_breaks_merge_and_maintenance` | PASS | Missing breaks streak; same-site merge; partial=unplanned |
| `test_maintenance_boundaries_and_separate_same_site_incidents` | PASS | Before/after/spanning window boundaries + separate incidents |
| `test_prb_normalization_and_empty_exclusion` | PASS | ALPHA/BRAVO 0–100%, CHARLIE 0–1×100, empty excluded |
| `test_sleeping_cells_excludes_decommissioned_and_short_noise` | PASS | Decommissioned & 4-slot noise excluded |
| `test_sleeping_cell_with_missing_day1_midnight_and_legitimate_low_traffic` | PASS | Missing Day-1 midnight & R3 initial 0 handled; quiet night ignored |
| `test_invalid_prb_raises_parse_error` | PASS | Non-numeric PRB raises `ValueError` |
| `test_api_handover_ref_normal_and_error_responses` | PASS | All 11 routes + 400/404/503 include `handover_ref` |
| `test_api_internal_error_handler_preserves_handover_ref` | PASS | 500 error includes `handover_ref` |

## 7. API Test Results
All 16 checked requests (including `400`, `404` unknown cell, `404` unknown route) returned expected HTTP codes, valid JSON, and `"handover_ref": "NOC-5662"`.

| Endpoint | Status | `handover_ref` | Latency (ms) | Notes |
| --- | --- | --- | --- | --- |
| `/api/health` | `200` | `NOC-5662` | `46.58` | Healthy |
| `/api/result` | `200` | `NOC-5662` | `17.62` | Verified A1–A5 |
| `/api/summary` | `200` | `NOC-5662` | `10.94` | Verified totals |
| `/api/incidents` | `200` | `NOC-5662` | `15.03` | 27 merged incidents |
| `/api/sleeping-cells` | `200` | `NOC-5662` | `51.06` | 4 suspects + RRC/call stats |
| `/api/cells` | `200` | `NOC-5662` | `16.96` | 480 cells |
| `/api/timeline?interval=...` | `200` | `NOC-5662` | `33.19` | Single-slot snapshot |
| `/api/traffic` | `200` | `NOC-5662` | `489.86` | 576 5-min + 48 hourly |
| `/api/data-quality` | `200` | `NOC-5662` | `11.73` | Funnel + R7 + benchmarks |
| `/api/cells/MH2962-1/timeline` | `200` | `NOC-5662` | `22.07` | 576 slots (down vs missing distinct) |
| `/api/change-request` | `200` | `NOC-5662` | `6.49` | Pending staging (prior to CR) |
| `/api/unknown-route` | `404` | `NOC-5662` | `2.00` | Contract preserved |

## 8. Frontend QA
| Page | Status | Issues Found | Fixed |
| --- | --- | --- | --- |
| Overview | PASS | Mid-animation count-up/chart freeze; Google Fonts blocking load | Immediate full chart render; deterministic count-up; non-blocking fonts |
| Network Pulse | PASS | 3×3 grid left 9th quadrant empty; dot overlap | Balanced 4×2 cluster layout; 3.4px crisp dots |
| Incidents | PASS | Search input lost focus after 1 char | Separated `#incTableContainer` updates |
| Sleeping Cells | PASS | Verified `50 of 53` for `MH2962-1` + RRC/call evidence | Verified |
| Traffic | PASS | Right X-axis label clipped; chart frozen mid-reveal | Edge-aligned labels; immediate full curve |
| Cell Timeline | PASS | Right X-axis label clipped | Edge-aligned labels; 576 slots verified |
| Data Quality | PASS | Stale dictionary string in backend `result.json` | Corrected to exact dictionary statement |
| Change Request | PASS | Baseline preserved, ready for CR | Verified |

## 9. Visual QA
Screenshots captured under `qa/screenshots/` (`01_overview.png` through `11_responsive_1024.png`) and full walkthrough video under `qa/recordings/` (gitignored). Zero console errors, zero page errors, zero failed network requests.

## 10. Performance
- **1 worker**: `103.21 s` (`2,700.73 rows/sec`)
- **4 workers**: `36.67 s` (`7,601.02 rows/sec`, `2.81×` speedup)
- **`/api/cells/{id}/timeline` optimization**: `517.82 ms` → `29.92 ms` (`17.3×` faster)

## 11. Bugs Found & Fixed
1. **BUG-01 (P1)**: `_detect_sleeping_for_cell` rejected Day-2 `00:00` streaks when Day-1 `00:00` was missing and `candidates[0]` had `traffic=0` by R3. Fixed by setting explicit `day2_start` and skipping `candidates[0]` in Day-1 baseline checks.
2. **BUG-02 (P1)**: `worker_main` late-drop check missed `> 2h` late rows when `finalized_up_to` was still `None`. Fixed by checking `ts < prev_max - LATENESS`.
3. **BUG-03 (P1)**: Incident search box (`#incSearchInput`) lost focus after 1 character due to full DOM re-render. Fixed by updating `#incTableContainer` only.
4. **BUG-04 (P2)**: `drawTrafficChart` & `animateCountUp` froze mid-animation in background/headless frames and clipped `12-08 23:55Z`. Fixed to render full curve immediately, align edge labels, and snap count-up deterministically.
5. **BUG-05 (P2)**: `/api/sleeping-cells` used `COALESCE(SUM(rrc_conn), 0)`, masking `NULL` as `0`. Fixed using `COUNT(col)` guard.
6. **BUG-06 (P3)**: `_grid_intervals` scanned full 273k-row index (`517 ms`). Fixed to generate intervals from `[dataset_start, dataset_end]` (`29 ms`).

## 12. Security / Git Hygiene
- Private CSVs (`data/kpi_5min.csv`, `data/cells.csv`, `data/maintenance.csv`, `data/kpi_late.csv`) remain gitignored and untracked (`git ls-files data/` = `data/.gitkeep` only).

## 13. Final Assessment Readiness
Pre-CR baseline validated and ready for Change Request (`kpi_late.csv` + 3-down incident rule) integration.
