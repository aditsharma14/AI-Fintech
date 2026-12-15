"""A2: the LLM layer: providers, validated structured output, retries, timeouts, accounting and the response cache."""

from typing import Any
import json
from email.message import Message
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from pydantic import BaseModel

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from llm.client import LLMClient, LLMValidationError  # noqa: E402
from llm.provider import FakeProvider, LLMTimeout, OllamaProvider, provider_from_env  # noqa: E402


class Verdict(BaseModel):
    label: str
    confidence: float


def scripted(*replies: Any) -> Any:
    return FakeProvider(script=list(replies))


def test_fake_provider_is_deterministic_and_costs_nothing() -> None:
    a, b = FakeProvider(), FakeProvider()
    ra, rb = a.complete("sys", "hello"), b.complete("sys", "hello")
    assert ra.text == rb.text and ra.completion_tokens > 0 and ra.prompt_tokens > 0
    assert a.name == "fake" and a.cost_usd == 0.0


def test_fake_embeddings_are_deterministic_unit_vectors_that_reflect_word_overlap() -> None:
    p = FakeProvider()
    v1, v2, v3 = p.embed(["refund timeout resolver", "refund timeout resolver", "bank holiday calendar"])
    assert v1 == v2 and len(v1) == 256
    assert abs(sum(x * x for x in v1) - 1.0) < 1e-9
    near = sum(x * y for x, y in zip(v1, p.embed(["refund resolver timeout fix"])[0]))
    far = sum(x * y for x, y in zip(v1, v3))
    assert near > far


def test_valid_json_is_parsed_into_the_pydantic_model() -> None:
    client = LLMClient(scripted('{"label": "ok", "confidence": 0.9}'))
    out = client.generate("classify", "sys", "prompt", Verdict)
    assert out.value == Verdict(label="ok", confidence=0.9)
    assert out.attempts == 1 and out.cache_hit is False


def test_json_in_a_code_fence_is_accepted() -> None:
    client = LLMClient(scripted('```json\n{"label": "ok", "confidence": 0.5}\n```'))
    assert client.generate("t", "s", "p", Verdict).value.label == "ok"


def test_invalid_json_is_retried_with_the_error_fed_back() -> None:
    provider = scripted("not json at all", '{"label": "x", "confidence": "high"}', '{"label": "fine", "confidence": 0.7}')
    client = LLMClient(provider, retries=2)
    out = client.generate("t", "s", "p", Verdict)
    assert out.value.label == "fine" and out.attempts == 3
    assert "invalid" in provider.prompts[1].lower() and "invalid" in provider.prompts[2].lower()  # the failure is told to the model
    assert client.accounting.validation_failures == 2 and client.accounting.retries == 2


def test_it_gives_up_after_the_retry_budget_and_says_why() -> None:
    client = LLMClient(scripted("nope", "still nope", "no again", "never reached"), retries=2)
    with pytest.raises(LLMValidationError) as e:
        client.generate("t", "s", "p", Verdict)
    assert e.value.attempts == 3
    assert client.accounting.calls == 3 and client.accounting.failures == 1


def test_a_provider_timeout_is_raised_and_accounted_not_retried_as_json() -> None:
    class Slow(FakeProvider):
        def complete(self, system: Any, prompt: Any, **kw: Any) -> None:
            raise LLMTimeout("provider did not answer in time")

    client = LLMClient(Slow(), retries=2)
    with pytest.raises(LLMTimeout):
        client.generate("t", "s", "p", Verdict)
    assert client.accounting.timeouts == 1 and client.accounting.calls == 1


def test_identical_requests_are_served_from_the_cache_without_a_provider_call() -> None:
    provider = scripted('{"label": "a", "confidence": 0.1}')
    client = LLMClient(provider)
    first = client.generate("t", "s", "same prompt", Verdict)
    second = client.generate("t", "s", "same prompt", Verdict)
    assert second.cache_hit and second.value == first.value
    assert len(provider.prompts) == 1
    assert client.accounting.cache_hits == 1 and client.accounting.calls == 1
    third = LLMClient(scripted('{"label": "b", "confidence": 0.2}')).generate("t", "s", "different", Verdict)
    assert third.value.label == "b"


def test_the_cache_key_covers_system_prompt_and_schema() -> None:
    provider = FakeProvider(script=['{"label": "a", "confidence": 0.1}', '{"label": "b", "confidence": 0.2}'])
    client = LLMClient(provider)
    a = client.generate("t", "system one", "p", Verdict)
    b = client.generate("t", "system two", "p", Verdict)
    assert a.value.label == "a" and b.value.label == "b" and not b.cache_hit


def test_accounting_totals_tokens_latency_and_records_one_trace_per_call() -> None:
    seen: list[Any] = []
    client = LLMClient(scripted('{"label": "a", "confidence": 0.1}'), observer=seen.append)
    client.generate("classify", "s", "p", Verdict)
    client.generate("classify", "s", "p", Verdict)  # cache hit
    acc = client.accounting
    assert acc.prompt_tokens > 0 and acc.completion_tokens > 0 and acc.cost_usd == 0.0
    assert len(acc.latencies_ms) == 1 and acc.calls == 1 and acc.cache_hits == 1
    assert [r.cache_hit for r in seen] == [False, True]
    assert seen[0].task == "classify" and seen[0].provider == "fake" and seen[0].valid is True and seen[0].attempts == 1


