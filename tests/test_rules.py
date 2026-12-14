from __future__ import annotations

import csv
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from app import api
from app.pipeline import run_pipeline
from tests.make_fixture import build_fixture


def _write_csv(path: Path, headers: list[str], rows: list[list]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(headers)
        w.writerows(rows)


def test_fixture_pipeline_end_to_end(tmp_path: Path):
    data_dir = build_fixture(tmp_path)
    result = run_pipeline(data_dir / "kpi_5min.csv", tmp_path, workers=2, record_benchmark=False)
    s = result["summary"]
    assert s["canonical_rows"] == 1152
    assert s["duplicate_rows"] == 2
    assert s["incident_count"] == 2
    assert s["planned_incidents"] == 1
    assert s["unplanned_incidents"] == 1
    assert s["sleeping_cell_count"] == 1
    assert result["A5"] == ["MH0001-2"]
    assert result["incidents"][0]["type"] == "planned"
    assert result["incidents"][0]["cell_ids"] == ["MH0001-1", "MH0001-2"]
    assert result["incidents"][1]["type"] == "unplanned"
    # PRB: ALPHA=50.0, CHARLIE=0.50 -> normalized 50.0%
    assert result["A4"] == 50.0
    assert result["A6"] is None
    assert result["A7"] is None


def test_duplicate_winner_and_traffic_rules(tmp_path: Path):
    # R1: highest ingest_seq wins
    # R3: first reading = 0, normal = delta, counter restart = current
    t0 = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    kpi_rows = [
        [t0.isoformat(), "C1-1", 300, 1000, 10.0, 1],
        [(t0 + timedelta(minutes=5)).isoformat(), "C1-1", 300, 2500, 20.0, 2],
        # Lower seq duplicate with bogus counter should lose to seq 5
        [(t0 + timedelta(minutes=10)).isoformat(), "C1-1", 300, 999999, 99.0, 3],
        [(t0 + timedelta(minutes=10)).isoformat(), "C1-1", 300, 4000, 30.0, 5],
        # Counter restart (< 4000): traffic = 700
        [(t0 + timedelta(minutes=15)).isoformat(), "C1-1", 300, 700, 40.0, 6],
    ]
    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], kpi_rows)
    _write_csv(tmp_path / "data" / "cells.csv", ["cell_id", "site_id", "vendor", "status"], [["C1-1", "C1", "ALPHA", "active"]])

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=1, record_benchmark=False)
    assert res["A1"] == 4
    assert res["summary"]["duplicate_rows"] == 1
    con = sqlite3.connect(tmp_path / "outputs" / "canonical.sqlite")
    rows = con.execute("SELECT interval_ts, dl_bytes_total, traffic_bytes, is_restart, ingest_seq FROM readings ORDER BY interval_ts").fetchall()
    con.close()
    assert [r[2] for r in rows] == [0, 1500, 1500, 700]
    assert [r[3] for r in rows] == [0, 0, 0, 1]
    assert rows[2][4] == 5


def test_late_rows_watermark_and_chronological_order(tmp_path: Path):
    # R2: <= 2h late accepted & ordered chronologically; > 2h late after watermark finalized is dropped
    t0 = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    kpi_rows = [
        [t0.isoformat(), "C1-1", 300, 1000, 10.0, 1],
        [(t0 + timedelta(minutes=10)).isoformat(), "C1-1", 300, 3000, 10.0, 2],
        # Arrives 1h55m behind max_seen (<= 2h) -> accepted and placed between t0 and t0+10m
        [(t0 + timedelta(minutes=5)).isoformat(), "C1-1", 300, 2200, 10.0, 3],
        # Advance max_seen to t0+3h00m -> watermark is t0+1h00m, finalizing t0, t0+5m, t0+10m
        [(t0 + timedelta(hours=3)).isoformat(), "C1-1", 300, 5000, 10.0, 4],
        # Arrives > 2h behind max_seen (for t0+15m which is <= finalized? Wait: t0+10m was finalized; t0+10m dup is <= finalized_up_to)
        [(t0 + timedelta(minutes=10)).isoformat(), "C1-1", 300, 9999, 10.0, 99],
    ]
    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], kpi_rows)
    _write_csv(tmp_path / "data" / "cells.csv", ["cell_id", "site_id", "vendor", "status"], [["C1-1", "C1", "ALPHA", "active"]])

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=1, record_benchmark=False)
    assert res["A1"] == 4
    assert res["summary"]["late_dropped_rows"] == 1
    con = sqlite3.connect(tmp_path / "outputs" / "canonical.sqlite")
    tr = [r[0] for r in con.execute("SELECT traffic_bytes FROM readings ORDER BY interval_ts").fetchall()]
    con.close()
    assert tr == [0, 1200, 800, 2000]


