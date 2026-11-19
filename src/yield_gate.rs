//! YIELD_GATE: activity is not yield.
use crate::{Ledger, Lifecycle};
use std::collections::BTreeSet;

pub const HTTP_OK: u16 = 200;
pub const HTTP_SELF_CERTIFIED: u16 = 403;
pub const HTTP_NO_RECEIPT: u16 = 422;
pub const HTTP_UNKNOWN: u16 = 404;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum ReceiptKind {
    MainMerge(String),
    CiRun(String),
    LiveProbe(u16),
    TelegramAck(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub kind: ReceiptKind,
    pub issued_by: String,
    pub sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Predicate {
    pub main_sha: bool,
    pub ci_run: bool,
    pub live_probe: bool,
    pub telegram_ack: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    UnknownObligation,
    NotFulfilled,
    EmptyReceipt,
    SelfCertified(String),
    MissingReceipt(&'static str),
    ForgedSignature,
}

impl Refusal {
    pub fn http(&self) -> u16 {
        match self {
            Refusal::UnknownObligation => HTTP_UNKNOWN,
            Refusal::NotFulfilled | Refusal::EmptyReceipt => HTTP_NO_RECEIPT,
            Refusal::SelfCertified(_) => HTTP_SELF_CERTIFIED,
            Refusal::MissingReceipt(_) => HTTP_NO_RECEIPT,
            Refusal::ForgedSignature => HTTP_SELF_CERTIFIED,
        }
    }
}

pub fn verified_yield(
    ledger: &Ledger,
    id: &str,
    pred: &Predicate,
    receipts: &[Receipt],
    executor: &str,
) -> Result<u64, Refusal> {
    let ob = ledger.get(id).ok_or(Refusal::UnknownObligation)?;
    let (main_sha, receipt_id) = match &ob.state {
        Lifecycle::Fulfilled { main_sha, receipt } => (main_sha, receipt),
        _ => return Err(Refusal::NotFulfilled),
    };
    if main_sha.trim().is_empty() || receipt_id.trim().is_empty() {
        return Err(Refusal::EmptyReceipt);
    }
    let mut kinds: BTreeSet<ReceiptKind> = BTreeSet::new();
    for r in receipts {
        if r.issued_by.trim().is_empty() || r.issued_by == executor {
            return Err(Refusal::SelfCertified(r.issued_by.clone()));
        }
        if !r.sig.starts_with("QUAD-ED25519:") && !r.sig.starts_with("QUAD-ES256:") {
            return Err(Refusal::ForgedSignature);
        }
        kinds.insert(r.kind.clone());
    }
    let has = |f: &dyn Fn(&ReceiptKind) -> bool| kinds.iter().any(f);
    if pred.main_sha && !has(&|k| matches!(k, ReceiptKind::MainMerge(s) if *s == *main_sha)) {
        return Err(Refusal::MissingReceipt("main_merge"));
    }
    if pred.ci_run && !has(&|k| matches!(k, ReceiptKind::CiRun(_))) {
        return Err(Refusal::MissingReceipt("ci_run"));
    }
    if pred.live_probe && !has(&|k| matches!(k, ReceiptKind::LiveProbe(s) if (200..300).contains(s))) {
        return Err(Refusal::MissingReceipt("live_probe"));
    }
    if pred.telegram_ack && !has(&|k| matches!(k, ReceiptKind::TelegramAck(_))) {
        return Err(Refusal::MissingReceipt("telegram_ack"));
    }
    Ok(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Ledger, Lifecycle, Obligation};

    fn ob(id: &str, exec: &str) -> Obligation {
        Obligation {
            id: id.into(),
            parent: "REQ-023".into(),
            state: Lifecycle::Outstanding,
            executor: exec.into(),
            route: "local".into(),
            fence: 1,
            ctx: 7,
        }
    }

    fn rc(k: ReceiptKind, who: &str) -> Receipt {
        Receipt {
            kind: k,
            issued_by: who.into(),
            sig: "QUAD-ED25519:abcd".into(),
        }
    }
    fn full() -> Predicate {
        Predicate {
            main_sha: true,
            ci_run: true,
            live_probe: true,
            telegram_ack: true,
        }
    }

    #[test]
    fn falsifier_self_certified_yield_is_refused() {
        let mut l = Ledger::new();
        l.accept(ob("O1", "claude"));
        l.fulfill("O1", "deadbeef", "rcpt-1").unwrap();
        let r = vec![rc(ReceiptKind::MainMerge("deadbeef".into()), "claude")];
        let v = verified_yield(&l, "O1", &full(), &r, "claude");
        assert_eq!(v, Err(Refusal::SelfCertified("claude".into())));
        assert_eq!(Refusal::SelfCertified("x".into()).http(), 403);
    }

    #[test]
    fn falsifier_activity_without_live_probe_is_refused() {
        let mut l = Ledger::new();
        l.accept(ob("O2", "claude"));
        l.fulfill("O2", "cafe", "rcpt-2").unwrap();
        let r = vec![
            rc(ReceiptKind::MainMerge("cafe".into()), "greenlane"),
            rc(ReceiptKind::CiRun("run-9".into()), "ci"),
        ];
        assert_eq!(
            verified_yield(&l, "O2", &full(), &r, "claude"),
            Err(Refusal::MissingReceipt("live_probe"))
        );
    }

    #[test]
    fn falsifier_outstanding_obligation_has_zero_yield() {
        let mut l = Ledger::new();
        l.accept(ob("O3", "claude"));
        assert_eq!(
            verified_yield(&l, "O3", &full(), &[], "claude"),
            Err(Refusal::NotFulfilled)
        );
        assert_eq!(
            verified_yield(&l, "missing", &full(), &[], "claude"),
            Err(Refusal::UnknownObligation)
        );
    }

    #[test]
    fn falsifier_forged_signature_is_refused() {
        let mut l = Ledger::new();
        l.accept(ob("O4", "claude"));
        l.fulfill("O4", "f00d", "rcpt-4").unwrap();
        let mut bad = rc(ReceiptKind::MainMerge("f00d".into()), "greenlane");
        bad.sig = "PLAINTEXT:nope".into();
        assert_eq!(
            verified_yield(&l, "O4", &full(), &[bad], "claude"),
            Err(Refusal::ForgedSignature)
        );
    }

    #[test]
    fn known_good_independent_receipts_yield_one() {
        let mut l = Ledger::new();
        l.accept(ob("O5", "claude"));
        l.fulfill("O5", "abc123", "rcpt-5").unwrap();
        let r = vec![
            rc(ReceiptKind::MainMerge("abc123".into()), "greenlane"),
            rc(ReceiptKind::CiRun("run-77".into()), "ci"),
            rc(ReceiptKind::LiveProbe(200), "probe"),
            rc(ReceiptKind::TelegramAck("msg-1".into()), "notify"),
        ];
        assert_eq!(verified_yield(&l, "O5", &full(), &r, "claude"), Ok(1));
    }
}
