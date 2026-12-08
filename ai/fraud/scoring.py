"""Scoring: a trained model bundle when present, otherwise a transparent heuristic. Returns score, decision, reasons."""
import math
import os

import joblib
import numpy as np
import pandas as pd

from .features import FEATURES, REASON_TEXT, row_features

DEFAULT_THRESHOLDS = {"review": 0.4, "block": 0.8}


def decide(score, thresholds):
    if score >= thresholds["block"]:
        return "block"
    if score >= thresholds["review"]:
        return "review"
    return "allow"


class HeuristicScorer:
    """Used when no trained model is available. Simple, explainable, and deliberately conservative."""

    kind = "heuristic"
    thresholds = DEFAULT_THRESHOLDS

    def score(self, *, amount_rupees, hour, txn_type, attempts_last_hour, old_balance=None, new_balance=None):
        score = min(0.3, math.log10(max(amount_rupees, 1)) / 20)
        reasons = []
        if amount_rupees >= 100_000:
            reasons.append("large amount")
        if hour < 6:
            score += 0.1
            reasons.append("transaction at night")
        if attempts_last_hour >= 8:
            score += 0.45
            reasons.append("very high payment velocity")
        elif attempts_last_hour >= 3:
            score += 0.15
            reasons.append("elevated payment velocity")
        if txn_type in ("TRANSFER", "CASH_OUT"):
            score += 0.15
            reasons.append("transfer or cash-out type")
        return min(1.0, score), reasons[:3]


class ModelScorer:
    """Wraps the joblib bundle written by the training notebook: {kind, model, features, thresholds}."""

    def __init__(self, bundle):
        self.kind = bundle["kind"]
        self.model = bundle["model"]
        self.thresholds = bundle.get("thresholds", DEFAULT_THRESHOLDS)
        if list(bundle["features"]) != FEATURES:
            raise ValueError("model was trained with a different feature list; retrain it")

    def score(self, *, amount_rupees, hour, txn_type, attempts_last_hour, old_balance=None, new_balance=None):
        row = row_features(amount_rupees, hour, txn_type, old_balance, new_balance)
        x = pd.DataFrame([row])[FEATURES]  # keep column names: the pipeline was fitted on a DataFrame
        proba = float(self.model.predict_proba(x)[0, 1])
        return proba, self._reasons(x)

    def _reasons(self, x):
        """Top positive contributors: coefficient x scaled value for logistic regression, TreeSHAP values for XGBoost."""
        if self.kind == "logreg":
            scaler, clf = self.model.named_steps["standardscaler"], self.model.named_steps["logisticregression"]
            contrib = clf.coef_[0] * scaler.transform(x)[0]
        else:
            import xgboost as xgb

            contrib = self.model.get_booster().predict(xgb.DMatrix(x.values, feature_names=FEATURES), pred_contribs=True)[0][:-1]
        order = np.argsort(contrib)[::-1]
        return [REASON_TEXT[FEATURES[i]] for i in order[:3] if contrib[i] > 0]


def load_scorer(path):
    """Loads the model bundle if the file exists; otherwise falls back to the heuristic."""
    if path and os.path.exists(path):
        return ModelScorer(joblib.load(path))
    return HeuristicScorer()
