"""Crystal Lattice: 5-dimensional product bounded lattice enforcing structural impossibility."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from enum import IntEnum, Enum
from typing import Any, FrozenSet, Mapping, Optional, Tuple


def canonical_json(obj: Any) -> str:
    """RFC-8785-compatible deterministic canonical JSON serialization."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def content_digest(obj: Any) -> str:
    return hashlib.sha256(canonical_json(obj).encode("ascii")).hexdigest()


class AuthorityLevel(IntEnum):
    L0_READ = 0
    L1_BOUNDED_LANE = 1
    L2_SCOPED_MUTATION = 2
    L3_POLICY_INFRA = 3
    L4_CONSTITUTIONAL = 4


class EpistemicTier(IntEnum):
    UNVERIFIED = 0
    LOCAL_TEST = 1
    CI_FLOW = 2
    SINGLE_EXT_RECEIPT = 3
    THREE_PROOF_OPERATIONAL = 4


class Zone(str, Enum):
    ZONE_A_DARWIN = "ZONE_A_DARWIN"
    ZONE_B_CLOUD = "ZONE_B_CLOUD"


class BillingClass(str, Enum):
    FREE_ALLOWANCE = "FREE_ALLOWANCE"
    MONTHLY_SUBSCRIPTION = "MONTHLY_SUBSCRIPTION"
    API_CREDIT = "API_CREDIT"
    FOUNDER_EXCEPTION = "FOUNDER_EXCEPTION"


@dataclass(frozen=True)
class TypeSchema:
    name: str
    required_keys: FrozenSet[str] = field(default_factory=frozenset)
    optional_keys: FrozenSet[str] = field(default_factory=frozenset)

    def subsumes(self, other: "TypeSchema") -> bool:
        """Structural subtyping: self accepts anything other produces if all required keys are guaranteed."""
        return self.required_keys.issubset(other.required_keys)

    def validate_payload(self, payload: Mapping[str, Any]) -> Tuple[bool, str]:
        if not isinstance(payload, Mapping):
            return False, "ERR_TYPE_MISMATCH: payload is not a mapping"
        missing = sorted(self.required_keys - set(payload.keys()))
        if missing:
            return False, f"ERR_TYPE_MISMATCH: missing required keys {missing}"
        return True, "OK"

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "required_keys": sorted(self.required_keys),
            "optional_keys": sorted(self.optional_keys),
        }


@dataclass(frozen=True)
class EffectFootprint:
    read_set: FrozenSet[str] = field(default_factory=frozenset)
    write_set: FrozenSet[str] = field(default_factory=frozenset)
    zone: Zone = Zone.ZONE_B_CLOUD
    reversible: bool = True

    def bernstein_disjoint(self, other: "EffectFootprint") -> bool:
        """Bernstein conditions for race-free parallel tensor composition."""
        c1 = self.write_set.isdisjoint(other.read_set | other.write_set)
        c2 = other.write_set.isdisjoint(self.read_set | self.write_set)
        return c1 and c2

    def union(self, other: "EffectFootprint") -> "EffectFootprint":
        zone = (
            Zone.ZONE_A_DARWIN
            if (self.zone == Zone.ZONE_A_DARWIN or other.zone == Zone.ZONE_A_DARWIN)
            else Zone.ZONE_B_CLOUD
        )
        return EffectFootprint(
            read_set=self.read_set | other.read_set,
            write_set=self.write_set | other.write_set,
            zone=zone,
            reversible=self.reversible and other.reversible,
        )

    def to_dict(self) -> dict:
        return {
            "read_set": sorted(self.read_set),
            "write_set": sorted(self.write_set),
            "zone": self.zone.value,
            "reversible": self.reversible,
        }


