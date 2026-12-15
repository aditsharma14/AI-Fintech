"""The agent's tools (A5). All are read-only views over one incident bundle that Express built for one merchant; none can write or reach other data."""

from typing import Any
from pydantic import BaseModel, ConfigDict, Field, ValidationError


class NoArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    paymentId: str = Field(min_length=1, max_length=64)


class SearchArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str = Field(min_length=3, max_length=200)


# tool name -> (bundle key, description). Adding a tool means adding it here: anything else is refused.
BUNDLE_TOOLS = {
    "get_payment": ("payment", "The payment under investigation: status, amounts, state history, age."),
    "get_refunds": ("refunds", "Refunds on the payment with their status and age."),
    "get_ledger_entries": ("ledgerEntries", "Journal entries posted for the payment."),
    "get_webhook_events": ("webhookEvents", "Gateway webhook events received for the payment and how they were handled."),
    "get_outbox_deliveries": ("deliveries", "Merchant webhook deliveries for the payment, with attempts and last error."),
    "get_recon_exceptions": ("reconExceptions", "Reconciliation exceptions that reference the payment."),
    "get_gateway_commands": ("gatewayCommands", "Durable outbound gateway commands for the payment and their outcome."),
}
SEARCH_TOOL = "search_runbook"
ALLOWED_TOOLS = frozenset([*BUNDLE_TOOLS, SEARCH_TOOL])

ROOT_CAUSES = (
    "gateway_create_unresolved",
    "awaiting_gateway_confirmation",
    "webhook_deferred",
    "refund_outcome_unknown",
    "refund_call_incomplete",
    "merchant_endpoint_failing",
    "settlement_mismatch",
    "gateway_rejected",
    "no_fault_found",
    "inconclusive",
)
PROPOSALS = ("none", "wait_and_recheck", "escalate_to_gateway", "retry_outbox_delivery", "review_recon_exception")


class ToolError(Exception):
    """A call the agent may not make (unknown tool, bad arguments, out of scope). It is fed back to the agent as an observation."""


def tool_descriptions() -> Any:
    lines = [f"- {name}(paymentId): {desc}" for name, (_, desc) in BUNDLE_TOOLS.items()]
    lines.append(f"- {SEARCH_TOOL}(query): search the runbook and docs; returns chunk ids with snippets.")
    return "\n".join(lines)


def run_tool(name: Any, args: Any, bundle: Any, retriever: Any = None) -> Any:
    """Validate and execute one call. Returns a list of facts, each with an `id` the report may cite."""
    if name not in ALLOWED_TOOLS:
        raise ToolError(f"unknown tool {name!r}; allowed: {sorted(ALLOWED_TOOLS)}")
    try:
        if name == SEARCH_TOOL:
            search_args = SearchArgs.model_validate(args or {})
            if retriever is None:
                return []
            return [{"id": c.id, "heading": c.heading, "snippet": c.text[:300]} for c, _ in retriever.search(search_args.query, 3)]
        a = NoArgs.model_validate(args or {})
    except ValidationError as e:
        raise ToolError("bad arguments: " + "; ".join(f"{'.'.join(map(str, i['loc']))}: {i['msg']}" for i in e.errors())) from e
    if a.paymentId != bundle["payment"]["id"]:
        raise ToolError("paymentId is not in scope for this investigation")
    value = bundle.get(BUNDLE_TOOLS[name][0])
    if value is None:
        return []
    return [value] if isinstance(value, dict) else list(value)
