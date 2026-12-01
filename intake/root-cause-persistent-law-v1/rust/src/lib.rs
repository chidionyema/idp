//! Mechanical persistent-law enforcement (Rust, zero external dependencies).

#[derive(Debug, PartialEq, Eq)]
pub enum LawVerdict {
    Allow,
    Refuse(&'static str),
}

pub fn validate_claim_issue(claim: &str) -> LawVerdict {
    if claim == "UNCLAIMED_CREATE_ON_INGEST" || !claim.starts_with("chidionyema/") {
        return LawVerdict::Refuse("ERR_INVALID_OUTBOX_CLAIM_BINDING");
    }
    let Some((repo, num)) = claim.split_once('#') else {
        return LawVerdict::Refuse("ERR_INVALID_OUTBOX_CLAIM_BINDING");
    };
    if repo.len() <= "chidionyema/".len() || num.is_empty() || !num.chars().all(|c| c.is_ascii_digit()) {
        return LawVerdict::Refuse("ERR_INVALID_OUTBOX_CLAIM_BINDING");
    }
    LawVerdict::Allow
}

pub fn validate_non_proxy_url(url: &str) -> LawVerdict {
    if !url.starts_with("https://")
        || url.contains("github.com/")
        || url.contains("localhost")
        || url.contains("127.0.0.1")
    {
        return LawVerdict::Refuse("ERR_PROXY_GREEN_ACCEPT_URL");
    }
    LawVerdict::Allow
}
