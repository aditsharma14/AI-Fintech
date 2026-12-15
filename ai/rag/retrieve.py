"""Dense, BM25 and hybrid (reciprocal rank fusion) retrieval over the chunk index (A3)."""

from typing import Any
import json
import os

import numpy as np

from rag.bm25 import BM25, tokenize
from rag.chunker import load_chunks

RRF_K = 60


def rrf_scores(rankings: Any, k: Any = RRF_K) -> Any:
    """Reciprocal rank fusion: each ranking is a list of indexes, best first. Returns {index: fused score}."""
    fused: dict[Any, float] = {}
    for ranking in rankings:
        for rank, idx in enumerate(ranking):
            fused[idx] = fused.get(idx, 0.0) + 1.0 / (k + rank + 1)
    return fused


class Retriever:
    def __init__(self, chunks: Any, vectors: Any, provider: Any) -> None:
        self.chunks = chunks
        self.vectors = np.asarray(vectors, dtype=np.float32)
        self.provider = provider
        self.bm25 = BM25([c.heading + " " + c.text for c in chunks])

    def _dense_scores(self, query: Any) -> Any:
        q = np.asarray(self.provider.embed([query])[0], dtype=np.float32)
        q = q / (np.linalg.norm(q) or 1.0)
        norms = np.linalg.norm(self.vectors, axis=1)
        norms[norms == 0] = 1.0
        return (self.vectors / norms[:, None]) @ q

    def search(self, query: Any, k: int = 5, mode: str = "hybrid") -> Any:
        """Return [(chunk, score)] best first. Chunks with no signal at all are never returned."""
        sparse = np.asarray(self.bm25.scores(query))
        dense = self._dense_scores(query)

        def order(s: Any) -> list[int]:
            return [int(i) for i in np.argsort(-s, kind="stable")]

        if mode == "bm25":
            idx = [i for i in order(sparse) if sparse[i] > 0]
            scores = {i: float(sparse[i]) for i in idx}
        elif mode == "dense":
            idx = order(dense)
            scores = {i: float(dense[i]) for i in idx}
        elif mode == "hybrid":
            scores = rrf_scores([[i for i in order(sparse) if sparse[i] > 0], order(dense)])
            idx = sorted(scores, key=lambda i: (-scores[i], i))
        else:
            raise ValueError(f"unknown mode {mode}")
        return [(self.chunks[i], scores[i]) for i in idx[:k]]

    def coverage(self, query: Any, chunks: Any) -> Any:
        """IDF-weighted share of the question's content terms found in the retrieved chunks: a cheap evidence check.
        Terms the corpus never uses count as maximally informative, so an off-topic question scores low."""
        terms = set(tokenize(query))
        if not terms:
            return 0.0
        top = max(self.bm25.idf.values(), default=1.0)
        seen = set()
        for c in chunks:
            seen |= terms & set(tokenize(c.heading + " " + c.text))

        def weight(t: str) -> float:
            return float(self.bm25.idf.get(t, top))

        return sum(weight(t) for t in seen) / sum(weight(t) for t in terms)


def build_index(docs_dir: Any, provider: Any, out_dir: Any) -> Any:
    chunks = load_chunks(docs_dir)
    vectors = np.asarray(provider.embed([c.heading + "\n" + c.text for c in chunks]), dtype=np.float32)
    os.makedirs(out_dir, exist_ok=True)
    np.save(os.path.join(out_dir, "vectors.npy"), vectors)
    with open(os.path.join(out_dir, "chunks.json"), "w", encoding="utf-8") as fh:
        json.dump(
            {"embed_model": provider.embed_model, "chunks": [c.__dict__ for c in chunks]},
            fh,
        )
    return len(chunks)


def load_retriever(out_dir: Any, provider: Any) -> Any:
    from rag.chunker import Chunk

    with open(os.path.join(out_dir, "chunks.json"), encoding="utf-8") as fh:
        meta = json.load(fh)
    if meta["embed_model"] != provider.embed_model:
        raise RuntimeError(f"index built with {meta['embed_model']}, provider embeds with {provider.embed_model}: rebuild it")
    return Retriever([Chunk(**c) for c in meta["chunks"]], np.load(os.path.join(out_dir, "vectors.npy")), provider)
