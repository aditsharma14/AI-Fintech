"""Data loading: the real PaySim CSV when downloaded, otherwise a small synthetic stand-in (clearly NOT PaySim)."""

from typing import Any
import os

import numpy as np
import pandas as pd

DEFAULT_CSV = os.path.join(os.path.dirname(__file__), "..", "data", "PS_20174392719_1491204439457_log.csv")


def load_paysim(path: Any = DEFAULT_CSV, sample: Any = None, seed: int = 0) -> Any:
    """Loads PaySim if the CSV exists, else returns (stand_in_frame, False). Second value says whether it is real."""
    if os.path.exists(path):
        df = pd.read_csv(path)
        if sample:
            df = df.sample(n=min(sample, len(df)), random_state=seed)
        return df.reset_index(drop=True), True
    return synthetic_paysim(n=sample or 60_000, seed=seed), False


def synthetic_paysim(n: int = 60_000, seed: int = 0) -> Any:
    """PaySim-shaped stand-in so the notebooks run without the 470MB download. Fraud rate and patterns are invented."""
    rng = np.random.default_rng(seed)
    types = rng.choice(["PAYMENT", "CASH_IN", "CASH_OUT", "TRANSFER", "DEBIT"], size=n, p=[0.34, 0.22, 0.35, 0.08, 0.01])
    amount = np.round(rng.lognormal(mean=9.0, sigma=1.4, size=n), 2)
    step = rng.integers(1, 744, size=n)
    old = np.round(rng.lognormal(mean=10.0, sigma=1.6, size=n), 2)
    risky = np.isin(types, ["TRANSFER", "CASH_OUT"])
    # Invented pattern: fraud drains the whole sender balance, mostly via transfer/cash-out, more often at night.
    p = 0.0005 + risky * 0.012 + risky * (amount > np.quantile(amount, 0.9)) * 0.08 + ((step % 24) < 6) * risky * 0.02
    fraud = rng.random(n) < p
    amount = np.where(fraud, np.minimum(old, amount * 3), amount)
    new = np.where(fraud, 0.0, np.maximum(old - np.where(types == "CASH_IN", -amount, amount), 0))
    return pd.DataFrame({"step": step, "type": types, "amount": amount, "oldbalanceOrg": old, "newbalanceOrig": new, "isFraud": fraud.astype(int)})
