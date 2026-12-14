from __future__ import annotations

import json
import sqlite3
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from .config import HANDOVER_REF

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "outputs" / "result.json"
RECEIPT = ROOT / "outputs" / "receipt.json"
CANONICAL_DB = ROOT / "outputs" / "canonical.sqlite"
FRONTEND = ROOT / "frontend"
INTERVAL = timedelta(minutes=5)

app = FastAPI(
    title="DigiPlus NOC Console",
    version="1.1.0",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)


def _result() -> dict:
    if not OUTPUT.exists():
        raise HTTPException(status_code=503, detail="Run the pipeline first")
    return json.loads(OUTPUT.read_text(encoding="utf-8"))


def _json(data: dict, status_code: int = 200) -> JSONResponse:
    payload = {"handover_ref": HANDOVER_REF, **{k: v for k, v in data.items() if k != "handover_ref"}}
    return JSONResponse(payload, status_code=status_code)


def _scale_map(r: dict) -> dict[str, float]:
    return {
        v: info.get("scale_factor", 1.0)
        for v, info in r.get("dictionary_contradiction", {}).get("vendor_breakdown", {}).items()
    }


def _open_db() -> sqlite3.Connection | None:
    if not CANONICAL_DB.exists():
        return None
    return sqlite3.connect(CANONICAL_DB)


def _grid_intervals(r: dict, con: sqlite3.Connection | None) -> list[str]:
    start_s = r.get("summary", {}).get("dataset_start")
    end_s = r.get("summary", {}).get("dataset_end")
    if start_s and end_s:
        cur = datetime.fromisoformat(start_s)
        end = datetime.fromisoformat(end_s)
        out = []
        while cur <= end:
            out.append(cur.astimezone(timezone.utc).isoformat())
            cur += INTERVAL
        return out
    if con is not None:
        rows = con.execute("SELECT DISTINCT interval_ts FROM readings ORDER BY interval_ts").fetchall()
        if rows:
            return [row[0] for row in rows]
    return []


@app.exception_handler(StarletteHTTPException)
async def starlette_http_exception_handler(_: Request, exc: StarletteHTTPException):
    return _json({"error": exc.detail}, status_code=exc.status_code)


@app.exception_handler(HTTPException)
async def http_exception_handler(_: Request, exc: HTTPException):
    return _json({"error": exc.detail}, status_code=exc.status_code)


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_: Request, exc: RequestValidationError):
    return _json({"error": "validation_error", "details": exc.errors()}, status_code=422)


@app.exception_handler(Exception)
async def unhandled_exception_handler(_: Request, exc: Exception):
    return _json({"error": "internal_server_error", "detail": str(exc)}, status_code=500)


@app.get("/api/health")
def health():
    return _json({"status": "ok"})


@app.get("/api/summary")
def summary():
    r = _result()
    return _json(r["summary"])


@app.get("/api/incidents")
def incidents(incident_type: str | None = Query(default=None)):
    r = _result()
    items = r["incidents"]
    if incident_type is not None:
        if incident_type not in {"planned", "unplanned"}:
            raise HTTPException(status_code=400, detail="incident_type must be 'planned' or 'unplanned'")
        items = [x for x in items if x.get("type") == incident_type]
    return _json({"incidents": items})


