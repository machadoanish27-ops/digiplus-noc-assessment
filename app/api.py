from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from .config import HANDOVER_REF

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "outputs" / "result.json"
CANONICAL_DB = ROOT / "outputs" / "canonical.sqlite"
FRONTEND = ROOT / "frontend"

app = FastAPI(
    title="DigiPlus NOC Console",
    version="1.0.0",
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
    return _json({"sleeping_cells": r["sleeping_cells"]})


@app.get("/api/timeline")
def timeline(interval: str | None = Query(default=None), cell_id: str | None = Query(default=None)):
    r = _result()
    if CANONICAL_DB.exists():
        con = sqlite3.connect(CANONICAL_DB)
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
            scale_map = {
                v: info.get("scale_factor", 1.0)
                for v, info in r.get("dictionary_contradiction", {}).get("vendor_breakdown", {}).items()
            }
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


@app.get("/api/result")
def result():
    return _json(_result())


app.mount("/static", StaticFiles(directory=FRONTEND), name="static")


@app.get("/")
def index():
    return FileResponse(FRONTEND / "index.html")
