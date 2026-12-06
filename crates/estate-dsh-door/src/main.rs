use estate_dsh_door::door::{evaluate_door, CurlIntrospector, DoorRequest};
use estate_dsh_door::net_bind::{verify_dsh_bind, DshBindConfig};
use estate_dsh_door::proxy::serve_door;
use std::env;
use std::process::ExitCode;
use std::sync::Arc;

fn var(name: &str, default: &str) -> String {
    env::var(name).unwrap_or_else(|_| default.to_string())
}

fn load_bind_config() -> Result<DshBindConfig, String> {
    Ok(DshBindConfig {
        upstream_bind: var("DSH_UPSTREAM_BIND", "127.0.0.1:3080")
            .parse()
            .map_err(|e| format!("invalid DSH_UPSTREAM_BIND: {e}"))?,
        public_door_bind: var("DSH_PUBLIC_BIND", "0.0.0.0:8080")
            .parse()
            .map_err(|e| format!("invalid DSH_PUBLIC_BIND: {e}"))?,
        release_authority: var("RELEASE_AUTHORITY", "work-surface"),
        router_base_url: var("LITELLM_BASE_URL", "https://llm.meridianlabs.cloud/v1"),
        cordis_mode: var("CORDIS_MODE", "danger-full-access"),
        solomon_gate_enforced: matches!(
            var("SOLOMON_GATE_ENFORCED", "1").as_str(),
            "1" | "true" | "TRUE" | "True"
        ),
    })
}

fn main() -> ExitCode {
    let cmd = env::args().nth(1).unwrap_or_else(|| "help".into());
    let introspector = CurlIntrospector {
        endpoint: var(
            "SOLOMON_INTROSPECT_URL",
            "https://live.meridianlabs.cloud/v1/mcp/grants/introspect",
        ),
    };
    let repo = var("DSH_REPO", "chidionyema/idp");
    let tool = var("DSH_TOOL", "dsh.session");

    match cmd.as_str() {
        "check-bind" => match load_bind_config()
            .and_then(|c| verify_dsh_bind(&c).map_err(|e| e.to_string()))
        {
            Ok(()) => {
                println!(r#"{{"ok":true,"contract":"estate.dsh-web","authority":"work-surface"}}"#);
                ExitCode::SUCCESS
            }
            Err(err) => {
                eprintln!("{err}");
                ExitCode::from(1)
            }
        },
        "authorize" => {
            let d = evaluate_door(
                &DoorRequest {
                    bearer_token: var("DSH_BEARER_TOKEN", ""),
                    tool,
                    repo,
                },
                &introspector,
            );
            println!("{}", d.to_json());
            if d.allow {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        "serve" => {
            let cfg = match load_bind_config() {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("{e}");
                    return ExitCode::from(2);
                }
            };
            match serve_door(cfg, repo, tool, Arc::new(introspector)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("{e}");
                    ExitCode::from(1)
                }
            }
        }
        _ => {
            eprintln!("usage: estate-dsh-door <check-bind|authorize|serve>");
            ExitCode::from(2)
        }
    }
}