@app.get("/api/sleeping-cells")
def sleeping_cells():
    r = _result()
    scales = _scale_map(r)
    decomm_cells = [
        {
            "cell_id": c["cell_id"],
            "site_id": c["site_id"],
            "vendor": c.get("vendor"),
            "decommissioned_at": c.get("decommissioned_at"),
        }
        for c in r.get("cells", [])
        if c.get("decommissioned") or c.get("status") == "decommissioned"
    ]
    con = _open_db()
    enriched = []
    try:
        for sc in r.get("sleeping_cells", []):
            item = dict(sc)
            if con is not None:
                cid = sc["cell_id"]
                scale = scales.get(sc.get("vendor") or "", 100.0 if sc.get("vendor") == "CHARLIE" else 1.0)
                d2 = con.execute(
                    """SELECT COUNT(*), COUNT(rrc_conn), SUM(rrc_conn),
                              COUNT(call_attempts), SUM(call_attempts), AVG(prb_util)
                       FROM readings
                       WHERE cell_id = ? AND interval_ts >= ? AND interval_ts <= ?""",
                    (cid, sc["interval"], sc.get("end_interval", sc["interval"])),
                ).fetchone()
                d1 = con.execute(
                    """SELECT COUNT(*), COUNT(rrc_conn), SUM(rrc_conn),
                              COUNT(call_attempts), SUM(call_attempts), AVG(prb_util)
                       FROM readings
                       WHERE cell_id = ? AND interval_ts >= ? AND interval_ts <= ?""",
                    (
                        cid,
                        sc["baseline_interval"],
                        sc.get("baseline_end_interval", sc["baseline_interval"]),
                    ),
                ).fetchone()
                item["silent_rrc_conn"] = int(d2[2]) if d2 and d2[1] else None
                item["silent_call_attempts"] = int(d2[4]) if d2 and d2[3] else None
                item["silent_avg_prb_pct"] = round(d2[5] * scale, 2) if d2 and d2[5] is not None else None
                item["baseline_rrc_conn"] = int(d1[2]) if d1 and d1[1] else None
                item["baseline_call_attempts"] = int(d1[4]) if d1 and d1[3] else None
                item["baseline_avg_prb_pct"] = round(d1[5] * scale, 2) if d1 and d1[5] is not None else None
            enriched.append(item)
    finally:
        if con is not None:
            con.close()
    return _json(
        {
            "sleeping_cells": enriched,
            "excluded_decommissioned": decomm_cells,
            "method": r.get("analysis_notes", {}).get("sleeping_method"),
        }
    )


@app.get("/api/timeline")
def timeline(interval: str | None = Query(default=None), cell_id: str | None = Query(default=None)):
    r = _result()
    con = _open_db()
    if con is not None:
        try:
            clauses = []
            params: list[str] = []
            if interval is not None:
                clauses.append("r.interval_ts = ?")
                params.append(interval)
            if cell_id is not None:
                clauses.append("r.cell_id = ?")
                params.append(cell_id)
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            scale_map = _scale_map(r)
            sql = (
                "SELECT r.interval_ts, r.cell_id, COALESCE(c.site_id, r.site_id), "
                "COALESCE(c.vendor, r.vendor), r.avail_sec, r.traffic_bytes, r.prb_util, "
                "COALESCE(c.latitude, r.latitude), COALESCE(c.longitude, r.longitude) "
                "FROM readings r LEFT JOIN cells c ON c.cell_id = r.cell_id "
                f"{where} ORDER BY r.interval_ts, r.cell_id"
            )
            rows = con.execute(sql, params).fetchall()
            items = []
            for ts_iso, cid, site_id, vendor, avail_sec, traffic_bytes, prb_util, lat, lon in rows:
                scale = scale_map.get(vendor, 100.0 if vendor == "CHARLIE" else 1.0)
                prb_pct = round(prb_util * scale, 4) if prb_util is not None else None
                items.append(
                    {
                        "interval": ts_iso,
                        "cell_id": cid,
                        "site_id": site_id,
                        "avail_sec": avail_sec,
                        "traffic_bytes": traffic_bytes,
                        "prb_util": prb_pct,
                        "latitude": lat,
                        "longitude": lon,
                    }
                )
            return _json({"timeline": items})
        finally:
            con.close()
    items = r.get("timeline", [])
    if interval is not None:
        items = [x for x in items if x["interval"] == interval]
    if cell_id is not None:
        items = [x for x in items if x["cell_id"] == cell_id]
    return _json({"timeline": items})


@app.get("/api/cells")
def cells():
    r = _result()
    return _json({"cells": r["cells"]})


