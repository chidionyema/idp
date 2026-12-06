//! One HTTP/1.1 request in, one response out, `Connection: close` on both legs. Upgrades, chunked
//! request bodies and oversized requests are refused rather than half-handled: a door that cannot
//! see the whole request cannot judge it.

use crate::door::{evaluate_door, DoorDecision, DoorRequest, GrantIntrospector};
use crate::net_bind::{verify_dsh_bind, DshBindConfig};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::time::Duration;

pub const MAX_HEAD: usize = 16 * 1024;
pub const MAX_BODY: usize = 1024 * 1024;

pub struct Head {
    pub request_line: String,
    pub headers: Vec<(String, String)>,
}

impl Head {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

pub fn parse_head(raw: &str) -> Option<Head> {
    let mut lines = raw.split("\r\n");
    let request_line = lines.next()?.to_string();
    let mut parts = request_line.split(' ');
    let (method, target, version) = (parts.next()?, parts.next()?, parts.next()?);
    if method.is_empty()
        || !target.starts_with('/')
        || !version.starts_with("HTTP/1.")
        || parts.next().is_some()
    {
        return None;
    }
    let mut headers = Vec::new();
    for line in lines.filter(|l| !l.is_empty()) {
        let (k, v) = line.split_once(':')?;
        headers.push((k.trim().to_string(), v.trim().to_string()));
    }
    Some(Head {
        request_line,
        headers,
    })
}

fn respond(client: &mut TcpStream, status: u16, text: &str, body: &str) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status} {text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    client.write_all(resp.as_bytes())
}

fn refuse(client: &mut TcpStream, d: DoorDecision) -> std::io::Result<DoorDecision> {
    let text = match d.status_code {
        400 => "Bad Request",
        401 => "Unauthorized",
        431 => "Request Header Fields Too Large",
        413 => "Payload Too Large",
        501 => "Not Implemented",
        _ => "Forbidden",
    };
    respond(client, d.status_code, text, &d.to_json())?;
    Ok(d)
}

