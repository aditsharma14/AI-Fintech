"""Flask entry point for the AI scoring service; /score arrives in M8.5."""
from flask import Flask, jsonify

app = Flask(__name__)


@app.get("/health")
def health():
    return jsonify({"status": "ok"})
