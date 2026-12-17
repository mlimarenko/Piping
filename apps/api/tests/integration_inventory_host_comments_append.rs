//! PIP-823: atomic `append_comments` PATCH on the Device and VirtualMachine
//! detail URLs.
//!
//! Every case is `#[ignore]`, needs an owned PostgreSQL and Redis fixture, and
//! assumes the documented backend suite command (`--test-threads=1`).
//!
//! Resource-id scoped policies are created through the public admin API. The
//! two concurrent appends prove the row-locked read-modify-write keeps both
//! segments; the whole-row `to_jsonb(t) - 'comments'` comparison proves the
//! write leaves primary IP links, tags, custom fields, local context and every
//! relation untouched.

mod common;
#[path = "common/isolated_app.rs"]
mod isolated_app;

use axum::http::StatusCode;
use common::{
    TEST_ADMIN_PASSWORD, TEST_ADMIN_USERNAME, login_and_get_cookie, request, request_with_auth,
    unique_suffix,
};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct RestrictedSession {
    role: Uuid,
    cookie: String,
}

async fn seed_restricted_session(harness: &isolated_app::Harness) -> TestResult<RestrictedSession> {
    let pool = &harness.state.db_pool;
    let user = Uuid::now_v7();
    let username = format!("pip823-comments-{}", unique_suffix());
    sqlx::query(
        "INSERT INTO identity_user (id, username, email, status, auth_source) \
         VALUES ($1, $2, $3, 'active', 'local')",
    )
    .bind(user)
    .bind(&username)
    .bind(format!("{username}@test.local"))
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO auth_user_credential (user_id, password_hash, password_changed_at) \
         SELECT $1, c.password_hash, now() FROM auth_user_credential c \
         JOIN identity_user u ON u.id = c.user_id WHERE u.username = $2",
    )
    .bind(user)
    .bind(TEST_ADMIN_USERNAME)
    .execute(pool)
    .await?;
    let role = Uuid::now_v7();
    sqlx::query("INSERT INTO rbac_role (id, name, description) VALUES ($1, $2, NULL)")
        .bind(role)
        .bind(format!("pip823-comments-{role}"))
        .execute(pool)
        .await?;
    sqlx::query(
        "INSERT INTO rbac_role_assignment (id, user_id, group_id, role_id) \
         VALUES ($1, $2, NULL, $3)",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(role)
    .execute(pool)
    .await?;
    let cookie = login_and_get_cookie(&harness.app, &username, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("restricted login failed")?;
    Ok(RestrictedSession { role, cookie })
}

async fn add_policy(
    harness: &isolated_app::Harness,
    role: Uuid,
    resource_type: &str,
    actions: Value,
    resources: Value,
) -> TestResult {
    let payload = json!({
        "name": format!("pip823-comments-{}", unique_suffix()),
        "description": null,
        "effect": "allow",
        "actions": actions,
        "resource_types": [resource_type],
        "resources": resources,
        "constraints": null,
        "subjects": [format!("role:{role}")],
        "enabled": true,
    });
    let (status, body) = json_request(
        harness,
        "POST",
        "/api/v1/admin/access-control/policies",
        payload,
        Some(&harness.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    Ok(())
}

async fn assert_hidden_host_refuses_append(
    harness: &isolated_app::Harness,
    session: &RestrictedSession,
    host: Uuid,
    path: &str,
) -> TestResult {
    add_policy(
        harness,
        session.role,
        "INVENTORY",
        json!(["READ"]),
        json!([format!("inventory:{host}")]),
    )
    .await?;
    let (status, _) = request(&harness.app, "GET", path, None, Some(&session.cookie)).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = json_request(
        harness,
        "PATCH",
        path,
        append_body("hidden host must not receive comments"),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    Ok(())
}

async fn json_request(
    harness: &isolated_app::Harness,
    method: &str,
    path: &str,
    body: Value,
    cookie: Option<&str>,
) -> TestResult<(StatusCode, Value)> {
    let payload = body.to_string();
    let (status, bytes) = request(&harness.app, method, path, Some(&payload), cookie).await?;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)?
    };
    Ok((status, value))
}

async fn create_inventory_scope_token(
    harness: &isolated_app::Harness,
    object_id: Uuid,
    actions: &[&str],
) -> TestResult<String> {
    let payload = json!({
        "name": format!("pip823-comments-{}", unique_suffix()),
        "scopes": actions.iter().map(|action| json!({
            "action": action,
            "resource_type": "inventory",
            "resource_pattern": format!("inventory:{object_id}"),
        })).collect::<Vec<_>>(),
    });
    let (status, body) = json_request(
        harness,
        "POST",
        "/api/v1/user/settings/api-tokens",
        payload,
        Some(&harness.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let token = body["token_value"]
        .as_str()
        .ok_or("missing synthetic token")?;
    Ok(token.to_string())
}

async fn mcp_call(
    harness: &isolated_app::Harness,
    token: &str,
    tool: &str,
    arguments: Value,
) -> TestResult<Value> {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": tool, "arguments": arguments },
    });
    let (status, response) = request_with_auth(
        &harness.app,
        "POST",
        "/api/v1/mcp",
        Some(&payload.to_string()),
        None,
        Some(token),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let response: Value = serde_json::from_slice(&response)?;
    Ok(response["result"].clone())
}

async fn assert_pinned_appends(
    harness: &isolated_app::Harness,
    path: &str,
    operation_id: &str,
    token: &str,
    id: Uuid,
    other: Uuid,
    previous: &str,
) -> TestResult {
    let segment = "pinned scope addition";
    let after_rest = format!("{previous}\n{segment}");
    let payload = append_body(segment).to_string();
    let (status, response) = request_with_auth(
        &harness.app,
        "PATCH",
        path,
        Some(&payload),
        None,
        Some(token),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&response)?,
        json!({ "id": id, "comments": after_rest }),
    );
    let catalog = mcp_call(
        harness,
        token,
        "piping.rest.list_allowed_endpoints",
        json!({ "operation_id": operation_id, "include_schema": true }),
    )
    .await?;
    assert_eq!(catalog["isError"], false, "{catalog}");
    let catalog = &catalog["structuredContent"];
    assert_eq!(catalog["count"], 1, "{catalog}");
    let operation = &catalog["endpoints"][0];
    assert_eq!(operation["operation_id"], operation_id);
    assert_eq!(
        operation.pointer("/input_schema/properties/body/required"),
        Some(&json!(["append_comments"])),
        "{operation}"
    );

    let mcp_segment = "pinned MCP addition";
    let arguments = |host_id| {
        json!({
            "operation_id": operation_id,
            "path_params": { "id": host_id },
            "body": append_body(mcp_segment),
        })
    };
    let tool = "piping.rest.call_endpoint";
    let denied = mcp_call(harness, token, tool, arguments(other)).await?;
    assert_eq!(denied["isError"], true, "{denied}");
    assert_eq!(
        denied["structuredContent"]["code"], "TOKEN_SCOPE_DENIED",
        "{denied}"
    );
    let accepted = mcp_call(harness, token, tool, arguments(id)).await?;
    assert_eq!(accepted["isError"], false, "{accepted}");
    assert_eq!(
        accepted["structuredContent"]["body"],
        json!({ "id": id, "comments": format!("{after_rest}\n{mcp_segment}") }),
        "{accepted}"
    );
    Ok(())
}

#[derive(Clone, Copy)]
enum HostTable {
    Device,
    VirtualMachine,
}

impl HostTable {
    fn name(self) -> &'static str {
        match self {
            Self::Device => "dcim_device",
            Self::VirtualMachine => "virtualization_virtualmachine",
        }
    }
}

/// The whole persisted row except its `comments` column.
async fn row_without_comments(pool: &PgPool, table: HostTable, id: Uuid) -> TestResult<Value> {
    let sql = format!(
        "SELECT to_jsonb(t) - 'comments' FROM {} t WHERE id = $1",
        table.name()
    );
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .fetch_one(pool)
        .await?)
}

