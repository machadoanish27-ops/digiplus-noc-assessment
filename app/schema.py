from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any


@dataclass(slots=True)
class Reading:
    interval: datetime
    cell_id: str
    avail_sec: float
    dl_bytes_total: int
    prb_util: float | None
    ingest_seq: int
    vendor: str | None = None
    site_id: str | None = None
    latitude: float | None = None
    longitude: float | None = None
    rrc_conn: int | None = None
    drop_calls: int | None = None
    call_attempts: int | None = None
    extra: dict[str, Any] | None = None

    @property
    def key(self) -> tuple[str, datetime]:
        return self.cell_id, self.interval
