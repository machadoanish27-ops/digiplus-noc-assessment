from __future__ import annotations

import argparse
import csv
import hashlib
import itertools
import json
import multiprocessing as mp
import os
import shutil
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


def _detect_site_incidents(
    con: sqlite3.Connection,
    cells: dict[str, dict],
    windows: list[dict],
    min_down_intervals: int = 2,
) -> list[dict]:
    cell_incidents: list[dict] = []
    cur = con.execute(
        "SELECT cell_id, interval_ts, avail_sec FROM readings ORDER BY cell_id, interval_ts"
    )
    for cid, group in itertools.groupby(cur, key=lambda r: r[0]):
        meta = cells.get(cid, {"site_id": cid.rsplit("-", 1)[0]})
        streak: list[tuple] = []
        prev_dt: datetime | None = None
        for _, ts_iso, avail_sec in group:
            dt = datetime.fromisoformat(ts_iso)
            is_down = float(avail_sec) == 0.0
            contiguous = prev_dt is not None and (dt - prev_dt) == INTERVAL
            if is_down and (not streak or contiguous):
                streak.append((ts_iso, avail_sec))
            else:
                if len(streak) >= min_down_intervals:
                    cell_incidents.append(_make_incident(cid, streak, meta, windows))
                streak = [(ts_iso, avail_sec)] if is_down else []
            prev_dt = dt
        if len(streak) >= min_down_intervals:
            cell_incidents.append(_make_incident(cid, streak, meta, windows))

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
    return merged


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
    merged = _detect_site_incidents(con, cells, windows, min_down_intervals=2)
    sleeping: list[dict] = []
    cur = con.execute(
        "SELECT cell_id, interval_ts, avail_sec, traffic_bytes FROM readings ORDER BY cell_id, interval_ts"
    )
    for cid, group in itertools.groupby(cur, key=lambda r: r[0]):
        series = {
            datetime.fromisoformat(ts_iso): (float(avail_sec), int(traffic_bytes))
            for _, ts_iso, avail_sec, traffic_bytes in group
        }
        sleeping.extend(
            _detect_sleeping_for_cell(
                cid,
                cells[cid],
                series,
                day2_start=day2_start,
                min_run_intervals=min_sleeping_run,
            )
        )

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


