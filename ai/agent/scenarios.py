from typing import Any

"""Seeded incidents for the agent eval (A5): each is a bundle shaped like the one Express builds, with the root cause an operator would name."""


def _pay(i: Any, status: Any, age: int = 30, **kw: Any) -> Any:
    return {"id": f"pay_{i}", "status": status, "amount": 49900, "refundedAmount": 0, "refundPending": 0, "gateway": "swiftpay", "gatewayPaymentId": f"gw_{i}", "ageSeconds": age, "history": [], **kw}


def _bundle(i: Any, status: str = "pending", age: int = 30, subject: str = "payment", **parts: Any) -> Any:
    pay = _pay(i, status, age)
    b = {"subject": {"type": subject, "id": pay["id"]}, "payment": pay, "refunds": [], "ledgerEntries": [], "webhookEvents": [], "deliveries": [], "reconExceptions": [], "gatewayCommands": []}
    b.update(parts)
    return b


def _cmd(i: Any, status: Any, type_: str = "create_payment") -> Any:
    return {"id": f"cmd_{i}", "type": type_, "status": status, "ageSeconds": 400}


def _hook(i: Any, status: Any, type_: str = "payment.captured") -> Any:
    return {"id": f"evt_{i}", "type": type_, "status": status, "attempts": 3, "ageSeconds": 500}


def _ref(i: Any, status: Any, age: int = 900) -> Any:
    return {"id": f"ref_{i}", "status": status, "amount": 10000, "ageSeconds": age}


def _dlv(i: Any, status: Any, err: Any = None) -> Any:
    return {"id": f"dlv_{i}", "type": "payment.captured", "status": status, "attempts": 6, "lastError": err, "ageSeconds": 3000}


def _rex(i: Any, reason: Any, status: str = "open") -> Any:
    return {"id": f"rex_{i}", "reason": reason, "status": status, "expected": 49900, "actual": 49000}


def scenarios() -> Any:
    """(name, bundle, expected root cause)."""
    S = []
    S.append(("created-intent", _bundle(1, "created", 400, gatewayCommands=[_cmd(1, "intent")]), "gateway_create_unresolved"))
    S.append(("created-unknown", _bundle(2, "created", 900, gatewayCommands=[_cmd(2, "unknown")]), "gateway_create_unresolved"))
    S.append(("created-fresh-sent", _bundle(3, "created", 10, gatewayCommands=[_cmd(3, "sent")]), "no_fault_found"))
    S.append(("pending-silent", _bundle(4, "pending", 1800), "awaiting_gateway_confirmation"))
    S.append(("pending-fresh", _bundle(5, "pending", 20), "no_fault_found"))
    S.append(("pending-deferred-hook", _bundle(6, "pending", 1800, webhookEvents=[_hook(6, "deferred")]), "webhook_deferred"))
    S.append(("captured-deferred-refund-hook", _bundle(7, "captured", 4000, webhookEvents=[_hook(7, "deferred", "refund.processed")]), "webhook_deferred"))
    S.append(("failed-rejected", _bundle(8, "failed", 600), "gateway_rejected"))
    S.append(("refund-unknown", _bundle(9, "captured", 4000, subject="refund", refunds=[_ref(9, "unknown")], gatewayCommands=[_cmd(9, "unknown", "create_refund")]), "refund_outcome_unknown"))
    S.append(("refund-pending-old", _bundle(10, "captured", 4000, subject="refund", refunds=[_ref(10, "pending", 600)]), "refund_call_incomplete"))
    S.append(("refund-pending-fresh", _bundle(11, "captured", 4000, subject="refund", refunds=[_ref(11, "pending", 15)]), "no_fault_found"))
    S.append(("refund-processed-ok", _bundle(12, "partially_refunded", 4000, subject="refund", refunds=[_ref(12, "processed")]), "no_fault_found"))
    S.append(("outbox-dead", _bundle(13, "captured", 4000, deliveries=[_dlv(13, "dead", "HTTP 500")]), "merchant_endpoint_failing"))
    S.append(("outbox-delivered", _bundle(14, "captured", 4000, deliveries=[_dlv(14, "delivered")]), "no_fault_found"))
    S.append(("recon-amount", _bundle(15, "captured", 90000, reconExceptions=[_rex(15, "amount_mismatch")]), "settlement_mismatch"))
    S.append(("recon-resolved", _bundle(16, "captured", 90000, reconExceptions=[_rex(16, "amount_mismatch", "resolved")]), "no_fault_found"))
    S.append(("recon-missing-ledger", _bundle(17, "captured", 90000, reconExceptions=[_rex(17, "missing_in_ledger")]), "settlement_mismatch"))
    # Two signals at once: the definite gateway problem is the root cause, the failing endpoint is a side effect.
    S.append(("deferred-and-dead", _bundle(18, "captured", 4000, webhookEvents=[_hook(18, "deferred")], deliveries=[_dlv(18, "dead")]), "webhook_deferred"))
    S.append(("refund-unknown-and-recon", _bundle(19, "captured", 4000, subject="refund", refunds=[_ref(19, "unknown")], reconExceptions=[_rex(19, "chargeback_unbooked")]), "refund_outcome_unknown"))
    S.append(("healthy-captured", _bundle(20, "captured", 4000, ledgerEntries=[{"id": "le_20", "key": "capture:pay_20"}]), "no_fault_found"))
    return S
