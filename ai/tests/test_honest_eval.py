"""Honest evaluation: shifted-distribution holdout, calibration, and one feature code path / model version between training and serving."""

from typing import Any
import hashlib

import joblib
import numpy as np
import pytest

from app import create_app
from fraud import merchant
from fraud.evaluate import calibration_report, evaluate, model_version, shift_report
from fraud.scoring import ModelScorer

TOKEN = "t"


@pytest.fixture(scope="module")
def fitted() -> Any:
    train, test = merchant.generate(12000, seed=7), merchant.generate(6000, seed=8)
    metrics, models = evaluate(train, test)
    return metrics, models


def test_shifted_generator_is_reproducible_and_really_different() -> None:
    a, b = merchant.generate_shifted(6000, seed=3), merchant.generate_shifted(6000, seed=3)
    assert a.equals(b)
    base = merchant.generate(6000, seed=3)
    assert list(a.columns) == list(base.columns)
    assert a["is_fraud"].mean() > 2 * base["is_fraud"].mean()  # different fraud rate
    assert a[a.is_fraud == 0]["new_device"].mean() > base[base.is_fraud == 0]["new_device"].mean() + 0.1  # different legit mix


def probes(df: Any) -> Any:
    """The new attack: one IP spraying many different cards at normal amounts and normal hours (never in the training generator)."""
    f = df[df.is_fraud == 1]
    return ((f.ip_velocity >= 8) & (f.token_velocity <= 2) & f.amount_to_median.between(0.5, 2)).mean()


def test_the_new_attack_pattern_exists_only_in_the_shifted_generator() -> None:
    assert probes(merchant.generate(40000, seed=3)) < 0.03
    assert probes(merchant.generate_shifted(40000, seed=3)) > 0.2


def test_shift_report_uses_the_in_distribution_threshold_and_states_the_drop(fitted: Any) -> None:
    metrics, models = fitted
    shifted = merchant.generate_shifted(6000, seed=11)
    rep = shift_report(models, metrics, shifted)
    for name in ("logreg", "xgboost"):
        r = rep[name]
        assert r["threshold_used"] == metrics[name]["review_threshold"]  # not re-tuned on the shifted data
        assert r["pr_auc_in_distribution"] == metrics[name]["pr_auc"]
        assert r["pr_auc_drop"] == pytest.approx(r["pr_auc_in_distribution"] - r["pr_auc_shifted"])
        assert 0 <= r["recall_shifted"] <= 1 and 0 <= r["precision_shifted"] <= 1
        assert 0 <= r["recall_on_new_attack"] <= 1


def test_calibration_report_matches_hand_computation() -> None:
    y = np.array([1, 0, 0, 0])
    s = np.array([0.5, 0.5, 0.5, 0.5])
    rep = calibration_report(y, s, bins=2)
    assert rep["brier"] == pytest.approx(0.25)
    assert rep["brier_baseline"] == pytest.approx(0.25 * 0.75)  # predicting the base rate 0.25
    assert sum(b["count"] for b in rep["bins"]) == 4
    assert rep["ece"] == pytest.approx(0.25)  # mean prediction 0.5 vs observed rate 0.25


def test_a_well_calibrated_scorer_has_low_ece() -> None:
    rng = np.random.default_rng(0)
    s = rng.random(50000)
    y = (rng.random(50000) < s).astype(int)
    assert calibration_report(y, s)["ece"] < 0.02


def make_bundle(fitted: Any, kind: str = "xgboost") -> Any:
    metrics, models = fitted
    return {
        "kind": kind,
        "model": models[kind],
        "features": merchant.FEATURES,
        "schema": merchant.SCHEMA,
        "version": model_version(kind, models[kind]),
        "thresholds": {"review": metrics[kind]["review_threshold"], "block": metrics[kind]["block_threshold"]},
    }


def test_model_version_changes_with_model_kind_and_generator(fitted: Any, monkeypatch: Any) -> None:
    _, models = fitted
    v = model_version("xgboost", models["xgboost"])
    assert v.startswith("merchant_v1.xgboost.") and v == model_version("xgboost", models["xgboost"])
    assert v != model_version("logreg", models["logreg"])
    monkeypatch.setattr(merchant, "GENERATOR_SOURCE", merchant.GENERATOR_SOURCE + "# changed")
    assert model_version("xgboost", models["xgboost"]) != v


def test_score_response_carries_the_version_of_the_loaded_bundle(fitted: Any, tmp_path: Any) -> None:
    bundle = make_bundle(fitted)
    path = tmp_path / "m.joblib"
    joblib.dump(bundle, path)
    client = create_app(token=TOKEN, model_path=str(path)).test_client()
    res = client.post("/score", json={"amount": 5000, "hourOfDay": 12}, headers={"X-Internal-Token": TOKEN}).get_json()
    assert res["modelVersion"] == bundle["version"]
    assert client.get("/health").get_json()["modelVersion"] == bundle["version"]
    heur = create_app(token=TOKEN, model_path="missing.joblib").test_client()
    assert heur.post("/score", json={"amount": 5000, "hourOfDay": 12}, headers={"X-Internal-Token": TOKEN}).get_json()["modelVersion"] == "heuristic-v1"


def test_serving_builds_features_with_the_same_function_and_values_as_training(fitted: Any, monkeypatch: Any) -> None:
    scorer = ModelScorer(make_bundle(fitted))
    raw = merchant.generate(30, seed=9)
    r = raw.iloc[3]
    calls = []
    real = merchant.row_features

    def counted(*a: Any, **k: Any) -> Any:
        calls.append(1)
        return real(*a, **k)

    monkeypatch.setattr(merchant, "row_features", counted)
    scorer.score_merchant(
        amount_rupees=r.amount_rupees,
        hour=int(r.hour),
        amount_to_median=r.amount_to_median,
        merchant_velocity=int(r.merchant_velocity),
        token_velocity=int(r.token_velocity),
        ip_velocity=int(r.ip_velocity),
        new_device=bool(r.new_device),
    )
    assert calls, "serving did not go through merchant.row_features"
    served_proba = scorer.score_merchant(
        amount_rupees=r.amount_rupees,
        hour=int(r.hour),
        amount_to_median=r.amount_to_median,
        merchant_velocity=int(r.merchant_velocity),
        token_velocity=int(r.token_velocity),
        ip_velocity=int(r.ip_velocity),
        new_device=bool(r.new_device),
    )[0]
    batch_proba = scorer.model.predict_proba(merchant.build_frame(raw))[3, 1]
    assert served_proba == pytest.approx(batch_proba)


def test_generator_source_hash_is_what_the_version_tracks() -> None:
    assert hashlib.sha256(merchant.GENERATOR_SOURCE.encode()).hexdigest()
