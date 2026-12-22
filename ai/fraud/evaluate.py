"""Trains and evaluates LogReg vs XGBoost on the SYNTHETIC merchant-payment data; used by the notebook, the build-time trainer and tests."""

from typing import Any
import hashlib
import json

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, precision_recall_curve
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from xgboost.sklearn import XGBClassifier

from . import merchant

# Cost-based threshold: a missed fraud costs 100x an unnecessary manual review.
COST_FN = 100.0
COST_FP = 1.0


def split(n_train: int = 40000, n_test: int = 20000, fraud_rate: float = 0.02) -> Any:
    train = merchant.generate(n_train, seed=7, fraud_rate=fraud_rate)
    test = merchant.generate(n_test, seed=8, fraud_rate=fraud_rate)
    return train, test


def make_models(seed: int = 0) -> Any:
    return {
        "logreg": make_pipeline(StandardScaler(), LogisticRegression(max_iter=1000, class_weight="balanced")),
        "xgboost": XGBClassifier(n_estimators=200, max_depth=4, learning_rate=0.1, subsample=0.9, eval_metric="logloss", random_state=seed, n_jobs=1),
    }


def cost_threshold(y: Any, scores: Any) -> Any:
    """Threshold minimising COST_FN * missed fraud + COST_FP * flagged legit on the given labelled scores."""
    candidates = np.unique(np.round(scores, 4))
    costs = [COST_FN * np.sum((scores < t) & (y == 1)) + COST_FP * np.sum((scores >= t) & (y == 0)) for t in candidates]
    return float(candidates[int(np.argmin(costs))])


def block_threshold(y: Any, scores: Any, min_precision: float = 0.9) -> Any:
    """Lowest score at which precision is at least `min_precision` (what we are willing to auto-flag as 'block')."""
    precision, _, thresholds = precision_recall_curve(y, scores)
    ok = np.where(precision[:-1] >= min_precision)[0]
    return float(thresholds[ok[0]]) if len(ok) else 0.99


def evaluate(train: Any, test: Any, seed: int = 0) -> Any:
    """Returns {name: metrics} plus the fitted models; the cost threshold is chosen on a validation slice of train, never on test."""
    cut = int(len(train) * 0.8)
    fit_df, val_df = train.iloc[:cut], train.iloc[cut:]
    xf, xv, xt = (merchant.build_frame(d) for d in (fit_df, val_df, test))
    out, fitted = {}, {}
    for name, model in make_models(seed).items():
        model.fit(xf, fit_df["is_fraud"])
        val_scores = model.predict_proba(xv)[:, 1]
        thr, blk = cost_threshold(val_df["is_fraud"].to_numpy(), val_scores), block_threshold(val_df["is_fraud"].to_numpy(), val_scores)
        s = model.predict_proba(xt)[:, 1]
        y = test["is_fraud"].to_numpy()
        flagged = s >= thr
        tp = int(np.sum(flagged & (y == 1)))
        out[name] = {
            "pr_auc": float(average_precision_score(y, s)),
            "baseline_pr_auc": float(y.mean()),
            "review_threshold": thr,
            "block_threshold": blk,
            "precision_at_threshold": tp / max(int(flagged.sum()), 1),
            "recall_at_threshold": tp / max(int(y.sum()), 1),
            "flagged_share": float(flagged.mean()),
            "test_rows": int(len(y)),
            "test_fraud": int(y.sum()),
        }
        fitted[name] = model
    return out, fitted


def model_version(kind: Any, model: Any) -> Any:
    """Deterministic id of what was trained: schema, kind, feature list, hyperparameters and the generator/feature source."""
    payload = json.dumps({"schema": merchant.SCHEMA, "kind": kind, "features": merchant.FEATURES, "model": repr(model), "generator": merchant.GENERATOR_SOURCE}, sort_keys=True)
    return f"{merchant.SCHEMA}.{kind}.{hashlib.sha256(payload.encode()).hexdigest()[:8]}"


def calibration_report(y: Any, scores: Any, bins: int = 10) -> Any:
    """Reliability curve (equal-width bins), Brier score, the Brier of always predicting the base rate, and expected calibration error."""
    y, scores = np.asarray(y, dtype=float), np.asarray(scores, dtype=float)
    idx = np.minimum((scores * bins).astype(int), bins - 1)
    rows, ece = [], 0.0
    for b in range(bins):
        m = idx == b
        if m.any():
            mean_pred, observed = float(scores[m].mean()), float(y[m].mean())
            rows.append({"bin": b, "count": int(m.sum()), "mean_predicted": mean_pred, "observed_rate": observed})
            ece += m.mean() * abs(mean_pred - observed)
    base = float(y.mean())
    return {"brier": float(np.mean((scores - y) ** 2)), "brier_baseline": base * (1 - base), "ece": float(ece), "bins": rows}


def shift_report(models: Any, metrics: Any, shifted: Any) -> Any:
    """Scores the already-trained models on the shifted holdout at the thresholds chosen in-distribution (no re-tuning)."""
    x, y = merchant.build_frame(shifted), shifted["is_fraud"].to_numpy()
    probe = merchant.is_probe(shifted).to_numpy() & (y == 1)
    old = (y == 1) & ~probe
    out = {}
    for name, model in models.items():
        s = model.predict_proba(x)[:, 1]
        thr = metrics[name]["review_threshold"]
        flagged = s >= thr
        tp = int(np.sum(flagged & (y == 1)))
        pr = float(average_precision_score(y, s))
        out[name] = {
            "threshold_used": thr,
            "pr_auc_in_distribution": metrics[name]["pr_auc"],
            "pr_auc_shifted": pr,
            "pr_auc_drop": metrics[name]["pr_auc"] - pr,
            "baseline_pr_auc_shifted": float(y.mean()),
            "precision_shifted": tp / max(int(flagged.sum()), 1),
            "recall_shifted": tp / max(int(y.sum()), 1),
            "recall_on_new_attack": float(np.sum(flagged & probe) / max(probe.sum(), 1)),
            "recall_on_known_attacks": float(np.sum(flagged & old) / max(old.sum(), 1)),
            "new_attack_rows": int(probe.sum()),
            "calibration_shifted": calibration_report(y, s),
        }
    return out
