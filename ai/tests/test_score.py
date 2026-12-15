"""Contract tests for the Flask service: auth, validation, response shape, and model vs heuristic scoring."""

from typing import Any
import joblib
import pytest
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from app import create_app
from fraud.data import synthetic_paysim
from fraud.features import FEATURES, build_frame

TOKEN = "test-internal-token"
OK_BODY = {"amount": 49900, "hourOfDay": 14, "attemptsLastHour": 0}


@pytest.fixture()
def client() -> Any:
    return create_app(token=TOKEN, model_path="does-not-exist.joblib").test_client()


def post(client: Any, body: Any, token: Any = TOKEN) -> Any:
    headers = {"X-Internal-Token": token} if token is not None else {}
    return client.post("/score", json=body, headers=headers)


def test_health_is_open_and_reports_model_kind(client: Any) -> None:
    res = client.get("/health")
    assert res.status_code == 200
    assert res.get_json() == {"status": "ok", "model": "heuristic", "modelVersion": "heuristic-v1"}


def test_score_returns_the_contract_shape(client: Any) -> None:
    res = post(client, OK_BODY)
    assert res.status_code == 200
    body = res.get_json()
    assert set(body) == {"riskScore", "decision", "topReasons", "modelVersion"}
    assert 0 <= body["riskScore"] <= 1
    assert body["decision"] in ("allow", "review", "block")
    assert isinstance(body["topReasons"], list)


@pytest.mark.parametrize("token", [None, "", "wrong"])
def test_missing_or_wrong_token_is_401(client: Any, token: Any) -> None:
    res = post(client, OK_BODY, token=token)
    assert res.status_code == 401
    assert res.get_json()["error"]["code"] == "UNAUTHORIZED"


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"amount": 0, "hourOfDay": 1},
        {"amount": -5, "hourOfDay": 1},
        {"amount": 100.5, "hourOfDay": 1},  # money must be integer paise
        {"amount": 100, "hourOfDay": 24},
        {"amount": 100, "hourOfDay": 1, "txnType": "BOGUS"},
        {"amount": 100, "hourOfDay": 1, "unexpected": True},
    ],
)
def test_invalid_input_is_400(client: Any, body: Any) -> None:
    res = post(client, body)
    assert res.status_code == 400
    assert res.get_json()["error"]["code"] == "VALIDATION_ERROR"


def test_heuristic_flags_high_velocity_and_night_as_review_or_block(client: Any) -> None:
    calm = post(client, {"amount": 49900, "hourOfDay": 14, "attemptsLastHour": 0}).get_json()
    busy = post(client, {"amount": 49900, "hourOfDay": 3, "attemptsLastHour": 9}).get_json()
    assert calm["decision"] == "allow"
    assert busy["riskScore"] > calm["riskScore"]
    assert busy["decision"] in ("review", "block")
    assert "very high payment velocity" in busy["topReasons"]


def test_service_refuses_to_start_without_a_token() -> None:
    with pytest.raises(RuntimeError):
        create_app(token="", model_path="x")


@pytest.fixture()
def model_path(tmp_path: Any) -> Any:
    """A tiny logistic-regression bundle trained on the synthetic stand-in, in the notebook's save format."""
    df = synthetic_paysim(n=20_000, seed=1)
    x, y = build_frame(df), df["isFraud"]
    pipe = make_pipeline(StandardScaler(), LogisticRegression(max_iter=300, class_weight="balanced")).fit(x, y)
    path = tmp_path / "model.joblib"
    joblib.dump({"kind": "logreg", "model": pipe, "features": FEATURES, "thresholds": {"review": 0.5, "block": 0.9}}, path)
    return str(path)


def test_trained_model_is_used_and_explains_its_score(model_path: Any) -> None:
    client = create_app(token=TOKEN, model_path=model_path).test_client()
    assert client.get("/health").get_json()["model"] == "logreg"
    risky = post(client, {"amount": 90_000_000, "hourOfDay": 2, "txnType": "TRANSFER", "oldBalance": 90_000_000, "newBalance": 0}).get_json()
    plain = post(client, {"amount": 49900, "hourOfDay": 14, "txnType": "PAYMENT"}).get_json()
    assert risky["riskScore"] > plain["riskScore"]
    assert len(risky["topReasons"]) >= 1


def test_model_with_mismatched_features_is_rejected(tmp_path: Any) -> None:
    path = tmp_path / "bad.joblib"
    joblib.dump({"kind": "logreg", "model": object(), "features": ["only_one"]}, path)
    with pytest.raises(ValueError):
        create_app(token=TOKEN, model_path=str(path))


TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"


def test_continues_an_incoming_w3c_trace_and_echoes_the_trace_id(client: Any) -> None:
    res = client.post("/score", json=OK_BODY, headers={"X-Internal-Token": TOKEN, "traceparent": f"00-{TRACE}-00f067aa0ba902b7-01"})
    assert res.status_code == 200
    assert res.headers["X-Trace-Id"] == TRACE


@pytest.mark.parametrize("bad", ["", "garbage", f"00-{'0' * 32}-00f067aa0ba902b7-01", f"00-{TRACE}-{'0' * 16}-01"])
def test_ignores_malformed_traceparent_and_starts_a_new_trace(client: Any, bad: Any) -> None:
    res = client.post("/score", json=OK_BODY, headers={"X-Internal-Token": TOKEN, "traceparent": bad})
    trace_id = res.headers["X-Trace-Id"]
    assert len(trace_id) == 32 and trace_id != TRACE


def test_health_is_traced_too(client: Any) -> None:
    assert len(client.get("/health").headers["X-Trace-Id"]) == 32
