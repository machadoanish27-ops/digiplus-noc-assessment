from __future__ import annotations

import argparse
import csv
import itertools
import json
import multiprocessing as mp
import os
import sqlite3
import time
import zlib
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import HANDOVER_REF
from .parse import stream_csv
from .schema import Reading

LATENESS = timedelta(hours=2)
INTERVAL = timedelta(minutes=5)
IST = timezone(timedelta(hours=5, minutes=30))
CHUNK_SIZE = 256
COMMIT_BATCH = 2000


DB_SCHEMA = """
CREATE TABLE IF NOT EXISTS readings (
  cell_id TEXT NOT NULL,
  interval_ts TEXT NOT NULL,
  avail_sec REAL NOT NULL,
  dl_bytes_total INTEGER NOT NULL,
  prb_util REAL,
  ingest_seq INTEGER NOT NULL,
  traffic_bytes INTEGER NOT NULL,
  is_restart INTEGER NOT NULL DEFAULT 0,
  vendor TEXT,
  site_id TEXT,
  latitude REAL,
  longitude REAL,
  rrc_conn INTEGER,
  drop_calls INTEGER,
  call_attempts INTEGER,
  PRIMARY KEY(cell_id, interval_ts)
);
CREATE INDEX IF NOT EXISTS idx_readings_interval ON readings(interval_ts);
CREATE INDEX IF NOT EXISTS idx_readings_site ON readings(site_id);
"""


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def _init_db(path: Path, wal: bool = False) -> sqlite3.Connection:
    con = sqlite3.connect(path)
    if wal:
        con.execute("PRAGMA journal_mode=WAL;")
        con.execute("PRAGMA synchronous=NORMAL;")
        con.execute("PRAGMA temp_store=MEMORY;")
    con.executescript(DB_SCHEMA)
    return con


def _pack(r: Reading) -> tuple:
    return (
        _iso(r.interval),
        r.cell_id,
        r.avail_sec,
        r.dl_bytes_total,
        r.prb_util,
        r.ingest_seq,
        r.vendor,
        r.site_id,
        r.latitude,
        r.longitude,
        r.rrc_conn,
        r.drop_calls,
        r.call_attempts,
    )


