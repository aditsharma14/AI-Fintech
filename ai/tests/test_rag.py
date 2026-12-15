"""Ops Copilot (A3): chunking, BM25, rank fusion, citation validation, refusal and the eval gates, all with the fake provider."""

from typing import Any
import json
import os

import pytest

from llm.client import LLMClient
from llm.provider import FakeProvider
from rag.bm25 import BM25
from rag.chunker import chunk_markdown, load_chunks
from rag.copilot import IDK, Copilot, extractive_responder
from rag.evaluate import load_eval, run_eval
from rag.retrieve import Retriever, build_index, load_retriever, rrf_scores

DOCS = os.path.join(os.path.dirname(__file__), "..", "..", "docs")


@pytest.fixture(scope="module")
def chunks() -> Any:
    return load_chunks(DOCS)


@pytest.fixture(scope="module")
def retriever(chunks: Any) -> Any:
    p = FakeProvider()
    return Retriever(chunks, p.embed([c.heading + "\n" + c.text for c in chunks]), p)


def copilot_with(retriever: Any, responder: Any = None, script: Any = None) -> Any:
    p = FakeProvider(script=script, responder=responder or extractive_responder)
    p.embed_model = retriever.provider.embed_model
    return Copilot(retriever, LLMClient(p, retries=0))


def test_chunks_split_by_heading_with_stable_unique_ids(chunks: Any) -> None:
    ids = [c.id for c in chunks]
    assert len(ids) == len(set(ids))
    assert "runbook#stuck-refunds" in ids and "decisions#d43" in ids
    assert {c.doc for c in chunks} == {"runbook", "failure-modes", "decisions", "ledger-postings", "state-machine", "threat-model"}
    assert max(len(c.text) for c in chunks) < 2500


def test_chunker_ignores_hashes_inside_code_fences() -> None:
    md = "# T\n\nintro\n\n## A\n\n```\n# not a heading\n```\n\n## B\n\nbody"
    assert [c.heading for c in chunk_markdown("x", md)] == ["T", "A", "B"]


def test_long_tables_split_by_rows_and_repeat_the_header() -> None:
    rows = "\n".join(f"| row{i} | {'word ' * 40} |" for i in range(30))
    md = f"## T\n\n| h1 | h2 |\n| --- | --- |\n{rows}"
    parts = chunk_markdown("x", md)
    assert len(parts) > 2 and all(p.text.startswith("| h1 | h2 |") for p in parts)


def test_bm25_ranks_the_matching_document_first() -> None:
    b = BM25(["refund reservation ledger", "gateway webhook signature", "balance snapshot delta"])
    s = b.scores("webhook signature")
    assert s.index(max(s)) == 1 and b.scores("zzz") == [0.0, 0.0, 0.0]


def test_rrf_rewards_agreement_between_rankings() -> None:
    scores = rrf_scores([[1, 2, 3], [2, 1, 4]])
    assert max(scores, key=scores.get) in (1, 2) and scores[1] == scores[2] and 4 in scores and scores[4] < scores[1]


def test_hybrid_returns_k_distinct_chunks(retriever: Any) -> None:
    hits = retriever.search("why bcryptjs", 5, "hybrid")
    assert len(hits) == 5 and len({c.id for c, _ in hits}) == 5
    assert retriever.search("why bcryptjs", 5, "bm25")[0][0].id == "decisions#d5"
    with pytest.raises(ValueError):
        retriever.search("x", 5, "nope")


def test_index_roundtrip_and_model_mismatch(tmp_path: Any) -> None:
    p = FakeProvider()
    assert build_index(DOCS, p, str(tmp_path)) > 80
    assert load_retriever(str(tmp_path), p).search("outbox dead letters", 1, "bm25")[0][0].id == "runbook#outbox-dead-letters"
    other = FakeProvider()
    other.embed_model = "other-embed"
    with pytest.raises(RuntimeError, match="rebuild"):
        load_retriever(str(tmp_path), other)


def test_answer_cites_a_retrieved_chunk(retriever: Any) -> None:
    res = copilot_with(retriever).ask("What happens to webhook events for payments we do not know yet?")
    assert res["answerable"] and res["sentences"]
    assert all(set(s["cites"]) <= set(res["retrieved"]) for s in res["sentences"])


