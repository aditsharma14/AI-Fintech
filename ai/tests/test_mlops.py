"""A1: serving choice by shifted-data robustness, the model registry, PSI drift monitoring and shadow scoring."""

from typing import Any
import json
import logging
import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from app import create_app  # noqa: E402
from fraud import merchant  # noqa: E402
from fraud.drift import DriftMonitor, psi, reference_distribution  # noqa: E402
from fraud.mlops import select_model  # noqa: E402
from scripts import train_merchant  # noqa: E402

TOKEN = "t0ken"


@pytest.fixture(scope="module")
def trained(tmp_path_factory: Any) -> Any:
    out = tmp_path_factory.mktemp("trained")
    train_merchant.main(str(out))
    return out


def test_selection_follows_the_shifted_holdout_not_the_in_distribution_score() -> None:
    metrics = {"logreg": {"pr_auc": 0.80}, "xgboost": {"pr_auc": 0.83}}
    shifted = {"logreg": {"pr_auc_shifted": 0.72}, "xgboost": {"pr_auc_shifted": 0.57}}
    assert select_model(metrics, shifted) == "logreg"  # xgboost wins in-distribution, loses under shift


def test_registry_describes_the_serving_model_and_the_candidate(trained: Any) -> None:
    registry = json.load(open(trained / "model" / "registry.json"))
    report = json.load(open(trained / "reports" / "merchant_fraud_eval.json"))
    assert registry["serving"]["kind"] == select_model(report["metrics"], report["shifted"])
    assert registry["serving"]["kind"] == "logreg"  # recorded: the shifted evaluation decides (D45)
    assert registry["serving"]["version"] == report["version"]
    for entry in (registry["serving"], registry["candidate"]):
        assert len(entry["data_hash"]) == 64
        assert entry["metrics"]["pr_auc"] > 0 and entry["shifted"]["pr_auc_shifted"] > 0
        assert set(entry["thresholds"]) == {"review", "block"}
    assert registry["serving"]["kind"] != registry["candidate"]["kind"]
    assert registry["serving"]["data_hash"] == registry["candidate"]["data_hash"]


def test_registry_is_reproducible(trained: Any, tmp_path: Any) -> None:
    train_merchant.main(str(tmp_path))
    assert json.load(open(tmp_path / "model" / "registry.json")) == json.load(open(trained / "model" / "registry.json"))


def test_psi_is_near_zero_for_the_same_distribution_and_large_for_a_shifted_one() -> None:
    rng = np.random.default_rng(0)
    ref = reference_distribution({"x": rng.normal(0, 1, 20000)})["x"]
    assert psi(ref, rng.normal(0, 1, 5000)) < 0.05
    assert psi(ref, rng.normal(2, 1, 5000)) > 0.25
    assert psi(ref, np.full(500, 100.0)) > 0.25  # everything outside the training range is also drift


def test_drift_monitor_reports_per_feature_psi_over_a_window() -> None:
    rng = np.random.default_rng(1)
    ref = reference_distribution({"a": rng.normal(0, 1, 5000), "b": rng.normal(0, 1, 5000)})
    monitor = DriftMonitor(ref, window=300, min_samples=100)
    assert monitor.psi_by_feature() == {}  # too few samples to say anything
    for _ in range(300):
        monitor.observe({"a": rng.normal(0, 1), "b": rng.normal(3, 1)})
    result = monitor.psi_by_feature()
    assert result["a"] < 0.1 and result["b"] > 0.25
    for _ in range(300):  # the window forgets old traffic
        monitor.observe({"a": rng.normal(0, 1), "b": rng.normal(0, 1)})
    assert monitor.psi_by_feature()["b"] < 0.1


def _payload(**over: Any) -> Any:
    base = {"amount": 50000, "hourOfDay": 14, "amountToMedianRatio": 1.0, "merchantVelocity1h": 2, "tokenVelocity1h": 1, "ipVelocity1h": 1, "newDevice": False}
    return {**base, **over}


