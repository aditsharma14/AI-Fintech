"""Model selection and the registry record for what is served and what shadows it (A1)."""
import hashlib

import pandas as pd


def select_model(metrics, shifted):
    """The model to serve: best PR-AUC on the shifted holdout (the in-distribution score is what flatters a model that
    memorised the generator), ties broken by the in-distribution score."""
    return max(metrics, key=lambda k: (round(shifted[k]["pr_auc_shifted"], 6), metrics[k]["pr_auc"]))


def data_hash(frame):
    """Content hash of the training table, so a registry entry names the exact data it was trained on."""
    return hashlib.sha256(pd.util.hash_pandas_object(frame, index=False).values.tobytes()).hexdigest()


def registry_entry(kind, version, digest, metrics, shifted, thresholds):
    keep = ("pr_auc_shifted", "pr_auc_drop", "recall_on_new_attack", "recall_on_known_attacks")
    return {
        "kind": kind,
        "version": version,
        "data_hash": digest,
        "metrics": {k: metrics[k] for k in ("pr_auc", "baseline_pr_auc", "precision_at_threshold", "recall_at_threshold", "flagged_share")},
        "shifted": {k: shifted[k] for k in keep},
        "thresholds": thresholds,
    }