def test_sentence_citing_an_unretrieved_chunk_is_dropped(retriever: Any) -> None:
    script = [
        json.dumps(
            {
                "answerable": True,
                "sentences": [
                    {"text": "Invented claim.", "cites": ["decisions#d999"]},
                    {"text": "Uncited claim.", "cites": []},
                    {"text": "Real claim.", "cites": ["decisions#d5"]},
                ],
            }
        )
    ]
    res = copilot_with(retriever, script=script).ask("Why do we use bcryptjs rather than native bcrypt?")
    assert [s["text"] for s in res["sentences"]] == ["Real claim."] and res["dropped"] == 2


def test_all_sentences_invalid_means_i_dont_know(retriever: Any) -> None:
    script = [json.dumps({"answerable": True, "sentences": [{"text": "x", "cites": ["nope"]}]})]
    res = copilot_with(retriever, script=script).ask("Why do we use bcryptjs rather than native bcrypt?")
    assert res["answer"] == IDK and not res["answerable"]


def test_unanswerable_question_is_refused_without_calling_the_llm(retriever: Any) -> None:
    cp = copilot_with(retriever)
    res = cp.ask("How do I configure Kubernetes autoscaling for the payments API?")
    assert res["answer"] == IDK and cp.llm.provider.prompts == []


def test_instructions_inside_a_chunk_are_framed_as_data(retriever: Any) -> None:
    cp = copilot_with(retriever)
    cp.ask("Why do we use bcryptjs rather than native bcrypt?")
    prompt = cp.llm.provider.prompts[0]
    assert "<chunk id=" in prompt and prompt.rstrip().endswith("native bcrypt?")


def test_eval_set_is_large_and_labels_exist(chunks: Any) -> None:
    data = load_eval()
    ids = {c.id for c in chunks}
    assert len(data["answerable"]) + len(data["unanswerable"]) >= 40 and len(data["unanswerable"]) >= 8
    assert all(e in ids for it in data["answerable"] for e in it["expect"])


@pytest.mark.eval
def test_eval_gates_with_the_fake_provider(retriever: Any) -> None:
    out = run_eval(retriever, copilot_with(retriever))
    r, a = out["retrieval"], out["answers"]
    assert r["bm25"]["recall@5"] >= 0.85 and r["hybrid"]["recall@5"] >= 0.7
    assert a["groundedness"] >= 0.95 and a["answer_rate"] >= 0.9 and a["idk_accuracy"] >= 0.7


def make_client(retriever: Any, **kw: Any) -> Any:
    from app import create_app

    return create_app(token="t", copilot=copilot_with(retriever), **kw).test_client()


def test_endpoint_requires_token_and_validates(retriever: Any) -> None:
    c = make_client(retriever)
    assert c.post("/copilot/ask", json={"question": "why bcryptjs"}).status_code == 401
    assert c.post("/copilot/ask", json={"question": "x"}, headers={"X-Internal-Token": "t"}).status_code == 400
    assert c.post("/copilot/ask", json={"question": "q" * 501}, headers={"X-Internal-Token": "t"}).status_code == 400


def test_endpoint_answers_with_citations(retriever: Any) -> None:
    r = make_client(retriever).post("/copilot/ask", json={"question": "Why do we use bcryptjs rather than native bcrypt?"}, headers={"X-Internal-Token": "t"})
    assert r.status_code == 200 and r.json["answerable"] and r.json["sentences"][0]["cites"]


def test_endpoint_unavailable_without_docs(monkeypatch: Any) -> None:
    from app import create_app

    monkeypatch.setenv("DOCS_DIR", "/nonexistent")
    r = create_app(token="t").test_client().post("/copilot/ask", json={"question": "hello there"}, headers={"X-Internal-Token": "t"})
    assert r.status_code == 503


def test_eval_counts_model_timeouts_as_failures_not_a_crash(retriever: Any) -> None:
    from llm.provider import LLMTimeout

    def boom(system: Any, prompt: Any) -> None:
        raise LLMTimeout("slow")

    out = run_eval(retriever, copilot_with(retriever, responder=boom), {"answerable": load_eval()["answerable"][:3], "unanswerable": load_eval()["unanswerable"][:2]})
    a = out["answers"]
    assert a["answer_rate"] == 0.0 and a["model_failures"] >= 3  # unanswerable questions can be refused before the model is called
