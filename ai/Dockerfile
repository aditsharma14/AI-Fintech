# AI scoring service image (Flask behind gunicorn).
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
# Train the model from the documented synthetic generator at build time (the data is synthetic; see ai/README.md).
RUN python scripts/train_merchant.py .
EXPOSE 5000
CMD ["gunicorn", "-b", "0.0.0.0:5000", "app:app"]