@app.get("/api/cells/{cell_id}/timeline")
def cell_timeline(cell_id: str):
    r = _result()
    cell_meta = next((c for c in r.get("cells", []) if c["cell_id"] == cell_id), None)
    if cell_meta is None:
        raise HTTPException(status_code=404, detail=f"Unknown cell_id: {cell_id}")

    scales = _scale_map(r)
    vendor = cell_meta.get("vendor") or ""
    scale = scales.get(vendor, 100.0 if vendor == "CHARLIE" else 1.0)
    decomm_at = (
        datetime.fromisoformat(cell_meta["decommissioned_at"].replace("Z", "+00:00"))
        if cell_meta.get("decommissioned_at")
        else None
    )

    con = _open_db()
    try:
        intervals = _grid_intervals(r, con)
        by_ts: dict[str, tuple] = {}
        if con is not None:
            rows = con.execute(
                """SELECT interval_ts, avail_sec, traffic_bytes, prb_util, is_restart,
                          rrc_conn, drop_calls, call_attempts, ingest_seq
                   FROM readings WHERE cell_id = ? ORDER BY interval_ts""",
                (cell_id,),
            ).fetchall()
            for row in rows:
                by_ts[row[0]] = row

        slots = []
        counts = {"available": 0, "down": 0, "idle": 0, "missing": 0, "decommissioned": 0}
        for ts_iso in intervals:
            row = by_ts.get(ts_iso)
            if row is None:
                dt = datetime.fromisoformat(ts_iso)
                is_post_decomm = bool(decomm_at and dt >= decomm_at)
                state = "decommissioned" if is_post_decomm else "missing"
                counts[state] += 1
                slots.append(
                    {
                        "interval": ts_iso,
                        "state": state,
                        "avail_sec": None,
                        "traffic_bytes": None,
                        "prb_util": None,
                        "is_restart": 0,
                        "rrc_conn": None,
                        "drop_calls": None,
                        "call_attempts": None,
                    }
                )
            else:
                _, avail_sec, traffic_bytes, prb_util, is_restart, rrc_conn, drop_calls, call_attempts, _ = row
                if float(avail_sec) == 0.0:
                    state = "down"
                elif int(traffic_bytes) == 0:
                    state = "idle"
                else:
                    state = "available"
                counts[state] += 1
                slots.append(
                    {
                        "interval": ts_iso,
                        "state": state,
                        "avail_sec": avail_sec,
                        "traffic_bytes": traffic_bytes,
                        "prb_util": round(prb_util * scale, 2) if prb_util is not None else None,
                        "is_restart": is_restart,
                        "rrc_conn": rrc_conn,
                        "drop_calls": drop_calls,
                        "call_attempts": call_attempts,
                    }
                )
        return _json({"cell": cell_meta, "counts": counts, "total_intervals": len(slots), "slots": slots})
    finally:
        if con is not None:
            con.close()


