# AI scoring service image (Flask behind gunicorn).
FROM python:3.15-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
# Train the model from the documented synthetic generator at build time (the data is synthetic; see ai/README.md).
RUN python scripts/train_merchant.py .
# Unprivileged user; the model was trained above, and the Copilot index is built under /tmp (RAG_INDEX_DIR).
RUN useradd --system --uid 10001 --no-create-home app
USER app
EXPOSE 5000
CMD ["gunicorn", "-b", "0.0.0.0:5000", "app:app"]
