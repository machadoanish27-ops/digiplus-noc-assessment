Receipt: PENDING — the assessment receipt/token was not included in the supplied handover text; replace this first line before submission.

# DigiPlus IT NOC Assessment

Streaming KPI pipeline + NOC console for the 480-cell synthetic network exercise.

## What is implemented

The pipeline reads `data/kpi_5min.csv` as a live CSV stream, dispatches each row to one of multiple worker processes by `cell_id`, and keeps only the bounded late-arrival buffer needed by the 2-hour rule. Each worker resolves `(cell_id, interval)` duplicates by highest `ingest_seq` and computes traffic in interval time order. Canonical readings are written to per-worker SQLite files and merged into `outputs/canonical.sqlite`.

The detector then applies the assessment rules:

- R1: highest `ingest_seq` wins for a duplicate `(cell_id, interval)`.
- R2: a 2-hour lateness watermark is used before finalising a cell's reading.
- R3: first reading has zero traffic; normal traffic is the counter difference; a lower counter means restart and the reading itself is counted.
- R4: `avail_sec == 0` is down. Missing rows are not down.
- R5: an incident needs at least two contiguous 5-minute down slots for a cell. Missing slots break the streak. Overlapping incidents on the same site are merged.
- R6: an incident is planned only when its full interval is inside the site's maintenance window.
- R7: empty PRB values are excluded from the average.

The sleeping-cell detector is deliberately conservative: it looks for at least two consecutive 5-minute intervals where the cell remains available but carries zero traffic, while the same clock slots on the previous day carried positive traffic. Decommissioned cells are excluded.

## Console

Run the API with:

```bash
python -m uvicorn app.api:app --host 0.0.0.0 --port 8000
```

Open `http://localhost:8000`.

The page shows incident history, a time-slider map of every canonical cell, and sleeping-cell suspects with their evidence. No login screen is used.

## Inputs

Place the assessment files under `data/`:

```text
data/
  kpi_5min.csv
  cells.csv                    # optional if site/vendor/coordinates are present in KPI data
  maintenance_windows.csv      # required for planned/unplanned classification
  data_dictionary.*             # supplied by the assessment if available
```

The parser accepts common aliases for timestamp, cell, availability, downlink counter, PRB, ingest sequence, vendor, site, latitude and longitude column names.

## Run

Install dependencies:

```bash
python -m venv .venv
# Windows PowerShell
.venv\\Scripts\\Activate.ps1
# macOS/Linux
# source .venv/bin/activate
pip install -r requirements.txt
```

Run the pipeline with four workers:

```bash
python -m app.pipeline --csv data/kpi_5min.csv --workers 4
```

The main output is:

```text
outputs/result.json
outputs/canonical.sqlite
```

The JSON has a top-level `handover_ref` of `NOC-5662`. Every JSON API response, including errors, is also wrapped with that top-level field.

## Benchmark: 1 vs 4 workers

The assessment asks for measured rows/sec with one and four workers. Run:

```bash
python -m app.pipeline --csv data/kpi_5min.csv --benchmark
```

This writes `outputs/benchmark_1.json` and `outputs/benchmark_4.json` and prints both measurements. Do not copy synthetic or local benchmark numbers into the submission; use the numbers produced against the actual assessment dataset.

### Current status

The supplied handover message did **not** include `kpi_5min.csv`, the site/maintenance tables, the data dictionary, or an assessment receipt. Therefore this repository does not claim final dataset answers yet. A small synthetic fixture is included only as a test generator under `tests/make_fixture.py`.

## Seven handover answers

After the real dataset is present, `outputs/result.json -> summary.answers` contains seven handover-friendly values:

1. Unplanned incidents in the configured “last night” window.
2. All incidents overlapping that window.
3. Traffic in that window, in decimal GB.
4. Total network traffic, in decimal GB.
5. Total merged incidents across the dataset.
6. Sleeping-cell suspect count.
7. Duplicate input-row count.

The current code uses `00:00–06:00` on the dataset's final calendar date as the default “last night” window. This is an explicit, configurable assumption because the assessment text supplied to this repository does not define clock boundaries for “last night”.

## Data dictionary note

The assessment says one line of the data dictionary is wrong and that **data wins over the page**. The dictionary itself was not included in the supplied files, so this repository does not invent a contradiction. Once the official dictionary is dropped into the project, record the exact incorrect line and the observed data behaviour in this section before submission.

## What was cut

The solution intentionally avoids a database server, ORM, map framework, login/authentication layer, and heavyweight frontend dependency tree. SQLite is used only as a local durable intermediate so the raw CSV is never loaded wholesale into RAM. The console uses a native HTML canvas for the cell-over-time view and works without a third-party map key.

## Change request handled

The final contract addendum is implemented: every JSON document returned by the API has the top-level field:

```json
{"handover_ref":"NOC-5662"}
```

This includes normal API routes and HTTP/validation error responses. Automatic OpenAPI JSON endpoints are disabled so they cannot violate the addendum.

## Tests

Run:

```bash
python -m pytest -q
```

The synthetic tests cover duplicate winner selection, contiguous outage detection, planned/unplanned classification, sleeping-cell evidence, and the API `handover_ref` contract.

## Submission checklist

- [ ] Replace the first README line with the real assessment receipt.
- [ ] Add the official assessment data files.
- [ ] Run the pipeline with the real dataset.
- [ ] Run the 1-worker and 4-worker benchmark and paste the real rows/sec in the submission notes.
- [ ] Record the exact wrong data-dictionary line here.
- [ ] Verify the seven handover answers against `outputs/result.json`.
- [ ] Open the console and capture the incident + sleeping-cell evidence for the handover.
- [ ] Push to a public Git repository and submit the repository link plus receipt.
