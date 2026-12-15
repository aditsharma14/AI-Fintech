"""Deterministic stand-in for the LLM in CI (A5): a rule-based planner that speaks the same JSON protocol, so the loop, validation and eval run without a model."""

from typing import Any
import json

PLAN_PAYMENT = ["get_payment", "get_gateway_commands", "get_webhook_events", "get_outbox_deliveries", "get_recon_exceptions"]
PLAN_REFUND = ["get_payment", "get_refunds", "get_gateway_commands", "get_outbox_deliveries"]


def _observations(prompt: Any) -> Any:
    obs = {}
    for line in prompt.splitlines():
        if line.startswith("OBS "):
            o = json.loads(line[4:])
            if o.get("tool") and "result" in o:
                obs[o["tool"]] = o["result"]
    return obs


def _subject(prompt: Any) -> Any:
    return json.loads(prompt.split("SUBJECT: ", 1)[1].splitlines()[0])


def diagnose(obs: Any) -> Any:
    """Priority order of the rules is the operational reading of docs/runbook.md: definite gateway outcomes first, then waiting states, then side effects."""
    pay = (obs.get("get_payment") or [{}])[0]
    cmds, refunds = obs.get("get_gateway_commands", []), obs.get("get_refunds", [])
    hooks, outbox, recon = obs.get("get_webhook_events", []), obs.get("get_outbox_deliveries", []), obs.get("get_recon_exceptions", [])
    pid = pay.get("id")
    if pay.get("status") == "failed":
        return "gateway_rejected", [pid], "none", None
    stuck = [c for c in cmds if c["status"] in ("intent", "sent", "unknown") and c["type"] == "create_payment"]
    if pay.get("status") == "created" and pay.get("ageSeconds", 0) > 60 and stuck:
        return "gateway_create_unresolved", [pid, stuck[0]["id"]], "wait_and_recheck", None
    unk = [r for r in refunds if r["status"] == "unknown"]
    if unk:
        return "refund_outcome_unknown", [unk[0]["id"]], "escalate_to_gateway", None
    old = [r for r in refunds if r["status"] == "pending" and r.get("ageSeconds", 0) > 120]
    if old:
        return "refund_call_incomplete", [old[0]["id"]], "wait_and_recheck", None
    deferred = [h for h in hooks if h["status"] == "deferred"]
    if deferred:
        return "webhook_deferred", [deferred[0]["id"]], "wait_and_recheck", None
    # "Silent gateway" is only a finding once the webhook events have actually been looked at.
    if pay.get("status") == "pending" and pay.get("ageSeconds", 0) > 300 and "get_webhook_events" in obs and not hooks:
        return "awaiting_gateway_confirmation", [pid], "escalate_to_gateway", None
    dead = [d for d in outbox if d["status"] == "dead"]
    if dead:
        return "merchant_endpoint_failing", [dead[0]["id"]], "retry_outbox_delivery", dead[0]["id"]
    open_ex = [r for r in recon if r["status"] == "open"]
    if open_ex:
        return "settlement_mismatch", [open_ex[0]["id"]], "review_recon_exception", open_ex[0]["id"]
    return "no_fault_found", [pid] if pid else [], "none", None


def planner_responder(system: Any, prompt: Any) -> Any:
    subject = _subject(prompt)
    obs = _observations(prompt)
    plan = PLAN_REFUND if subject["type"] == "refund" else PLAN_PAYMENT
    # Stop early once an actionable signal is found; otherwise walk the whole plan before declaring "no fault".
    done = [t for t in plan if t in obs]
    cause, evidence, action, target = diagnose(obs)
    if len(done) == len(plan) or (cause not in ("no_fault_found",) and len(done) >= 2):
        return json.dumps(
            {
                "action": "final",
                "report": {
                    "rootCause": cause,
                    "summary": f"Diagnosis {cause} from {', '.join(done)}.",
                    "evidence": evidence,
                    "proposal": {"action": action, "targetId": target, "reason": "Proposed from the runbook for this cause; a human must approve."},
                },
            }
        )
    nxt = next(t for t in plan if t not in obs)
    return json.dumps({"action": "tool", "tool": nxt, "args": {"paymentId": subject["paymentId"]}})
