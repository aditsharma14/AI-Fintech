"""Feature engineering shared by training (notebooks) and serving (Flask) so they can never drift apart."""

from typing import Any
import math

import pandas as pd

TXN_TYPES = ["CASH_IN", "CASH_OUT", "DEBIT", "PAYMENT", "TRANSFER"]
FEATURES = [
    "log_amount",
    "hour",
    "is_night",
    *[f"type_{t}" for t in TXN_TYPES],
    "balance_error_orig",
]

# Human-readable text for each feature, used when explaining a score.
REASON_TEXT = {
    "log_amount": "unusually large amount",
    "hour": "time of day",
    "is_night": "transaction at night",
    "type_TRANSFER": "transfer-type transaction",
    "type_CASH_OUT": "cash-out-type transaction",
    "type_PAYMENT": "payment-type transaction",
    "type_CASH_IN": "cash-in-type transaction",
    "type_DEBIT": "debit-type transaction",
    "balance_error_orig": "sender balance does not add up",
}


def row_features(amount: Any, hour: Any, txn_type: str = "PAYMENT", old_balance: Any = None, new_balance: Any = None) -> Any:
    """Features for one transaction. `amount` is in currency units (rupees); balances are optional.

    Without balances the balance error is 0: the service cannot know them for a merchant payment.
    """
    balance_error = 0.0
    if old_balance is not None and new_balance is not None:
        balance_error = new_balance + amount - old_balance
    row = {
        "log_amount": math.log1p(amount),
        "hour": float(hour),
        "is_night": 1.0 if hour < 6 else 0.0,
        "balance_error_orig": float(balance_error),
    }
    for t in TXN_TYPES:
        row[f"type_{t}"] = 1.0 if t == txn_type else 0.0
    return row


def build_frame(df: Any) -> Any:
    """Vectorised features for a PaySim-shaped DataFrame (columns step, type, amount, oldbalanceOrg, newbalanceOrig)."""
    out = pd.DataFrame(index=df.index)
    out["log_amount"] = (df["amount"]).map(math.log1p)
    out["hour"] = (df["step"] % 24).astype(float)
    out["is_night"] = (out["hour"] < 6).astype(float)
    for t in TXN_TYPES:
        out[f"type_{t}"] = (df["type"] == t).astype(float)
    out["balance_error_orig"] = df["newbalanceOrig"] + df["amount"] - df["oldbalanceOrg"]
    return out[FEATURES]
