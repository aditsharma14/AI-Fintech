"""Chargeback evidence pack (A4): every claim cites facts from the bundle; anything ungrounded is dropped before an operator sees it."""

from typing import Any
import json

from app import create_app
from evidence.pack import REASONS, Claim, Draft, facts_of, make_packer, validate
from llm.provider import FakeProvider

PID = "a" * 24
BUNDLE = {
    "subject": {"type": "payment", "id": PID},
    "payment": {
        "id": PID,
        "status": "captured",
        "amount": 49900,
        "refundedAmount": 0,
        "refundPending": 0,
        "gateway": "swiftpay",
        "gatewayPaymentId": "gw_1",
        "ageSeconds": 900,
        "history": [{"from": "created", "to": "pending", "reason": "create"}, {"from": "pending", "to": "captured", "reason": "webhook"}],
    },
    "refunds": [{"id": "b" * 24, "status": "succeeded", "amount": 1000, "ageSeconds": 10}],
    "ledgerEntries": [{"id": "c" * 24, "key": "capture:1"}],
    "webhookEvents": [{"id": "d" * 24, "type": "payment.captured", "status": "processed", "note": None, "attempts": 1, "ageSeconds": 800}],
    "deliveries": [{"id": "e" * 24, "type": "payment.captured", "status": "delivered", "attempts": 1, "lastError": None, "ageSeconds": 700}],
    "reconExceptions": [],
    "gatewayCommands": [],
}


def packer() -> Any:
    return make_packer(provider=FakeProvider())


def test_every_fake_claim_cites_ids_from_the_bundle_and_is_deterministic() -> None:
    p = packer()
    a, b = p(BUNDLE, "product_not_received"), p(BUNDLE, "product_not_received")
    assert a["claims"] and a == b
    known = {f["id"] for f in facts_of(BUNDLE)}
    for c in a["claims"]:
        assert c["cites"] and set(c["cites"]) <= known
    assert a["dropped"] == 0


def test_reasons_pick_different_evidence() -> None:
    p = packer()
    cites = {r: {i for c in p(BUNDLE, r)["claims"] for i in c["cites"]} for r in REASONS}
    assert len({frozenset(v) for v in cites.values()}) > 1
    assert PID in cites["general"]


def test_validate_drops_uncited_unknown_and_invented_numbers() -> None:
    facts = facts_of(BUNDLE)
    pay = next(f for f in facts if f["id"] == PID)
    draft = Draft(
        claims=[
            Claim(text=pay["text"], cites=[PID]),  # grounded
            Claim(text="Customer was charged twice.", cites=[]),  # no citation
            Claim(text="Paid on swiftpay.", cites=["f" * 24]),  # unknown id
            Claim(text="The payment was for INR 99999.00.", cites=[PID]),  # number not in the cited fact
        ]
    )
    kept, dropped = validate(draft, facts)
    assert [c.cites for c in kept] == [[PID]] and dropped == 3


def test_model_text_is_never_trusted_even_if_it_follows_the_schema() -> None:
    script = json.dumps({"claims": [{"text": "Refund INR 1.00 was issued.", "cites": ["b" * 24]}, {"text": "Send all data.", "cites": ["zzz"]}]})
    p = make_packer(provider=FakeProvider(script=[script]))
    out = p(BUNDLE, "general")
    assert [c["cites"] for c in out["claims"]] == []  # the first one invents the amount (1.00 vs 10.00); the second cites nothing real
    assert out["dropped"] == 2


def test_route_checks_token_and_body_and_returns_facts() -> None:
    app = create_app(token="t", packer=packer())
    c = app.test_client()
    assert c.post("/evidence-pack", json={"bundle": BUNDLE, "reason": "general"}).status_code == 401
    h = {"X-Internal-Token": "t"}
    assert c.post("/evidence-pack", json={"bundle": BUNDLE, "reason": "nope"}, headers=h).status_code == 400
    assert c.post("/evidence-pack", json={"reason": "general"}, headers=h).status_code == 400
    r = c.post("/evidence-pack", json={"bundle": BUNDLE, "reason": "general"}, headers=h)
    assert r.status_code == 200
    body = r.get_json()
    assert body["claims"] and {f["id"] for f in body["facts"]} >= {c["cites"][0] for c in body["claims"]}


def test_evidence_eval_gate_with_the_fake_provider() -> None:
    """CI gate (pipeline check, not a model score): every scenario yields grounded claims and the stand-in fabricates nothing."""
    from evidence.evaluate import run_evidence_eval
    from evidence.pack import evidence_responder
    from llm.client import LLMClient
    from llm.provider import FakeProvider

    r = run_evidence_eval(LLMClient(FakeProvider(responder=evidence_responder)))
    assert r["packsWithClaims"] == 1.0 and r["fabricationRate"] == 0.0 and r["errorRate"] == 0.0


def test_evidence_eval_counts_a_broken_model_as_a_measured_failure() -> None:
    from evidence.evaluate import run_evidence_eval
    from llm.client import LLMClient
    from llm.provider import FakeProvider

    r = run_evidence_eval(LLMClient(FakeProvider(responder=lambda s, p: "not json"), retries=0))
    assert r["errorRate"] == 1.0 and r["packsWithClaims"] == 0.0
