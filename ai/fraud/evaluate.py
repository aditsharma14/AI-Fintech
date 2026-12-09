"""Trains and evaluates LogReg vs XGBoost on the SYNTHETIC merchant-payment data; used by the notebook, the build-time trainer and tests."""
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, precision_recall_curve
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from xgboost import XGBClassifier

from . import merchant

# Cost-based threshold: a missed fraud costs 100x an unnecessary manual review.
COST_FN = 100.0
COST_FP = 1.0


def split(n_train=40000, n_test=20000, fraud_rate=0.02):
    train = merchant.generate(n_train, seed=7, fraud_rate=fraud_rate)
    test = merchant.generate(n_test, seed=8, fraud_rate=fraud_rate)
    return train, test


def make_models(seed=0):
    return {
        "logreg": make_pipeline(StandardScaler(), LogisticRegression(max_iter=1000, class_weight="balanced")),
        "xgboost": XGBClassifier(n_estimators=200, max_depth=4, learning_rate=0.1, subsample=0.9, eval_metric="logloss", random_state=seed, n_jobs=1),
    }


def cost_threshold(y, scores):
    """Threshold minimising COST_FN * missed fraud + COST_FP * flagged legit on the given labelled scores."""
    candidates = np.unique(np.round(scores, 4))
    costs = [COST_FN * np.sum((scores < t) & (y == 1)) + COST_FP * np.sum((scores >= t) & (y == 0)) for t in candidates]
    return float(candidates[int(np.argmin(costs))])


def block_threshold(y, scores, min_precision=0.9):
    """Lowest score at which precision is at least `min_precision` (what we are willing to auto-flag as 'block')."""
    precision, _, thresholds = precision_recall_curve(y, scores)
    ok = np.where(precision[:-1] >= min_precision)[0]
    return float(thresholds[ok[0]]) if len(ok) else 0.99


def evaluate(train, test, seed=0):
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
