#!/usr/bin/env bash
set -euo pipefail
python -m app.pipeline --csv data/kpi_5min.csv --workers 4
python -m uvicorn app.api:app --host 0.0.0.0 --port 8000
