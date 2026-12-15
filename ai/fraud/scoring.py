"""Scoring: a trained model bundle when present, otherwise a transparent heuristic. Returns score, decision, reasons."""

from typing import Any
import math
import os

import joblib
import numpy as np
import pandas as pd

from . import merchant
from .features import FEATURES, REASON_TEXT, row_features

DEFAULT_THRESHOLDS = {"review": 0.4, "block": 0.8}


def decide(score: Any, thresholds: Any) -> Any:
    if score >= thresholds["block"]:
        return "block"
    if score >= thresholds["review"]:
        return "review"
    return "allow"


class HeuristicScorer:
    """Used when no trained model is available. Simple, explainable, and deliberately conservative."""

    kind = "heuristic"
    schema = "heuristic"
    version = "heuristic-v1"
    thresholds = DEFAULT_THRESHOLDS

    def score_merchant(self, *, amount_rupees: Any, hour: Any, amount_to_median: Any, merchant_velocity: Any, token_velocity: Any, ip_velocity: Any, new_device: Any) -> Any:
        """Same inputs as the trained merchant model, scored by transparent rules (used when no model file is present)."""
        score = 0.02
        reasons = []
        if amount_to_median >= 5:
            score += 0.35
            reasons.append(merchant.REASON_TEXT["log_amount_to_median"])
        if token_velocity >= 4:
            score += 0.35
            reasons.append(merchant.REASON_TEXT["token_velocity_1h"])
        if ip_velocity >= 5:
            score += 0.2
            reasons.append(merchant.REASON_TEXT["ip_velocity_1h"])
        if merchant_velocity >= 15:
            score += 0.35
            reasons.append(merchant.REASON_TEXT["merchant_velocity_1h"])
        if new_device and hour < 6:
            score += 0.15
            reasons.append(merchant.REASON_TEXT["new_device"])
        return min(1.0, score), reasons[:3]

    def score(self, *, amount_rupees: Any, hour: Any, txn_type: Any, attempts_last_hour: Any, old_balance: Any = None, new_balance: Any = None) -> Any:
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

    def __init__(self, bundle: Any) -> None:
        self.kind = bundle["kind"]
        self.model = bundle["model"]
        self.thresholds = bundle.get("thresholds", DEFAULT_THRESHOLDS)
        self.reference = bundle.get("reference")  # training-time feature distribution, for drift monitoring
        self.schema = bundle.get("schema", "paysim_v1")
        self.version = bundle.get("version", f"{self.schema}.{self.kind}.unversioned")
        self.features = merchant.FEATURES if self.schema == merchant.SCHEMA else FEATURES
        self.reason_text = merchant.REASON_TEXT if self.schema == merchant.SCHEMA else REASON_TEXT
        if list(bundle["features"]) != self.features:
            raise ValueError("model was trained with a different feature list; retrain it")

    def score(self, *, amount_rupees: Any, hour: Any, txn_type: Any, attempts_last_hour: Any, old_balance: Any = None, new_balance: Any = None) -> Any:
        row = row_features(amount_rupees, hour, txn_type, old_balance, new_balance)
        x = pd.DataFrame([row])[FEATURES]  # keep column names: the pipeline was fitted on a DataFrame
        proba = float(self.model.predict_proba(x)[0, 1])
        return proba, self._reasons(x)

    def score_merchant(self, *, amount_rupees: Any, hour: Any, amount_to_median: Any, merchant_velocity: Any, token_velocity: Any, ip_velocity: Any, new_device: Any) -> Any:
        row = merchant.row_features(amount_rupees, hour, amount_to_median, merchant_velocity, token_velocity, ip_velocity, new_device)
        x = pd.DataFrame([row])[self.features]
        return float(self.model.predict_proba(x)[0, 1]), self._reasons(x)

    def _reasons(self, x: Any) -> Any:
        """Top positive contributors: coefficient x scaled value for logistic regression, TreeSHAP values for XGBoost."""
        if self.kind == "logreg":
            scaler, clf = self.model.named_steps["standardscaler"], self.model.named_steps["logisticregression"]
            contrib = clf.coef_[0] * scaler.transform(x)[0]
        else:
            import xgboost as xgb

            contrib = self.model.get_booster().predict(xgb.DMatrix(x.values, feature_names=self.features), pred_contribs=True)[0][:-1]
        order = np.argsort(contrib)[::-1]
        reasons = []
        for i in order[:3]:
            text = self.reason_text[self.features[i]]
            if contrib[i] > 0 and text not in reasons:
                reasons.append(text)
        return reasons


def load_scorer(path: Any) -> Any:
    """Loads the model bundle if the file exists; otherwise falls back to the heuristic."""
    if path and os.path.exists(path):
        return ModelScorer(joblib.load(path))
    return HeuristicScorer()