async fn comments_of(pool: &PgPool, table: HostTable, id: Uuid) -> TestResult<String> {
    let sql = format!("SELECT comments FROM {} WHERE id = $1", table.name());
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .fetch_one(pool)
        .await?)
}

fn append_body(segment: &str) -> Value {
    json!({ "append_comments": segment })
}

fn comment_lines(comments: &str) -> Vec<&str> {
    comments.lines().filter(|line| !line.is_empty()).collect()
}

/// Two serialized appends: each reply is the full text its own transaction
/// committed, the earlier reply is therefore a prefix of the final value, and
/// the last writer's reply equals the stored text.
fn assert_serialized_append_replies(replies: [&Value; 2], stored: &str, id: Uuid) -> TestResult {
    let mut texts = Vec::new();
    for body in replies {
        assert_eq!(body["id"], json!(id));
        let text = body["comments"]
            .as_str()
            .ok_or("append reply has no comments text")?;
        assert!(
            stored.starts_with(text),
            "each reply must carry the text its own transaction committed: {body}"
        );
        texts.push(text);
    }
    assert!(
        texts.iter().any(|text| *text == stored),
        "the last serialized append must reply with the final stored text"
    );
    assert_ne!(
        texts[0], texts[1],
        "the first append must reply before the second"
    );
    Ok(())
}

