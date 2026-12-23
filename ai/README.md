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
2. `notebooks/02_fraud_model.ipynb`: Logistic Regression baseline vs XGBoost on PaySim (a synthetic simulator), precision / recall / PR-AUC, cost-based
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

## Merchant-payment model (served)

The model Flask serves is `merchant_v1`: features in `fraud/merchant.py` (velocity per merchant, card token and IP in the last hour, amount vs merchant median, new device, hour), trained by `scripts/train_merchant.py` (also run in the Docker build) on **synthetic data** from `fraud/merchant.py:generate` (seeded; 2% fraud; card testing, takeover and burst patterns, 15% disguised). `notebooks/03_merchant_fraud.ipynb` (committed with outputs) compares LogReg and XGBoost; `reports/merchant_fraud_eval.json` holds the numbers (XGBoost PR-AUC 0.827 vs 0.019 base rate; precision 0.67 / recall 0.82 at a threshold chosen under an assumed 100:1 miss-to-false-alarm cost). These show the model learns the generator, not real fraud. The PaySim notes above apply only to the older notebooks.

### How far to trust these numbers (S2)

Every metric above is measured on data from **our own generator**, so it shows that the model recovers the generator's rules, not how it would perform on real fraud. Two checks (both committed with outputs in the notebook and in `reports/merchant_fraud_eval.json`) probe how fragile that is:

- **Shifted holdout** (synthetic data, `fraud.merchant.generate_shifted`): 5% fraud, a noisier legitimate population, and a fourth attack (IP-spraying probes) that training never produces. Scored at the in-distribution thresholds, no re-tuning. XGBoost PR-AUC falls from 0.827 to 0.575, and it flags only 8% of the new attack (77% of the known attacks); the logistic regression falls from 0.805 to 0.724 but flags all of the new attack.
- **Calibration** (reliability curve, Brier score vs predicting the base rate, ECE): XGBoost is well calibrated in-distribution (Brier 0.0044 vs 0.0186 baseline, ECE 0.001) and degrades on the shifted data (Brier 0.033 vs 0.047). The balanced logistic regression is poorly calibrated (Brier 0.055, worse than the 0.019 baseline): use its scores for ranking only.

Serving uses the same code as training: `fraud/merchant.py` builds features for both, `tests/test_honest_eval.py` checks that Flask goes through `merchant.row_features` and gets the same probability as the batch path. Every `/score` response and `/health` carries `modelVersion` (`schema.kind.hash` of the model, hyperparameters, feature list and generator source, or `heuristic-v1`); the backend stores it on the payment as `riskModelVersion`.

## Model registry, drift and shadow mode (A1, D45)

- **Serving choice.** `scripts/train_merchant.py` serves the model with the best PR-AUC on the *shifted* holdout (logistic regression; XGBoost wins in-distribution only). The other is saved as `model/candidate.joblib`. `model/registry.json` records, for both, the version, a hash of the training data, metrics, shifted metrics and thresholds. Synthetic data; one hand-built shift.
- **Drift.** `GET /metrics` (internal token, or the scrape-only `AI_METRICS_TOKEN` as a bearer) exposes `aegis_ai_feature_psi{feature}` over the last 500 inputs against training. Above 0.25 is a major shift; the `AiFeatureDrift` alert and the runbook section cover it.
- **Shadow.** Set `SHADOW_MODEL_PATH` to score every request with a candidate as well: both scores and versions are logged on one `shadow` line and counted; the response is the live answer only.

## Ops Copilot (RAG over docs/, A3)

`POST /copilot/ask` (internal token) answers questions from the six docs, citing chunk ids such as `runbook#stuck-refunds`.
Chunk by heading (`rag/chunker.py`), BM25 + dense cosine fused by reciprocal rank fusion (`rag/retrieve.py`), cited JSON
sentences validated twice (here and in Express), "I don't know" when the corpus does not cover the question
(`rag/copilot.py`). Rebuild the index with `python scripts/build_rag_index.py`; run the eval with `python scripts/eval_rag.py`
or `pytest -m eval`. See D47 and `notebooks/04_rag_retrieval.ipynb`.

Eval set: 42 answerable + 8 unanswerable questions (`rag/eval_set.json`). **Fake provider (CI)**, from `reports/rag_eval_fake.json`:
recall@5 / MRR are BM25 0.905 / 0.804, dense 0.643 / 0.451, hybrid 0.786 / 0.684; groundedness 1.0 (extractive stand-in, so by
construction), answer rate 0.952, "I don't know" accuracy 0.75. With the fake the dense ranker is a hashed bag of words, so
hybrid trails BM25 here; the Ollama numbers are the ones to read for retrieval quality.

**Local Ollama run (`nomic-embed-text`, retrieval only, `reports/rag_eval_ollama.json`)**: BM25 recall@5 / MRR 0.905 / 0.816,
dense 0.976 / 0.949, hybrid 0.952 / 0.908. With real embeddings dense beats BM25, and RRF with equal weights lands between
the two (one question behind dense); it is more robust than BM25 but did not beat dense on this set. Generation was not run
locally: the configured `qwen2.5:7b-instruct` is not installed here and a CPU pass over 50 questions with another model was
too slow, so answer-quality metrics (groundedness, "I don't know" accuracy) exist for the fake provider only.

## Investigation agent (A5)

`POST /investigate` (internal token) takes an incident bundle that Express built for one merchant and runs a bounded loop
(`agent/loop.py`): the model plans, calls allow-listed read-only tools over the bundle (`agent/tools.py`: payment, refunds,
ledger entries, webhook events, outbox deliveries, recon exceptions, gateway commands, runbook search), then writes a report
with a root cause from a fixed list, the ids it relied on, and at most one proposed action. Unknown tools, extra or
out-of-scope arguments are refused and fed back as errors; evidence the agent never observed is dropped; a diagnosis with no
valid evidence becomes `inconclusive`; the step budget is 8. There is no write tool. Express repeats the evidence and target
checks against the bundle it sent, stores the result as a proposal, and a human approves or rejects it on the Investigations
page (the decision is recorded, nothing is executed). See D48.

Scenario eval: 20 seeded incidents (`agent/scenarios.py`), `python scripts/eval_agent.py` or `pytest -m eval`. **Fake provider (CI)**,
from `reports/agent_eval_fake.json`: root-cause accuracy 1.0, tool-call validity 1.0, 4.55 steps on average. The fake is a
rule-based planner written from the runbook, so these numbers prove the harness (validation, budget, grounding), not that a
language model can diagnose; they would not catch a wrong runbook. Local Ollama accuracy is reported separately when run.

## Chargeback evidence packs (A4)

`POST /evidence-pack` (internal token) takes a merchant-scoped bundle and a dispute reason (`general`, `fraudulent`, `product_not_received`, `duplicate`, `amount_incorrect`) and returns `claims` (text plus the fact ids it cites), the numbered `facts`, and how many drafted claims were `dropped`. A claim survives only if it cites at least one fact, cites nothing outside the bundle, and every number in it appears in the facts it cites. The Express API checks the citations again before storing anything; an operator edits and exports (D55). With the `fake` provider (CI) the claims are deterministic, one per relevant fact; with Ollama the model chooses. No local Ollama run of this task is committed yet, so nothing here claims how a real model performs.
