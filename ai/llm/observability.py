"""Per-call LLM observability: a bounded trace buffer plus Prometheus counters, fed by LLMClient's observer hook."""

from typing import Any
import contextvars
import threading
from collections import deque

current_trace_id = contextvars.ContextVar("aegis_trace_id", default="")

BUCKETS_MS = (50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000)


class LlmObservability:
    def __init__(self, max_traces: int = 200) -> None:
        self._lock = threading.Lock()
        self._traces: deque[Any] = deque(maxlen=max_traces)
        self._calls: dict[Any, Any] = {}
        self._tokens: dict[Any, Any] = {}
        self._hist: dict[Any, Any] = {}

    def record(self, rec: Any) -> None:
        trace = {
            "traceId": current_trace_id.get(),
            "task": rec.task,
            "provider": rec.provider,
            "model": rec.model,
            "promptTokens": rec.prompt_tokens,
            "completionTokens": rec.completion_tokens,
            "latencyMs": round(rec.latency_ms, 2),
            "cacheHit": rec.cache_hit,
            "valid": rec.valid,
            "attempts": rec.attempts,
        }
        ident = (rec.task, rec.provider, rec.model)
        with self._lock:
            self._traces.append(trace)
            key = ident + ("hit" if rec.cache_hit else "miss", "true" if rec.valid else "false")
            self._calls[key] = self._calls.get(key, 0) + 1
            for kind, n in (("prompt", rec.prompt_tokens), ("completion", rec.completion_tokens)):
                self._tokens[ident + (kind,)] = self._tokens.get(ident + (kind,), 0) + n
            if not rec.cache_hit:
                h = self._hist.setdefault(rec.task, {"buckets": [0] * len(BUCKETS_MS), "sum": 0.0, "count": 0})
                for i, le in enumerate(BUCKETS_MS):
                    if rec.latency_ms <= le:
                        h["buckets"][i] += 1
                h["sum"] += rec.latency_ms
                h["count"] += 1

    def traces(self) -> Any:
        with self._lock:
            return list(self._traces)

    def prometheus_lines(self) -> Any:
        with self._lock:
            lines = ["# HELP aegis_ai_llm_calls_total LLM calls by task, provider, model, cache result and validation result.", "# TYPE aegis_ai_llm_calls_total counter"]
            for (task, prov, model, cache, valid), n in sorted(self._calls.items()):
                lines.append(f'aegis_ai_llm_calls_total{{task="{task}",provider="{prov}",model="{model}",cache="{cache}",valid="{valid}"}} {n}')
            lines += ["# HELP aegis_ai_llm_tokens_total LLM tokens by kind.", "# TYPE aegis_ai_llm_tokens_total counter"]
            for (task, prov, model, kind), n in sorted(self._tokens.items()):
                lines.append(f'aegis_ai_llm_tokens_total{{task="{task}",provider="{prov}",model="{model}",kind="{kind}"}} {n}')
            lines += ["# HELP aegis_ai_llm_latency_ms LLM call latency (provider calls only, cache hits excluded).", "# TYPE aegis_ai_llm_latency_ms histogram"]
            for task, h in sorted(self._hist.items()):
                for le, n in zip(BUCKETS_MS, h["buckets"]):
                    lines.append(f'aegis_ai_llm_latency_ms_bucket{{task="{task}",le="{le}"}} {n}')
                lines.append(f'aegis_ai_llm_latency_ms_bucket{{task="{task}",le="+Inf"}} {h["count"]}')
                lines.append(f'aegis_ai_llm_latency_ms_sum{{task="{task}"}} {h["sum"]:.2f}')
                lines.append(f'aegis_ai_llm_latency_ms_count{{task="{task}"}} {h["count"]}')
        return lines
