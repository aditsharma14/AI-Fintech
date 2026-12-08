"""Flask scoring service: POST /score (token protected) and GET /health. It only scores; it never acts on payments."""
import hmac
import os

from flask import Flask, jsonify, request
from pydantic import ValidationError

from fraud.scoring import decide, load_scorer
from schemas import ScoreRequest, ScoreResponse


def create_app(token=None, model_path=None):
    app = Flask(__name__)
    token = token if token is not None else os.environ.get("AI_INTERNAL_TOKEN")
    if not token:
        raise RuntimeError("AI_INTERNAL_TOKEN must be set")
    scorer = load_scorer(model_path if model_path is not None else os.environ.get("MODEL_PATH", "model/model.joblib"))

    @app.get("/health")
    def health():
        return jsonify({"status": "ok", "model": scorer.kind})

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
        value, reasons = scorer.score(
            amount_rupees=req.amount / 100,
            hour=req.hourOfDay,
            txn_type=req.txnType,
            attempts_last_hour=req.attemptsLastHour,
            old_balance=None if req.oldBalance is None else req.oldBalance / 100,
            new_balance=None if req.newBalance is None else req.newBalance / 100,
        )
        value = round(min(max(value, 0.0), 1.0), 4)
        return jsonify(ScoreResponse(riskScore=value, decision=decide(value, scorer.thresholds), topReasons=reasons).model_dump())

    return app


# gunicorn entry point (`app:app`); tests call create_app() directly.
app = create_app() if os.environ.get("AI_INTERNAL_TOKEN") else None
