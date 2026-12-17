mod common;

#[path = "common/isolated_app.rs"]
mod isolated_app;

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::Row;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

const HOST: &str = "10.0.0.5";
const FIRST_BLOB: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIKdwFDb7uXDNTayo3mt/sJyW1Hut13OuWSjKUWvi64be";
const SECOND_BLOB: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIC/Uxd9hmiwO+Ymiq9hPiwjDYZ5h3BOq9O4ScaVxY5F6";

fn line(blob: &str) -> String {
    format!("{HOST} ssh-ed25519 {blob}")
}

fn body(payload: Value) -> String {
    payload.to_string()
}

async fn call(
    app: &axum::Router,
    method: &str,
    uri: &str,
    payload: Option<&str>,
    cookie: Option<&str>,
) -> TestResult<(StatusCode, Value)> {
    let (status, bytes) = common::request(app, method, uri, payload, cookie).await?;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)?
    };
    Ok((status, value))
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn host_key_pin_admin_requires_trust_authority_and_compares_fingerprint() -> TestResult {
    let harness = isolated_app::harness("ssh_host_key_pins", 15).await?;
    let result = check_host_key_pins(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_host_key_pins(harness: &isolated_app::Harness) -> TestResult {
    let select = format!("/api/v1/admin/ssh-host-key-pins?host={HOST}&port=22");

    let (status, listed) = call(
        &harness.app,
        "GET",
        &select,
        None,
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["items"], json!([]));

    let actor = isolated_app::LocalActor::create(harness).await?;
    let actor_cookie = actor.login(harness).await?;
    for (method, uri, payload) in [
        ("GET", select.as_str(), None),
        (
            "PUT",
            "/api/v1/admin/ssh-host-key-pins",
            Some(body(json!({
                "host": HOST,
                "port": 22,
                "key_type": "ssh-ed25519",
                "known_hosts_line": line(FIRST_BLOB),
            }))),
        ),
        (
            "DELETE",
            "/api/v1/admin/ssh-host-key-pins",
            Some(body(json!({
                "host": HOST,
                "port": 22,
                "key_type": "ssh-ed25519",
                "expected_fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            }))),
        ),
    ] {
        let (status, _) = call(
            &harness.app,
            method,
            uri,
            payload.as_deref(),
            Some(actor_cookie.as_str()),
        )
        .await?;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{method} {uri} needs instance trust authority"
        );
    }

    // OpenSSH host tokens may be patterns, selector lists or hashed names.
    // The admin exact-host contract must reject them before any pin or audit
    // write exists.
    for malformed_host in ["*", "host1,host2", "|1|hash|salt"] {
        let malformed = body(json!({
            "host": malformed_host,
            "port": 22,
            "key_type": "ssh-ed25519",
            "known_hosts_line": format!("{malformed_host} ssh-ed25519 {FIRST_BLOB}"),
        }));
        let (status, response) = call(
            &harness.app,
            "PUT",
            "/api/v1/admin/ssh-host-key-pins",
            Some(&malformed),
            Some(harness.cookie.as_str()),
        )
        .await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{response}");
        assert!(
            response["message"]
                .as_str()
                .is_some_and(|message| message.contains("exact hostname or IP address")),
            "{response}"
        );
    }
    let pins_after_malformed = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM public.ssh_host_key_pin WHERE host IN ('*', 'host1,host2', '|1|hash|salt')",
    )
    .fetch_one(&harness.state.db_pool)
    .await?;
    assert_eq!(pins_after_malformed, 0);
    let audit_after_malformed = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM audit_event WHERE event_type LIKE 'ssh_host_key_pin.%'",
    )
    .fetch_one(&harness.state.db_pool)
    .await?;
    assert_eq!(audit_after_malformed, 0);

    let create = body(json!({
        "host": HOST,
        "port": 22,
        "key_type": "ssh-ed25519",
        "known_hosts_line": line(FIRST_BLOB),
    }));
    let (status, created) = call(
        &harness.app,
        "PUT",
        "/api/v1/admin/ssh-host-key-pins",
        Some(&create),
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["change"], "created");
    assert_eq!(created["previous_fingerprint"], Value::Null);
    let first_fingerprint = created["pin"]["fingerprint"]
        .as_str()
        .ok_or("created pin has no fingerprint")?
        .to_string();
    let pin_id = created["pin"]["id"]
        .as_str()
        .ok_or("created pin has no id")?
        .to_string();
    assert_eq!(created["pin"]["host"], json!(HOST));
    assert_eq!(created["pin"]["port"], json!(22));
    assert_eq!(created["pin"]["key_type"], json!("ssh-ed25519"));

    // A second create without the current fingerprint is a conflict, never an
    // overwrite.
    let (status, conflict) = call(
        &harness.app,
        "PUT",
        "/api/v1/admin/ssh-host-key-pins",
        Some(&create),
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT, "{conflict}");
    assert!(
        conflict["message"]
            .as_str()
            .is_some_and(|message| message.contains("supply expected_fingerprint")),
        "{conflict}"
    );

    let stale = body(json!({
        "host": HOST,
        "port": 22,
        "key_type": "ssh-ed25519",
        "known_hosts_line": line(SECOND_BLOB),
        "expected_fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    }));
    let (status, stale) = call(
        &harness.app,
        "PUT",
        "/api/v1/admin/ssh-host-key-pins",
        Some(&stale),
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT, "{stale}");

    let replace = body(json!({
        "host": HOST,
        "port": 22,
        "key_type": "ssh-ed25519",
        "known_hosts_line": line(SECOND_BLOB),
        "expected_fingerprint": first_fingerprint,
    }));
    let (status, replaced) = call(
        &harness.app,
        "PUT",
        "/api/v1/admin/ssh-host-key-pins",
        Some(&replace),
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{replaced}");
    assert_eq!(replaced["change"], "replaced");
    assert_eq!(
        replaced["previous_fingerprint"].as_str(),
        Some(first_fingerprint.as_str())
    );
    let second_fingerprint = replaced["pin"]["fingerprint"]
        .as_str()
        .ok_or("replaced pin has no fingerprint")?
        .to_string();
    assert_ne!(second_fingerprint, first_fingerprint);

    let (status, listed) = call(
        &harness.app,
        "GET",
        &select,
        None,
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(
        listed["items"][0]["fingerprint"].as_str(),
        Some(second_fingerprint.as_str())
    );
    assert!(listed["items"][0].get("known_hosts_line").is_none());
    assert!(listed["items"][0].get("blob").is_none());

    let remove_stale = body(json!({
        "host": HOST,
        "port": 22,
        "key_type": "ssh-ed25519",
        "expected_fingerprint": first_fingerprint,
    }));
    let (status, remove_stale) = call(
        &harness.app,
        "DELETE",
        "/api/v1/admin/ssh-host-key-pins",
        Some(&remove_stale),
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT, "{remove_stale}");

    let remove = body(json!({
        "host": HOST,
        "port": 22,
        "key_type": "ssh-ed25519",
        "expected_fingerprint": second_fingerprint,
    }));
    let (status, removed) = call(
        &harness.app,
        "DELETE",
        "/api/v1/admin/ssh-host-key-pins",
        Some(&remove),
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{removed}");
    assert_eq!(removed["change"], "removed");
    assert_eq!(
        removed["pin"]["fingerprint"].as_str(),
        Some(second_fingerprint.as_str())
    );

    let (status, listed) = call(
        &harness.app,
        "GET",
        &select,
        None,
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["items"], json!([]));

    let mismatch = body(json!({
        "host": "10.0.0.6",
        "port": 22,
        "key_type": "ssh-ed25519",
        "known_hosts_line": line(FIRST_BLOB),
    }));
    let (status, mismatch) = call(
        &harness.app,
        "PUT",
        "/api/v1/admin/ssh-host-key-pins",
        Some(&mismatch),
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{mismatch}");
    assert!(
        mismatch["message"].as_str().is_some_and(
            |message| message.contains("does not match the requested host, port and key type")
        ),
        "{mismatch}"
    );

    // The audit records commit with the mutations and carry the exact endpoint,
    // key type and fingerprints without the raw key line.
    let rows = sqlx::query(
        "SELECT event_type, target_type, target_id, metadata FROM audit_event \
          WHERE event_type LIKE 'ssh_host_key_pin.%' ORDER BY created_at, event_type",
    )
    .fetch_all(&harness.state.db_pool)
    .await?;
    assert_eq!(rows.len(), 3);
    let mut event_types: Vec<String> = rows.iter().map(|row| row.get("event_type")).collect();
    event_types.sort();
    assert_eq!(
        event_types,
        vec![
            "ssh_host_key_pin.created",
            "ssh_host_key_pin.removed",
            "ssh_host_key_pin.replaced"
        ]
    );
    for row in rows {
        let target_type: Option<String> = row.get("target_type");
        assert_eq!(target_type.as_deref(), Some("ssh_host_key_pin"));
        let metadata: Value = row.get("metadata");
        assert_eq!(metadata["host"], json!(HOST));
        assert_eq!(metadata["port"], json!(22));
        assert_eq!(metadata["key_type"], json!("ssh-ed25519"));
        assert!(metadata["fingerprint"].as_str().is_some());
        assert!(metadata.get("known_hosts_line").is_none());
        assert!(metadata.get("blob").is_none());
    }
    let target_ids: Vec<String> = sqlx::query_scalar(
        "SELECT target_id::text FROM audit_event WHERE event_type = 'ssh_host_key_pin.created'",
    )
    .fetch_all(&harness.state.db_pool)
    .await?;
    assert_eq!(target_ids, vec![pin_id]);
    Ok(())
}
