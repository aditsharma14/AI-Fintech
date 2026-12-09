"""LLM providers. `fake` is deterministic and free and is the default everywhere (CI included); `ollama` talks to a local server. No paid provider exists."""
import hashlib
import json
import math
import os
import re
import socket
import urllib.error
import urllib.request
from dataclasses import dataclass

EMBED_DIM = 256


class LLMTimeout(Exception):
    """The provider did not answer within the timeout."""


class LLMProviderError(Exception):
    """The provider failed (connection refused, HTTP error, malformed envelope)."""


@dataclass
class LLMResponse:
    text: str
    prompt_tokens: int
    completion_tokens: int


def _words(text):
    return re.findall(r"[a-z0-9]+", text.lower())


class FakeProvider:
    """Deterministic stand-in. `script` replays fixed replies (the last one repeats); `responder(system, prompt)` computes a reply;
    with neither it echoes a hash of the prompt as JSON. Embeddings are hashed bag-of-words vectors, so overlapping texts are near each other."""

    name = "fake"
    model = "fake-1"
    embed_model = "fake-embed-1"
    cost_usd = 0.0

    def __init__(self, script=None, responder=None):
        self.script = list(script) if script else None
        self.responder = responder
        self.prompts = []
        self._n = 0

    def complete(self, system, prompt, **kw):
        self.prompts.append(prompt)
        if self.script:
            text = self.script[min(self._n, len(self.script) - 1)]
        elif self.responder:
            text = self.responder(system, prompt)
        else:
            text = json.dumps({"echo": hashlib.sha256((system + prompt).encode()).hexdigest()[:12]})
        self._n += 1
        return LLMResponse(text, len(_words(system + " " + prompt)) or 1, len(text.split()) or 1)

    def embed(self, texts):
        out = []
        for text in texts:
            vec = [0.0] * EMBED_DIM
            for w in _words(text):
                vec[int(hashlib.md5(w.encode()).hexdigest(), 16) % EMBED_DIM] += 1.0
            norm = math.sqrt(sum(x * x for x in vec)) or 1.0
            out.append([x / norm for x in vec])
        return out


class OllamaProvider:
    """A local Ollama server (default model qwen2.5:7b-instruct, embeddings nomic-embed-text). Free, runs on the developer's machine."""

    name = "ollama"
    cost_usd = 0.0

    def __init__(self, base_url="http://localhost:11434", model="qwen2.5:7b-instruct", embed_model="nomic-embed-text", timeout=120):
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.embed_model = embed_model
        self.timeout = timeout

    def _post(self, path, payload):
        req = urllib.request.Request(self.base_url + path, data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                return json.loads(res.read())
        except (socket.timeout, TimeoutError) as e:
            raise LLMTimeout(f"ollama did not answer within {self.timeout}s") from e
        except urllib.error.URLError as e:
            if isinstance(e.reason, (socket.timeout, TimeoutError)):
                raise LLMTimeout(f"ollama did not answer within {self.timeout}s") from e
            raise LLMProviderError(f"ollama unreachable: {e.reason}") from e
        except (OSError, ValueError) as e:
            raise LLMProviderError(f"ollama failed: {e}") from e

    def complete(self, system, prompt, **kw):
        body = self._post(
            "/api/chat",
            {"model": self.model, "stream": False, "format": "json", "options": {"temperature": 0}, "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}]},
        )
        try:
            return LLMResponse(body["message"]["content"], int(body.get("prompt_eval_count", 0)), int(body.get("eval_count", 0)))
        except (KeyError, TypeError) as e:
            raise LLMProviderError("unexpected ollama reply") from e

    def embed(self, texts):
        return [self._post("/api/embeddings", {"model": self.embed_model, "prompt": t})["embedding"] for t in texts]


def provider_from_env():
    """LLM_PROVIDER=fake (default) or ollama. Anything else is an error: there is deliberately no paid provider."""
    kind = os.environ.get("LLM_PROVIDER", "fake")
    if kind == "fake":
        return FakeProvider()
    if kind == "ollama":
        return OllamaProvider(
            base_url=os.environ.get("OLLAMA_URL", "http://localhost:11434"),
            model=os.environ.get("OLLAMA_MODEL", "qwen2.5:7b-instruct"),
            embed_model=os.environ.get("OLLAMA_EMBED_MODEL", "nomic-embed-text"),
            timeout=float(os.environ.get("OLLAMA_TIMEOUT", "120")),
        )
    raise ValueError(f"unknown LLM_PROVIDER {kind!r}: use fake or ollama")
