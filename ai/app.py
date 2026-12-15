"""Flask scoring service: POST /score (token protected) and GET /health. It scores and answers read-only questions; it never touches MongoDB or moves money."""

from typing import Any
import hmac
import logging
import os
import re
import secrets
import threading

from llm.observability import LlmObservability, current_trace_id
from flask import Flask, g, jsonify, request
from pydantic import ValidationError

from fraud import merchant
from fraud.drift import DriftMonitor
from fraud.scoring import decide, load_scorer
from schemas import ScoreRequest, ScoreResponse

logging.basicConfig(level=logging.INFO)


def _has_merchant_signals(req: Any) -> Any:
    return any([req.merchantVelocity1h is not None, req.tokenVelocity1h, req.ipVelocity1h, req.amountToMedianRatio != 1.0, req.newDevice])


def _run(scorer: Any, req: Any) -> Any:
    """Scores one request with one scorer; returns (probability, reasons)."""
    if scorer.schema == "merchant_v1" or (scorer.schema == "heuristic" and _has_merchant_signals(req)):
        return scorer.score_merchant(
            amount_rupees=req.amount / 100,
            hour=req.hourOfDay,
            amount_to_median=req.amountToMedianRatio,
            merchant_velocity=req.merchantVelocity1h if req.merchantVelocity1h is not None else req.attemptsLastHour,
            token_velocity=req.tokenVelocity1h,
            ip_velocity=req.ipVelocity1h,
            new_device=req.newDevice,
        )
    return scorer.score(
        amount_rupees=req.amount / 100,
        hour=req.hourOfDay,
        txn_type=req.txnType,
        attempts_last_hour=req.attemptsLastHour,
        old_balance=None if req.oldBalance is None else req.oldBalance / 100,
        new_balance=None if req.newBalance is None else req.newBalance / 100,
    )


