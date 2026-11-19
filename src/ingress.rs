use std::collections::BTreeSet;

pub const HTTP_UNAUTHORIZED: u16 = 401;
pub const HTTP_FORBIDDEN: u16 = 403;
pub const HTTP_CONFLICT: u16 = 409;
pub const HTTP_OK: u16 = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Door {
    pub session: String,
    pub ticket: String,
    pub nonce: String,
    pub fence: u64,
    pub path: String,
    pub instruction: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Denied {
    NoSession,
    UnadmittedPath(String),
    StaleTicket { offered: String, current: String },
    ReplayedNonce(String),
    StaleFence { offered: u64, current: u64 },
    NoInstruction,
}

impl Denied {
    pub fn http(&self) -> u16 {
        match self {
            Denied::NoSession | Denied::NoInstruction => HTTP_UNAUTHORIZED,
            Denied::UnadmittedPath(_) | Denied::StaleTicket { .. } => HTTP_FORBIDDEN,
            Denied::ReplayedNonce(_) | Denied::StaleFence { .. } => HTTP_CONFLICT,
        }
    }
}

pub struct Gate {
    pub fence: u64,
    pub ticket: String,
    pub admitted: BTreeSet<String>,
    seen: BTreeSet<String>,
}

impl Gate {
    pub fn new(ticket: &str, admitted: &[&str]) -> Self {
        Self {
            fence: 1,
            ticket: ticket.to_string(),
            admitted: admitted.iter().map(|s| s.to_string()).collect(),
            seen: BTreeSet::new(),
        }
    }
    pub fn admit(&mut self, d: &Door) -> Result<u16, Denied> {
        if d.session.trim().is_empty() {
            return Err(Denied::NoSession);
        }
        if d.instruction.trim().is_empty() {
            return Err(Denied::NoInstruction);
        }
        if !self.admitted.contains(&d.path) {
            return Err(Denied::UnadmittedPath(d.path.clone()));
        }
        if d.ticket != self.ticket {
            return Err(Denied::StaleTicket {
                offered: d.ticket.clone(),
                current: self.ticket.clone(),
            });
        }
        if d.fence != self.fence {
            return Err(Denied::StaleFence {
                offered: d.fence,
                current: self.fence,
            });
        }
        if d.nonce.trim().is_empty() || !self.seen.insert(d.nonce.clone()) {
            return Err(Denied::ReplayedNonce(d.nonce.clone()));
        }
        self.fence += 1;
        Ok(HTTP_OK)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn door() -> Door {
        Door {
            session: "s1".into(),
            ticket: "t1".into(),
            nonce: "n1".into(),
            fence: 1,
            path: "/v1/role/chat".into(),
            instruction: "REQ-023".into(),
        }
    }
    fn gate() -> Gate {
        Gate::new("t1", &["/v1/role/chat"])
    }

    #[test]
    fn falsifier_no_session_is_401() {
        let mut g = gate();
        let mut d = door();
        d.session = "".into();
        assert_eq!(g.admit(&d), Err(Denied::NoSession));
        assert_eq!(Denied::NoSession.http(), 401);
    }
    #[test]
    fn falsifier_unadmitted_path_and_stale_ticket_are_403() {
        let mut g = gate();
        let mut d = door();
        d.path = "/admin/keys".into();
        assert_eq!(g.admit(&d).unwrap_err().http(), 403);
        let mut e = door();
        e.ticket = "t0".into();
        assert!(matches!(g.admit(&e), Err(Denied::StaleTicket { .. })));
    }
    #[test]
    fn falsifier_replayed_nonce_and_stale_fence_are_409() {
        let mut g = gate();
        assert_eq!(g.admit(&door()), Ok(200));
        assert_eq!(g.fence, 2);
        let mut replay = door();
        replay.fence = g.fence;
        assert_eq!(g.admit(&replay), Err(Denied::ReplayedNonce("n1".into())));
        assert_eq!(Denied::ReplayedNonce("n1".into()).http(), 409);
        let mut stale = door();
        stale.nonce = "n9".into();
        assert!(matches!(g.admit(&stale), Err(Denied::StaleFence { .. })));
    }
}
