"""Structured LLM calls: pydantic-validated output, retries that tell the model what was wrong, accounting and a response cache (A2)."""

from typing import Any
import hashlib
import json
import time
from collections import OrderedDict
from dataclasses import dataclass, field

from pydantic import ValidationError

from llm.provider import LLMTimeout


class LLMValidationError(Exception):
    """The model never produced output matching the schema within the retry budget."""

    def __init__(self, message: Any, attempts: Any) -> None:
        super().__init__(message)
        self.attempts = attempts


@dataclass
class Accounting:
    """Running totals. Cost is always 0.0: the providers are a deterministic fake and a local model."""

    calls: int = 0
    cache_hits: int = 0
    retries: int = 0
    validation_failures: int = 0
    failures: int = 0
    timeouts: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    latencies_ms: list[float] = field(default_factory=list)
    cost_usd: float = 0.0


@dataclass
class CallRecord:
    """One trace per generate() call: what ran, what it cost, whether it was valid (feeds the observability layer)."""

    task: str
    provider: str
    model: str
    prompt_tokens: int
    completion_tokens: int
    latency_ms: float
    cache_hit: bool
    valid: bool
    attempts: int


@dataclass
class Result:
    value: object
    attempts: int
    cache_hit: bool


def _extract_json(text: Any) -> Any:
    text = text.strip()
    if text.startswith("```"):
        text = text.strip("`")
        text = text[4:] if text.startswith("json") else text
    try:
        return json.loads(text)
    except ValueError:
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end <= start:
            raise
        return json.loads(text[start : end + 1])


class LLMClient:
    def __init__(self, provider: Any, retries: int = 2, cache_size: int = 1024, observer: Any = None) -> None:
        self.provider = provider
        self.retries = retries
        self.observer = observer
        self.accounting = Accounting()
        self._cache: OrderedDict[Any, Any] = OrderedDict()
        self._cache_size = cache_size

    def _key(self, system: Any, prompt: Any, schema: Any) -> Any:
        payload = json.dumps({"p": self.provider.name, "m": self.provider.model, "s": system, "q": prompt, "schema": schema.model_json_schema()}, sort_keys=True)
        return hashlib.sha256(payload.encode()).hexdigest()

    def _emit(self, record: Any) -> None:
        if self.observer:
            self.observer(record)

    def generate(self, task: Any, system: Any, prompt: Any, schema: Any) -> Any:
        """Returns Result(value=<schema instance>). Raises LLMValidationError or LLMTimeout; never returns unvalidated text."""
        key = self._key(system, prompt, schema)
        if key in self._cache:
            self._cache.move_to_end(key)
            self.accounting.cache_hits += 1
            self._emit(CallRecord(task, self.provider.name, self.provider.model, 0, 0, 0.0, True, True, 0))
            return Result(schema.model_validate(self._cache[key]), 0, True)
        acc = self.accounting
        current, error, latency, p_tok, c_tok = prompt, "", 0.0, 0, 0
        for attempt in range(1, self.retries + 2):
            started = time.perf_counter()
            acc.calls += 1
            try:
                reply = self.provider.complete(system, current)
            except LLMTimeout:
                acc.timeouts += 1
                self._emit(CallRecord(task, self.provider.name, self.provider.model, p_tok, c_tok, (time.perf_counter() - started) * 1000, False, False, attempt))
                raise
            elapsed = (time.perf_counter() - started) * 1000
            latency += elapsed
            acc.latencies_ms.append(elapsed)
            acc.prompt_tokens += reply.prompt_tokens
            acc.completion_tokens += reply.completion_tokens
            p_tok += reply.prompt_tokens
            c_tok += reply.completion_tokens
            try:
                value = schema.model_validate(_extract_json(reply.text))
            except (ValueError, ValidationError) as e:
                acc.validation_failures += 1
                error = str(e).replace("\n", " ")[:300]
                if attempt <= self.retries:
                    acc.retries += 1
                    current = f"{prompt}\n\nYour previous reply was invalid ({error}). Reply with only one valid JSON object matching this schema: {json.dumps(schema.model_json_schema())}"
                continue
            self._cache[key] = value.model_dump()
            if len(self._cache) > self._cache_size:
                self._cache.popitem(last=False)
            self._emit(CallRecord(task, self.provider.name, self.provider.model, p_tok, c_tok, latency, False, True, attempt))
            return Result(value, attempt, False)
        acc.failures += 1
        self._emit(CallRecord(task, self.provider.name, self.provider.model, p_tok, c_tok, latency, False, False, self.retries + 1))
        raise LLMValidationError(f"no valid {schema.__name__} after {self.retries + 1} attempts: {error}", self.retries + 1)