def create_app(token: Any = None, model_path: Any = None, shadow_model_path: Any = None, metrics_token: Any = None, copilot: Any = None, investigator: Any = None, packer: Any = None) -> Any:
    app = Flask(__name__)
    token = token if token is not None else os.environ.get("AI_INTERNAL_TOKEN")
    if not token:
        raise RuntimeError("AI_INTERNAL_TOKEN must be set")
    scorer = load_scorer(model_path if model_path is not None else os.environ.get("MODEL_PATH", "model/model.joblib"))

    # Shadow mode: a candidate model scores the same traffic; both answers are logged and only the live one is returned.
    shadow_path = shadow_model_path if shadow_model_path is not None else os.environ.get("SHADOW_MODEL_PATH")
    shadow = None
    if shadow_path:
        if not os.path.exists(shadow_path):
            raise FileNotFoundError(f"SHADOW_MODEL_PATH {shadow_path} does not exist")
        shadow = load_scorer(shadow_path)  # a corrupt candidate stops the service at start, never at request time
    reference = getattr(scorer, "reference", None)
    monitor = DriftMonitor(reference) if reference else None
    counters = {"scored": 0, "shadow_scored": 0, "shadow_disagreements": 0, "shadow_errors": 0}
    counters_lock = threading.Lock()

    # Ops Copilot (A3): built from docs/ when DOCS_DIR exists (or injected by tests); otherwise /copilot/ask answers 503.
    llm_obs = LlmObservability()
    docs_dir = os.environ.get("DOCS_DIR", os.path.join(os.path.dirname(__file__), "..", "docs"))
    if copilot is None and os.path.isdir(docs_dir):
        from rag.service import make_copilot

        copilot = make_copilot(docs_dir, observer=llm_obs.record)

    log = logging.getLogger("aegis.ai")
    if packer is None:
        from evidence.pack import make_packer

        packer = make_packer(observer=llm_obs.record)
    if investigator is None and copilot is not None:
        from agent.service import make_investigator

        investigator = make_investigator(copilot)
    traceparent = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$")

    @app.before_request
    def start_trace() -> None:
        # W3C Trace Context: continue the caller's trace (api/worker) so one id follows the payment across services.
        m = traceparent.match(request.headers.get("traceparent", ""))
        valid = m is not None and set(m.group(1)) != {"0"} and set(m.group(2)) != {"0"}
        g.trace_id = m.group(1) if m is not None and valid else secrets.token_hex(16)
        current_trace_id.set(g.trace_id)

    @app.after_request
    def echo_trace(response: Any) -> Any:
        response.headers["X-Trace-Id"] = g.trace_id
        log.info("trace_id=%s method=%s path=%s status=%s", g.trace_id, request.method, request.path, response.status_code)
        return response

    @app.get("/health")
    def health() -> Any:
        return jsonify({"status": "ok", "model": scorer.kind, "modelVersion": scorer.version})

    @app.post("/copilot/ask")
    def copilot_ask() -> Any:
        if not hmac.compare_digest(request.headers.get("X-Internal-Token", "").encode(), token.encode()):
            return jsonify({"error": {"code": "UNAUTHORIZED", "message": "invalid token"}}), 401
        if copilot is None:
            return jsonify({"error": {"code": "COPILOT_UNAVAILABLE", "message": "no docs index"}}), 503
        question = (request.get_json(silent=True) or {}).get("question")
        if not isinstance(question, str) or not 3 <= len(question.strip()) <= 500:
            return jsonify({"error": {"code": "VALIDATION_ERROR", "message": "question: 3 to 500 characters"}}), 400
        try:
            return jsonify(copilot.ask(question.strip()))
        except Exception as e:  # LLM timeout or invalid output: the copilot is advisory, so say so rather than guess
            log.warning("copilot failed: %s", e)
            return jsonify({"error": {"code": "COPILOT_FAILED", "message": "the assistant could not answer"}}), 502

    @app.post("/evidence-pack")
    def evidence_pack_route() -> Any:
        if not hmac.compare_digest(request.headers.get("X-Internal-Token", "").encode(), token.encode()):
            return jsonify({"error": {"code": "UNAUTHORIZED", "message": "invalid token"}}), 401
        from evidence.pack import REASONS

        body = request.get_json(silent=True) or {}
        bundle, reason = body.get("bundle"), body.get("reason")
        if not isinstance(bundle, dict) or not isinstance(bundle.get("payment"), dict) or reason not in REASONS:
            return jsonify({"error": {"code": "VALIDATION_ERROR", "message": f"bundle.payment and reason ({', '.join(REASONS)}) are required"}}), 400
        try:
            return jsonify(packer(bundle, reason))
        except Exception as e:  # advisory: a failed draft is reported, never guessed
            log.warning("evidence pack failed: %s", e)
            return jsonify({"error": {"code": "EVIDENCE_FAILED", "message": "the evidence pack could not be drafted"}}), 502

    @app.post("/investigate")
    def investigate_route() -> Any:
        if not hmac.compare_digest(request.headers.get("X-Internal-Token", "").encode(), token.encode()):
            return jsonify({"error": {"code": "UNAUTHORIZED", "message": "invalid token"}}), 401
        body = request.get_json(silent=True) or {}
        bundle = body.get("bundle")
        if not isinstance(bundle, dict) or not isinstance(bundle.get("payment"), dict) or not isinstance(bundle.get("subject"), dict):
            return jsonify({"error": {"code": "VALIDATION_ERROR", "message": "bundle.subject and bundle.payment are required"}}), 400
        if investigator is None:
            return jsonify({"error": {"code": "INVESTIGATOR_UNAVAILABLE", "message": "no investigator configured"}}), 503
        try:
            return jsonify(investigator(bundle))
        except Exception as e:  # advisory: a failed investigation is reported, never guessed
            log.warning("investigation failed: %s", e)
            return jsonify({"error": {"code": "INVESTIGATION_FAILED", "message": "the investigation could not complete"}}), 502

    @app.post("/score")
    def score() -> Any:
        supplied = request.headers.get("X-Internal-Token", "")
        # Constant-time comparison so the token cannot be guessed byte by byte.
        if not hmac.compare_digest(supplied.encode(), token.encode()):
            return jsonify({"error": {"code": "UNAUTHORIZED", "message": "invalid token"}}), 401
        try:
            req = ScoreRequest.model_validate(request.get_json(silent=True) or {})
        except ValidationError as e:
            msg = "; ".join(f"{'.'.join(map(str, i['loc']))}: {i['msg']}" for i in e.errors())
            return jsonify({"error": {"code": "VALIDATION_ERROR", "message": msg}}), 400
        value, reasons = _run(scorer, req)
        if monitor is not None and scorer.schema == "merchant_v1":
            monitor.observe(
                merchant.row_features(
                    req.amount / 100,
                    req.hourOfDay,
                    req.amountToMedianRatio,
                    req.merchantVelocity1h if req.merchantVelocity1h is not None else req.attemptsLastHour,
                    req.tokenVelocity1h,
                    req.ipVelocity1h,
                    req.newDevice,
                )
            )
        value = round(min(max(value, 0.0), 1.0), 4)
        with counters_lock:
            counters["scored"] += 1
        if shadow is not None:
            _score_shadow(req, value)
        return jsonify(ScoreResponse(riskScore=value, decision=decide(value, scorer.thresholds), topReasons=reasons, modelVersion=scorer.version).model_dump())

    def _score_shadow(req: Any, live_value: Any) -> None:
        """Never raises: a candidate that fails is counted and logged, the live answer is unaffected."""
        if shadow is None:
            return
        try:
            cand_value, _ = _run(shadow, req)
            cand_value = round(min(max(cand_value, 0.0), 1.0), 4)
            live_decision, cand_decision = decide(live_value, scorer.thresholds), decide(cand_value, shadow.thresholds)
            with counters_lock:
                counters["shadow_scored"] += 1
                counters["shadow_disagreements"] += live_decision != cand_decision
            log.info(
                "shadow trace_id=%s live=%s candidate=%s live_decision=%s candidate_decision=%s live_version=%s candidate_version=%s",
                g.trace_id,
                live_value,
                cand_value,
                live_decision,
                cand_decision,
                scorer.version,
                shadow.version,
            )
        except Exception:  # noqa: BLE001 - the shadow path must never affect scoring
            with counters_lock:
                counters["shadow_errors"] += 1
            log.exception("shadow scoring failed")

    scrape_token = metrics_token if metrics_token is not None else os.environ.get("AI_METRICS_TOKEN")

    @app.get("/metrics")
    def metrics() -> Any:
        # Prometheus can only send a bearer token, so /metrics also accepts AI_METRICS_TOKEN (scrape-only, cannot score).
        supplied = request.headers.get("X-Internal-Token", "")
        bearer = request.headers.get("Authorization", "").removeprefix("Bearer ")
        ok = hmac.compare_digest(supplied.encode(), token.encode()) or bool(scrape_token and hmac.compare_digest(bearer.encode(), scrape_token.encode()))
        if not ok:
            return jsonify({"error": {"code": "UNAUTHORIZED", "message": "invalid token"}}), 401
        with counters_lock:
            c = dict(counters)
        lines = [
            "# HELP aegis_ai_scored_total Score requests answered.",
            "# TYPE aegis_ai_scored_total counter",
            f"aegis_ai_scored_total {c['scored']}",
            "# HELP aegis_ai_model_info The model being served (value is always 1).",
            "# TYPE aegis_ai_model_info gauge",
            f'aegis_ai_model_info{{version="{scorer.version}"}} 1',
            "# HELP aegis_ai_shadow_scored_total Requests also scored by the shadow candidate.",
            "# TYPE aegis_ai_shadow_scored_total counter",
            f"aegis_ai_shadow_scored_total {c['shadow_scored']}",
            "# HELP aegis_ai_shadow_disagreements_total Shadow decisions that differ from the live decision.",
            "# TYPE aegis_ai_shadow_disagreements_total counter",
            f"aegis_ai_shadow_disagreements_total {c['shadow_disagreements']}",
            "# HELP aegis_ai_shadow_errors_total Shadow scorings that failed.",
            "# TYPE aegis_ai_shadow_errors_total counter",
            f"aegis_ai_shadow_errors_total {c['shadow_errors']}",
            "# HELP aegis_ai_feature_psi PSI of the last 500 model inputs against training, per feature (> 0.25 is a major shift).",
            "# TYPE aegis_ai_feature_psi gauge",
        ]
        for name, value in (monitor.psi_by_feature() if monitor else {}).items():
            lines.append(f'aegis_ai_feature_psi{{feature="{name}"}} {value:.4f}')
        lines += llm_obs.prometheus_lines()
        return "\n".join(lines) + "\n", 200, {"Content-Type": "text/plain; version=0.0.4"}

    @app.get("/llm/traces")
    def llm_traces() -> Any:
        supplied = request.headers.get("X-Internal-Token", "")
        if not hmac.compare_digest(supplied.encode(), token.encode()):
            return jsonify({"error": {"code": "UNAUTHORIZED", "message": "invalid token"}}), 401
        return jsonify(llm_obs.traces())

    return app


# gunicorn entry point (`app:app`); tests call create_app() directly.
app = create_app() if os.environ.get("AI_INTERNAL_TOKEN") else None