def test_outage_streaks_missing_breaks_merge_and_maintenance(tmp_path: Path):
    # R4: only avail_sec == 0 is DOWN; missing != DOWN
    # R5: 2+ consecutive DOWN intervals = cell incident; missing breaks streak; same-site overlapping merge
    # R6: planned only when FULL merged incident is inside site maintenance window (IST -> UTC)
    t0 = datetime(2026, 12, 7, 19, 30, tzinfo=timezone.utc)  # 01:00 IST next day
    rows = [
        # S1-1: down at 19:30, 19:35 (2 slots) -> incident inside window [19:30, 20:00)
        [t0.isoformat(), "S1-1", 0, 100, 0.0, 1],
        [(t0 + timedelta(minutes=5)).isoformat(), "S1-1", 0, 100, 0.0, 2],
        # S1-2: down at 19:35, missing 19:40, down at 19:45 -> broken by missing! Neither is 2+ streak!
        [(t0 + timedelta(minutes=5)).isoformat(), "S1-2", 0, 100, 0.0, 3],
        [(t0 + timedelta(minutes=15)).isoformat(), "S1-2", 0, 100, 0.0, 4],
        # S2-1: down at 19:30, 19:35, 19:40; S2-2: down at 19:40, 19:45 -> merge into 19:30..19:45 (end+5m=19:50)
        # S2 maintenance window is 19:30..19:45 UTC (ends too early! 19:50 > 19:45 -> UNPLANNED!)
        [t0.isoformat(), "S2-1", 0, 100, 0.0, 5],
        [(t0 + timedelta(minutes=5)).isoformat(), "S2-1", 0, 100, 0.0, 6],
        [(t0 + timedelta(minutes=10)).isoformat(), "S2-1", 0, 100, 0.0, 7],
        [(t0 + timedelta(minutes=10)).isoformat(), "S2-2", 0, 100, 0.0, 8],
        [(t0 + timedelta(minutes=15)).isoformat(), "S2-2", 0, 100, 0.0, 9],
        # S3-1: single isolated down slot + partial avail_sec=150 -> NOT an incident
        [t0.isoformat(), "S3-1", 0, 100, 0.0, 10],
        [(t0 + timedelta(minutes=5)).isoformat(), "S3-1", 150, 200, 10.0, 11],
    ]
    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], rows)
    _write_csv(
        tmp_path / "data" / "cells.csv",
        ["cell_id", "site_id", "vendor", "status"],
        [
            ["S1-1", "S1", "ALPHA", "active"],
            ["S1-2", "S1", "ALPHA", "active"],
            ["S2-1", "S2", "BRAVO", "active"],
            ["S2-2", "S2", "BRAVO", "active"],
            ["S3-1", "S3", "BRAVO", "active"],
        ],
    )
    # IST = UTC + 05:30: 19:30..20:00 UTC = 2026-12-08 01:00..01:30 IST; 19:30..19:45 UTC = 01:00..01:15 IST
    _write_csv(
        tmp_path / "data" / "maintenance.csv",
        ["ticket", "site_id", "activity", "start_ist", "end_ist"],
        [
            ["CHG-1", "S1", "Upgrade", "2026-12-08 01:00", "2026-12-08 01:30"],
            ["CHG-2", "S2", "Upgrade", "2026-12-08 01:00", "2026-12-08 01:15"],
        ],
    )

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=2, record_benchmark=False)
    assert res["summary"]["incident_count"] == 2
    assert res["summary"]["planned_incidents"] == 1
    assert res["A3"] == 1
    by_site = {inc["site_id"]: inc for inc in res["incidents"]}
    assert by_site["S1"]["type"] == "planned"
    assert by_site["S1"]["cell_ids"] == ["S1-1"]
    assert by_site["S2"]["type"] == "unplanned"
    assert by_site["S2"]["cell_ids"] == ["S2-1", "S2-2"]


