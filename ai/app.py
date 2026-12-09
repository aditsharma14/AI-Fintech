"""Flask scoring service: POST /score (token protected) and GET /health. It only scores; it never acts on payments."""
import hmac
import logging
import os
import re
import secrets

from flask import Flask, jsonify, request
from pydantic import ValidationError

from fraud.scoring import decide, load_scorer
from schemas import ScoreRequest, ScoreResponse

logging.basicConfig(level=logging.INFO)


def _has_merchant_signals(req):
    return any([req.merchantVelocity1h is not None, req.tokenVelocity1h, req.ipVelocity1h, req.amountToMedianRatio != 1.0, req.newDevice])


def create_app(token=None, model_path=None):
    app = Flask(__name__)
    token = token if token is not None else os.environ.get("AI_INTERNAL_TOKEN")
    if not token:
        raise RuntimeError("AI_INTERNAL_TOKEN must be set")
    scorer = load_scorer(model_path if model_path is not None else os.environ.get("MODEL_PATH", "model/model.joblib"))

    log = logging.getLogger("aegis.ai")
    traceparent = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$")

    @app.before_request
    def start_trace():
        # W3C Trace Context: continue the caller's trace (api/worker) so one id follows the payment across services.
        m = traceparent.match(request.headers.get("traceparent", ""))
        valid = m and set(m.group(1)) != {"0"} and set(m.group(2)) != {"0"}
        request.trace_id = m.group(1) if valid else secrets.token_hex(16)

    @app.after_request
    def echo_trace(response):
        response.headers["X-Trace-Id"] = request.trace_id
        log.info("trace_id=%s method=%s path=%s status=%s", request.trace_id, request.method, request.path, response.status_code)
        return response

    @app.get("/health")
    def health():
        return jsonify({"status": "ok", "model": scorer.kind, "modelVersion": scorer.version})

    @app.post("/score")
    def score():
        supplied = request.headers.get("X-Internal-Token", "")
        # Constant-time comparison so the token cannot be guessed byte by byte.
        if not hmac.compare_digest(supplied.encode(), token.encode()):
            return jsonify({"error": {"code": "UNAUTHORIZED", "message": "invalid token"}}), 401
        try:
            req = ScoreRequest.model_validate(request.get_json(silent=True) or {})
        except ValidationError as e:
            msg = "; ".join(f"{'.'.join(map(str, i['loc']))}: {i['msg']}" for i in e.errors())
            return jsonify({"error": {"code": "VALIDATION_ERROR", "message": msg}}), 400
        if scorer.schema == "merchant_v1" or (scorer.schema == "heuristic" and _has_merchant_signals(req)):
            value, reasons = scorer.score_merchant(
                amount_rupees=req.amount / 100,
                hour=req.hourOfDay,
                amount_to_median=req.amountToMedianRatio,
                merchant_velocity=req.merchantVelocity1h if req.merchantVelocity1h is not None else req.attemptsLastHour,
                token_velocity=req.tokenVelocity1h,
                ip_velocity=req.ipVelocity1h,
                new_device=req.newDevice,
            )
        else:
            value, reasons = scorer.score(
                amount_rupees=req.amount / 100,
                hour=req.hourOfDay,
                txn_type=req.txnType,
                attempts_last_hour=req.attemptsLastHour,
                old_balance=None if req.oldBalance is None else req.oldBalance / 100,
                new_balance=None if req.newBalance is None else req.newBalance / 100,
            )
        value = round(min(max(value, 0.0), 1.0), 4)
        return jsonify(ScoreResponse(riskScore=value, decision=decide(value, scorer.thresholds), topReasons=reasons, modelVersion=scorer.version).model_dump())

    return app


# gunicorn entry point (`app:app`); tests call create_app() directly.
app = create_app() if os.environ.get("AI_INTERNAL_TOKEN") else None
