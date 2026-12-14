from dataclasses import dataclass
from pathlib import Path

HANDOVER_REF = "NOC-5662"

@dataclass(frozen=True)
class Paths:
    root: Path
    data: Path
    outputs: Path

    @classmethod
    def from_root(cls, root: Path) -> "Paths":
        return cls(root=root, data=root / "data", outputs=root / "outputs")