def test_prb_normalization_and_empty_exclusion(tmp_path: Path):
    # R7: CHARLIE 0-1 normalized to 0-100%, ALPHA/BRAVO already 0-100%, empty PRB excluded
    t0 = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    rows = [
        [t0.isoformat(), "A-1", 300, 100, "40.0", 1],
        [(t0 + timedelta(minutes=5)).isoformat(), "A-1", 300, 200, "", 2],  # empty excluded
        [t0.isoformat(), "B-1", 300, 100, "60.0", 3],
        [t0.isoformat(), "C-1", 300, 100, "0.20", 4],  # CHARLIE 0.20 -> 20.0%
        [(t0 + timedelta(minutes=5)).isoformat(), "C-1", 300, 200, "", 5],  # empty excluded
    ]
    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], rows)
    _write_csv(
        tmp_path / "data" / "cells.csv",
        ["cell_id", "site_id", "vendor", "status"],
        [["A-1", "A", "ALPHA", "active"], ["B-1", "B", "BRAVO", "active"], ["C-1", "C", "CHARLIE", "active"]],
    )

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=1, record_benchmark=False)
    # Non-empty: 40.0, 60.0, 20.0 -> mean = 40.0
    assert res["A4"] == 40.0
    assert res["summary"]["prb_non_empty_count"] == 3
    assert res["summary"]["prb_empty_count"] == 2


def test_sleeping_cells_excludes_decommissioned_and_short_noise(tmp_path: Path):
    t0 = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    rows = []
    seq = 0
    # C-SLEEP: active, busy on Day 1, 12 consecutive zero-traffic available slots on Day 2 (01:00..01:55)
    # C-DECOMM: decommissioned, same pattern -> MUST be excluded
    # C-NOISE: active, only 4 consecutive zero-traffic slots on Day 2 -> MUST NOT trigger
    counters = {"C-SLEEP": 1000, "C-DECOMM": 1000, "C-NOISE": 1000}
    for d in range(2):
        for i in range(36):  # 3 hours each day
            ts = t0 + timedelta(days=d, minutes=5 * i)
            for cid in counters:
                delta = 5000
                if d == 1 and cid in ("C-SLEEP", "C-DECOMM") and 12 <= i < 24:
                    delta = 0
                if d == 1 and cid == "C-NOISE" and 12 <= i < 16:
                    delta = 0
                counters[cid] += delta
                seq += 1
                rows.append([ts.isoformat(), cid, 300, counters[cid], 25.0, seq])

    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], rows)
    _write_csv(
        tmp_path / "data" / "cells.csv",
        ["cell_id", "site_id", "vendor", "status", "decommissioned_at"],
        [
            ["C-SLEEP", "S1", "ALPHA", "active", ""],
            ["C-DECOMM", "S2", "ALPHA", "decommissioned", "2026-12-08T00:30:00Z"],
            ["C-NOISE", "S3", "BRAVO", "active", ""],
        ],
    )

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=2, record_benchmark=False)
    assert res["A5"] == ["C-SLEEP"]
    assert len(res["sleeping_cells"]) == 1
    assert res["sleeping_cells"][0]["zero_run_intervals"] == 12


