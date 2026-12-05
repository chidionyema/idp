// Existing Browser Plane transaction boundary. Store must serialize and roll
// back transactions. Authority, request digest and estimate are trusted server
// inputs; callers must never be allowed to supply these as proof of authority.
export class FenceError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function need(ok, code) { if (!ok) throw new FenceError(code); }
const money = n => Number.isSafeInteger(n) && n >= 0;
const id = s => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const digest = s => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
export function scopeAllows(scopes, target) {
  return typeof target === "string" && /^\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(target)
    && Array.isArray(scopes) && scopes.includes(target);
}
function budgetValid(b) {
  need(b && money(b.ceiling) && money(b.spent) && money(b.reserved)
    && b.spent <= b.ceiling && b.reserved <= b.ceiling - b.spent, "BUDGET_STATE_INVALID");
}
function bindAuthority(a, l, r, now) {
  need(a && id(a.principalId) && id(a.grantId) && id(a.tenantId), "INVALID_AUTHORITY");
  need(a.status === "ACTIVE" && Number.isSafeInteger(a.expiresAtMs) && now < a.expiresAtMs, "GRANT_INACTIVE");
  need(scopeAllows(a.scopes, r.operation), "SCOPE_DENIED");
  need(l && a.principalId === l.principalId && a.grantId === l.grantId
    && a.tenantId === l.tenantId && a.namespace === l.namespace, "LEASE_AUTHORITY_MISMATCH");
  need(l.instructionId === r.instructionId && l.operation === r.operation
    && l.requestDigest === r.requestDigest, "LEASE_INTENT_MISMATCH");
  need(Number.isSafeInteger(l.expiresAtMs) && now < l.expiresAtMs, "LEASE_EXPIRED");
  need(Number.isSafeInteger(a.revision) && a.revision === l.revision, "AUTHORITY_REVISION_MISMATCH");
}
export async function reserveBeforeEffect(store, a, r, estimate, now = Date.now()) {
  need(money(estimate) && Number.isSafeInteger(now) && id(r?.leaseId)
    && id(r?.idempotencyKey) && id(r?.instructionId) && digest(r?.requestDigest)
    && id(a?.tenantId), "INVALID_REQUEST");
  const lk = "lease:" + r.leaseId, bk = "budget:" + a.tenantId;
  return store.transaction(async tx => {
    const l = await tx.get(lk);
    bindAuthority(a,l,r,now);
    if (l.status === "COMPLETED") {
      need(l.idempotencyKey === r.idempotencyKey, "IDEMPOTENCY_MISMATCH");
      return { replay: true, receipt: l.receipt };
    }
    need(l.status === "ACTIVE", "LEASE_ALREADY_FENCED");
    need(money(l.maxCost) && estimate <= l.maxCost, "LEASE_BUDGET_EXCEEDED");
    const b = await tx.get(bk);
    budgetValid(b);
    need(estimate <= b.ceiling - b.spent - b.reserved, "TENANT_BUDGET_EXCEEDED");
    const attempt = (l.attempt ?? 0) + 1;
    need(Number.isSafeInteger(attempt), "ATTEMPT_OVERFLOW");
    await tx.put(bk, { ...b, reserved: b.reserved + estimate });
    await tx.put(lk, { ...l, status: "EXECUTING", idempotencyKey: r.idempotencyKey, reserved: estimate, attempt });
    return { replay: false, leaseId: r.leaseId, attempt, reserved: estimate };
  });
}
// Only a trusted executor may settle. Uncertainty holds the entire reservation
// until reconciliation. A receipt hash is custody, not independent verification.
export async function settleEffect(store, tenantId, leaseId, attempt, outcome) {
  need(id(tenantId) && id(leaseId) && Number.isSafeInteger(attempt), "INVALID_SETTLEMENT");
  const lk = "lease:" + leaseId, bk = "budget:" + tenantId;
  return store.transaction(async tx => {
    const l = await tx.get(lk);
    need(l && l.tenantId === tenantId && l.status === "EXECUTING" && l.attempt === attempt, "SETTLEMENT_FENCE_MISMATCH");
    const b = await tx.get(bk);
    budgetValid(b);
    need(money(l.reserved) && l.reserved <= b.reserved, "RESERVATION_STATE_INVALID");
    if (outcome?.kind !== "PROVEN_COMPLETE" || !money(outcome.actualCost)
      || outcome.actualCost > l.reserved || !digest(outcome.receiptDigest)) {
      await tx.put(lk, { ...l, status: "RECOVERY_REQUIRED", recoveryReason: "EFFECT_OR_COST_UNCERTAIN" });
      return { status: "RECOVERY_REQUIRED", reserved: l.reserved, operationalYield: 0 };
    }
    await tx.put(bk, { ...b, reserved: b.reserved - l.reserved, spent: b.spent + outcome.actualCost });
    const receipt = { receiptDigest: outcome.receiptDigest, actualCost: outcome.actualCost, operationalYield: 0 };
    await tx.put(lk, { ...l, status: "COMPLETED", reserved: 0, receipt });
    return { status: "COMPLETED", receipt };
  });
}
