"""Trains the merchant-payment fraud model on the documented SYNTHETIC generator and writes model/model.joblib plus reports/.
Run at image build time (see Dockerfile) and by the notebook; deterministic given the seeds in fraud/evaluate.py."""

from typing import Any
import json
import os
import sys

import joblib

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from fraud import merchant  # noqa: E402
from fraud.drift import reference_distribution  # noqa: E402
from fraud.evaluate import calibration_report, evaluate, model_version, shift_report, split  # noqa: E402
from fraud.mlops import data_hash, registry_entry, select_model  # noqa: E402


def main(out_dir: str = ".") -> None:
    train, test = split()
    metrics, fitted = evaluate(train, test)
    shifted = merchant.generate_shifted(20000, seed=11)
    shift = shift_report(fitted, metrics, shifted)
    best = select_model(metrics, shift)  # D45: the shifted holdout decides what is served
    other = next(k for k in metrics if k != best)
    reference = reference_distribution({c: merchant.build_frame(train)[c].to_numpy() for c in merchant.FEATURES})

    def bundle_for(kind: Any) -> Any:
        return {
            "kind": kind,
            "model": fitted[kind],
            "features": merchant.FEATURES,
            "schema": merchant.SCHEMA,
            "version": model_version(kind, fitted[kind]),
            "thresholds": {"review": metrics[kind]["review_threshold"], "block": metrics[kind]["block_threshold"]},
            "reference": reference,
        }

    bundle, candidate = bundle_for(best), bundle_for(other)
    os.makedirs(os.path.join(out_dir, "model"), exist_ok=True)
    os.makedirs(os.path.join(out_dir, "reports"), exist_ok=True)
    joblib.dump(bundle, os.path.join(out_dir, "model", "model.joblib"))
    joblib.dump(candidate, os.path.join(out_dir, "model", "candidate.joblib"))
    digest = data_hash(train)
    registry = {
        "schema": merchant.SCHEMA,
        "selection": "highest PR-AUC on the shifted holdout (D45)",
        "serving": registry_entry(best, bundle["version"], digest, metrics[best], shift[best], bundle["thresholds"]),
        "candidate": registry_entry(other, candidate["version"], digest, metrics[other], shift[other], candidate["thresholds"]),
    }
    with open(os.path.join(out_dir, "model", "registry.json"), "w") as f:
        json.dump(registry, f, indent=2, sort_keys=True)
    y_test = test["is_fraud"].to_numpy()
    report = {
        "data": "synthetic (fraud/merchant.py generate); shifted holdout: generate_shifted",
        "selected": best,
        "version": bundle["version"],
        "metrics": metrics,
        "shifted": shift,
        "calibration_in_distribution": {k: calibration_report(y_test, m.predict_proba(merchant.build_frame(test))[:, 1]) for k, m in fitted.items()},
    }
    with open(os.path.join(out_dir, "reports", "merchant_fraud_eval.json"), "w") as f:
        json.dump(report, f, indent=2)
    print(f"selected {best}: PR-AUC {metrics[best]['pr_auc']:.3f} (baseline {metrics[best]['baseline_pr_auc']:.3f})")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else ".")