def test_api_handover_ref_normal_and_error_responses(tmp_path: Path, monkeypatch):
    data_dir = build_fixture(tmp_path)
    run_pipeline(data_dir / "kpi_5min.csv", tmp_path, workers=1, record_benchmark=False)

    monkeypatch.setattr(api, "OUTPUT", tmp_path / "outputs" / "result.json")
    monkeypatch.setattr(api, "CANONICAL_DB", tmp_path / "outputs" / "canonical.sqlite")

    client = TestClient(api.app, raise_server_exceptions=False)
    for route in (
        "/api/health",
        "/api/summary",
        "/api/incidents",
        "/api/sleeping-cells",
        "/api/cells",
        "/api/timeline",
        "/api/traffic",
        "/api/data-quality",
        "/api/cells/MH0001-1/timeline",
        "/api/change-request",
        "/api/result",
    ):
        r = client.get(route)
        assert r.status_code == 200, route
        assert r.json()["handover_ref"] == "NOC-5662"

    # Cell timeline exposes distinct 'down', 'available', and 'missing' semantics
    ct = client.get("/api/cells/MH0001-1/timeline").json()
    assert ct["total_intervals"] == 576
    assert ct["counts"]["down"] >= 4
    assert ct["counts"]["available"] > 0

    # Change request stays pending without fabricating A6/A7
    cr = client.get("/api/change-request").json()
    assert cr["status"] == "pending"
    assert cr["A6"] is None and cr["A7"] is None

    # Error responses: 400 invalid filter, 404 unknown route & unknown cell, 503 missing result
    r400 = client.get("/api/incidents?incident_type=invalid")
    assert r400.status_code == 400
    assert r400.json()["handover_ref"] == "NOC-5662"

    r404 = client.get("/api/does-not-exist")
    assert r404.status_code == 404
    assert r404.json()["handover_ref"] == "NOC-5662"

    r404_cell = client.get("/api/cells/UNKNOWN-99/timeline")
    assert r404_cell.status_code == 404
    assert r404_cell.json()["handover_ref"] == "NOC-5662"

    monkeypatch.setattr(api, "OUTPUT", tmp_path / "outputs" / "missing.json")
    r503 = client.get("/api/summary")
    assert r503.status_code == 503
    assert r503.json()["handover_ref"] == "NOC-5662"


def test_exact_2h_boundary_and_just_beyond_2h_lateness(tmp_path: Path):
    # Max lateness = 2h: row at max_seen - 2h is accepted; row at max_seen - 2h05m is dropped even on first late arrival
    t0 = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    kpi_rows = [
        [(t0 + timedelta(hours=4)).isoformat(), "C1-1", 300, 5000, 10.0, 1],
        # Exactly 2h behind max_seen (02:00) -> ACCEPTED
        [(t0 + timedelta(hours=2)).isoformat(), "C1-1", 300, 2000, 10.0, 2],
        # Just beyond 2h (01:55 = 2h05m behind 04:00) -> DROPPED even though no prior row <= 02:00 was finalized yet
        [(t0 + timedelta(hours=1, minutes=55)).isoformat(), "C1-1", 300, 1000, 10.0, 3],
    ]
    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], kpi_rows)
    _write_csv(tmp_path / "data" / "cells.csv", ["cell_id", "site_id", "vendor", "status"], [["C1-1", "C1", "ALPHA", "active"]])

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=1, record_benchmark=False)
    assert res["A1"] == 2
    assert res["summary"]["late_dropped_rows"] == 1
    con = sqlite3.connect(tmp_path / "outputs" / "canonical.sqlite")
    rows = con.execute("SELECT interval_ts, traffic_bytes FROM readings ORDER BY interval_ts").fetchall()
    con.close()
    assert rows[0][1] == 0
    assert rows[1][1] == 3000  # 5000 - 2000


