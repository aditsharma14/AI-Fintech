"""A7: every LLM call leaves a trace (provider, model, tokens, latency, cache hit, validation result) and feeds Prometheus metrics."""

from typing import Any
import json

from pydantic import BaseModel

from app import create_app
from llm.client import LLMClient
from llm.observability import LlmObservability
from llm.provider import FakeProvider

TOKEN = "t"


class Answer(BaseModel):
    ok: bool


def _client(script: Any, obs: Any, retries: int = 2) -> Any:
    return LLMClient(FakeProvider(script=script), retries=retries, observer=obs.record)


def test_a_call_records_provider_model_tokens_latency_and_validity() -> None:
    obs = LlmObservability()
    _client(['{"ok": true}'], obs).generate("demo", "sys", "question", Answer)
    [t] = obs.traces()
    assert (t["task"], t["provider"], t["model"]) == ("demo", "fake", "fake-1")
    assert t["promptTokens"] > 0 and t["completionTokens"] > 0
    assert t["latencyMs"] >= 0 and t["cacheHit"] is False and t["valid"] is True and t["attempts"] == 1


def test_a_cache_hit_and_a_validation_failure_are_visible() -> None:
    obs = LlmObservability()
    c = _client(["not json", '{"ok": true}'], obs)
    c.generate("demo", "sys", "q", Answer)  # one invalid reply, then valid
    c.generate("demo", "sys", "q", Answer)  # served from the cache
    first, second = obs.traces()
    assert first["attempts"] == 2 and first["valid"] is True
    assert second["cacheHit"] is True
    text = "\n".join(obs.prometheus_lines())
    assert 'aegis_ai_llm_calls_total{task="demo",provider="fake",model="fake-1",cache="hit",valid="true"} 1' in text
    assert 'aegis_ai_llm_calls_total{task="demo",provider="fake",model="fake-1",cache="miss",valid="true"} 1' in text


def test_an_exhausted_retry_budget_counts_as_invalid() -> None:
    obs = LlmObservability()
    try:
        _client(["nope"], obs, retries=1).generate("demo", "sys", "q", Answer)
    except Exception:
        pass
    [t] = obs.traces()
    assert t["valid"] is False and t["attempts"] == 2
    assert 'valid="false"' in "\n".join(obs.prometheus_lines())


def test_tokens_and_latency_histogram_are_exported() -> None:
    obs = LlmObservability()
    _client(['{"ok": true}'], obs).generate("demo", "sys", "q", Answer)
    text = "\n".join(obs.prometheus_lines())
    assert 'aegis_ai_llm_tokens_total{task="demo",provider="fake",model="fake-1",kind="prompt"}' in text
    assert 'aegis_ai_llm_tokens_total{task="demo",provider="fake",model="fake-1",kind="completion"}' in text
    assert 'aegis_ai_llm_latency_ms_bucket{task="demo",le="+Inf"} 1' in text
    assert 'aegis_ai_llm_latency_ms_count{task="demo"} 1' in text


def test_the_trace_buffer_is_bounded() -> None:
    obs = LlmObservability(max_traces=3)
    c = _client(['{"ok": true}'], obs)
    for i in range(5):
        c.generate("demo", "sys", f"q{i}", Answer)
    assert len(obs.traces()) == 3
    assert obs.traces()[-1]["task"] == "demo"


def test_the_service_exposes_call_metrics_and_traces_with_the_callers_trace_id(tmp_path: Any) -> None:
    from evidence.pack import make_packer

    app = create_app(token=TOKEN, model_path=str(tmp_path / "none.joblib"))
    bundle_id = "a" * 24
    bundle = {
        "subject": {"type": "payment", "id": bundle_id},
        "payment": {"id": bundle_id, "status": "captured", "amount": 100, "refundedAmount": 0, "refundPending": 0, "gateway": "swiftpay", "gatewayPaymentId": "g", "ageSeconds": 1, "history": []},
        "refunds": [],
        "ledgerEntries": [],
        "webhookEvents": [],
        "deliveries": [],
        "reconExceptions": [],
        "gatewayCommands": [],
    }
    trace = "ab" * 16
    c = app.test_client()
    r = c.post(
        "/evidence-pack", data=json.dumps({"bundle": bundle, "reason": "general"}), content_type="application/json", headers={"X-Internal-Token": TOKEN, "traceparent": f"00-{trace}-{'cd' * 8}-01"}
    )
    assert r.status_code == 200
    metrics = c.get("/metrics", headers={"X-Internal-Token": TOKEN}).get_data(as_text=True)
    assert 'aegis_ai_llm_calls_total{task="evidence_pack"' in metrics
    traces = c.get("/llm/traces", headers={"X-Internal-Token": TOKEN}).get_json()
    assert traces and traces[-1]["traceId"] == trace and traces[-1]["task"] == "evidence_pack"
    assert make_packer is not None


def test_traces_need_the_internal_token() -> None:
    app = create_app(token=TOKEN, model_path="missing.joblib")
    assert app.test_client().get("/llm/traces").status_code == 401
