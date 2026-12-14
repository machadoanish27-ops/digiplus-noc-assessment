from __future__ import annotations

import argparse
import csv
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path


def build_fixture(out_dir: Path) -> Path:
    data_dir = out_dir / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    start = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    rows = []
    seq = 0
    counters = {"MH0001-1": 1_000_000, "MH0001-2": 2_000_000}

    for d in range(2):
        for i in range(24 * 12):
            ts = start + timedelta(days=d, minutes=5 * i)
            for cid in counters:
                avail = 300
                traffic = 1000
                # Day 2 cell 2 sleeps for 12 consecutive intervals (10:00..10:55 UTC) while available
                if d == 1 and ts.hour == 10 and cid == "MH0001-2":
                    traffic = 0
                # Planned outage: both cells 01:00 and 01:05 UTC; same site, should merge.
                if d == 1 and ts.hour == 1 and ts.minute in (0, 5):
                    avail = 0
                # Unplanned outage: cell 1 02:00 and 02:05 UTC.
                if d == 1 and ts.hour == 2 and ts.minute in (0, 5) and cid == "MH0001-1":
                    avail = 0
                # Counter restart on cell 1 at Day 2 03:00 UTC.
                if d == 1 and ts.hour == 3 and ts.minute == 0 and cid == "MH0001-1":
                    counters[cid] = 500
                else:
                    counters[cid] += traffic
                seq += 1
                prb = 0.50 if cid == "MH0001-2" else 50.0
                rows.append([ts.isoformat(), cid, avail, counters[cid], prb, seq, "ALPHA" if cid == "MH0001-1" else "CHARLIE", "MH0001"])

    # Duplicate day-2 00:00 row for cell 1 with higher seq -> winning duplicate
    orig = rows[288 * 2]
    rows.insert(288 * 2 + 1, list(orig))
    dup = list(orig)
    dup[5] = 10_000
    rows.insert(288 * 2 + 2, dup)

    # Deliberately late row (1h55m late = 23 intervals, within 2h) moved later in arrival order
    late_i = 287 * 2
    late = rows.pop(late_i)
    rows.insert(late_i + 46, late)

    with (data_dir / "kpi_5min.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["interval_ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq", "vendor", "site_id"])
        w.writerows(rows)

    with (data_dir / "cells.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["cell_id", "site_id", "cluster", "vendor", "band_mhz", "status", "decommissioned_at"])
        w.writerows([
            ["MH0001-1", "MH0001", "CL-01", "ALPHA", 1800, "active", ""],
            ["MH0001-2", "MH0001", "CL-01", "CHARLIE", 2300, "active", ""],
        ])

    # Maintenance window in IST (UTC+05:30): 01:00..01:15 UTC == 06:30..06:45 IST
    ist_start = (start + timedelta(days=1, hours=1) + timedelta(hours=5, minutes=30)).strftime("%Y-%m-%d %H:%M")
    ist_end = (start + timedelta(days=1, hours=1, minutes=15) + timedelta(hours=5, minutes=30)).strftime("%Y-%m-%d %H:%M")
    with (data_dir / "maintenance.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["ticket", "site_id", "activity", "start_ist", "end_ist"])
        w.writerow(["CHG-1001", "MH0001", "Upgrade", ist_start, ist_end])

    return data_dir


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Generate synthetic test fixture in a temporary directory")
    ap.add_argument("--out-dir", type=Path, default=None)
    args = ap.parse_args()
    target = args.out_dir or Path(tempfile.mkdtemp(prefix="digiplus_fixture_"))
    created = build_fixture(target)
    print(f"Fixture written to {created}")