def test_multiple_restarts_and_missing_between_readings(tmp_path: Path):
    t0 = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    kpi_rows = [
        [t0.isoformat(), "C1-1", 300, 1000, 10.0, 1],  # first -> 0
        # Missing t0+5m
        [(t0 + timedelta(minutes=10)).isoformat(), "C1-1", 300, 3500, 10.0, 2],  # normal delta -> 2500
        [(t0 + timedelta(minutes=15)).isoformat(), "C1-1", 300, 900, 10.0, 3],   # restart #1 -> 900
        [(t0 + timedelta(minutes=20)).isoformat(), "C1-1", 300, 400, 10.0, 4],   # restart #2 -> 400
        [(t0 + timedelta(minutes=25)).isoformat(), "C1-1", 300, 400, 10.0, 5],   # flat -> 0
    ]
    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], kpi_rows)
    _write_csv(tmp_path / "data" / "cells.csv", ["cell_id", "site_id", "vendor", "status"], [["C1-1", "C1", "ALPHA", "active"]])

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=1, record_benchmark=False)
    assert res["summary"]["counter_restarts"] == 2
    assert res["summary"]["total_traffic_bytes"] == 3800


def test_maintenance_boundaries_and_separate_same_site_incidents(tmp_path: Path):
    # Maintenance in UTC via IST: 2026-12-08 06:30..07:00 IST == 2026-12-08 01:00..01:30 UTC
    base = datetime(2026, 12, 8, 1, 0, tzinfo=timezone.utc)
    rows = []
    seq = 0
    def add_streak(cid, start_min, count):
        nonlocal seq
        for k in range(count):
            seq += 1
            rows.append([(base + timedelta(minutes=start_min + 5 * k)).isoformat(), cid, 0, 100, 0.0, seq])

    # S1-1: 01:00..01:25 (ends 01:30) -> fully inside [01:00, 01:30] -> PLANNED
    add_streak("S1-1", 0, 6)
    # S2-1: 00:55..01:10 -> starts BEFORE maintenance -> UNPLANNED
    add_streak("S2-1", -5, 4)
    # S3-1: 01:20..01:30 (ends 01:35) -> ends AFTER maintenance -> UNPLANNED
    add_streak("S3-1", 20, 3)
    # S4-1: 00:55..01:30 (ends 01:35) -> spans maintenance on both ends -> UNPLANNED
    add_streak("S4-1", -5, 8)
    # S5-1: two separate non-overlapping incidents at S5 (01:00..01:05 and 01:20..01:25) -> stay 2 separate planned incidents
    add_streak("S5-1", 0, 2)
    add_streak("S5-1", 20, 2)

    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], rows)
    _write_csv(
        tmp_path / "data" / "cells.csv",
        ["cell_id", "site_id", "vendor", "status"],
        [[f"S{i}-1", f"S{i}", "ALPHA", "active"] for i in range(1, 6)],
    )
    _write_csv(
        tmp_path / "data" / "maintenance.csv",
        ["ticket", "site_id", "activity", "start_ist", "end_ist"],
        [[f"CHG-{i}", f"S{i}", "Upgrade", "2026-12-08 06:30", "2026-12-08 07:00"] for i in range(1, 6)],
    )

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=2, record_benchmark=False)
    assert res["summary"]["incident_count"] == 6
    assert res["summary"]["planned_incidents"] == 3  # S1 + two separate incidents at S5
    assert res["A3"] == 3  # S2, S3, S4
    by_site = {}
    for inc in res["incidents"]:
        by_site.setdefault(inc["site_id"], []).append(inc)
    assert by_site["S1"][0]["type"] == "planned"
    assert by_site["S2"][0]["type"] == "unplanned"
    assert by_site["S3"][0]["type"] == "unplanned"
    assert by_site["S4"][0]["type"] == "unplanned"
    assert len(by_site["S5"]) == 2 and all(x["type"] == "planned" for x in by_site["S5"])


