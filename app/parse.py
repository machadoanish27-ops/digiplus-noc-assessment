from __future__ import annotations

import csv
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

from .schema import Reading


COLUMN_ALIASES = {
    "interval": ["interval", "timestamp", "interval_ts", "timestamp_utc", "ts", "time"],
    "cell_id": ["cell_id", "cell", "cellid"],
    "avail_sec": ["avail_sec", "availability_sec", "availability_seconds", "avail"],
    "dl_bytes_total": ["dl_bytes_total", "dl_total_bytes", "downlink_bytes_total", "dl_bytes"],
    "prb_util": ["prb_util", "prb_utilisation", "prb_utilization", "prb"],
    "ingest_seq": ["ingest_seq", "seq", "ingest_sequence"],
    "vendor": ["vendor", "equipment_vendor"],
    "site_id": ["site_id", "site", "tower_id"],
    "latitude": ["latitude", "lat"],
    "longitude": ["longitude", "lon", "lng"],
    "rrc_conn": ["rrc_conn", "rrc_connections"],
    "drop_calls": ["drop_calls", "dropped_calls"],
    "call_attempts": ["call_attempts", "attempts"],
}


OPTIONAL_COLUMNS = {
    "prb_util",
    "vendor",
    "site_id",
    "latitude",
    "longitude",
    "rrc_conn",
    "drop_calls",
    "call_attempts",
}


def _resolve(headers: list[str], logical: str, required: bool = True) -> str | None:
    norm = {h.strip().lower(): h for h in headers}
    for alias in COLUMN_ALIASES[logical]:
        if alias.lower() in norm:
            return norm[alias.lower()]
    if required:
        raise ValueError(f"Missing required column for {logical}. Headers: {headers}")
    return None


def parse_ts(value: str) -> datetime:
    v = value.strip()
    if v.endswith("Z"):
        v = v[:-1] + "+00:00"
    dt = datetime.fromisoformat(v)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _float(value: str | None) -> float | None:
    if value is None or value.strip() == "":
        return None
    return float(value)


def _int(value: str | None) -> int | None:
    if value is None or value.strip() == "":
        return None
    s = value.strip()
    try:
        return int(s)
    except ValueError:
        return int(float(s))


def stream_csv(path: Path) -> Iterator[Reading]:
    with path.open("r", encoding="utf-8", newline="") as fh:
        reader = csv.DictReader(fh)
        if not reader.fieldnames:
            raise ValueError("CSV has no header")
        headers = list(reader.fieldnames)
        cols = {k: _resolve(headers, k, k not in OPTIONAL_COLUMNS) for k in COLUMN_ALIASES}

        for row_no, row in enumerate(reader, start=2):
            try:
                dl_raw = row[cols["dl_bytes_total"]].strip()
                dl_bytes = int(dl_raw) if dl_raw.lstrip("-").isdigit() else int(float(dl_raw))
                yield Reading(
                    interval=parse_ts(row[cols["interval"]]),
                    cell_id=row[cols["cell_id"]].strip(),
                    avail_sec=float(row[cols["avail_sec"]]),
                    dl_bytes_total=dl_bytes,
                    prb_util=_float(row[cols["prb_util"]]) if cols["prb_util"] else None,
                    ingest_seq=int(row[cols["ingest_seq"]]),
                    vendor=row[cols["vendor"]].strip() if cols["vendor"] and row.get(cols["vendor"]) else None,
                    site_id=row[cols["site_id"]].strip() if cols["site_id"] and row.get(cols["site_id"]) else None,
                    latitude=_float(row[cols["latitude"]]) if cols["latitude"] else None,
                    longitude=_float(row[cols["longitude"]]) if cols["longitude"] else None,
                    rrc_conn=_int(row[cols["rrc_conn"]]) if cols["rrc_conn"] else None,
                    drop_calls=_int(row[cols["drop_calls"]]) if cols["drop_calls"] else None,
                    call_attempts=_int(row[cols["call_attempts"]]) if cols["call_attempts"] else None,
                )
            except Exception as exc:  # pragma: no cover - exact bad-row details are data dependent
                raise ValueError(f"Invalid row {row_no}: {exc}") from exc
