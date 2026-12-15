"""Okapi BM25 over the chunks (A3). Pure Python; the corpus is a few hundred chunks."""

from typing import Any
import math
import re
from collections import Counter

STOP = set(
    "a an and are as at be but by can do does for from has have how i if in is it its of on or our so than that the their then there "
    "these this to was we what when where which who why will with you your should would could".split()
)


def tokenize(text: Any) -> Any:
    return [t for t in re.findall(r"[a-z0-9_]+", text.lower()) if t not in STOP and len(t) > 1]


class BM25:
    def __init__(self, texts: Any, k1: float = 1.5, b: float = 0.75) -> None:
        self.k1, self.b = k1, b
        self.docs = [Counter(tokenize(t)) for t in texts]
        self.lens = [sum(d.values()) for d in self.docs]
        self.avg = (sum(self.lens) / len(self.lens)) if self.lens else 0.0
        df: Counter[str] = Counter()
        for d in self.docs:
            df.update(d.keys())
        n = len(self.docs)
        self.idf = {t: math.log(1 + (n - c + 0.5) / (c + 0.5)) for t, c in df.items()}

    def scores(self, query: Any) -> Any:
        out = [0.0] * len(self.docs)
        for term in set(tokenize(query)):
            idf = self.idf.get(term)
            if idf is None:
                continue
            for i, d in enumerate(self.docs):
                tf = d.get(term, 0)
                if tf:
                    out[i] += idf * tf * (self.k1 + 1) / (tf + self.k1 * (1 - self.b + self.b * self.lens[i] / self.avg))
        return out
