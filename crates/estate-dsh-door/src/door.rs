//! The decision at the door: a request crosses only with a live `mtg1_` gateway grant that Solomon,
//! asked at the live gateway, allows for this tool and this repository. Everything else is refused,
//! including every case where the answer cannot be had (default deny, fail closed).

use crate::json::{self, Json};
use std::io::Write;
use std::process::{Command, Stdio};

pub const GRANT_PREFIX: &str = "mtg1_";
pub const ALLOWED_REPO_PREFIX: &str = "chidionyema/";

/// Mirrors `VENDOR_TOKENS` in platform/estate-live-state/src/solomon.mjs; a test in that package
/// fails if the two lists differ. Solomon already refuses these; the door refuses them again.
pub const VENDOR_TOKENS: &[&str] = &[
    "claude",
    "anthropic",
    "openai",
    "chatgpt",
    "gpt",
    "codex",
    "gemini",
    "google",
    "bard",
    "deepseek",
    "kimi",
    "moonshot",
    "zai",
    "glm",
    "minimax",
    "mistral",
    "llama",
    "meta",
    "grok",
    "xai",
    "qwen",
    "copilot",
    "cursor",
    "cline",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoorRequest {
    pub bearer_token: String,
    pub tool: String,
    pub repo: String,
}

/// What `POST /v1/mcp/grants/introspect?tool=&target=` answers for a live grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Introspection {
    pub active: bool,
    pub principal: String,
    pub tools: Vec<String>,
    pub prefix: String,
    /// `solomon.allow` when the gateway was asked about a tool; `None` when it gave no decision.
    pub solomon_allow: Option<bool>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IntrospectError {
    /// The gateway answered that the grant does not stand (401): revoked, expired or forged.
    NotActive(u16),
    /// No usable answer: transport failure, timeout, a 5xx, or a body that is not the contract.
    Unreachable(String),
}

impl Introspection {
    pub fn from_body(body: &str) -> Result<Self, String> {
        let v = json::parse(body)?;
        let solomon = v.get("solomon");
        Ok(Self {
            active: v.get("active").and_then(Json::as_bool).unwrap_or(false),
            principal: v
                .get("principal")
                .and_then(Json::as_str)
                .unwrap_or_default()
                .to_string(),
            tools: v
                .get("tools")
                .and_then(Json::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Json::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default(),
            prefix: v
                .get("prefix")
                .and_then(Json::as_str)
                .unwrap_or_default()
                .to_string(),
            solomon_allow: solomon.and_then(|s| s.get("allow")).and_then(Json::as_bool),
            reason: solomon
                .and_then(|s| s.get("reason"))
                .and_then(Json::as_str)
                .map(str::to_string),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoorDecision {
    pub allow: bool,
    pub status_code: u16,
    pub code: String,
    pub detail: String,
}

impl DoorDecision {
    pub fn allow_ok(principal: &str) -> Self {
        Self {
            allow: true,
            status_code: 200,
            code: "SOLOMON_ALLOW".to_string(),
            detail: format!("admitted principal={principal}"),
        }
    }

    pub fn deny(status_code: u16, code: &str, detail: impl Into<String>) -> Self {
        Self {
            allow: false,
            status_code,
            code: code.to_string(),
            detail: detail.into(),
        }
    }

    pub fn to_json(&self) -> String {
        format!(
            "{{\"allow\":{},\"status_code\":{},\"code\":{},\"detail\":{}}}",
            self.allow,
            self.status_code,
            json::quote(&self.code),
            json::quote(&self.detail)
        )
    }
}

pub trait GrantIntrospector: Send + Sync {
    fn introspect(
        &self,
        grant: &str,
        tool: &str,
        repo: &str,
    ) -> Result<Introspection, IntrospectError>;
}

/// Introspects over HTTPS with the system `curl`. The grant is handed to curl on stdin, never in
/// argv, so it is not visible in the process list.
#[derive(Debug, Clone)]
pub struct CurlIntrospector {
    pub endpoint: String,
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

impl GrantIntrospector for CurlIntrospector {
    fn introspect(
        &self,
        grant: &str,
        tool: &str,
        repo: &str,
    ) -> Result<Introspection, IntrospectError> {
        let unreachable = |why: String| IntrospectError::Unreachable(why);
        // A grant is base64url and a dot; refuse anything that could break out of curl's config line.
        if !grant
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        {
            return Err(IntrospectError::NotActive(401));
        }
        let url = format!(
            "{}?tool={}&target={}",
            self.endpoint,
            percent_encode(tool),
            percent_encode(repo)
        );
        let mut child = Command::new("curl")
            .args([
                "-sS",
                "--max-time",
                "5",
                "-K",
                "-",
                "-w",
                "\n%{http_code}",
                "-X",
                "POST",
            ])
            .arg(&url)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| unreachable(format!("curl did not start: {e}")))?;
        if let Some(mut stdin) = child.stdin.take() {
            let cfg = format!("header = \"Authorization: Bearer {grant}\"\nheader = \"Content-Type: application/json\"\n");
            stdin
                .write_all(cfg.as_bytes())
                .map_err(|e| unreachable(format!("curl config not written: {e}")))?;
        }
        let out = child
            .wait_with_output()
            .map_err(|e| unreachable(format!("curl did not finish: {e}")))?;
        if !out.status.success() {
            return Err(unreachable(format!("curl exit {:?}", out.status.code())));
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let (body, status) = text
            .rsplit_once('\n')
            .ok_or_else(|| unreachable("no status line".into()))?;
        match status.trim().parse::<u16>() {
            Ok(200) => Introspection::from_body(body).map_err(unreachable),
            Ok(s @ (401 | 403)) => Err(IntrospectError::NotActive(s)),
            Ok(s) => Err(unreachable(format!("gateway answered {s}"))),
            Err(_) => Err(unreachable("unreadable status".into())),
        }
    }
}

/// The vendor token a principal carries, or "" when it is vendor-neutral. Same rule as solomon.mjs:
/// drop a leading `kind:`, split on `. _ : / -`, refuse a token that starts with a vendor name.
pub fn vendor_token(principal: &str) -> &'static str {
    let body = match principal.split_once(':') {
        Some((kind, rest)) if !kind.is_empty() && kind.bytes().all(|b| b.is_ascii_lowercase()) => {
            rest
        }
        _ => principal,
    };
    let lower = body.to_ascii_lowercase();
    for tok in lower.split(['.', '_', ':', '/', '-']) {
        if let Some(v) = VENDOR_TOKENS.iter().find(|v| tok.starts_with(**v)) {
            return v;
        }
    }
    ""
}

fn segments(scope: &str) -> Option<(Vec<&str>, bool)> {
    if scope.is_empty() || scope.len() > 300 {
        return None;
    }
    let namespace = scope.ends_with('/');
    let trimmed = scope.strip_suffix('/').unwrap_or(scope);
    let parts: Vec<&str> = trimmed.split('/').collect();
    let ok = parts.iter().all(|p| {
        !p.is_empty()
            && *p != "."
            && *p != ".."
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    });
    if !ok || (namespace && parts.len() != 1) || (!namespace && parts.len() < 2) {
        return None;
    }
    Some((parts, namespace))
}

/// Does `scope` cover `target`, component by component? A malformed side covers nothing.
pub fn scope_covers(scope: &str, target: &str) -> bool {
    match (segments(scope), segments(target)) {
        (Some((s, _)), Some((t, false))) => {
            t.len() >= s.len() && s.iter().zip(&t).all(|(a, b)| a == b)
        }
        _ => false,
    }
}

pub fn evaluate_door<I: GrantIntrospector + ?Sized>(
    req: &DoorRequest,
    introspector: &I,
) -> DoorDecision {
    let token = req.bearer_token.trim();
    if !token.starts_with(GRANT_PREFIX) || token.len() <= GRANT_PREFIX.len() + 8 {
        return DoorDecision::deny(
            401,
            "ERR_MISSING_GATEWAY_GRANT",
            "bare or static tokens are refused; an mtg1_ gateway grant is required",
        );
    }
    if req.tool.trim().is_empty() {
        return DoorDecision::deny(403, "ERR_MISSING_TOOL", "a tool scope is required");
    }
    if !req.repo.starts_with(ALLOWED_REPO_PREFIX) || !scope_covers(ALLOWED_REPO_PREFIX, &req.repo) {
        return DoorDecision::deny(
            403,
            "ERR_REPO_OUT_OF_PREFIX",
            format!("repo '{}' is outside '{ALLOWED_REPO_PREFIX}'", req.repo),
        );
    }

    let resp = match introspector.introspect(token, &req.tool, &req.repo) {
        Ok(r) => r,
        Err(IntrospectError::NotActive(_)) => {
            return DoorDecision::deny(
                401,
                "ERR_GRANT_NOT_ACTIVE",
                "the gateway does not recognise this grant (revoked, expired or forged)",
            )
        }
        Err(IntrospectError::Unreachable(why)) => {
            return DoorDecision::deny(
                403,
                "ERR_LIVE_STATE_UNREACHABLE_FAIL_CLOSED",
                format!("Solomon introspection unavailable ({why}); failing closed"),
            )
        }
    };

    if !resp.active {
        return DoorDecision::deny(401, "ERR_GRANT_NOT_ACTIVE", "the grant is not active");
    }
    // Default deny: only an explicit `solomon.allow: true` admits. A missing decision is a refusal.
    if resp.solomon_allow != Some(true) {
        return DoorDecision::deny(
            403,
            "ERR_SOLOMON_DENIED",
            resp.reason
                .unwrap_or_else(|| "Solomon gave no allow decision".to_string()),
        );
    }
    let vendor = vendor_token(&resp.principal);
    if resp.principal.is_empty() || !vendor.is_empty() {
        return DoorDecision::deny(
            403,
            "ERR_VENDOR_NAMED_PRINCIPAL",
            format!(
                "principal '{}' is empty or names a model vendor",
                resp.principal
            ),
        );
    }
    if !resp.tools.iter().any(|t| t == "*" || t == &req.tool) {
        return DoorDecision::deny(
            403,
            "ERR_TOOL_NOT_GRANTED",
            format!("grant does not name tool '{}'", req.tool),
        );
    }
    if !scope_covers(&resp.prefix, &req.repo) {
        return DoorDecision::deny(
            403,
            "ERR_REPO_NOT_GRANTED",
            format!(
                "grant prefix '{}' does not cover '{}'",
                resp.prefix, req.repo
            ),
        );
    }
    DoorDecision::allow_ok(&resp.principal)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Stub(Result<Introspection, IntrospectError>);
    impl GrantIntrospector for Stub {
        fn introspect(&self, _: &str, _: &str, _: &str) -> Result<Introspection, IntrospectError> {
            self.0.clone()
        }
    }

    fn good() -> Introspection {
        Introspection {
            active: true,
            principal: "grant:dsh-operator".into(),
            tools: vec!["dsh.session".into()],
            prefix: "chidionyema/idp".into(),
            solomon_allow: Some(true),
            reason: None,
        }
    }

    fn req() -> DoorRequest {
        DoorRequest {
            bearer_token: "mtg1_validtokenlength123".into(),
            tool: "dsh.session".into(),
            repo: "chidionyema/idp".into(),
        }
    }

    fn code(stub: Stub, r: &DoorRequest) -> (u16, String) {
        let d = evaluate_door(r, &stub);
        (d.status_code, d.code)
    }

    #[test]
    fn an_in_scope_live_grant_is_admitted() {
        assert!(evaluate_door(&req(), &Stub(Ok(good()))).allow);
    }

    #[test]
    fn static_bare_and_short_tokens_never_reach_the_gateway() {
        for t in ["", "static-ingress-token", "mtg1_", "mtg1_short"] {
            let r = DoorRequest {
                bearer_token: t.into(),
                ..req()
            };
            // The stub would allow; the refusal must come before it is asked.
            assert_eq!(
                code(Stub(Ok(good())), &r),
                (401, "ERR_MISSING_GATEWAY_GRANT".into()),
                "{t:?}"
            );
        }
    }

    #[test]
    fn repo_outside_the_estate_is_refused_before_introspection() {
        for repo in [
            "evil/x",
            "chidionyema/",
            "chidionyema/../etc",
            "chidionyema",
            "chidionyema/a b",
        ] {
            let r = DoorRequest {
                repo: repo.into(),
                ..req()
            };
            assert_eq!(
                code(Stub(Ok(good())), &r).1,
                "ERR_REPO_OUT_OF_PREFIX",
                "{repo:?}"
            );
        }
    }

    #[test]
    fn unreachable_gateway_fails_closed() {
        let s = Stub(Err(IntrospectError::Unreachable("timeout".into())));
        assert_eq!(
            code(s, &req()),
            (403, "ERR_LIVE_STATE_UNREACHABLE_FAIL_CLOSED".into())
        );
    }

    #[test]
    fn revoked_or_forged_grant_is_a_401() {
        let s = Stub(Err(IntrospectError::NotActive(401)));
        assert_eq!(code(s, &req()), (401, "ERR_GRANT_NOT_ACTIVE".into()));
        let inactive = Introspection {
            active: false,
            ..good()
        };
        assert_eq!(
            code(Stub(Ok(inactive)), &req()),
            (401, "ERR_GRANT_NOT_ACTIVE".into())
        );
    }

    #[test]
    fn no_solomon_decision_is_a_refusal_and_a_denial_carries_its_reason() {
        let none = Introspection {
            solomon_allow: None,
            ..good()
        };
        assert_eq!(
            code(Stub(Ok(none)), &req()),
            (403, "ERR_SOLOMON_DENIED".into())
        );
        let denied = Introspection {
            solomon_allow: Some(false),
            reason: Some("solomon S3: resource is outside the prefix".into()),
            ..good()
        };
        let d = evaluate_door(&req(), &Stub(Ok(denied)));
        assert_eq!(
            (d.status_code, d.code.as_str()),
            (403, "ERR_SOLOMON_DENIED")
        );
        assert!(d.detail.contains("outside the prefix"));
    }

    #[test]
    fn vendor_named_principals_are_refused_even_if_solomon_allowed() {
        for p in [
            "grant:openai-worker",
            "grant:kimi-drill",
            "gemini",
            "grant:x.claude.y",
            "",
        ] {
            let i = Introspection {
                principal: p.into(),
                ..good()
            };
            assert_eq!(
                code(Stub(Ok(i)), &req()).1,
                "ERR_VENDOR_NAMED_PRINCIPAL",
                "{p:?}"
            );
        }
        assert_eq!(vendor_token("grant:estate-dsh-operator"), "");
    }

    #[test]
    fn the_grant_must_name_the_tool_and_cover_the_repo() {
        let other = Introspection {
            tools: vec!["github.repo.read".into()],
            ..good()
        };
        assert_eq!(code(Stub(Ok(other)), &req()).1, "ERR_TOOL_NOT_GRANTED");
        let wild = Introspection {
            tools: vec!["*".into()],
            ..good()
        };
        assert!(evaluate_door(&req(), &Stub(Ok(wild))).allow);
        let narrow = Introspection {
            prefix: "chidionyema/idp-other".into(),
            ..good()
        };
        assert_eq!(code(Stub(Ok(narrow)), &req()).1, "ERR_REPO_NOT_GRANTED");
    }

    #[test]
    fn scopes_compare_on_components_not_characters() {
        assert!(scope_covers("chidionyema/idp", "chidionyema/idp"));
        assert!(scope_covers(
            "chidionyema/idp",
            "chidionyema/idp/.github/x.yml"
        ));
        assert!(scope_covers("chidionyema/", "chidionyema/idp"));
        assert!(!scope_covers("chidionyema/idp", "chidionyema/idp-other"));
        assert!(!scope_covers("chidionyema/idp", "chidionyema/"));
        assert!(!scope_covers("", "chidionyema/idp"));
        assert!(!scope_covers("chidionyema/idp", "chidionyema/idp/../x"));
    }

    #[test]
    fn introspection_body_maps_the_gateway_contract() {
        let i = Introspection::from_body(
            r#"{"active":true,"principal":"grant:a","tools":["dsh.session"],"prefix":"chidionyema/idp","solomon":{"allow":false,"reason":"no"}}"#,
        )
        .unwrap();
        assert_eq!(
            (i.active, i.solomon_allow, i.reason.as_deref()),
            (true, Some(false), Some("no"))
        );
        assert!(Introspection::from_body("<html>").is_err());
    }

    #[test]
    fn percent_encoding_keeps_a_repo_path_and_escapes_the_rest() {
        assert_eq!(percent_encode("chidionyema/idp"), "chidionyema/idp");
        assert_eq!(percent_encode("a b&c=d"), "a%20b%26c%3Dd");
    }
}
