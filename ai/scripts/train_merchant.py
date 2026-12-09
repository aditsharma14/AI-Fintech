"""Trains the merchant-payment fraud model on the documented SYNTHETIC generator and writes model/model.joblib plus reports/.
Run at image build time (see Dockerfile) and by the notebook; deterministic given the seeds in fraud/evaluate.py."""
import json
import os
import sys

import joblib

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from fraud import merchant  # noqa: E402
from fraud.evaluate import evaluate, split  # noqa: E402


def main(out_dir="."):
    train, test = split()
    metrics, fitted = evaluate(train, test)
    best = max(metrics, key=lambda k: metrics[k]["pr_auc"])
    bundle = {
        "kind": best,
        "model": fitted[best],
        "features": merchant.FEATURES,
        "schema": merchant.SCHEMA,
        "thresholds": {"review": metrics[best]["review_threshold"], "block": metrics[best]["block_threshold"]},
    }
    os.makedirs(os.path.join(out_dir, "model"), exist_ok=True)
    os.makedirs(os.path.join(out_dir, "reports"), exist_ok=True)
    joblib.dump(bundle, os.path.join(out_dir, "model", "model.joblib"))
    report = {"data": "synthetic (fraud/merchant.py generate)", "selected": best, "metrics": metrics}
    with open(os.path.join(out_dir, "reports", "merchant_fraud_eval.json"), "w") as f:
        json.dump(report, f, indent=2)
    print(f"selected {best}: PR-AUC {metrics[best]['pr_auc']:.3f} (baseline {metrics[best]['baseline_pr_auc']:.3f})")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else ".")