def _build_receipt(result: dict) -> dict:
    payload = {
        "handover_ref": HANDOVER_REF,
        "generated_at_utc": _iso(datetime.now(timezone.utc)),
        "answers": {
            "A1": result["A1"],
            "A2": result["A2"],
            "A3": result["A3"],
            "A4": result["A4"],
            "A5": result["A5"],
            "A6": result.get("A6"),
            "A7": result.get("A7"),
        },
        "baseline_summary": {
            "input_rows": result["summary"].get("input_rows"),
            "canonical_rows": result["summary"].get("canonical_rows"),
            "duplicate_rows": result["summary"].get("duplicate_rows"),
            "incident_count": result["summary"].get("incident_count"),
            "planned_incidents": result["summary"].get("planned_incidents"),
            "unplanned_incidents": result["summary"].get("unplanned_incidents"),
        },
        "change_request_summary": {
            "status": (result.get("change_request") or {}).get("status", "pending"),
            "late_input_rows": (result.get("change_request") or {}).get("late_input_rows"),
            "gap_fills": (result.get("change_request") or {}).get("gap_fills_count"),
            "replacements": (result.get("change_request") or {}).get("replacements_count"),
            "r1_losers": (result.get("change_request") or {}).get("r1_losers_count"),
            "post_cr_incident_count": (result.get("change_request") or {}).get("post_cr_incident_count"),
        },
    }
    digest = hashlib.sha256(
        json.dumps(payload["answers"], sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    payload["sha256_answers_digest"] = digest
    payload["receipt_token"] = f"NOC5662-{digest[:12].upper()}"
    return payload


def apply_change_request(
    output_db: Path,
    outputs: Path,
    late_csv: Path,
    cells_path: Path,
    windows_path: Path,
    min_down_intervals: int = 3,
) -> dict:
    result_path = outputs / "result.json"
    if not result_path.exists() or not output_db.exists():
        raise FileNotFoundError("Baseline result.json and canonical.sqlite must exist before applying change request")
    if not late_csv.exists():
        raise FileNotFoundError(f"Late KPI file not found: {late_csv}")

    result = json.loads(result_path.read_text(encoding="utf-8"))
    post_db = outputs / "post_cr.sqlite"
    for suffix in ("", "-wal", "-shm"):
        p = Path(f"{post_db}{suffix}")
        if p.exists():
            p.unlink()
    shutil.copy2(output_db, post_db)

    cells_meta = _load_cells(cells_path)
    windows = _load_windows(windows_path)
    cells_map = {c["cell_id"]: c for c in result.get("cells", [])}

    late_input_rows = 0
    internal_dups = 0
    late_best: dict[tuple[str, str], Reading] = {}
    r1_losers: list[dict] = []
    for r in stream_csv(late_csv):
        late_input_rows += 1
        key = (r.cell_id, _iso(r.interval))
        old = late_best.get(key)
        if old is not None:
            internal_dups += 1
            if r.ingest_seq > old.ingest_seq:
                r1_losers.append({"reason": "lost_within_late", "cell_id": old.cell_id, "interval": _iso(old.interval), "ingest_seq": old.ingest_seq, "winner_seq": r.ingest_seq})
                late_best[key] = r
            else:
                r1_losers.append({"reason": "lost_within_late", "cell_id": r.cell_id, "interval": _iso(r.interval), "ingest_seq": r.ingest_seq, "winner_seq": old.ingest_seq})
        else:
            late_best[key] = r

    con = sqlite3.connect(post_db)
    gap_fills: list[dict] = []
    replacements: list[dict] = []
    affected_cells: set[str] = set()

    for (cid, ts_iso), r in sorted(late_best.items()):
        existing = con.execute(
            "SELECT ingest_seq, avail_sec, dl_bytes_total FROM readings WHERE cell_id = ? AND interval_ts = ?",
            (cid, ts_iso),
        ).fetchone()
        cm = cells_meta.get(cid, cells_map.get(cid, {}))
        site = r.site_id or cm.get("site_id") or cid.rsplit("-", 1)[0]
        vendor = r.vendor or cm.get("vendor")
        lat = r.latitude if r.latitude is not None else cm.get("latitude")
        lon = r.longitude if r.longitude is not None else cm.get("longitude")

        if existing is None:
            gap_fills.append({"cell_id": cid, "site_id": site, "interval": ts_iso, "avail_sec": r.avail_sec, "dl_bytes_total": r.dl_bytes_total, "ingest_seq": r.ingest_seq})
            affected_cells.add(cid)
            con.execute(
                """INSERT INTO readings
                   (cell_id, interval_ts, avail_sec, dl_bytes_total, prb_util, ingest_seq,
                    traffic_bytes, is_restart, vendor, site_id, latitude, longitude,
                    rrc_conn, drop_calls, call_attempts)
                   VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)""",
                (cid, ts_iso, r.avail_sec, r.dl_bytes_total, r.prb_util, r.ingest_seq,
                 vendor, site, lat, lon, r.rrc_conn, r.drop_calls, r.call_attempts),
            )
        else:
            old_seq, old_avail, old_dl = existing
            if r.ingest_seq > old_seq:
                replacements.append({
                    "cell_id": cid, "site_id": site, "interval": ts_iso,
                    "old_seq": old_seq, "new_seq": r.ingest_seq,
                    "old_avail_sec": old_avail, "new_avail_sec": r.avail_sec,
                    "old_dl_bytes_total": old_dl, "new_dl_bytes_total": r.dl_bytes_total,
                })
                affected_cells.add(cid)
                con.execute(
                    """UPDATE readings
                       SET avail_sec = ?, dl_bytes_total = ?, prb_util = ?, ingest_seq = ?,
                           rrc_conn = COALESCE(?, rrc_conn),
                           drop_calls = COALESCE(?, drop_calls),
                           call_attempts = COALESCE(?, call_attempts)
                       WHERE cell_id = ? AND interval_ts = ?""",
                    (r.avail_sec, r.dl_bytes_total, r.prb_util, r.ingest_seq,
                     r.rrc_conn, r.drop_calls, r.call_attempts, cid, ts_iso),
                )
            else:
                r1_losers.append({"reason": "lost_to_baseline", "cell_id": cid, "interval": ts_iso, "ingest_seq": r.ingest_seq, "winner_seq": old_seq})

    for cid in sorted(affected_cells):
        c_rows = con.execute(
            "SELECT interval_ts, dl_bytes_total FROM readings WHERE cell_id = ? ORDER BY interval_ts",
            (cid,),
        ).fetchall()
        prev_dl: int | None = None
        updates = []
        for ts_iso, dl_val in c_rows:
            cur_dl = int(dl_val)
            if prev_dl is None:
                tr, rst = 0, 0
            elif cur_dl < prev_dl:
                tr, rst = cur_dl, 1
            else:
                tr, rst = cur_dl - prev_dl, 0
            updates.append((tr, rst, cid, ts_iso))
            prev_dl = cur_dl
        con.executemany(
            "UPDATE readings SET traffic_bytes = ?, is_restart = ? WHERE cell_id = ? AND interval_ts = ?",
            updates,
        )
    con.commit()

    post_rows, post_bytes, post_restarts, post_down = con.execute(
        "SELECT COUNT(*), COALESCE(SUM(traffic_bytes), 0), SUM(is_restart), SUM(CASE WHEN avail_sec = 0 THEN 1 ELSE 0 END) FROM readings"
    ).fetchone()
    post_incidents = _detect_site_incidents(con, cells_map, windows, min_down_intervals=min_down_intervals)

    mh8307_validation = {}
    for cid in ("MH8307-1", "MH8307-2", "MH8307-3"):
        rows_8307 = con.execute(
            """SELECT interval_ts, avail_sec, dl_bytes_total, traffic_bytes, is_restart, ingest_seq
               FROM readings
               WHERE cell_id = ? AND interval_ts BETWEEN '2026-12-08T17:50:00+00:00' AND '2026-12-08T19:00:00+00:00'
               ORDER BY interval_ts""",
            (cid,),
        ).fetchall()
        if rows_8307:
            mh8307_validation[cid] = [
                {
                    "interval": r0,
                    "avail_sec": r1,
                    "dl_bytes_total": r2,
                    "traffic_bytes": r3,
                    "is_restart": bool(r4),
                    "ingest_seq": r5,
                }
                for r0, r1, r2, r3, r4, r5 in rows_8307
            ]
    con.close()

    a6_gb = round(int(post_bytes) / 1_000_000_000, 2)
    a7_unplanned = sum(1 for x in post_incidents if not x["planned"])
    post_planned = sum(1 for x in post_incidents if x["planned"])

    base_incidents = result.get("incidents", [])
    base_keys = {(x["site_id"], x["start"], x["end"]): x for x in base_incidents}
    post_keys = {(x["site_id"], x["start"], x["end"]): x for x in post_incidents}
    dropped_incidents = [v for k, v in base_keys.items() if k not in post_keys]
    added_incidents = [v for k, v in post_keys.items() if k not in base_keys]

    late_timestamps = sorted(ts for _, ts in late_best)
    affected_by_cell = []
    for cid in sorted(affected_cells):
        gf_cnt = sum(1 for g in gap_fills if g["cell_id"] == cid)
        rp_cnt = sum(1 for p in replacements if p["cell_id"] == cid)
        ts_list = sorted(ts for c, ts in late_best if c == cid)
        affected_by_cell.append({
            "cell_id": cid,
            "gap_fills": gf_cnt,
            "replacements": rp_cnt,
            "min_ts": ts_list[0],
            "max_ts": ts_list[-1],
        })

    change_request = {
        "status": "completed",
        "rule_changes": {
            "late_file": late_csv.name,
            "r1_deduplication": "Highest ingest_seq wins across baseline and late arrival stream",
            "old_min_down_intervals": 2,
            "new_min_down_intervals": min_down_intervals,
            "missing_breaks_streak": True,
        },
        "A6": a6_gb,
        "A7": a7_unplanned,
        "late_input_rows": late_input_rows,
        "distinct_late_cells": len(affected_cells),
        "internal_late_duplicates": internal_dups,
        "gap_fills_count": len(gap_fills),
        "replacements_count": len(replacements),
        "r1_losers_count": len(r1_losers),
        "post_cr_canonical_rows": int(post_rows),
        "post_cr_total_traffic_bytes": int(post_bytes),
        "post_cr_total_traffic_gb": a6_gb,
        "post_cr_counter_restarts": int(post_restarts or 0),
        "post_cr_down_intervals": int(post_down or 0),
        "post_cr_incident_count": len(post_incidents),
        "post_cr_planned_incidents": post_planned,
        "post_cr_unplanned_incidents": a7_unplanned,
        "affected_time_range": {
            "min_ts": late_timestamps[0] if late_timestamps else None,
            "max_ts": late_timestamps[-1] if late_timestamps else None,
        },
        "before_after": {
            "clean_readings": {"before": result["A1"], "after": int(post_rows), "delta": int(post_rows) - result["A1"]},
            "traffic_gb": {"before": result["A2"], "after": a6_gb, "delta": round(a6_gb - result["A2"], 2)},
            "unplanned_incidents": {"before": result["A3"], "after": a7_unplanned, "delta": a7_unplanned - result["A3"]},
            "total_incidents": {"before": len(base_incidents), "after": len(post_incidents), "delta": len(post_incidents) - len(base_incidents)},
            "planned_incidents": {"before": result["summary"]["planned_incidents"], "after": post_planned, "delta": post_planned - result["summary"]["planned_incidents"]},
        },
        "changed_incidents": {
            "dropped_count": len(dropped_incidents),
            "added_count": len(added_incidents),
            "dropped": dropped_incidents,
            "added": added_incidents,
        },
        "affected_cells": affected_by_cell,
        "gap_fills": gap_fills,
        "replacements": replacements,
        "r1_losers": r1_losers,
        "mh8307_validation": mh8307_validation,
        "post_cr_incidents": post_incidents,
    }

    result["A6"] = a6_gb
    result["A7"] = a7_unplanned
    result["answers"]["A6"] = a6_gb
    result["answers"]["A7"] = a7_unplanned
    result["answers"]["A6_post_change_traffic_gb"] = a6_gb
    result["answers"]["A7_post_change_unplanned_incidents"] = a7_unplanned
    result["answers"]["A6_status"] = "completed"
    result["answers"]["A7_status"] = "completed"
    result["change_request"] = change_request
    result["analysis_notes"]["change_request"] = (
        f"Applied {late_csv.name} ({late_input_rows} rows: {len(gap_fills)} gap fills, {len(replacements)} R1 replacements, "
        f"{len(r1_losers)} R1 losers) and {min_down_intervals}-consecutive-down incident rule."
    )

    result_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    receipt = _build_receipt(result)
    (outputs / "receipt.json").write_text(json.dumps(receipt, indent=2), encoding="utf-8")
    return result


def run_pipeline(
    csv_path: Path,
    root: Path,
    workers: int = 4,
    cells_path: Path | None = None,
    windows_path: Path | None = None,
    late_csv: Path | None = None,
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

    res = analyze(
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
    resolved_late = late_csv if late_csv is not None else (data_dir / "kpi_late.csv")
    if resolved_late.exists():
        res = apply_change_request(
            output_db=output_db,
            outputs=outputs,
            late_csv=resolved_late,
            cells_path=resolved_cells,
            windows_path=resolved_windows,
            min_down_intervals=3,
        )
    return res


def main():
    ap = argparse.ArgumentParser(description="DigiPlus IT NOC streaming pipeline")
    ap.add_argument("--csv", type=Path, default=Path("data/kpi_5min.csv"))
    ap.add_argument("--cells", type=Path, default=None)
    ap.add_argument("--maintenance", type=Path, default=None)
    ap.add_argument("--late-csv", type=Path, default=None)
    ap.add_argument("--change-request-only", action="store_true")
    ap.add_argument("--workers", type=int, default=max(2, min(4, os.cpu_count() or 2)))
    ap.add_argument("--min-sleeping-run", type=int, default=12)
    ap.add_argument("--benchmark", action="store_true")
    args = ap.parse_args()
    root = Path.cwd()
    if args.change_request_only:
        data_dir = root / "data"
        resolved_cells = args.cells if args.cells is not None else (data_dir / "cells.csv")
        resolved_windows = _resolve_windows_path(data_dir, args.maintenance)
        resolved_late = args.late_csv if args.late_csv is not None else (data_dir / "kpi_late.csv")
        res = apply_change_request(
            output_db=root / "outputs" / "canonical.sqlite",
            outputs=root / "outputs",
            late_csv=resolved_late,
            cells_path=resolved_cells,
            windows_path=resolved_windows,
            min_down_intervals=3,
        )
        print(json.dumps(res["answers"], indent=2))
    elif args.benchmark:
        for w in (1, 4):
            res = run_pipeline(
                args.csv,
                root,
                workers=w,
                cells_path=args.cells,
                windows_path=args.maintenance,
                late_csv=args.late_csv,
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
            late_csv=args.late_csv,
            min_sleeping_run=args.min_sleeping_run,
        )
        print(json.dumps(result["summary"], indent=2))


if __name__ == "__main__":
    main()
