# AEGIS AI: fraud scoring service

A small Flask service plus notebooks. It **only scores**. It can never capture, refund or block a payment; the
backend stores the score and shows it to humans. If this service is down, payments continue with decision `review`.

## Run

```bash
pip install -r requirements.txt
AI_INTERNAL_TOKEN=dev-internal-token python -m flask --app app run -p 5000   # or: gunicorn -b 0.0.0.0:5000 app:app
python -m pytest -q          # contract + fallback tests
```

`POST /score` (header `X-Internal-Token`) takes `{ amount (integer paise), hourOfDay, attemptsLastHour?, txnType?, oldBalance?, newBalance? }`
and returns `{ riskScore, decision: allow|review|block, topReasons[] }`. `GET /health` is open. Invalid input is 400, bad token 401.

Without `model/model.joblib` the service uses a transparent heuristic (`fraud/scoring.py`). With the notebook-trained
bundle it uses the model and explains scores with coefficients (logistic regression) or TreeSHAP values (XGBoost).

## Notebooks

1. `notebooks/01_fraud_eda.ipynb`: class balance, fraud by type, amount/hour patterns, balance error.
2. `notebooks/02_fraud_model.ipynb`: Logistic Regression baseline vs XGBoost, precision / recall / PR-AUC, cost-based
   threshold, SHAP top features, saves `model/model.joblib` with joblib.

```bash
pip install -r requirements-notebooks.txt
python scripts/download_data.py       # needs Kaggle credentials; the CSV goes to ai/data/ and is never committed
jupyter nbconvert --to notebook --execute --inplace notebooks/*.ipynb
```

Notebooks are committed **without outputs**. If the CSV is absent they fall back to a synthetic PaySim-shaped
stand-in (`fraud/data.py`) and print a loud warning; metrics from that stand-in are not PaySim results.

## Dataset and license

PaySim, a synthetic mobile-money simulator ([Lopez-Rojas et al.](https://www.kaggle.com/datasets/ealaxi/paysim1)), Kaggle
`ealaxi/paysim1`, licensed **CC BY-SA 4.0**. Not redistributed here.

## Honest limitations

- PaySim is simulated and is not shaped like merchant card/UPI payments; fraud there lives in TRANSFER/CASH_OUT, while our
  payments are PAYMENT-like. The model demonstrates the pipeline (features shared by training and serving, cost-based
  thresholds, explanations, safe integration), not production fraud accuracy.
- The balance-error feature needs sender balances that merchant payments do not have; when absent it is 0.
