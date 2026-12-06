use std::net::{IpAddr, SocketAddr};

pub const CONTRACT_ID: &str = "estate.dsh-web";
pub const REQUIRED_AUTHORITY: &str = "work-surface";
pub const CANONICAL_ROUTER_PREFIX: &str = "https://llm.meridianlabs.cloud/";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DshBindConfig {
    pub upstream_bind: SocketAddr,
    pub public_door_bind: SocketAddr,
    pub release_authority: String,
    pub router_base_url: String,
    pub cordis_mode: String,
    pub solomon_gate_enforced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NetBindViolation {
    UpstreamExposedNonLoopback(IpAddr),
    PortCollision(u16),
    AuthorityEscalation(String),
    LegacyRouterDomain(String),
    UngatedDangerFullAccess,
}

impl std::fmt::Display for NetBindViolation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UpstreamExposedNonLoopback(ip) => {
                write!(f, "DBG-DSH-BIND: upstream dsh daemon must bind loopback, got {ip}")
            }
            Self::PortCollision(port) => {
                write!(f, "DBG-DSH-PORT: public door and loopback upstream share port {port}")
            }
            Self::AuthorityEscalation(actual) => write!(
                f,
                "DBG-DSH-AUTH: {CONTRACT_ID} must declare authority '{REQUIRED_AUTHORITY}', got '{actual}'"
            ),
            Self::LegacyRouterDomain(url) => write!(
                f,
                "DBG-DSH-ROUTER: router URL '{url}' forbidden; must start with '{CANONICAL_ROUTER_PREFIX}'"
            ),
            Self::UngatedDangerFullAccess => write!(
                f,
                "DBG-DSH-CORDIS: internal Cordis danger-full-access requires outer Solomon gate enforcement"
            ),
        }
    }
}

pub fn verify_dsh_bind(cfg: &DshBindConfig) -> Result<(), NetBindViolation> {
    if !cfg.upstream_bind.ip().is_loopback() {
        return Err(NetBindViolation::UpstreamExposedNonLoopback(
            cfg.upstream_bind.ip(),
        ));
    }
    if cfg.upstream_bind.port() == cfg.public_door_bind.port() {
        return Err(NetBindViolation::PortCollision(cfg.upstream_bind.port()));
    }
    if cfg.release_authority.trim() != REQUIRED_AUTHORITY {
        return Err(NetBindViolation::AuthorityEscalation(
            cfg.release_authority.clone(),
        ));
    }
    if cfg.router_base_url.contains("mumchimp.com")
        || !cfg.router_base_url.starts_with(CANONICAL_ROUTER_PREFIX)
    {
        return Err(NetBindViolation::LegacyRouterDomain(
            cfg.router_base_url.clone(),
        ));
    }
    if cfg.cordis_mode == "danger-full-access" && !cfg.solomon_gate_enforced {
        return Err(NetBindViolation::UngatedDangerFullAccess);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid() -> DshBindConfig {
        DshBindConfig {
            upstream_bind: "127.0.0.1:3080".parse().unwrap(),
            public_door_bind: "0.0.0.0:8080".parse().unwrap(),
            release_authority: "work-surface".into(),
            router_base_url: "https://llm.meridianlabs.cloud/v1".into(),
            cordis_mode: "danger-full-access".into(),
            solomon_gate_enforced: true,
        }
    }

    #[test]
    fn the_contract_holds_and_each_breach_is_named() {
        assert_eq!(verify_dsh_bind(&valid()), Ok(()));
        let mut c = valid();
        c.upstream_bind = "0.0.0.0:3080".parse().unwrap();
        assert!(matches!(
            verify_dsh_bind(&c),
            Err(NetBindViolation::UpstreamExposedNonLoopback(_))
        ));
        let mut c = valid();
        c.public_door_bind = "0.0.0.0:3080".parse().unwrap();
        assert_eq!(
            verify_dsh_bind(&c),
            Err(NetBindViolation::PortCollision(3080))
        );
        let mut c = valid();
        c.release_authority = "root".into();
        assert!(matches!(
            verify_dsh_bind(&c),
            Err(NetBindViolation::AuthorityEscalation(_))
        ));
        for url in [
            "https://llm.mumchimp.com/v1",
            "https://llm.meridianlabs.cloud.evil.com/v1",
            "http://llm.meridianlabs.cloud/v1",
        ] {
            let mut c = valid();
            c.router_base_url = url.into();
            assert!(
                matches!(
                    verify_dsh_bind(&c),
                    Err(NetBindViolation::LegacyRouterDomain(_))
                ),
                "{url}"
            );
        }
        let mut c = valid();
        c.solomon_gate_enforced = false;
        assert_eq!(
            verify_dsh_bind(&c),
            Err(NetBindViolation::UngatedDangerFullAccess)
        );
    }
}