/// Reads the head (up to the blank line) and then exactly Content-Length body bytes.
fn read_request(client: &mut TcpStream) -> Result<(Head, Vec<u8>), DoorDecision> {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p;
        }
        if buf.len() > MAX_HEAD {
            return Err(DoorDecision::deny(
                431,
                "ERR_HEAD_TOO_LARGE",
                "request head over 16 KiB",
            ));
        }
        match client.read(&mut chunk) {
            Ok(0) | Err(_) => {
                return Err(DoorDecision::deny(
                    400,
                    "ERR_INCOMPLETE_REQUEST",
                    "request head not received",
                ))
            }
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    let head_raw = String::from_utf8_lossy(&buf[..end]).into_owned();
    let head = parse_head(&head_raw).ok_or_else(|| {
        DoorDecision::deny(
            400,
            "ERR_MALFORMED_REQUEST",
            "request line or headers unreadable",
        )
    })?;
    if head.header("transfer-encoding").is_some() || head.header("upgrade").is_some() {
        return Err(DoorDecision::deny(
            501,
            "ERR_UNSUPPORTED_FRAMING",
            "chunked bodies and protocol upgrades are not carried by this door",
        ));
    }
    let want: usize = match head.header("content-length") {
        None => 0,
        Some(v) => v.parse().map_err(|_| {
            DoorDecision::deny(400, "ERR_BAD_CONTENT_LENGTH", "Content-Length unreadable")
        })?,
    };
    if want > MAX_BODY {
        return Err(DoorDecision::deny(
            413,
            "ERR_BODY_TOO_LARGE",
            "request body over 1 MiB",
        ));
    }
    let mut body = buf[end + 4..].to_vec();
    while body.len() < want {
        match client.read(&mut chunk) {
            Ok(0) | Err(_) => {
                return Err(DoorDecision::deny(
                    400,
                    "ERR_INCOMPLETE_REQUEST",
                    "request body not received",
                ))
            }
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }
    body.truncate(want);
    Ok((head, body))
}

/// The request as the upstream sees it: the grant is stripped (the daemon never holds it) and the
/// connection is closed after one exchange.
fn forwarded(head: &Head, body: &[u8]) -> Vec<u8> {
    let mut out = format!("{}\r\n", head.request_line);
    for (k, v) in &head.headers {
        let drop = [
            "authorization",
            "connection",
            "proxy-authorization",
            "keep-alive",
            "content-length",
        ]
        .iter()
        .any(|d| k.eq_ignore_ascii_case(d));
        if !drop {
            out.push_str(&format!("{k}: {v}\r\n"));
        }
    }
    out.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    let mut bytes = out.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

pub fn handle_connection<I: GrantIntrospector + ?Sized>(
    mut client: TcpStream,
    upstream: SocketAddr,
    repo: &str,
    tool: &str,
    introspector: &I,
) -> std::io::Result<DoorDecision> {
    client.set_read_timeout(Some(Duration::from_secs(10)))?;
    let (head, body) = match read_request(&mut client) {
        Ok(r) => r,
        Err(d) => return refuse(&mut client, d),
    };
    if head.request_line.starts_with("GET /healthz ") {
        respond(
            &mut client,
            200,
            "OK",
            r#"{"ok":true,"contract":"estate.dsh-web","authority":"work-surface"}"#,
        )?;
        return Ok(DoorDecision::allow_ok("healthz"));
    }
    let bearer = head
        .header("authorization")
        .and_then(|a| a.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
        .map(|(_, t)| t.trim().to_string())
        .unwrap_or_default();
    // The repository and tool are the door's own configuration, never the caller's claim.
    let decision = evaluate_door(
        &DoorRequest {
            bearer_token: bearer,
            tool: tool.to_string(),
            repo: repo.to_string(),
        },
        introspector,
    );
    if !decision.allow {
        return refuse(&mut client, decision);
    }
    let mut up = match TcpStream::connect_timeout(&upstream, Duration::from_secs(5)) {
        Ok(s) => s,
        Err(e) => {
            return refuse(
                &mut client,
                DoorDecision::deny(502, "ERR_UPSTREAM_UNREACHABLE", e.to_string()),
            )
        }
    };
    up.set_read_timeout(Some(Duration::from_secs(30)))?;
    up.write_all(&forwarded(&head, &body))?;
    let mut resp = Vec::new();
    up.read_to_end(&mut resp)?;
    client.write_all(&resp)?;
    Ok(decision)
}

pub fn serve_door<I: GrantIntrospector + 'static>(
    cfg: DshBindConfig,
    repo: String,
    tool: String,
    introspector: Arc<I>,
) -> Result<(), String> {
    verify_dsh_bind(&cfg).map_err(|e| e.to_string())?;
    let listener = TcpListener::bind(cfg.public_door_bind)
        .map_err(|e| format!("failed to bind {}: {e}", cfg.public_door_bind))?;
    for stream in listener.incoming().flatten() {
        let (up, repo, tool, intr) = (
            cfg.upstream_bind,
            repo.clone(),
            tool.clone(),
            Arc::clone(&introspector),
        );
        std::thread::spawn(move || {
            let _ = handle_connection(stream, up, &repo, &tool, intr.as_ref());
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::door::{IntrospectError, Introspection};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    struct Stub(Result<Introspection, IntrospectError>);
    impl GrantIntrospector for Stub {
        fn introspect(&self, _: &str, _: &str, _: &str) -> Result<Introspection, IntrospectError> {
            self.0.clone()
        }
    }

    fn admit() -> Stub {
        Stub(Ok(Introspection {
            active: true,
            principal: "grant:dsh-operator".into(),
            tools: vec!["dsh.session".into()],
            prefix: "chidionyema/idp".into(),
            solomon_allow: Some(true),
            reason: None,
        }))
    }

    /// Runs the door once against `request`; returns (client sees, what upstream received, #upstream hits).
    fn exchange(stub: Stub, request: &[u8]) -> (String, String, usize) {
        let up = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_addr = up.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = mpsc::channel::<String>();
        let h = Arc::clone(&hits);
        std::thread::spawn(move || {
            while let Ok((mut s, _)) = up.accept() {
                h.fetch_add(1, Ordering::SeqCst);
                let mut b = vec![0u8; 8192];
                let n = s.read(&mut b).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&b[..n]).into_owned());
                let _ = s.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK",
                );
            }
        });
        let door = TcpListener::bind("127.0.0.1:0").unwrap();
        let door_addr = door.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let (s, _) = door.accept().unwrap();
            handle_connection(s, up_addr, "chidionyema/idp", "dsh.session", &stub).unwrap();
        });
        let mut c = TcpStream::connect(door_addr).unwrap();
        c.write_all(request).unwrap();
        let mut out = String::new();
        c.read_to_string(&mut out).unwrap();
        t.join().unwrap();
        let seen = rx
            .recv_timeout(Duration::from_millis(300))
            .unwrap_or_default();
        (out, seen, hits.load(Ordering::SeqCst))
    }

    #[test]
    fn admitted_traffic_is_forwarded_without_the_grant() {
        let (out, seen, hits) = exchange(
            admit(),
            b"POST /run HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer mtg1_admittedgrant12345\r\nContent-Length: 3\r\n\r\nabc",
        );
        assert!(
            out.starts_with("HTTP/1.1 200 OK") && out.ends_with("OK"),
            "{out}"
        );
        assert_eq!(hits, 1);
        assert!(
            seen.starts_with("POST /run HTTP/1.1") && seen.ends_with("abc"),
            "{seen}"
        );
        assert!(
            !seen.to_ascii_lowercase().contains("authorization"),
            "grant leaked upstream: {seen}"
        );
        assert!(seen.contains("Connection: close"));
    }

    #[test]
    fn no_grant_means_401_and_the_upstream_is_never_touched() {
        for req in [
            &b"GET / HTTP/1.1\r\nHost: x\r\n\r\n"[..],
            b"GET / HTTP/1.1\r\nAuthorization: Bearer static-ingress-token\r\n\r\n",
            b"GET / HTTP/1.1\r\nAuthorization: Basic abc\r\n\r\n",
        ] {
            let (out, _, hits) = exchange(admit(), req);
            assert!(out.starts_with("HTTP/1.1 401"), "{out}");
            assert_eq!(hits, 0);
        }
    }

    #[test]
    fn revoked_unreachable_and_denied_grants_are_refused() {
        let req = b"GET / HTTP/1.1\r\nAuthorization: Bearer mtg1_somegrantvalue123\r\n\r\n";
        let (out, _, hits) = exchange(Stub(Err(IntrospectError::NotActive(401))), req);
        assert!(
            out.starts_with("HTTP/1.1 401") && out.contains("ERR_GRANT_NOT_ACTIVE"),
            "{out}"
        );
        let (out, _, _) = exchange(
            Stub(Err(IntrospectError::Unreachable("timeout".into()))),
            req,
        );
        assert!(
            out.starts_with("HTTP/1.1 403") && out.contains("FAIL_CLOSED"),
            "{out}"
        );
        let (out, _, hits2) = exchange(
            Stub(Ok(Introspection {
                solomon_allow: Some(false),
                reason: Some("no".into()),
                ..match admit().0 {
                    Ok(i) => i,
                    Err(_) => unreachable!(),
                }
            })),
            req,
        );
        assert!(
            out.starts_with("HTTP/1.1 403") && out.contains("ERR_SOLOMON_DENIED"),
            "{out}"
        );
        assert_eq!(hits + hits2, 0);
    }

    #[test]
    fn unsupported_framing_is_refused_not_guessed() {
        let (out, _, hits) = exchange(
            admit(),
            b"POST / HTTP/1.1\r\nAuthorization: Bearer mtg1_admittedgrant12345\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
        );
        assert!(out.starts_with("HTTP/1.1 501"), "{out}");
        let (out, _, _) = exchange(admit(), b"GET / HTTP/1.1\r\nAuthorization: Bearer mtg1_admittedgrant12345\r\nUpgrade: websocket\r\n\r\n");
        assert!(out.starts_with("HTTP/1.1 501"), "{out}");
        let (out, _, _) = exchange(admit(), b"garbage\r\n\r\n");
        assert!(out.starts_with("HTTP/1.1 400"), "{out}");
        assert_eq!(hits, 0);
    }

    #[test]
    fn healthz_answers_without_a_grant_and_without_the_upstream() {
        let (out, _, hits) = exchange(admit(), b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n");
        assert!(
            out.starts_with("HTTP/1.1 200") && out.contains("estate.dsh-web"),
            "{out}"
        );
        assert_eq!(hits, 0);
    }

    #[test]
    fn parse_head_rejects_what_it_cannot_read() {
        assert!(parse_head("GET / HTTP/1.1\r\nHost: x").is_some());
        assert!(parse_head("GET http://evil/ HTTP/1.1").is_none());
        assert!(parse_head("GET / SPDY/3").is_none());
        assert!(parse_head("GET / HTTP/1.1\r\nbroken header").is_none());
    }
}
