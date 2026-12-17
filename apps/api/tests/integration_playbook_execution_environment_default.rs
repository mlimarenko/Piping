mod common;
#[path = "common/isolated_app.rs"]
mod isolated_app;

use axum::{
    body::Body,
    http::{Request, StatusCode, header},
};
use piping_backend::contexts::playbooks::domain::catalog::packaged_environment_id;
use piping_inventory_domain::access_control::domain::{Action, ResourceType};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;
const URI: &str = "/api/v1/playbooks/execution-environments/default";

async fn reader(harness: &isolated_app::Harness, permitted: Uuid) -> TestResult<String> {
    let pool = &harness.state.db_pool;
    let user = Uuid::now_v7();
    let username = format!("default-reader-{}", user.simple());
    sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
        .bind(user).bind(&username).bind(format!("{username}@example.invalid")).execute(pool).await?;
    sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
        .bind(user).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
    sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'allow',$2,$3,$4,$5)")
        .bind(&username).bind(json!([Action::Read]))
        .bind(json!([ResourceType::PlaybookExecutionEnvironment]))
        .bind(json!([format!("user:{user}")])).bind(json!([permitted])).execute(pool).await?;
    let mut redis = harness.state.redis.clone();
    let _: i64 = redis::cmd("INCR")
        .arg("access_control:policies:version")
        .query_async(&mut redis)
        .await?;
    common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
        .await
        .ok_or_else(|| "reader login failed".into())
}

async fn get(
    harness: &isolated_app::Harness,
    cookie: &str,
) -> TestResult<(StatusCode, bool, Value)> {
    let request = Request::builder()
        .uri(URI)
        .header(header::COOKIE, cookie)
        .body(Body::empty())?;
    let response = harness.app.clone().oneshot(request).await?;
    let status = response.status();
    let no_store = response
        .headers()
        .get(header::CACHE_CONTROL)
        .is_some_and(|v| v == "no-store");
    let body = axum::body::to_bytes(response.into_body(), usize::MAX).await?;
    Ok((status, no_store, serde_json::from_slice(&body)?))
}

async fn insert(harness: &isolated_app::Harness, id: Uuid, enabled: bool) -> TestResult {
    sqlx::query("INSERT INTO playbook_execution_environment (id,name,image,enabled) VALUES ($1,$2,'example.test/runner',$3) ON CONFLICT (id) DO UPDATE SET enabled=EXCLUDED.enabled")
        .bind(id).bind(format!("environment-{id}")).bind(enabled).execute(&harness.state.db_pool).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn configured_default_is_addressed_enabled_and_never_falls_back() -> TestResult {
    let selected = Uuid::now_v7();
    let other = Uuid::now_v7();
    let harness = isolated_app::harness_with("default_ee_configured", 15, |settings| {
        settings.playbook_runtime.default_execution_environment_id = Some(selected);
    })
    .await?;
    insert(&harness, other, true).await?;
    let allowed = reader(&harness, selected).await?;
    let denied = reader(&harness, other).await?;
    assert_eq!(get(&harness, &allowed).await?.0, StatusCode::NOT_FOUND);
    insert(&harness, selected, false).await?;
    assert_eq!(get(&harness, &allowed).await?.0, StatusCode::NOT_FOUND);
    insert(&harness, selected, true).await?;
    let (status, no_store, body) = get(&harness, &allowed).await?;
    assert_eq!(status, StatusCode::OK);
    assert!(no_store);
    assert_eq!(body["id"], selected.to_string());
    let (status, _, body) = get(&harness, &denied).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(!body.to_string().contains(&selected.to_string()));
    assert!(
        !body
            .to_string()
            .contains(&format!("environment-{selected}"))
    );
    isolated_app::shutdown(harness).await
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn packaged_default_requires_its_enabled_row() -> TestResult {
    let harness = isolated_app::harness_with("default_ee_packaged", 15, |settings| {
        settings.playbook_runtime.default_execution_environment_id = None;
    })
    .await?;
    let packaged = packaged_environment_id();
    let other = Uuid::now_v7();
    insert(&harness, other, true).await?;
    let cookie = reader(&harness, packaged).await?;
    sqlx::query("DELETE FROM playbook_execution_environment WHERE id=$1")
        .bind(packaged)
        .execute(&harness.state.db_pool)
        .await?;
    assert_eq!(get(&harness, &cookie).await?.0, StatusCode::NOT_FOUND);
    insert(&harness, packaged, true).await?;
    let (status, no_store, body) = get(&harness, &cookie).await?;
    assert_eq!(status, StatusCode::OK);
    assert!(no_store);
    assert_eq!(body["id"], packaged.to_string());
    insert(&harness, packaged, false).await?;
    assert_eq!(get(&harness, &cookie).await?.0, StatusCode::NOT_FOUND);
    isolated_app::shutdown(harness).await
}