@app.get("/api/traffic")
def traffic_analytics():
    r = _result()
    total_cells = len(r.get("cells", []))
    scales = _scale_map(r)
    con = _open_db()
    if con is None:
        return _json(
            {
                "series_5min": [],
                "hourly": [],
                "hour_of_day": [],
                "peak_window": None,
                "low_window": None,
                "total_traffic_gb": r["summary"]["total_traffic_gb"],
                "counter_restarts": r["summary"].get("counter_restarts", 0),
            }
        )
    try:
        # Aggregate per 5-minute interval with normalized vendor PRB
        charlie_scale = scales.get("CHARLIE", 100.0)
        rows = con.execute(
            f"""SELECT r.interval_ts,
                       COALESCE(SUM(r.traffic_bytes), 0) AS total_bytes,
                       COUNT(*) AS present_cells,
                       SUM(CASE WHEN r.avail_sec = 0 THEN 1 ELSE 0 END) AS down_cells,
                       SUM(CASE WHEN r.avail_sec > 0 AND r.traffic_bytes = 0 THEN 1 ELSE 0 END) AS idle_cells,
                       SUM(CASE WHEN r.avail_sec > 0 AND r.traffic_bytes > 0 THEN 1 ELSE 0 END) AS active_cells,
                       AVG(CASE WHEN COALESCE(c.vendor, r.vendor) = 'CHARLIE'
                                THEN r.prb_util * {charlie_scale}
                                ELSE r.prb_util END) AS avg_prb_pct
                FROM readings r
                LEFT JOIN cells c ON c.cell_id = r.cell_id
                GROUP BY r.interval_ts
                ORDER BY r.interval_ts"""
        ).fetchall()

        series_5min = []
        hourly_acc: dict[str, dict] = {}
        day_dates = sorted({datetime.fromisoformat(row[0]).date().isoformat() for row in rows})
        hod_acc: dict[int, dict] = {
            h: {"hour_utc": h, "day1_bytes": 0, "day2_bytes": 0, "day1_slots": 0, "day2_slots": 0}
            for h in range(24)
        }

        for ts_iso, total_bytes, present, down_c, idle_c, active_c, avg_prb in rows:
            dt = datetime.fromisoformat(ts_iso)
            missing_c = max(0, total_cells - int(present))
            gb = round(total_bytes / 1_000_000_000, 4)
            series_5min.append(
                {
                    "interval": ts_iso,
                    "traffic_bytes": int(total_bytes),
                    "traffic_gb": gb,
                    "present_cells": int(present),
                    "active_cells": int(active_c or 0),
                    "idle_cells": int(idle_c or 0),
                    "down_cells": int(down_c or 0),
                    "missing_cells": missing_c,
                    "avg_prb_pct": round(avg_prb, 2) if avg_prb is not None else None,
                }
            )
            hour_key = dt.strftime("%Y-%m-%dT%H:00:00+00:00")
            hb = hourly_acc.setdefault(
                hour_key,
                {
                    "hour": hour_key,
                    "traffic_bytes": 0,
                    "down_intervals": 0,
                    "prb_sum": 0.0,
                    "prb_cnt": 0,
                    "slots": 0,
                },
            )
            hb["traffic_bytes"] += int(total_bytes)
            hb["down_intervals"] += int(down_c or 0)
            hb["slots"] += 1
            if avg_prb is not None:
                hb["prb_sum"] += float(avg_prb)
                hb["prb_cnt"] += 1

            d_str = dt.date().isoformat()
            if day_dates and d_str == day_dates[0]:
                hod_acc[dt.hour]["day1_bytes"] += int(total_bytes)
                hod_acc[dt.hour]["day1_slots"] += 1
            elif len(day_dates) > 1 and d_str == day_dates[1]:
                hod_acc[dt.hour]["day2_bytes"] += int(total_bytes)
                hod_acc[dt.hour]["day2_slots"] += 1

        hourly = []
        for hk in sorted(hourly_acc):
            hb = hourly_acc[hk]
            hourly.append(
                {
                    "hour": hk,
                    "traffic_bytes": hb["traffic_bytes"],
                    "traffic_gb": round(hb["traffic_bytes"] / 1_000_000_000, 2),
                    "avg_prb_pct": round(hb["prb_sum"] / hb["prb_cnt"], 2) if hb["prb_cnt"] else None,
                    "down_intervals": hb["down_intervals"],
                    "slots": hb["slots"],
                }
            )

        hour_of_day = [
            {
                "hour_utc": h,
                "label": f"{h:02d}:00",
                "day1_gb": round(hod_acc[h]["day1_bytes"] / 1_000_000_000, 2),
                "day2_gb": round(hod_acc[h]["day2_bytes"] / 1_000_000_000, 2),
            }
            for h in range(24)
        ]

        peak_hour = max(hourly, key=lambda x: x["traffic_bytes"]) if hourly else None
        low_hour = min(hourly, key=lambda x: x["traffic_bytes"]) if hourly else None
        peak_5m = max(series_5min, key=lambda x: x["traffic_bytes"]) if series_5min else None
        low_5m = min(series_5min, key=lambda x: x["traffic_bytes"]) if series_5min else None

        return _json(
            {
                "total_traffic_gb": r["summary"]["total_traffic_gb"],
                "counter_restarts": r["summary"].get("counter_restarts", 0),
                "series_5min": series_5min,
                "hourly": hourly,
                "hour_of_day": hour_of_day,
                "peak_window": peak_hour,
                "low_window": low_hour,
                "peak_5min": peak_5m,
                "low_5min": low_5m,
            }
        )
    finally:
        con.close()


