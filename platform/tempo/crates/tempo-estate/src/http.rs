//! # HTTP layer (axum)
//!
//! Thin by construction: handlers pull the raw body bytes and the two Tempo
//! headers, then delegate to `App`. No business logic here — that is what
//! makes the byte-level signature invariant easy to keep.

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::sync::Arc;

use crate::estate::{App, TempoError};

const DASHBOARD: &str = include_str!("../../../dashboard/index.html");

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/", get(dashboard))
        .route("/health", get(health))
        .route("/state", get(state))
        .route("/events/:since", get(events))
        .route("/ingest/:source", post(ingest))
        .route("/command", post(command))
        .route("/cosign", post(cosign))
        .route("/cross-scope", post(cross_scope_create))
        .route("/cross-scope/evaluate", post(cross_scope_evaluate))
        .layer(DefaultBodyLimit::max(128 * 1024))
        .with_state(app)
}

async fn dashboard() -> Html<&'static str> {
    Html(DASHBOARD)
}

fn auth_headers(h: &HeaderMap) -> (String, String) {
    let principal = h
        .get("x-tempo-principal")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let sig = h
        .get("x-tempo-sig")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    (principal, sig)
}

fn err_response(e: &TempoError) -> Response {
    let status = match e {
        TempoError::Auth(_) => StatusCode::UNAUTHORIZED,
        TempoError::Schema(_) => StatusCode::BAD_REQUEST,
        TempoError::Policy(_) => StatusCode::FORBIDDEN,
        TempoError::Log(_) => StatusCode::SERVICE_UNAVAILABLE,
        TempoError::Config(_) | TempoError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, Json(json!({"error": e.to_string()}))).into_response()
}

fn ok_json(v: Value) -> Response {
    (StatusCode::OK, Json(v)).into_response()
}

async fn health(State(app): State<Arc<App>>) -> Response {
    ok_json(app.health())
}

async fn state(State(app): State<Arc<App>>) -> Response {
    ok_json(app.snapshot())
}

async fn events(State(app): State<Arc<App>>, Path(since): Path<u64>) -> Response {
    ok_json(json!(app.records_since(since)))
}

async fn ingest(
    State(app): State<Arc<App>>,
    Path(source): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (principal, sig) = auth_headers(&headers);
    match app.ingest(&source, &body, &principal, &sig) {
        Ok(o) => ok_json(serde_json::to_value(o).unwrap_or(Value::Null)),
        Err(e) => err_response(&e),
    }
}

async fn command(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let (principal, sig) = auth_headers(&headers);
    match app.command(&principal, &body, &sig) {
        Ok(v) => ok_json(v),
        Err(e) => err_response(&e),
    }
}

async fn cosign(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let (principal, sig) = auth_headers(&headers);
    match app.submit_cosign(&principal, &body, &sig) {
        Ok(seq) => ok_json(json!({"seq": seq})),
        Err(e) => err_response(&e),
    }
}

async fn cross_scope_create(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let (principal, sig) = auth_headers(&headers);
    match app.create_cross_scope(&principal, &body, &sig) {
        Ok(v) => ok_json(v),
        Err(e) => err_response(&e),
    }
}

async fn cross_scope_evaluate(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let (principal, sig) = auth_headers(&headers);
    #[derive(serde::Deserialize)]
    struct EvalBody {
        req_id: String,
    }
    match app.verify_api_auth::<EvalBody>(&principal, &body, &sig) {
        Ok(parsed) => match app.evaluate_cross_scope(&parsed.req_id) {
            Ok(d) => ok_json(serde_json::to_value(d).unwrap_or(Value::Null)),
            Err(e) => err_response(&e),
        },
        Err(e) => err_response(&e),
    }
}