def test_sleeping_cell_with_missing_day1_midnight_and_legitimate_low_traffic(tmp_path: Path):
    t0 = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    rows = []
    seq = 0
    counters = {"C-SLEEP-M": 1000, "C-LOW": 1000, "C-ACTIVE": 1000}
    for d in range(2):
        for i in range(36):
            ts = t0 + timedelta(days=d, minutes=5 * i)
            for cid in counters:
                # C-SLEEP-M misses Day-1 00:00 and 00:05, then sleeps right at Day-2 00:00..00:55 (12 slots)
                if d == 0 and cid == "C-SLEEP-M" and i in (0, 1):
                    continue
                delta = 5000
                if d == 1 and cid == "C-SLEEP-M" and 0 <= i < 12:
                    delta = 0
                # C-LOW has 0 traffic at 00:00..00:55 on BOTH Day 1 and Day 2 (legitimate quiet night)
                if cid == "C-LOW" and 0 <= i < 12:
                    delta = 0
                counters[cid] += delta
                seq += 1
                rows.append([ts.isoformat(), cid, 300, counters[cid], 20.0, seq])

    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], rows)
    _write_csv(
        tmp_path / "data" / "cells.csv",
        ["cell_id", "site_id", "vendor", "status"],
        [["C-SLEEP-M", "S1", "ALPHA", "active"], ["C-LOW", "S2", "BRAVO", "active"], ["C-ACTIVE", "S3", "CHARLIE", "active"]],
    )

    res = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=2, record_benchmark=False)
    assert res["A5"] == ["C-SLEEP-M"]
    assert res["sleeping_cells"][0]["baseline_present_intervals"] == 9
    assert res["sleeping_cells"][0]["zero_run_intervals"] == 12


def test_invalid_prb_raises_parse_error(tmp_path: Path):
    import pytest
    t0 = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    _write_csv(
        tmp_path / "data" / "kpi_5min.csv",
        ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"],
        [[t0.isoformat(), "A-1", 300, 100, "not-a-number", 1]],
    )
    from app.parse import stream_csv
    with pytest.raises(ValueError, match="Invalid row 2"):
        list(stream_csv(tmp_path / "data" / "kpi_5min.csv"))


def test_api_internal_error_handler_preserves_handover_ref(tmp_path: Path, monkeypatch):
    bad_json = tmp_path / "bad.json"
    bad_json.write_text("{not valid json", encoding="utf-8")
    monkeypatch.setattr(api, "OUTPUT", bad_json)
    client = TestClient(api.app, raise_server_exceptions=False)
    r500 = client.get("/api/summary")
    assert r500.status_code == 500
    assert r500.json()["handover_ref"] == "NOC-5662"