class _Ollama(BaseHTTPRequestHandler):
    seen: list[Any] = []
    release = threading.Event()

    def log_message(self, *a: Any) -> None:
        pass

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        _Ollama.seen.append((self.path, body))
        if body.get("prompt") == "hang" or any(m["content"] == "hang" for m in body.get("messages", [])):
            _Ollama.release.wait(5)
            return
        if self.path == "/api/embeddings":
            out: dict[str, Any] = {"embedding": [0.1, 0.2, 0.3]}
        else:
            out = {"message": {"content": '{"label": "ok", "confidence": 1.0}'}, "prompt_eval_count": 11, "eval_count": 7}
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@pytest.fixture()
def ollama_url() -> Any:
    _Ollama.seen.clear()
    _Ollama.release.clear()
    server = HTTPServer(("127.0.0.1", 0), _Ollama)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}"
    _Ollama.release.set()
    server.shutdown()


def test_ollama_provider_sends_a_json_chat_request_and_reads_token_counts(ollama_url: Any) -> None:
    p = OllamaProvider(base_url=ollama_url, model="qwen2.5:7b-instruct", embed_model="nomic-embed-text", timeout=5)
    r = p.complete("be brief", "classify this")
    path, body = _Ollama.seen[0]
    assert path == "/api/chat" and body["model"] == "qwen2.5:7b-instruct" and body["stream"] is False and body["format"] == "json"
    assert [m["role"] for m in body["messages"]] == ["system", "user"]
    assert (r.prompt_tokens, r.completion_tokens) == (11, 7) and json.loads(r.text)["label"] == "ok"
    assert p.cost_usd == 0.0


def test_ollama_embeddings_use_the_embedding_model(ollama_url: Any) -> None:
    p = OllamaProvider(base_url=ollama_url, model="m", embed_model="nomic-embed-text", timeout=5)
    assert p.embed(["a", "b"]) == [[0.1, 0.2, 0.3], [0.1, 0.2, 0.3]]
    assert all(path == "/api/embeddings" and body["model"] == "nomic-embed-text" for path, body in _Ollama.seen)


def test_ollama_timeout_becomes_llm_timeout(ollama_url: Any) -> None:
    p = OllamaProvider(base_url=ollama_url, model="m", embed_model="e", timeout=0.2)
    with pytest.raises(LLMTimeout):
        p.complete("s", "hang")  # the server holds the request until the test ends, so the timeout always fires


def test_provider_from_env_defaults_to_the_free_deterministic_fake(monkeypatch: Any) -> None:
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    assert provider_from_env().name == "fake"
    monkeypatch.setenv("LLM_PROVIDER", "ollama")
    p = provider_from_env()
    assert p.name == "ollama" and p.model == "qwen2.5:7b-instruct" and p.embed_model == "nomic-embed-text"
    monkeypatch.setenv("LLM_PROVIDER", "openai")
    with pytest.raises(ValueError):
        provider_from_env()  # no paid providers exist here


def test_ollama_retries_a_transient_server_error_and_reports_the_body_when_it_persists(monkeypatch: Any) -> None:
    import io
    import urllib.error

    from llm.provider import LLMProviderError, OllamaProvider

    calls = []

    class Ok:
        def __enter__(self) -> Any:
            return self

        def __exit__(self, *a: Any) -> Any:
            return False

        def read(self) -> Any:
            return b'{"message": {"content": "{}"}, "prompt_eval_count": 1, "eval_count": 1}'

    def flaky(req: Any, timeout: Any) -> Any:
        calls.append(1)
        if len(calls) < 3:
            raise urllib.error.HTTPError(req.full_url, 500, "boom", Message(), io.BytesIO(b'{"error":"model runner stopped"}'))
        return Ok()

    monkeypatch.setattr("urllib.request.urlopen", flaky)
    monkeypatch.setattr("time.sleep", lambda s: None)
    assert OllamaProvider().complete("s", "p").text == "{}" and len(calls) == 3

    calls.clear()
    monkeypatch.setattr(
        "urllib.request.urlopen", lambda req, timeout: (_ for _ in ()).throw(urllib.error.HTTPError(req.full_url, 500, "boom", Message(), io.BytesIO(b'{"error":"model runner stopped"}')))
    )
    with pytest.raises(LLMProviderError, match="model runner stopped"):
        OllamaProvider().complete("s", "p")


def test_ollama_sends_an_explicit_context_window_and_output_cap(monkeypatch: Any) -> None:
    import json as _json

    from llm.provider import OllamaProvider

    sent = {}

    class Ok:
        def __enter__(self) -> Any:
            return self

        def __exit__(self, *a: Any) -> Any:
            return False

        def read(self) -> Any:
            return b'{"message": {"content": "{}"}}'

    def capture(req: Any, timeout: Any) -> Any:
        sent.update(_json.loads(req.data))
        return Ok()

    monkeypatch.setattr("urllib.request.urlopen", capture)
    OllamaProvider().complete("s", "p")
    assert sent["options"]["num_ctx"] >= 8192 and 0 < sent["options"]["num_predict"] <= 2048 and sent["options"]["temperature"] == 0


def test_ollama_repeat_limit_abort_is_an_invalid_reply_not_a_server_failure(monkeypatch: Any) -> None:
    import io
    import urllib.error

    from llm.provider import OllamaProvider

    def abort(req: Any, timeout: Any) -> None:
        raise urllib.error.HTTPError(req.full_url, 500, "x", Message(), io.BytesIO(b'{"error":"prediction aborted, token repeat limit reached"}'))

    monkeypatch.setattr("urllib.request.urlopen", abort)
    monkeypatch.setattr("time.sleep", lambda s: (_ for _ in ()).throw(AssertionError("must not retry or wait")))
    assert OllamaProvider().complete("s", "p").text == ""