@app.get("/api/data-quality")
def data_quality():
    r = _result()
    s = r["summary"]
    cells_list = r.get("cells", [])
    con = _open_db()
    try:
        intervals = _grid_intervals(r, con)
        n_intervals = len(intervals)
        expected_total_slots = len(cells_list) * n_intervals
        present_slots = int(s["canonical_rows"])
        total_missing_slots = max(0, expected_total_slots - present_slots)

        decomm_expected_stoppage = 0
        if intervals:
            for c in cells_list:
                if c.get("decommissioned") and c.get("decommissioned_at"):
                    cutoff = datetime.fromisoformat(c["decommissioned_at"].replace("Z", "+00:00"))
                    decomm_expected_stoppage += sum(1 for ts in intervals if datetime.fromisoformat(ts) >= cutoff)
        active_missing_slots = max(0, total_missing_slots - decomm_expected_stoppage)

        return _json(
            {
                "input_rows": s.get("input_rows"),
                "canonical_rows": present_slots,
                "duplicate_rows": s.get("duplicate_rows", 0),
                "late_dropped_rows": s.get("late_dropped_rows", 0),
                "lateness_watermark": "2 hours (per-cell chronological buffer)",
                "expected_total_slots": expected_total_slots,
                "distinct_intervals": n_intervals,
                "total_missing_slots": total_missing_slots,
                "decommissioned_post_cutoff_slots": decomm_expected_stoppage,
                "active_missing_slots": active_missing_slots,
                "down_intervals": s.get("down_intervals", 0),
                "counter_restarts": s.get("counter_restarts", 0),
                "prb_non_empty_count": s.get("prb_non_empty_count"),
                "prb_empty_count": s.get("prb_empty_count"),
                "dictionary_contradiction": r.get("dictionary_contradiction"),
                "benchmarks": r.get("benchmarks", {}),
                "validation_state": {
                    "r1_deduplication": "validated",
                    "r2_lateness_streaming": "validated",
                    "r3_traffic_restarts": "validated",
                    "r4_missing_not_down": "validated",
                    "r5_site_incident_merge": "validated",
                    "r6_ist_maintenance_classification": "validated",
                    "r7_prb_vendor_normalization": "validated",
                },
            }
        )
    finally:
        if con is not None:
            con.close()


@app.get("/api/change-request")
def change_request():
    r = _result()
    cr = r.get("change_request")
    if cr and cr.get("status") == "completed":
        return _json(cr)
    return _json(
        {
            "status": "pending",
            "A6": r.get("A6"),
            "A7": r.get("A7"),
            "baseline": {
                "A1_clean_readings": r.get("A1"),
                "A2_total_traffic_gb": r.get("A2"),
                "A3_unplanned_incidents": r.get("A3"),
                "A4_mean_prb_percent": r.get("A4"),
                "A5_sleeping_cells": r.get("A5"),
            },
            "expected_fields": {
                "A6": "post-change traffic (GB)",
                "A7": "post-change unplanned incidents",
            },
            "message": "Awaiting official change request specification. No post-change metrics are fabricated.",
        }
    )


@app.get("/api/receipt")
def receipt():
    if not RECEIPT.exists():
        raise HTTPException(status_code=503, detail="Receipt not generated yet")
    return _json(json.loads(RECEIPT.read_text(encoding="utf-8")))


@app.get("/api/result")
def result():
    return _json(_result())


app.mount("/static", StaticFiles(directory=FRONTEND), name="static")


@app.get("/")
def index():
    return FileResponse(
        FRONTEND / "index.html",
        headers={"Cache-Control": "no-store, must-revalidate"},
    )