def test_change_request_late_merge_3down_and_receipt(tmp_path: Path, monkeypatch):
    from app.pipeline import apply_change_request

    t0 = datetime(2026, 12, 8, 17, 45, tzinfo=timezone.utc)
    # Baseline:
    # - C1-1: 2-slot unplanned incident at 17:45, 17:50 (dropped under 3-down rule!)
    # - C2-1: 17:50 (dl=1000) then missing 17:55..18:35, then 18:40 (dl=200 -> restart in baseline)
    # - C3-1: 17:45 (dl=500, seq=10) -> late file sends seq=5 (R1 loser!)
    # - C4-1: 17:45 (dl=500, seq=10) -> late file sends dl=700, seq=20 (R1 replacement winner!)
    base_rows = [
        [t0.isoformat(), "C1-1", 0, 100, 10.0, 1],
        [(t0 + timedelta(minutes=5)).isoformat(), "C1-1", 0, 100, 10.0, 2],
        [(t0 + timedelta(minutes=10)).isoformat(), "C1-1", 300, 200, 10.0, 3],
        [t0.isoformat(), "C2-1", 300, 1000, 10.0, 4],
        [(t0 + timedelta(minutes=5)).isoformat(), "C2-1", 300, 1500, 10.0, 5],
        [(t0 + timedelta(minutes=55)).isoformat(), "C2-1", 300, 500, 10.0, 6],  # 18:40
        [t0.isoformat(), "C3-1", 300, 500, 10.0, 10],
        [t0.isoformat(), "C4-1", 300, 500, 10.0, 10],
    ]
    _write_csv(tmp_path / "data" / "kpi_5min.csv", ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], base_rows)
    _write_csv(
        tmp_path / "data" / "cells.csv",
        ["cell_id", "site_id", "vendor", "status"],
        [[f"C{i}-1", f"C{i}", "ALPHA", "active"] for i in range(1, 5)],
    )

    base = run_pipeline(tmp_path / "data" / "kpi_5min.csv", tmp_path, workers=1, record_benchmark=False)
    assert base["A1"] == 8
    assert base["A3"] == 1  # C1-1 2-slot incident under 2-down rule

    # Late file: fills C2-1 outage (18:15, 18:20, 18:25, 18:30 = 4 slots down) + return at 18:35 (dl=200, restart=1)
    # plus C3-1 seq=5 (loses R1) and C4-1 seq=20 (wins R1)
    late_rows = [
        [(t0 + timedelta(minutes=30)).isoformat(), "C2-1", 0, 1500, 0.0, 50],  # 18:15
        [(t0 + timedelta(minutes=35)).isoformat(), "C2-1", 0, 1500, 0.0, 51],  # 18:20
        [(t0 + timedelta(minutes=40)).isoformat(), "C2-1", 0, 1500, 0.0, 52],  # 18:25
        [(t0 + timedelta(minutes=45)).isoformat(), "C2-1", 0, 1500, 0.0, 53],  # 18:30
        [(t0 + timedelta(minutes=50)).isoformat(), "C2-1", 300, 200, 12.0, 54], # 18:35 return restart=1
        [t0.isoformat(), "C3-1", 300, 99999, 10.0, 5],   # loses to baseline seq=10
        [t0.isoformat(), "C4-1", 300, 700, 10.0, 20],    # beats baseline seq=10
    ]
    late_path = tmp_path / "data" / "kpi_late.csv"
    _write_csv(late_path, ["ts", "cell_id", "avail_sec", "dl_bytes_total", "prb_util", "ingest_seq"], late_rows)

    post = apply_change_request(
        output_db=tmp_path / "outputs" / "canonical.sqlite",
        outputs=tmp_path / "outputs",
        late_csv=late_path,
        cells_path=tmp_path / "data" / "cells.csv",
        windows_path=tmp_path / "data" / "maintenance.csv",
        min_down_intervals=3,
    )
    # Baseline A1-A5 remain intact
    assert post["A1"] == 8
    assert post["A3"] == 1
    cr = post["change_request"]
    assert cr["status"] == "completed"
    assert cr["gap_fills_count"] == 5
    assert cr["replacements_count"] == 1
    assert cr["r1_losers_count"] == 1
    assert cr["post_cr_canonical_rows"] == 13
    assert post["A7"] == 1  # C1-1 (2 slots) dropped, C2-1 (4 slots) added
    assert cr["changed_incidents"]["dropped_count"] == 1
    assert cr["changed_incidents"]["added_count"] == 1
    assert (tmp_path / "outputs" / "receipt.json").exists()

    # Check API endpoints with completed CR & receipt
    monkeypatch.setattr(api, "OUTPUT", tmp_path / "outputs" / "result.json")
    monkeypatch.setattr(api, "RECEIPT", tmp_path / "outputs" / "receipt.json")
    monkeypatch.setattr(api, "CANONICAL_DB", tmp_path / "outputs" / "canonical.sqlite")
    client = TestClient(api.app)
    r_cr = client.get("/api/change-request")
    assert r_cr.status_code == 200 and r_cr.json()["handover_ref"] == "NOC-5662" and r_cr.json()["status"] == "completed"
    r_rc = client.get("/api/receipt")
    assert r_rc.status_code == 200 and r_rc.json()["handover_ref"] == "NOC-5662"
    assert r_rc.json()["receipt_token"].startswith("NOC5662-")