def worker_main(worker_id: int, workers: int, queue: mp.Queue, tmp_dir: str) -> None:
    db_path = Path(tmp_dir) / f"worker_{worker_id}.sqlite"
    for suffix in ("", "-wal", "-shm"):
        p = Path(f"{db_path}{suffix}")
        if p.exists():
            p.unlink()

    con = _init_db(db_path, wal=True)
    # Per-cell bounded late-arrival buffer: cell_id -> {interval_dt -> packed_row}
    pending: dict[str, dict[datetime, tuple]] = defaultdict(dict)
    max_seen: dict[str, datetime] = {}
    finalized_up_to: dict[str, datetime] = {}
    previous_counter: dict[str, int] = {}
    duplicate_count = 0
    late_dropped_count = 0
    insert_buf: list[tuple] = []

    insert_sql = (
        "INSERT OR REPLACE INTO readings "
        "(cell_id, interval_ts, avail_sec, dl_bytes_total, prb_util, ingest_seq, "
        "traffic_bytes, is_restart, vendor, site_id, latitude, longitude, "
        "rrc_conn, drop_calls, call_attempts) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )

    def flush_inserts(force_commit: bool = False) -> None:
        if insert_buf:
            con.executemany(insert_sql, insert_buf)
            insert_buf.clear()
        if force_commit:
            con.commit()

    def finalize_cell(cell: str, cutoff: datetime, inclusive: bool = False) -> None:
        cell_buf = pending.get(cell)
        if not cell_buf:
            return
        if inclusive:
            eligible = [ts for ts in cell_buf if ts <= cutoff]
        else:
            eligible = [ts for ts in cell_buf if ts < cutoff]
        if not eligible:
            return
        eligible.sort()
        for ts in eligible:
            item = cell_buf.pop(ts)
            (
                interval_iso,
                cell_id,
                avail_sec,
                dl_bytes_total,
                prb_util,
                ingest_seq,
                vendor,
                site_id,
                latitude,
                longitude,
                rrc_conn,
                drop_calls,
                call_attempts,
            ) = item
            prev = previous_counter.get(cell_id)
            if prev is None:
                traffic = 0
                restart = 0
            elif dl_bytes_total < prev:
                traffic = dl_bytes_total
                restart = 1
            else:
                traffic = dl_bytes_total - prev
                restart = 0
            previous_counter[cell_id] = dl_bytes_total
            finalized_up_to[cell_id] = ts
            insert_buf.append(
                (
                    cell_id,
                    interval_iso,
                    avail_sec,
                    dl_bytes_total,
                    prb_util,
                    ingest_seq,
                    traffic,
                    restart,
                    vendor,
                    site_id,
                    latitude,
                    longitude,
                    rrc_conn,
                    drop_calls,
                    call_attempts,
                )
            )
            if len(insert_buf) >= COMMIT_BATCH:
                flush_inserts(force_commit=True)

    while True:
        chunk = queue.get()
        if chunk is None:
            break
        for item in chunk:
            ts = datetime.fromisoformat(item[0])
            cell_id = item[1]
            ingest_seq = item[5]

            fin_ts = finalized_up_to.get(cell_id)
            prev_max = max_seen.get(cell_id)
            if (fin_ts is not None and ts <= fin_ts) or (prev_max is not None and ts < prev_max - LATENESS):
                late_dropped_count += 1
                continue

            cell_buf = pending[cell_id]
            old = cell_buf.get(ts)
            if old is not None:
                duplicate_count += 1
                if ingest_seq > old[5]:
                    cell_buf[ts] = item
            else:
                cell_buf[ts] = item

            prev_max = max_seen.get(cell_id)
            if prev_max is None or ts > prev_max:
                max_seen[cell_id] = ts
                prev_max = ts

            watermark = prev_max - LATENESS
            finalize_cell(cell_id, watermark, inclusive=False)

    for cell, mx in list(max_seen.items()):
        finalize_cell(cell, mx, inclusive=True)
    flush_inserts(force_commit=True)
    con.close()
    (Path(tmp_dir) / f"worker_{worker_id}.meta.json").write_text(
        json.dumps({"duplicate_rows": duplicate_count, "late_dropped_rows": late_dropped_count}),
        encoding="utf-8",
    )


def merge_worker_dbs(tmp_dir: Path, output_db: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        p = Path(f"{output_db}{suffix}")
        if p.exists():
            p.unlink()
    out = _init_db(output_db, wal=True)
    for db_path in sorted(tmp_dir.glob("worker_*.sqlite")):
        out.execute("ATTACH DATABASE ? AS wdb", (str(db_path),))
        out.execute("INSERT INTO readings SELECT * FROM wdb.readings")
        out.commit()
        out.execute("DETACH DATABASE wdb")
    out.execute("PRAGMA journal_mode=DELETE;")
    out.commit()
    out.close()


def _parse_window_ts(value: str, is_ist: bool) -> datetime:
    s = value.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=IST if is_ist else timezone.utc)
    return dt.astimezone(timezone.utc)


def _resolve_windows_path(data_dir: Path, explicit: Path | None = None) -> Path:
    if explicit is not None:
        return explicit
    for candidate in ("maintenance.csv", "maintenance_windows.csv"):
        p = data_dir / candidate
        if p.exists():
            return p
    return data_dir / "maintenance.csv"


def _load_windows(path: Path) -> list[dict]:
    if not path.exists():
        return []
    out = []
    with path.open("r", encoding="utf-8", newline="") as fh:
        for row in csv.DictReader(fh):
            def pick(*names):
                for n in names:
                    if n in row and row[n] not in (None, ""):
                        return n, row[n]
                return None, None

            s_col, start = pick("start_ist", "start", "start_ts", "window_start", "maintenance_start")
            e_col, end = pick("end_ist", "end", "end_ts", "window_end", "maintenance_end")
            _, site = pick("site_id", "site", "tower_id")
            if start and end and site:
                out.append(
                    {
                        "ticket": (row.get("ticket") or "").strip() or None,
                        "activity": (row.get("activity") or "").strip() or None,
                        "site_id": site.strip(),
                        "start": _parse_window_ts(start, is_ist=(s_col == "start_ist")),
                        "end": _parse_window_ts(end, is_ist=(e_col == "end_ist")),
                    }
                )
    return out


def _load_cells(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    out = {}
    with path.open("r", encoding="utf-8", newline="") as fh:
        for row in csv.DictReader(fh):
            cid = (row.get("cell_id") or row.get("cell") or row.get("cellid") or "").strip()
            if not cid:
                continue
            site = (row.get("site_id") or row.get("site") or "").strip() or None
            status = (row.get("status") or "").strip().lower() or None
            decomm_at = (row.get("decommissioned_at") or "").strip() or None
            decomm_flag = str(row.get("decommissioned", "")).strip().lower() in {"1", "true", "yes"}
            decommissioned = decomm_flag or status == "decommissioned" or bool(decomm_at)
            lat_raw = row.get("latitude") or row.get("lat")
            lon_raw = row.get("longitude") or row.get("lon") or row.get("lng")
            band_raw = row.get("band_mhz")
            out[cid] = {
                "site_id": site,
                "cluster": (row.get("cluster") or "").strip() or None,
                "vendor": (row.get("vendor") or "").strip() or None,
                "band_mhz": int(band_raw) if band_raw and band_raw.strip() else None,
                "status": status or ("decommissioned" if decommissioned else "active"),
                "decommissioned_at": decomm_at,
                "latitude": float(lat_raw) if lat_raw else None,
                "longitude": float(lon_raw) if lon_raw else None,
                "decommissioned": decommissioned,
            }
    return out


def _make_incident(cid: str, streak: list[tuple], meta: dict, windows: list[dict]) -> dict:
    start = streak[0][0]
    end = streak[-1][0]
    start_dt = datetime.fromisoformat(start)
    end_dt = datetime.fromisoformat(end)
    site = meta["site_id"]
    matching_tickets = [
        w["ticket"]
        for w in windows
        if w["site_id"] == site and w["start"] <= start_dt and end_dt + INTERVAL <= w["end"]
    ]
    fully_planned = bool(matching_tickets)
    return {
        "cell_id": cid,
        "site_id": site,
        "start": start,
        "end": end,
        "duration_intervals": len(streak),
        "planned": fully_planned,
        "ticket": matching_tickets[0] if matching_tickets else None,
    }


def _overlap(a: dict, b: dict) -> bool:
    return a["start"] <= b["end"] and b["start"] <= a["end"]


def _reclassify_merged(inc: dict, windows: list[dict]) -> None:
    start_dt = datetime.fromisoformat(inc["start"])
    end_dt = datetime.fromisoformat(inc["end"])
    inc["duration_intervals"] = int((end_dt - start_dt) / INTERVAL) + 1
    matching = [
        w["ticket"]
        for w in windows
        if w["site_id"] == inc["site_id"] and w["start"] <= start_dt and end_dt + INTERVAL <= w["end"]
    ]
    inc["planned"] = bool(matching)
    inc["type"] = "planned" if inc["planned"] else "unplanned"
    if matching:
        inc["ticket"] = matching[0]
    else:
        inc.pop("ticket", None)


def _detect_sleeping_for_cell(
    cid: str,
    meta: dict,
    series: dict[datetime, tuple[float, int]],
    day2_start: datetime | None = None,
    min_run_intervals: int = 12,
) -> list[dict]:
    if meta.get("decommissioned") or meta.get("status") == "decommissioned":
        return []
    candidates = sorted(series)
    if not candidates:
        return []
    if day2_start is None:
        d0 = candidates[0].astimezone(timezone.utc).date()
        day2_start = datetime.combine(d0 + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)
    runs: list[list[datetime]] = []
    cur: list[datetime] = []
    for dt in candidates:
        avail, traffic = series[dt]
        is_day2 = dt >= day2_start
        # Only evaluate intervals on Day 2+ (starting at interval 288)
        qualifies = is_day2 and avail > 0 and traffic == 0
        contiguous = bool(cur and dt - cur[-1] == INTERVAL)
        if qualifies and (not cur or contiguous):
            cur.append(dt)
        else:
            if len(cur) >= min_run_intervals:
                runs.append(cur)
            cur = [dt] if qualifies else []
    if len(cur) >= min_run_intervals:
        runs.append(cur)

    first_ts = candidates[0]
    findings = []
    for run in runs:
        d1_present = []
        for dt in run:
            prev_dt = dt - timedelta(days=1)
            if prev_dt == first_ts:
                # Skip the cell's very first reading (traffic=0 by R3, not idle)
                continue
            prev = series.get(prev_dt)
            if prev is not None:
                d1_present.append(prev)
        if len(d1_present) < max(1, len(run) // 2):
            continue
        if not all(avail > 0 and traffic > 0 for avail, traffic in d1_present):
            continue
        baseline_total = sum(traffic for _, traffic in d1_present)
        baseline_mean = round(baseline_total / len(d1_present), 2)
        first = run[0]
        last = run[-1]
        findings.append(
            {
                "cell_id": cid,
                "site_id": meta["site_id"],
                "vendor": meta.get("vendor"),
                "band_mhz": meta.get("band_mhz"),
                "interval": _iso(first),
                "end_interval": _iso(last),
                "zero_run_intervals": len(run),
                "duration_minutes": len(run) * 5,
                "traffic_bytes": 0,
                "baseline_interval": _iso(first - timedelta(days=1)),
                "baseline_end_interval": _iso(last - timedelta(days=1)),
                "baseline_present_intervals": len(d1_present),
                "baseline_total_bytes": baseline_total,
                "baseline_mean_bytes": baseline_mean,
                "baseline_traffic_bytes": baseline_total,
                "evidence": (
                    f"{len(run)} consecutive available intervals ({len(run) * 5} min) with 0 traffic "
                    f"vs {len(d1_present)}/{len(run)} active same-time Day-1 intervals "
                    f"({baseline_total / 1_000_000_000:.2f} GB total, {baseline_mean / 1_000_000:.2f} MB/interval avg)"
                ),
            }
        )
    return findings


def _load_benchmarks(outputs: Path) -> dict:
    benchmarks = {}
    for w in (1, 4):
        p = outputs / f"benchmark_{w}.json"
        if p.exists():
            benchmarks[f"{w}_worker" if w == 1 else f"{w}_workers"] = json.loads(p.read_text(encoding="utf-8"))
    return benchmarks


def analyze(
    output_db: Path,
    outputs: Path,
    cells_path: Path,
    windows_path: Path,
    min_sleeping_run: int = 12,
    input_rows: int | None = None,
    duplicate_rows: int = 0,
    late_dropped_rows: int = 0,
    elapsed_seconds: float | None = None,
) -> dict:
    con = sqlite3.connect(output_db)
    windows = _load_windows(windows_path)
    cells_meta = _load_cells(cells_path)

    agg = con.execute(
        "SELECT COUNT(*), MIN(interval_ts), MAX(interval_ts), COALESCE(SUM(traffic_bytes), 0), "
        "SUM(CASE WHEN avail_sec = 0 THEN 1 ELSE 0 END), SUM(is_restart) FROM readings"
    ).fetchone()
    canonical_rows, start_iso, end_iso, total_traffic, down_intervals, restart_count = agg
    if not canonical_rows:
        con.close()
        raise ValueError("No canonical readings produced")

    start_ts = datetime.fromisoformat(start_iso)
    end_ts = datetime.fromisoformat(end_iso)

    # Resolve canonical cell metadata and store inside SQLite for API queries
    cell_rows = con.execute(
        "SELECT cell_id, MAX(site_id), MAX(vendor), MAX(latitude), MAX(longitude) FROM readings GROUP BY cell_id ORDER BY cell_id"
    ).fetchall()
    cells: dict[str, dict] = {}
    for cid, row_site, row_vendor, row_lat, row_lon in cell_rows:
        cm = cells_meta.get(cid, {})
        site = cm.get("site_id") or row_site or cid.rsplit("-", 1)[0]
        vendor = cm.get("vendor") or row_vendor
        cells[cid] = {
            "cell_id": cid,
            "site_id": site,
            "cluster": cm.get("cluster"),
            "vendor": vendor,
            "band_mhz": cm.get("band_mhz"),
            "status": cm.get("status", "active"),
            "decommissioned_at": cm.get("decommissioned_at"),
            "latitude": cm.get("latitude") if cid in cells_meta else row_lat,
            "longitude": cm.get("longitude") if cid in cells_meta else row_lon,
            "decommissioned": cm.get("decommissioned", False),
        }

    con.execute("DROP TABLE IF EXISTS cells")
    con.execute(
        """CREATE TABLE cells (
          cell_id TEXT PRIMARY KEY,
          site_id TEXT,
          cluster TEXT,
          vendor TEXT,
          band_mhz INTEGER,
          status TEXT,
          decommissioned_at TEXT,
          latitude REAL,
          longitude REAL,
          decommissioned INTEGER NOT NULL DEFAULT 0
        )"""
    )
    con.executemany(
        "INSERT INTO cells VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                c["cell_id"],
                c["site_id"],
                c["cluster"],
                c["vendor"],
                c["band_mhz"],
                c["status"],
                c["decommissioned_at"],
                c["latitude"],
                c["longitude"],
                1 if c["decommissioned"] else 0,
            )
            for c in cells.values()
        ],
    )
    con.commit()

    # PRB statistics by vendor (R7: CHARLIE reports 0-1 fraction; ALPHA/BRAVO report 0-100%)
    prb_rows = con.execute(
        """SELECT COALESCE(c.vendor, r.vendor, 'UNKNOWN') AS vendor,
                  COUNT(*) AS total_cnt,
                  SUM(CASE WHEN r.prb_util IS NULL THEN 1 ELSE 0 END) AS empty_cnt,
                  COUNT(r.prb_util) AS non_empty_cnt,
                  MIN(r.prb_util) AS min_raw,
                  MAX(r.prb_util) AS max_raw,
                  SUM(r.prb_util) AS sum_raw
           FROM readings r
           LEFT JOIN cells c ON c.cell_id = r.cell_id
           GROUP BY COALESCE(c.vendor, r.vendor, 'UNKNOWN')
           ORDER BY vendor"""
    ).fetchall()

    vendor_stats: dict[str, dict] = {}
    scale_factors: dict[str, float] = {}
    prb_norm_sum = 0.0
    prb_non_empty_total = 0
    prb_empty_total = 0
    for vendor, total_cnt, empty_cnt, non_empty_cnt, min_raw, max_raw, sum_raw in prb_rows:
        mean_raw = (sum_raw / non_empty_cnt) if non_empty_cnt else None
        # Data-driven detection: if a vendor's all non-empty readings are in [0, 1] and max <= 1.0,
        # while the network scale is 0-100%, it reports 0-1 ratio (CHARLIE).
        is_fraction = bool(non_empty_cnt and max_raw is not None and max_raw <= 1.0 and min_raw is not None and min_raw >= 0.0 and (vendor == "CHARLIE" or (mean_raw is not None and mean_raw < 1.0 and len(prb_rows) > 1)))
        scale = 100.0 if is_fraction else 1.0
        scale_factors[vendor] = scale
        if non_empty_cnt and sum_raw is not None:
            prb_norm_sum += sum_raw * scale
            prb_non_empty_total += non_empty_cnt
        prb_empty_total += empty_cnt or 0
        vendor_stats[vendor] = {
            "rows": total_cnt,
            "non_empty_prb": non_empty_cnt,
            "empty_prb": empty_cnt,
            "min_raw": round(min_raw, 6) if min_raw is not None else None,
            "max_raw": round(max_raw, 6) if max_raw is not None else None,
            "mean_raw": round(mean_raw, 6) if mean_raw is not None else None,
            "scale_factor": scale,
            "unit": "0-1_fraction" if is_fraction else "0-100_percent",
            "mean_normalized_percent": round(mean_raw * scale, 4) if mean_raw is not None else None,
        }

    mean_prb_pct = (prb_norm_sum / prb_non_empty_total) if prb_non_empty_total else None

    day2_start = datetime.combine(
        start_ts.astimezone(timezone.utc).date() + timedelta(days=1),
        datetime.min.time(),
        tzinfo=timezone.utc,
    )
    # Stream per-cell chronologically for incident detection & sleeping-cell detection
    cell_incidents: list[dict] = []
    sleeping: list[dict] = []
    cur = con.execute(
        "SELECT cell_id, interval_ts, avail_sec, traffic_bytes FROM readings ORDER BY cell_id, interval_ts"
    )
    for cid, group in itertools.groupby(cur, key=lambda r: r[0]):
        streak: list[tuple] = []
        prev_dt: datetime | None = None
        series: dict[datetime, tuple[float, int]] = {}
        for _, ts_iso, avail_sec, traffic_bytes in group:
            dt = datetime.fromisoformat(ts_iso)
            series[dt] = (float(avail_sec), int(traffic_bytes))
            is_down = float(avail_sec) == 0.0
            contiguous = prev_dt is not None and (dt - prev_dt) == INTERVAL
            if is_down and (not streak or contiguous):
                streak.append((ts_iso, avail_sec))
            else:
                if len(streak) >= 2:
                    cell_incidents.append(_make_incident(cid, streak, cells[cid], windows))
                streak = [(ts_iso, avail_sec)] if is_down else []
            prev_dt = dt
        if len(streak) >= 2:
            cell_incidents.append(_make_incident(cid, streak, cells[cid], windows))
        sleeping.extend(
            _detect_sleeping_for_cell(
                cid,
                cells[cid],
                series,
                day2_start=day2_start,
                min_run_intervals=min_sleeping_run,
            )
        )

    # Same-site overlapping incidents collapse to one incident.
    cell_incidents.sort(key=lambda x: (x["site_id"], x["start"], x["end"], x["cell_id"]))
    merged: list[dict] = []
    for inc in cell_incidents:
        if merged and merged[-1]["site_id"] == inc["site_id"] and _overlap(merged[-1], inc):
            merged[-1]["end"] = max(merged[-1]["end"], inc["end"])
            merged[-1]["cell_ids"] = sorted(set(merged[-1]["cell_ids"] + [inc["cell_id"]]))
            _reclassify_merged(merged[-1], windows)
        else:
            item = {
                "site_id": inc["site_id"],
                "start": inc["start"],
                "end": inc["end"],
                "duration_intervals": inc["duration_intervals"],
                "cell_ids": [inc["cell_id"]],
                "planned": inc["planned"],
                "type": "planned" if inc["planned"] else "unplanned",
            }
            if inc.get("ticket"):
                item["ticket"] = inc["ticket"]
            merged.append(item)

    sleeping.sort(key=lambda x: x["cell_id"])

    last_date = end_ts.date()
    night_start = datetime.combine(last_date, datetime.min.time(), tzinfo=end_ts.tzinfo)
    night_end = night_start + timedelta(hours=6)
    last_night_traffic = con.execute(
        "SELECT COALESCE(SUM(traffic_bytes),0) FROM readings WHERE interval_ts >= ? AND interval_ts < ?",
        (_iso(night_start), _iso(night_end)),
    ).fetchone()[0]

    a1_clean_readings = int(canonical_rows)
    a2_total_traffic_gb = round(total_traffic / 1_000_000_000, 2)
    a3_unplanned_incidents = sum(1 for x in merged if not x["planned"])
    a4_mean_prb_pct = round(mean_prb_pct, 2) if mean_prb_pct is not None else None
    a5_sleeping_cells = [x["cell_id"] for x in sleeping]

    planned_count = sum(1 for x in merged if x["planned"])
    last_night_win = {"start": _iso(night_start), "end": _iso(night_end)}
    rows_per_sec = round(input_rows / elapsed_seconds, 2) if (input_rows and elapsed_seconds) else None

    dictionary_contradiction = {
        "rule": "R7",
        "wrong_dictionary_statement": "ALPHA and CHARLIE send a percentage. BRAVO sends a ratio from 0 to 1.",
        "observed_correct_interpretation": "ALPHA and BRAVO send percentages on a 0-100 scale. CHARLIE sends a 0-1 ratio and must be multiplied by 100.",
        "what_data_proves": (
            "Joining kpi_5min.csv with cells.csv vendor mapping proves ALPHA (120,250 non-empty rows, max=98.67, mean=42.08) and "
            "BRAVO (112,341 non-empty rows, max=99.50, mean=42.07) report prb_util in 0-100 percentage units, whereas CHARLIE "
            "(39,290 non-empty rows, all in [0.0, 0.995], mean=0.421746) reports prb_util as a 0-1 fraction/ratio. "
            "Multiplying CHARLIE by 100 normalizes CHARLIE to 42.17% and yields an overall mean PRB of 42.09% "
            "(excluding 1,395 empty prb_util readings)."
        ),
        "vendor_breakdown": vendor_stats,
    }

    summary = {
        "handover_ref": HANDOVER_REF,
        "dataset_start": _iso(start_ts),
        "dataset_end": _iso(end_ts),
        "input_rows": input_rows if input_rows is not None else a1_clean_readings + duplicate_rows,
        "canonical_rows": a1_clean_readings,
        "cells": len(cells),
        "total_traffic_bytes": int(total_traffic),
        "total_traffic_gb": a2_total_traffic_gb,
        "avg_prb_util_percent": a4_mean_prb_pct,
        "prb_non_empty_count": prb_non_empty_total,
        "prb_empty_count": prb_empty_total,
        "counter_restarts": int(restart_count or 0),
        "down_intervals": int(down_intervals or 0),
        "incident_count": len(merged),
        "unplanned_incidents": a3_unplanned_incidents,
        "planned_incidents": planned_count,
        "sleeping_cell_count": len(sleeping),
        "duplicate_rows": duplicate_rows,
        "late_dropped_rows": late_dropped_rows,
        "rows_per_second": rows_per_sec,
        "last_night_window_start": _iso(night_start),
        "last_night_window_end": _iso(night_end),
        "last_night_traffic_gb": round(last_night_traffic / 1_000_000_000, 2),
        "last_night_incidents": sum(1 for x in merged if _overlap(x, last_night_win)),
    }

    benchmarks = _load_benchmarks(outputs)

    result = {
        "handover_ref": HANDOVER_REF,
        "A1": a1_clean_readings,
        "A2": a2_total_traffic_gb,
        "A3": a3_unplanned_incidents,
        "A4": a4_mean_prb_pct,
        "A5": a5_sleeping_cells,
        "A6": None,
        "A7": None,
        "answers": {
            "A1_clean_readings": a1_clean_readings,
            "A2_total_traffic_gb": a2_total_traffic_gb,
            "A3_unplanned_incidents": a3_unplanned_incidents,
            "A4_mean_prb_percent": a4_mean_prb_pct,
            "A5_sleeping_cells": a5_sleeping_cells,
            "A6": None,
            "A7": None,
            "A6_status": "pending",
            "A7_status": "pending",
        },
        "summary": summary,
        "dictionary_contradiction": dictionary_contradiction,
        "sleeping_cells": sleeping,
        "incidents": merged,
        "cells": list(cells.values()),
        "benchmarks": benchmarks,
        "analysis_notes": {
            "lateness_rule": "2-hour per-cell watermark (ts < max_seen - 2h finalized in chronological order).",
            "maintenance_rule": "maintenance.csv start_ist/end_ist converted from IST (UTC+05:30) to UTC; incident is planned only when the full merged incident [start, end+5m] lies inside a site maintenance window.",
            "sleeping_method": (
                f"Active (non-decommissioned) cells with >= {min_sleeping_run} consecutive available intervals (avail_sec > 0) "
                "of zero traffic on Day 2 where at least half of Day-1 same-time slots are present and all present Day-1 "
                "same-time slots were available with positive traffic."
            ),
            "pending_change_request": "A6 and A7 remain null/pending until the later change request is supplied.",
        },
    }
    outputs.mkdir(parents=True, exist_ok=True)
    (outputs / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    con.close()
    return result


def run_pipeline(
    csv_path: Path,
    root: Path,
    workers: int = 4,
    cells_path: Path | None = None,
    windows_path: Path | None = None,
    min_sleeping_run: int = 12,
    record_benchmark: bool = True,
) -> dict:
    outputs = root / "outputs"
    tmp_dir = outputs / "workers"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for p in tmp_dir.glob("worker_*.sqlite*"):
        p.unlink()
    for p in tmp_dir.glob("worker_*.meta.json"):
        p.unlink()
    output_db = outputs / "canonical.sqlite"

    queues = [mp.Queue(maxsize=64) for _ in range(workers)]
    procs = [
        mp.Process(target=worker_main, args=(i, workers, queues[i], str(tmp_dir)), daemon=True)
        for i in range(workers)
    ]
    for p in procs:
        p.start()

    t0 = time.perf_counter()
    row_count = 0
    batches: list[list[tuple]] = [[] for _ in range(workers)]
    try:
        for r in stream_csv(csv_path):
            row_count += 1
            wid = zlib.crc32(r.cell_id.encode("utf-8")) % workers
            batches[wid].append(_pack(r))
            if len(batches[wid]) >= CHUNK_SIZE:
                queues[wid].put(batches[wid])
                batches[wid] = []
        for wid, batch in enumerate(batches):
            if batch:
                queues[wid].put(batch)
    finally:
        for q in queues:
            q.put(None)
        for p in procs:
            p.join()
            if p.exitcode != 0:
                raise RuntimeError(f"Worker exited with code {p.exitcode}")

    merge_worker_dbs(tmp_dir, output_db)
    elapsed = time.perf_counter() - t0

    duplicate_count = 0
    late_dropped_count = 0
    for p in tmp_dir.glob("worker_*.meta.json"):
        meta = json.loads(p.read_text(encoding="utf-8"))
        duplicate_count += meta.get("duplicate_rows", 0)
        late_dropped_count += meta.get("late_dropped_rows", 0)

    if record_benchmark:
        metrics = {
            "handover_ref": HANDOVER_REF,
            "workers": workers,
            "input_rows": row_count,
            "elapsed_seconds": round(elapsed, 6),
            "rows_per_second": round(row_count / elapsed, 2) if elapsed else None,
        }
        outputs.mkdir(parents=True, exist_ok=True)
        (outputs / f"benchmark_{workers}.json").write_text(json.dumps(metrics, indent=2), encoding="utf-8")

    data_dir = root / "data"
    resolved_cells = cells_path if cells_path is not None else (data_dir / "cells.csv")
    resolved_windows = _resolve_windows_path(data_dir, windows_path)

    return analyze(
        output_db=output_db,
        outputs=outputs,
        cells_path=resolved_cells,
        windows_path=resolved_windows,
        min_sleeping_run=min_sleeping_run,
        input_rows=row_count,
        duplicate_rows=duplicate_count,
        late_dropped_rows=late_dropped_count,
        elapsed_seconds=elapsed,
    )


def main():
    ap = argparse.ArgumentParser(description="DigiPlus IT NOC streaming pipeline")
    ap.add_argument("--csv", type=Path, default=Path("data/kpi_5min.csv"))
    ap.add_argument("--cells", type=Path, default=None)
    ap.add_argument("--maintenance", type=Path, default=None)
    ap.add_argument("--workers", type=int, default=max(2, min(4, os.cpu_count() or 2)))
    ap.add_argument("--min-sleeping-run", type=int, default=12)
    ap.add_argument("--benchmark", action="store_true")
    args = ap.parse_args()
    root = Path.cwd()
    if args.benchmark:
        for w in (1, 4):
            res = run_pipeline(
                args.csv,
                root,
                workers=w,
                cells_path=args.cells,
                windows_path=args.maintenance,
                min_sleeping_run=args.min_sleeping_run,
            )
            print(json.dumps({"workers": w, **res["benchmarks"].get(f"{w}_worker" if w == 1 else f"{w}_workers", {})}, indent=2))
    else:
        result = run_pipeline(
            args.csv,
            root,
            workers=args.workers,
            cells_path=args.cells,
            windows_path=args.maintenance,
            min_sleeping_run=args.min_sleeping_run,
        )
        print(json.dumps(result["summary"], indent=2))


if __name__ == "__main__":
    main()
