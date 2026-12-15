"""Merchant-payment fraud features and the synthetic data generator. ONE module used by training, the notebook and Flask,
so a feature can never be computed differently at training and serving time.

All data produced here is SYNTHETIC: it encodes plausible fraud patterns chosen by the author, it is not measured from real payments.
"""

from typing import Any
import inspect
import math

import numpy as np
import pandas as pd

SCHEMA = "merchant_v1"
FEATURES = [
    "log_amount",
    "hour_sin",
    "hour_cos",
    "is_night",
    "log_amount_to_median",
    "merchant_velocity_1h",
    "token_velocity_1h",
    "ip_velocity_1h",
    "new_device",
]

REASON_TEXT = {
    "log_amount": "large amount",
    "hour_sin": "time of day",
    "hour_cos": "time of day",
    "is_night": "payment at night",
    "log_amount_to_median": "amount far from this merchant's usual",
    "merchant_velocity_1h": "burst of payments for this merchant",
    "token_velocity_1h": "same card token used repeatedly",
    "ip_velocity_1h": "many payments from one IP",
    "new_device": "device not seen before",
}


def row_features(amount_rupees: Any, hour: Any, amount_to_median: float = 1.0, merchant_velocity: int = 0, token_velocity: int = 0, ip_velocity: int = 0, new_device: bool = False) -> Any:
    """Features for one payment. Velocities are payments in the last hour INCLUDING this one (0 when the signal is unavailable);
    amount_to_median is amount / the merchant's median payment amount (1.0 when unknown)."""
    ratio = max(float(amount_to_median), 1e-6)
    return {
        "log_amount": math.log1p(amount_rupees),
        "hour_sin": math.sin(2 * math.pi * hour / 24),
        "hour_cos": math.cos(2 * math.pi * hour / 24),
        "is_night": 1.0 if hour < 6 else 0.0,
        "log_amount_to_median": math.log(ratio),
        "merchant_velocity_1h": float(merchant_velocity),
        "token_velocity_1h": float(token_velocity),
        "ip_velocity_1h": float(ip_velocity),
        "new_device": 1.0 if new_device else 0.0,
    }


def build_frame(raw: Any) -> Any:
    """Training frame from a raw table with columns amount_rupees, hour, amount_to_median, merchant_velocity, token_velocity, ip_velocity, new_device."""
    rows = [row_features(r.amount_rupees, r.hour, r.amount_to_median, r.merchant_velocity, r.token_velocity, r.ip_velocity, bool(r.new_device)) for r in raw.itertuples(index=False)]
    return pd.DataFrame(rows)[FEATURES]


def generate(n: Any, seed: int = 7, fraud_rate: float = 0.02) -> Any:
    """Labelled synthetic merchant payments (`is_fraud`), reproducible from `seed`.

    Legitimate payments: amount ~ lognormal around the merchant median, daytime-heavy hours, low velocities, 25% new devices.
    Fraud mixes three patterns: card testing (small amounts, one token and IP hammering), high-value takeover (big amounts, night, new device)
    and velocity bursts (many merchant payments). 15% of fraud rows are drawn from the legitimate distribution (hard cases), so the
    classes overlap and no model can reach a perfect score.
    """
    rng = np.random.default_rng(seed)
    is_fraud = rng.random(n) < fraud_rate
    kind = rng.choice(["testing", "takeover", "burst"], size=n, p=[0.3, 0.4, 0.3])
    disguised = is_fraud & (rng.random(n) < 0.15)

    def legit_hours(m: Any) -> Any:
        return np.clip(np.round(rng.normal(15, 4.5, m)), 0, 23).astype(int)

    ratio = rng.lognormal(0.0, 0.6, n)
    hour = legit_hours(n)
    merchant_velocity = 1 + rng.poisson(3, n)
    token_velocity = 1 + rng.poisson(0.1, n)
    ip_velocity = 1 + rng.poisson(0.2, n)
    new_device = rng.random(n) < 0.25

    f = is_fraud & ~disguised
    t, k, b = f & (kind == "testing"), f & (kind == "takeover"), f & (kind == "burst")
    ratio[t] = rng.lognormal(-1.5, 0.4, t.sum())
    token_velocity[t] = 4 + rng.poisson(4, t.sum())
    ip_velocity[t] = 5 + rng.poisson(5, t.sum())
    new_device[t] = rng.random(t.sum()) < 0.9
    hour[t] = rng.integers(0, 24, t.sum())
    ratio[k] = rng.lognormal(1.8, 0.5, k.sum())
    hour[k] = np.where(rng.random(k.sum()) < 0.7, rng.integers(0, 6, k.sum()), rng.integers(0, 24, k.sum()))
    new_device[k] = rng.random(k.sum()) < 0.85
    merchant_velocity[b] = 15 + rng.poisson(10, b.sum())
    token_velocity[b] = 2 + rng.poisson(2, b.sum())

    median_rupees = 800.0
    return pd.DataFrame(
        {
            "amount_rupees": np.round(ratio * median_rupees, 2),
            "hour": hour,
            "amount_to_median": ratio,
            "merchant_velocity": merchant_velocity,
            "token_velocity": token_velocity,
            "ip_velocity": ip_velocity,
            "new_device": new_device.astype(int),
            "is_fraud": is_fraud.astype(int),
        }
    )