/// Give one seeded host an IP link, tag memberships, local context and a custom
/// field value so the append's "nothing else changed" comparison has data.
async fn enrich_host_row(connection: &mut PgConnection, table: HostTable, id: Uuid) -> TestResult {
    let tag: String = sqlx::query_scalar(
        "INSERT INTO inventory_tag (name, slug) \
         VALUES ('Comment fixture', 'pip823-comment-fixture') RETURNING id::text",
    )
    .fetch_one(&mut *connection)
    .await?;
    let ip: Uuid = sqlx::query_scalar(
        "INSERT INTO ipam_ipaddress (address, status, custom_field_data, dns_name, description, comments) \
         VALUES ('192.0.2.1/32', 'active', '{}', '', '', '') RETURNING id",
    )
    .fetch_one(&mut *connection)
    .await?;
    let sql = format!(
        "UPDATE {} SET tags = ARRAY[$3::text], \
         local_context_data = '{{\"site_var\": 1}}'::jsonb, \
         custom_field_data = '{{\"operator_note\": \"keep\"}}'::jsonb, \
         primary_ip4_id = $2 WHERE id = $1",
        table.name()
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .bind(ip)
        .bind(tag)
        .execute(connection)
        .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn device_comment_append_keeps_both_segments_and_the_canonical_row() -> TestResult {
    let harness = isolated_app::harness("pip823_device_comments", 7).await?;
    let pool = &harness.state.db_pool;
    let table = HostTable::Device;

    let (allowed, _) = common::seed_device(pool, "comments-allowed").await?;
    let (read_only, _) = common::seed_device(pool, "comments-read").await?;
    let (update_only, _) = common::seed_device(pool, "comments-update").await?;
    let mut fixtures = common::begin_native_fixture(pool).await?;
    enrich_host_row(&mut fixtures, table, allowed).await?;
    fixtures.commit().await?;
    let session = seed_restricted_session(&harness).await?;
    add_policy(
        &harness,
        session.role,
        "CONNECTION_TARGET",
        json!(["READ"]),
        json!([
            format!("connection_target:{allowed}"),
            format!("connection_target:{read_only}")
        ]),
    )
    .await?;
    add_policy(
        &harness,
        session.role,
        "INVENTORY",
        json!(["READ", "UPDATE"]),
        json!([format!("inventory:{allowed}")]),
    )
    .await?;
    add_policy(
        &harness,
        session.role,
        "INVENTORY",
        json!(["READ"]),
        json!([format!("inventory:{read_only}")]),
    )
    .await?;
    add_policy(
        &harness,
        session.role,
        "INVENTORY",
        json!(["UPDATE"]),
        json!([format!("inventory:{update_only}")]),
    )
    .await?;
    let before = row_without_comments(pool, table, allowed).await?;
    let path = |id: Uuid| format!("/api/v1/inventory/devices/{id}");

    // A read-only object policy cannot append.
    let (status, body) = json_request(
        &harness,
        "PATCH",
        &path(read_only),
        append_body("read-only must not append"),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(
        comments_of(pool, table, read_only).await?,
        "",
        "a read-only policy must not write comments"
    );

    // Update without Read is refused too: the reply would disclose the text.
    let (status, body) = json_request(
        &harness,
        "PATCH",
        &path(update_only),
        append_body("update-only must not read the text back"),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(
        comments_of(pool, table, update_only).await?,
        "",
        "an update-only policy must not disclose or write comments"
    );
    assert_hidden_host_refuses_append(&harness, &session, update_only, &path(update_only)).await?;
    assert_eq!(comments_of(pool, table, update_only).await?, "");

    // A read-only API-token scope on an otherwise fully privileged account is a
    // scope ceiling, not a grant.
    let token = create_inventory_scope_token(&harness, allowed, &["read"]).await?;
    let payload = append_body("scoped read token must not append").to_string();
    let (status, body) = request_with_auth(
        &harness.app,
        "PATCH",
        &path(allowed),
        Some(&payload),
        None,
        Some(&token),
    )
    .await?;
    let body: Value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body)?
    };
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(comments_of(pool, table, allowed).await?, "");
    let pinned = create_inventory_scope_token(&harness, allowed, &["read", "update"]).await?;
    let (status, _) = request_with_auth(
        &harness.app,
        "PATCH",
        &path(read_only),
        Some(&payload),
        None,
        Some(&pinned),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(comments_of(pool, table, read_only).await?.is_empty());

    // An arbitrary field is refused instead of silently ignored.
    let (status, body) = json_request(
        &harness,
        "PATCH",
        &path(allowed),
        json!({ "comments": "replace is not this contract" }),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(comments_of(pool, table, allowed).await?, "");

    let (status, body) = json_request(
        &harness,
        "PATCH",
        &path(allowed),
        append_body("   "),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(comments_of(pool, table, allowed).await?, "");

    // Two concurrent appends: both segments must survive and the reply must
    // carry the stored text after each writer's own append.
    let append_path = path(allowed);
    let first = json_request(
        &harness,
        "PATCH",
        &append_path,
        append_body("first segment"),
        Some(&session.cookie),
    );
    let second = json_request(
        &harness,
        "PATCH",
        &append_path,
        append_body("second segment"),
        Some(&session.cookie),
    );
    let ((first_status, first_body), (second_status, second_body)) =
        tokio::try_join!(first, second)?;
    assert_eq!(first_status, StatusCode::OK, "{first_body}");
    assert_eq!(second_status, StatusCode::OK, "{second_body}");

    let stored = comments_of(pool, table, allowed).await?;
    let mut lines = comment_lines(&stored);
    lines.sort_unstable();
    assert_eq!(lines, ["first segment", "second segment"]);
    assert_serialized_append_replies([&first_body, &second_body], &stored, allowed)?;
    assert_pinned_appends(
        &harness,
        &append_path,
        "inventory.append_device_comments",
        &pinned,
        allowed,
        read_only,
        &stored,
    )
    .await?;
    assert!(comments_of(pool, table, read_only).await?.is_empty());
    assert_eq!(
        row_without_comments(pool, table, allowed).await?,
        before,
        "the append must leave primary IP, tags, custom fields, local context and relations untouched"
    );

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn virtual_machine_comment_append_keeps_both_segments_and_the_canonical_row() -> TestResult {
    let harness = isolated_app::harness("pip823_vm_comments", 7).await?;
    let pool = &harness.state.db_pool;
    let table = HostTable::VirtualMachine;

    let seed_vm = |prefix: &str| {
        let id = Uuid::now_v7();
        let name = format!("{prefix}-{}", unique_suffix());
        (id, name)
    };
    let (allowed, allowed_name) = seed_vm("vm-comments-allowed");
    let (read_only, read_only_name) = seed_vm("vm-comments-read");
    let (update_only, update_only_name) = seed_vm("vm-comments-update");
    let mut fixtures = common::begin_native_fixture(pool).await?;
    for (id, name) in [
        (allowed, &allowed_name),
        (read_only, &read_only_name),
        (update_only, &update_only_name),
    ] {
        sqlx::query(
            "INSERT INTO virtualization_virtualmachine (id, custom_field_data, name, status, \
             comments, description, serial, start_on_boot, interface_count, virtual_disk_count) \
             VALUES ($1, '{}', $2, 'active', '', '', '', '', 0, 0)",
        )
        .bind(id)
        .bind(name)
        .execute(&mut *fixtures)
        .await?;
    }
    enrich_host_row(&mut fixtures, table, allowed).await?;
    fixtures.commit().await?;
    let session = seed_restricted_session(&harness).await?;
    add_policy(
        &harness,
        session.role,
        "CONNECTION_TARGET",
        json!(["READ"]),
        json!([
            format!("connection_target:{allowed}"),
            format!("connection_target:{read_only}")
        ]),
    )
    .await?;
    add_policy(
        &harness,
        session.role,
        "INVENTORY",
        json!(["READ", "UPDATE"]),
        json!([format!("inventory:{allowed}")]),
    )
    .await?;
    add_policy(
        &harness,
        session.role,
        "INVENTORY",
        json!(["READ"]),
        json!([format!("inventory:{read_only}")]),
    )
    .await?;
    add_policy(
        &harness,
        session.role,
        "INVENTORY",
        json!(["UPDATE"]),
        json!([format!("inventory:{update_only}")]),
    )
    .await?;
    let before = row_without_comments(pool, table, allowed).await?;
    let path = |id: Uuid| format!("/api/v1/inventory/virtual_machines/{id}");

    let (status, body) = json_request(
        &harness,
        "PATCH",
        &path(read_only),
        append_body("read-only must not append"),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(comments_of(pool, table, read_only).await?, "");

    let (status, body) = json_request(
        &harness,
        "PATCH",
        &path(update_only),
        append_body("update-only must not read the text back"),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(comments_of(pool, table, update_only).await?, "");
    assert_hidden_host_refuses_append(&harness, &session, update_only, &path(update_only)).await?;
    assert_eq!(comments_of(pool, table, update_only).await?, "");

    let token = create_inventory_scope_token(&harness, allowed, &["read"]).await?;
    let payload = append_body("scoped read token must not append").to_string();
    let (status, body) = request_with_auth(
        &harness.app,
        "PATCH",
        &path(allowed),
        Some(&payload),
        None,
        Some(&token),
    )
    .await?;
    let body: Value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body)?
    };
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(comments_of(pool, table, allowed).await?, "");
    let pinned = create_inventory_scope_token(&harness, allowed, &["read", "update"]).await?;
    let (status, _) = request_with_auth(
        &harness.app,
        "PATCH",
        &path(read_only),
        Some(&payload),
        None,
        Some(&pinned),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(comments_of(pool, table, read_only).await?.is_empty());

    let (status, body) = json_request(
        &harness,
        "PATCH",
        &path(allowed),
        json!({ "comments": "replace is not this contract" }),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(comments_of(pool, table, allowed).await?, "");

    let (status, body) = json_request(
        &harness,
        "PATCH",
        &path(allowed),
        append_body("   "),
        Some(&session.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(comments_of(pool, table, allowed).await?, "");

    let append_path = path(allowed);
    let first = json_request(
        &harness,
        "PATCH",
        &append_path,
        append_body("first segment"),
        Some(&session.cookie),
    );
    let second = json_request(
        &harness,
        "PATCH",
        &append_path,
        append_body("second segment"),
        Some(&session.cookie),
    );
    let ((first_status, first_body), (second_status, second_body)) =
        tokio::try_join!(first, second)?;
    assert_eq!(first_status, StatusCode::OK, "{first_body}");
    assert_eq!(second_status, StatusCode::OK, "{second_body}");

    let stored = comments_of(pool, table, allowed).await?;
    let mut lines = comment_lines(&stored);
    lines.sort_unstable();
    assert_eq!(lines, ["first segment", "second segment"]);
    assert_serialized_append_replies([&first_body, &second_body], &stored, allowed)?;
    assert_pinned_appends(
        &harness,
        &append_path,
        "inventory.append_virtual_machine_comments",
        &pinned,
        allowed,
        read_only,
        &stored,
    )
    .await?;
    assert!(comments_of(pool, table, read_only).await?.is_empty());
    assert_eq!(
        row_without_comments(pool, table, allowed).await?,
        before,
        "the append must leave primary IP, tags, custom fields, local context and relations untouched"
    );

    isolated_app::shutdown(harness).await?;
    Ok(())
}