def _client(trained: Any, **kw: Any) -> Any:
    app = create_app(token=TOKEN, model_path=str(trained / "model" / "model.joblib"), **kw)
    return app.test_client()


def _scrape(client: Any) -> Any:
    res = client.get("/metrics", headers={"X-Internal-Token": TOKEN})
    assert res.status_code == 200
    return res.get_data(as_text=True)


def test_metrics_endpoint_is_protected(trained: Any) -> None:
    assert _client(trained).get("/metrics").status_code == 401


def test_scrape_token_reads_metrics_but_cannot_score(trained: Any) -> None:
    c = create_app(token=TOKEN, model_path=str(trained / "model" / "model.joblib"), metrics_token="scrape").test_client()
    assert c.get("/metrics", headers={"Authorization": "Bearer scrape"}).status_code == 200
    assert c.get("/metrics", headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert c.post("/score", json=_payload(), headers={"Authorization": "Bearer scrape"}).status_code == 401


def test_psi_gauge_is_low_for_training_like_traffic_and_high_for_drifted_traffic(trained: Any) -> None:
    train = merchant.generate(400, seed=21)
    c = _client(trained)
    for r in train.itertuples(index=False):
        res = c.post(
            "/score",
            json=_payload(
                amount=int(r.amount_rupees * 100),
                hourOfDay=int(r.hour),
                amountToMedianRatio=float(r.amount_to_median),
                merchantVelocity1h=int(r.merchant_velocity),
                tokenVelocity1h=int(r.token_velocity),
                ipVelocity1h=int(r.ip_velocity),
                newDevice=bool(r.new_device),
            ),
            headers={"X-Internal-Token": TOKEN},
        )
        assert res.status_code == 200
    calm = {line.split()[0]: float(line.split()[1]) for line in _scrape(c).splitlines() if line.startswith("aegis_ai_feature_psi{")}
    assert calm and max(calm.values()) < 0.25

    drifted = _client(trained)
    for _ in range(400):
        drifted.post(
            "/score",
            json=_payload(amount=9_000_000, hourOfDay=3, amountToMedianRatio=40.0, merchantVelocity1h=30, tokenVelocity1h=12, ipVelocity1h=12, newDevice=True),
            headers={"X-Internal-Token": TOKEN},
        )
    hot = {line.split()[0]: float(line.split()[1]) for line in _scrape(drifted).splitlines() if line.startswith("aegis_ai_feature_psi{")}
    assert max(hot.values()) > 0.25
    text = _scrape(drifted)
    assert "aegis_ai_scored_total 400" in text and 'aegis_ai_model_info{version="' in text


def test_shadow_scores_with_the_candidate_logs_both_and_never_changes_the_answer(trained: Any, caplog: Any) -> None:
    plain = _client(trained)
    shadowed = _client(trained, shadow_model_path=str(trained / "model" / "candidate.joblib"))
    body = _payload(amount=9_000_000, hourOfDay=3, amountToMedianRatio=40.0, merchantVelocity1h=30, newDevice=True)
    with caplog.at_level(logging.INFO, logger="aegis.ai"):
        a = plain.post("/score", json=body, headers={"X-Internal-Token": TOKEN}).get_json()
        b = shadowed.post("/score", json=body, headers={"X-Internal-Token": TOKEN}).get_json()
    assert a == b
    line = next(r.getMessage() for r in caplog.records if "shadow" in r.getMessage())
    assert "live=" in line and "candidate=" in line and "live_version=" in line and "candidate_version=" in line
    assert "aegis_ai_shadow_scored_total 1" in _scrape(shadowed)


def test_a_broken_shadow_model_never_breaks_scoring(trained: Any, tmp_path: Any) -> None:
    bad = tmp_path / "bad.joblib"
    bad.write_bytes(b"not a model")
    with pytest.raises(Exception):
        _client(trained, shadow_model_path=str(bad))  # refuses to start with a corrupt candidate, not at request time
