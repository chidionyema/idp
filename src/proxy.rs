//! Inference binding: ground truth is injected before the model runs, and a claim
//! of yield is refused unless the ledger already holds an independent receipt.
use crate::mirror::Projection;
use crate::yield_gate::{verified_yield, Predicate, Receipt, Refusal};
use crate::Ledger;

pub struct Bound {
    pub role_id: String,
    pub fence: u64,
    pub scope_sha256: String,
    pub preamble: String,
}

pub fn bind(role_id: &str, p: &Projection) -> Bound {
    let root = p.merkle_root();
    let preamble = format!(
        "GROUND TRUTH (authoritative; do not restate as progress)
fencing_token={}
seq={}
merkle_root={}
",
        p.fence, p.seq, root
    );
    Bound {
        role_id: role_id.to_string(),
        fence: p.fence,
        scope_sha256: root,
        preamble,
    }
}

pub enum Verdict {
    Rendered,
    Refused { code: &'static str, http: u16 },
}

#[allow(clippy::too_many_arguments)]
pub fn accept(
    b: &Bound,
    offered_fence: u64,
    claims_yield: bool,
    ledger: &Ledger,
    obligation: &str,
    pred: &Predicate,
    receipts: &[Receipt],
    executor: &str,
) -> Verdict {
    if offered_fence != b.fence {
        return Verdict::Refused { code: "STALE_GROUND_TRUTH", http: 409 };
    }
    if claims_yield {
        return match verified_yield(ledger, obligation, pred, receipts, executor) {
            Ok(_) => Verdict::Rendered,
            Err(Refusal::SelfCertified(_)) => Verdict::Refused {
                code: "YIELD_SELF_CERTIFIED",
                http: 403,
            },
            Err(_) => Verdict::Refused {
                code: "YIELD_WITHOUT_RECEIPT",
                http: 422,
            },
        };
    }
    Verdict::Rendered
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mirror::Projection;
    use crate::yield_gate::Predicate;
    use crate::{Lifecycle, Obligation};

    fn proj() -> Projection {
        Projection {
            fence: 4,
            seq: 9,
            heads: vec![("idp".into(), "58c89947d".into())],
            ready: vec![],
            ledger: vec![],
            failures: vec![],
        }
    }
    fn led() -> Ledger {
        let mut l = Ledger::new();
        l.accept(Obligation {
            id: "REQ-023".into(),
            parent: "m".into(),
            state: Lifecycle::Outstanding,
            executor: "glm".into(),
            route: "cloud".into(),
            fence: 1,
            ctx: 3,
        });
        l
    }
    fn pred() -> Predicate {
        Predicate { main_sha: true, ci_run: false, live_probe: false, telegram_ack: false }
    }

    #[test]
    fn falsifier_yield_claim_without_receipt_is_422() {
        let b = bind("founder", &proj());
        let v = accept(&b, 4, true, &led(), "REQ-023", &pred(), &[], "glm");
        assert!(matches!(v, Verdict::Refused { http: 422, .. }));
    }
    #[test]
    fn falsifier_stale_ground_truth_is_409_and_activity_renders() {
        let b = bind("founder", &proj());
        let stale = accept(&b, 3, false, &led(), "REQ-023", &pred(), &[], "glm");
        assert!(matches!(stale, Verdict::Refused { http: 409, .. }));
        let ok = accept(&b, 4, false, &led(), "REQ-023", &pred(), &[], "glm");
        assert!(matches!(ok, Verdict::Rendered));
        assert!(b.preamble.contains("fencing_token=4"));
    }
}