@dataclass(frozen=True)
class BudgetEnvelope:
    billing_class: BillingClass = BillingClass.FREE_ALLOWANCE
    max_usd_micros: int = 0
    max_tokens: int = 0
    max_wall_ms: int = 10_000

    def combine_seq(
        self, other: "BudgetEnvelope"
    ) -> Tuple[Optional["BudgetEnvelope"], Optional[str]]:
        if self.billing_class != other.billing_class:
            # FREE_ALLOWANCE can compose cleanly with a paid lane only if paid lane is explicitly declared,
            # but two distinct paid classes MUST NOT silently cross-bind.
            paid = {
                BillingClass.MONTHLY_SUBSCRIPTION,
                BillingClass.API_CREDIT,
                BillingClass.FOUNDER_EXCEPTION,
            }
            if self.billing_class in paid and other.billing_class in paid:
                return (
                    None,
                    f"ERR_BILLING_CLASS_COLLISION: {self.billing_class.value} vs {other.billing_class.value}",
                )
            chosen = (
                self.billing_class
                if self.billing_class in paid
                else other.billing_class
            )
        else:
            chosen = self.billing_class
        return BudgetEnvelope(
            billing_class=chosen,
            max_usd_micros=self.max_usd_micros + other.max_usd_micros,
            max_tokens=self.max_tokens + other.max_tokens,
            max_wall_ms=self.max_wall_ms + other.max_wall_ms,
        ), None

    def combine_par(
        self, other: "BudgetEnvelope"
    ) -> Tuple[Optional["BudgetEnvelope"], Optional[str]]:
        combined, err = self.combine_seq(other)
        if err or combined is None:
            return None, err
        return BudgetEnvelope(
            billing_class=combined.billing_class,
            max_usd_micros=combined.max_usd_micros,
            max_tokens=combined.max_tokens,
            max_wall_ms=max(self.max_wall_ms, other.max_wall_ms),
        ), None

    def to_dict(self) -> dict:
        return {
            "billing_class": self.billing_class.value,
            "max_usd_micros": self.max_usd_micros,
            "max_tokens": self.max_tokens,
            "max_wall_ms": self.max_wall_ms,
        }


@dataclass(frozen=True)
class LatticeCoordinate:
    input_schema: TypeSchema
    output_schema: TypeSchema
    authority: AuthorityLevel
    effect: EffectFootprint
    epistemic_min: EpistemicTier
    budget: BudgetEnvelope

    def to_dict(self) -> dict:
        return {
            "input_schema": self.input_schema.to_dict(),
            "output_schema": self.output_schema.to_dict(),
            "authority": int(self.authority),
            "effect": self.effect.to_dict(),
            "epistemic_min": int(self.epistemic_min),
            "budget": self.budget.to_dict(),
        }


@dataclass(frozen=True)
class LatticeVerdict:
    status: str  # ALLOW | REFUSE | BLIND | ABSTAIN
    code: str
    reason: str
    policy_epoch: int

    @property
    def ok(self) -> bool:
        return self.status == "ALLOW"


FORBIDDEN_DARWIN_PATHS = (
    "~/.estate",
    "/Users/",
    "LaunchAgents",
    "LaunchDaemons",
    "launchctl",
    "127.0.0.1",
)
PROXY_GREEN_HOSTS = ("github.com/", "api.github.com/", "localhost", "127.0.0.1")


