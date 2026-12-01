"""Stable lane partitioning: which slice of the fleet a worker owns.

One hash, two consumers. The wake layer (`greenlane/wake.py`) uses it today to
scale horizontally: N wake workers, each draining only the lanes in its slice,
no coordination between them because the event ids are per-lane idempotent.
The engine accepts a `partition` parameter for the same slice but the CLI
refuses partitions > 1 for ticks until the state ref is sharded -- one state
blob means one batch slot, and two formation ticks would fight over it. That
sharding is the named hard problem; the CAS lease (github.py save_state_text)
is the interim safety, and this module is the seam it will use.

The hash is sha1, not the built-in `hash()`: Python salts str hashing per
process, so two workers must not disagree about which slice a lane is in.
"""

from __future__ import annotations

import hashlib


def partition_of(name: str, partitions: int) -> int:
    """The slice [0, partitions) this lane belongs to. Stable across processes."""
    if partitions < 1:
        raise ValueError("partitions must be >= 1")
    digest = hashlib.sha1(name.encode("utf-8")).hexdigest()
    return int(digest[:8], 16) % partitions


def in_scope(name: str, partition: tuple[int, int] | None) -> bool:
    """True when no partitioning is configured or the lane is in this worker's slice."""
    if partition is None:
        return True
    k, n = partition
    if not 0 <= k < n:
        raise ValueError(f"partition must satisfy 0 <= k < n, got {k}/{n}")
    return partition_of(name, n) == k
