"""Population Stability Index per feature: how far recent model inputs have moved from the training distribution (A1)."""

from typing import Any
import threading
from collections import deque

import numpy as np

EPS = 1e-4  # keeps empty bins from producing infinite PSI


def reference_distribution(columns: Any, bins: int = 10) -> Any:
    """Decile edges and bin shares per feature from the training data. Duplicate edges (discrete features) collapse, so a
    binary column gets three bins: <= 0, (0, 1], > 1. Values outside the training range land in the outer bins."""
    out = {}
    for name, values in columns.items():
        values = np.asarray(values, dtype=float)
        edges = np.unique(np.quantile(values, np.linspace(0, 1, bins + 1)[1:-1]))
        counts = np.bincount(np.searchsorted(edges, values, side="left"), minlength=len(edges) + 1)
        out[name] = {"edges": [float(e) for e in edges], "props": [float(c) / len(values) for c in counts]}
    return out


def psi(reference: Any, values: Any) -> Any:
    """PSI of `values` against one feature's reference. Rule of thumb: < 0.1 stable, 0.1-0.25 moderate shift, > 0.25 major shift."""
    values = np.asarray(values, dtype=float)
    edges = np.asarray(reference["edges"])
    counts = np.bincount(np.searchsorted(edges, values, side="left"), minlength=len(edges) + 1)
    actual = np.clip(counts / max(len(values), 1), EPS, None)
    expected = np.clip(np.asarray(reference["props"]), EPS, None)
    return float(np.sum((actual - expected) * np.log(actual / expected)))


class DriftMonitor:
    """Rolling window of the most recent model inputs; PSI per feature against the training reference."""

    def __init__(self, reference: Any, window: int = 500, min_samples: int = 100) -> None:
        self.reference = reference
        self.min_samples = min_samples
        self._window: dict[str, deque[Any]] = {name: deque(maxlen=window) for name in reference}
        self._lock = threading.Lock()

    def observe(self, row: Any) -> None:
        with self._lock:
            for name, buf in self._window.items():
                buf.append(float(row[name]))

    def psi_by_feature(self) -> Any:
        with self._lock:
            snap = {name: list(buf) for name, buf in self._window.items()}
        if not snap or min(len(v) for v in snap.values()) < self.min_samples:
            return {}
        return {name: psi(self.reference[name], values) for name, values in snap.items()}
