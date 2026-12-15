"""Request/response contract for /score, validated with pydantic."""

from typing import List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field


class ScoreRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    amount: int = Field(gt=0, description="amount in integer paise")
    currency: str = "INR"
    gateway: Optional[str] = None
    hourOfDay: int = Field(ge=0, le=23)
    attemptsLastHour: int = Field(default=0, ge=0)
    txnType: Literal["CASH_IN", "CASH_OUT", "DEBIT", "PAYMENT", "TRANSFER"] = "PAYMENT"
    oldBalance: Optional[int] = Field(default=None, ge=0)
    newBalance: Optional[int] = Field(default=None, ge=0)
    # Merchant-payment signals (the backend computes them from its own data). Velocities count payments in the last hour including this one.
    merchantVelocity1h: Optional[int] = Field(default=None, ge=0)
    tokenVelocity1h: int = Field(default=0, ge=0)
    ipVelocity1h: int = Field(default=0, ge=0)
    amountToMedianRatio: float = Field(default=1.0, gt=0)
    newDevice: bool = False


class ScoreResponse(BaseModel):
    riskScore: float
    decision: Literal["allow", "review", "block"]
    topReasons: List[str]
    modelVersion: str
