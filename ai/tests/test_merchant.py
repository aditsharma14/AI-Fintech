"""Merchant-payment fraud model: shared feature code, synthetic generator, evaluation quality, and serving through Flask."""

from typing import Any
import joblib
import numpy as np
import pytest

from app import create_app
from fraud import merchant
from fraud.evaluate import cost_threshold, evaluate
from fraud.scoring import ModelScorer

TOKEN = "t"


@pytest.fixture(scope="module")
def trained(tmp_path_factory: Any) -> Any:
    train, test = merchant.generate(12000, seed=7), merchant.generate(6000, seed=8)
    metrics, fitted = evaluate(train, test)
    best = max(metrics, key=lambda k: metrics[k]["pr_auc"])
    path = tmp_path_factory.mktemp("m") / "model.joblib"
    joblib.dump(
        {
            "kind": best,
            "model": fitted[best],
            "features": merchant.FEATURES,
            "schema": merchant.SCHEMA,
            "thresholds": {"review": metrics[best]["review_threshold"], "block": metrics[best]["block_threshold"]},
        },
        path,
    )
    return metrics, str(path)


def test_generator_is_reproducible_labelled_and_has_the_documented_fraud_rate() -> None:
    a, b = merchant.generate(5000, seed=3), merchant.generate(5000, seed=3)
    assert a.equals(b)
    assert not a.equals(merchant.generate(5000, seed=4))
    assert 0.01 < a["is_fraud"].mean() < 0.035
    assert set(a.columns) >= {"amount_rupees", "hour", "amount_to_median", "merchant_velocity", "token_velocity", "ip_velocity", "new_device", "is_fraud"}


def test_training_frame_and_serving_row_use_the_same_feature_code() -> None:
    raw = merchant.generate(50, seed=5)
    frame = merchant.build_frame(raw)
    assert list(frame.columns) == merchant.FEATURES
    r = raw.iloc[7]
    served = merchant.row_features(r.amount_rupees, int(r.hour), r.amount_to_median, int(r.merchant_velocity), int(r.token_velocity), int(r.ip_velocity), bool(r.new_device))
    assert np.allclose([served[f] for f in merchant.FEATURES], frame.iloc[7].to_numpy())


def test_both_models_beat_the_base_rate_by_a_wide_margin_and_catch_most_fraud(trained: Any) -> None:
    metrics, _ = trained
    assert set(metrics) == {"logreg", "xgboost"}
    for m in metrics.values():
        assert m["pr_auc"] > 10 * m["baseline_pr_auc"]
        assert m["recall_at_threshold"] > 0.6
        assert 0 < m["review_threshold"] < m["block_threshold"] <= 1


def test_the_cost_threshold_is_chosen_to_minimise_cost_not_accuracy() -> None:
    y = np.array([1] * 5 + [0] * 95)
    scores = np.concatenate([np.linspace(0.4, 0.9, 5), np.linspace(0.0, 0.5, 95)])
    thr = cost_threshold(y, scores)
    assert thr <= 0.4  # missing a fraud costs 100x a review, so it flags low enough to catch all five


def test_flask_serves_the_merchant_model_and_explains_card_testing(trained: Any) -> None:
    _, path = trained
    client = create_app(token=TOKEN, model_path=path).test_client()
    body = {"amount": 12000, "hourOfDay": 3, "attemptsLastHour": 4, "merchantVelocity1h": 4, "tokenVelocity1h": 9, "ipVelocity1h": 10, "amountToMedianRatio": 0.15, "newDevice": True}
    res = client.post("/score", json=body, headers={"X-Internal-Token": TOKEN}).get_json()
    assert res["decision"] in ("review", "block") and res["riskScore"] > 0.5
    assert res["topReasons"] and all(isinstance(r, str) for r in res["topReasons"])
    calm = client.post("/score", json={"amount": 80000, "hourOfDay": 14, "merchantVelocity1h": 3}, headers={"X-Internal-Token": TOKEN}).get_json()
    assert calm["decision"] == "allow" and calm["riskScore"] < res["riskScore"]


def test_legacy_requests_still_work_without_the_new_fields() -> None:
    client = create_app(token=TOKEN, model_path="missing.joblib").test_client()
    res = client.post("/score", json={"amount": 49900, "hourOfDay": 14, "attemptsLastHour": 0}, headers={"X-Internal-Token": TOKEN})
    assert res.status_code == 200


def test_heuristic_fallback_understands_merchant_signals() -> None:
    client = create_app(token=TOKEN, model_path="missing.joblib").test_client()
    res = client.post("/score", json={"amount": 10000, "hourOfDay": 2, "tokenVelocity1h": 8, "ipVelocity1h": 9, "newDevice": True}, headers={"X-Internal-Token": TOKEN}).get_json()
    assert res["decision"] in ("review", "block")
    assert any("card token" in r or "IP" in r for r in res["topReasons"])


@pytest.mark.parametrize("bad", [{"tokenVelocity1h": -1}, {"amountToMedianRatio": 0}, {"newDevice": "maybe"}])
def test_invalid_merchant_signals_are_400(bad: Any) -> None:
    client = create_app(token=TOKEN, model_path="missing.joblib").test_client()
    res = client.post("/score", json={"amount": 100, "hourOfDay": 1, **bad}, headers={"X-Internal-Token": TOKEN})
    assert res.status_code == 400


def test_a_model_bundle_with_the_wrong_feature_list_is_rejected(trained: Any, tmp_path: Any) -> None:
    bundle = joblib.load(trained[1])
    bundle["features"] = bundle["features"][:-1]
    with pytest.raises(ValueError):
        ModelScorer(bundle)