class CrystalLattice:
    """Authoritative reference monitor enforcing product-lattice invariants across all Aspects."""

    def __init__(self, policy_epoch: int = 1, allow_darwin: bool = False):
        self.policy_epoch = policy_epoch
        self.allow_darwin = allow_darwin
        self.closed_failure_classes: set[str] = set()
        self.quarantined_cids: set[str] = set()
        self.allowed_billing_classes: set[BillingClass] = {
            BillingClass.FREE_ALLOWANCE,
            BillingClass.MONTHLY_SUBSCRIPTION,
            BillingClass.API_CREDIT,
        }

    def ratchet_failure_class(self, class_id: str) -> int:
        """Monotonic ratchet: registers a closed failure class and bumps policy epoch."""
        self.closed_failure_classes.add(class_id)
        self.policy_epoch += 1
        return self.policy_epoch

    def quarantine_cid(self, cid: str) -> int:
        self.quarantined_cids.add(cid)
        self.policy_epoch += 1
        return self.policy_epoch

    def admit_coordinate(
        self,
        coord: LatticeCoordinate,
        actor_authority: AuthorityLevel,
        cid: str,
        actor_billing_class: Optional[BillingClass] = None,
        budget_available_micros: Optional[int] = None,
    ) -> LatticeVerdict:
        if cid in self.quarantined_cids:
            return LatticeVerdict(
                "REFUSE",
                "ERR_CID_QUARANTINED",
                f"CID {cid[:12]} quarantined by Crystal Lattice",
                self.policy_epoch,
            )

        # 1. Zone B / DARWIN_THIN_CLIENT check
        if not self.allow_darwin:
            if coord.effect.zone == Zone.ZONE_A_DARWIN:
                return LatticeVerdict(
                    "REFUSE",
                    "ERR_ZONE_A_DARWIN_REGRESSION",
                    "Zone A Darwin execution is structurally prohibited",
                    self.policy_epoch,
                )
            for path in coord.effect.read_set | coord.effect.write_set:
                if any(bad in path for bad in FORBIDDEN_DARWIN_PATHS):
                    return LatticeVerdict(
                        "REFUSE",
                        "ERR_ZONE_A_DARWIN_REGRESSION",
                        f"Forbidden Darwin path in footprint: {path}",
                        self.policy_epoch,
                    )

        # 2. Authority conservation
        if actor_authority < coord.authority:
            return LatticeVerdict(
                "REFUSE",
                "ERR_AUTHORITY_EXCEEDED",
                f"Actor authority {actor_authority.name} < required {coord.authority.name}",
                self.policy_epoch,
            )

        # 3. Economic / billing-class conservation
        if coord.budget.billing_class not in self.allowed_billing_classes:
            return LatticeVerdict(
                "REFUSE",
                "ERR_BILLING_CLASS_DISALLOWED",
                f"Billing class {coord.budget.billing_class.value} is not eligible",
                self.policy_epoch,
            )
        if (
            actor_billing_class is not None
            and actor_billing_class != coord.budget.billing_class
        ):
            if coord.budget.billing_class != BillingClass.FREE_ALLOWANCE:
                return LatticeVerdict(
                    "REFUSE",
                    "ERR_BILLING_CLASS_COLLISION",
                    f"Cannot bind {coord.budget.billing_class.value} inside {actor_billing_class.value} lane",
                    self.policy_epoch,
                )
        if (
            budget_available_micros is not None
            and coord.budget.max_usd_micros > budget_available_micros
        ):
            return LatticeVerdict(
                "REFUSE",
                "ERR_BUDGET_INSUFFICIENT",
                f"Required {coord.budget.max_usd_micros} micros > available {budget_available_micros}",
                self.policy_epoch,
            )

        return LatticeVerdict(
            "ALLOW", "OK", "Admitted by Crystal Lattice", self.policy_epoch
        )

    def verify_non_proxy_target(self, target_url: str) -> LatticeVerdict:
        if not target_url or not target_url.startswith(("https://", "http://", "urn:")):
            return LatticeVerdict(
                "BLIND",
                "ERR_INVALID_TARGET_URI",
                f"Unreadable target URI: {target_url!r}",
                self.policy_epoch,
            )
        for forbidden in PROXY_GREEN_HOSTS:
            if forbidden in target_url:
                return LatticeVerdict(
                    "REFUSE",
                    "ERR_PROXY_GREEN_SUBSTITUTION",
                    f"Proxy/source URL cannot certify operational reality: {target_url}",
                    self.policy_epoch,
                )
        return LatticeVerdict(
            "ALLOW", "OK", "Independent external target verified", self.policy_epoch
        )