def is_probe(df: Any) -> Any:
    """The held-out attack: one IP spraying many different cards at normal amounts and hours (absent from `generate`)."""
    return (df["ip_velocity"] >= 8) & (df["token_velocity"] <= 2) & df["amount_to_median"].between(0.5, 2)


def generate_shifted(n: Any, seed: int = 7, fraud_rate: float = 0.05) -> Any:
    """Held-out variant with a DIFFERENT distribution from `generate`: higher fraud rate, a noisier legitimate population
    (wider amounts, later hours, more new devices, more traffic) and a fourth attack, IP-spraying probes, that the training
    generator never produces. Used only to measure how far performance drops when the world differs from the generator."""
    rng = np.random.default_rng(seed)
    is_fraud = rng.random(n) < fraud_rate
    kind = rng.choice(["probe", "testing", "takeover", "burst"], size=n, p=[0.35, 0.15, 0.25, 0.25])
    disguised = is_fraud & (rng.random(n) < 0.15)
    ratio = rng.lognormal(0.0, 0.9, n)
    hour = np.clip(np.round(rng.normal(13, 5.5, n)), 0, 23).astype(int)
    merchant_velocity = 1 + rng.poisson(5, n)
    token_velocity = 1 + rng.poisson(0.15, n)
    ip_velocity = 1 + rng.poisson(0.3, n)
    new_device = rng.random(n) < 0.4

    f = is_fraud & ~disguised
    p, t, k, b = (f & (kind == x) for x in ("probe", "testing", "takeover", "burst"))
    ratio[p] = rng.lognormal(0.1, 0.3, p.sum())
    ip_velocity[p] = 8 + rng.poisson(6, p.sum())
    token_velocity[p] = 1 + rng.poisson(0.3, p.sum())
    new_device[p] = rng.random(p.sum()) < 0.5
    ratio[t] = rng.lognormal(-1.5, 0.4, t.sum())
    token_velocity[t] = 4 + rng.poisson(4, t.sum())
    ip_velocity[t] = 5 + rng.poisson(5, t.sum())
    ratio[k] = rng.lognormal(1.8, 0.5, k.sum())
    hour[k] = np.where(rng.random(k.sum()) < 0.7, rng.integers(0, 6, k.sum()), rng.integers(0, 24, k.sum()))
    new_device[k] = rng.random(k.sum()) < 0.85
    merchant_velocity[b] = 15 + rng.poisson(10, b.sum())
    token_velocity[b] = 2 + rng.poisson(2, b.sum())
    return pd.DataFrame(
        {
            "amount_rupees": np.round(ratio * 800.0, 2),
            "hour": hour,
            "amount_to_median": ratio,
            "merchant_velocity": merchant_velocity,
            "token_velocity": token_velocity,
            "ip_velocity": ip_velocity,
            "new_device": new_device.astype(int),
            "is_fraud": is_fraud.astype(int),
        }
    )


# Source of everything that defines the data and the features; hashed into the model version so a change cannot go unnoticed.
GENERATOR_SOURCE = "".join(inspect.getsource(f) for f in (row_features, build_frame, generate, generate_shifted))
