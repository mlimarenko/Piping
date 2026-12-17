//! OPS-315: an out-of-band signed approval issues exactly one bounded recovery
//! token, and that token cannot exceed the single role assignment it names.
//!
//! The recovery owner has no password, no OIDC binding and no session, but does
//! hold an active license seat and a role carrying `ManageRoles` over one test
//! role. Two ephemeral Ed25519 keys stand in for the local approvers; no live
//! credential or signature is used. The CLI writes the raw token only to a new
//! mode-0600 file, and the in-process router proves the token's authority on the
//! canonical role-assignment endpoint.
//!
//! Requires isolated PostgreSQL and Redis; run with
//! `cargo test -p piping-backend --test integration_access_control_recovery_token -- --ignored`.

mod common;
#[path = "common/isolated_app.rs"]
mod isolated_app;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use axum::Router;
use axum::body::{Body, Bytes, to_bytes};
use axum::http::{Request, StatusCode, header};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use openssl::pkey::{PKey, Private};
use openssl::sign::Signer;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

const ASSIGNMENTS: &str = "/api/v1/admin/access-control/role-assignments";
const ROLES: &str = "/api/v1/admin/access-control/roles";
const POLICIES: &str = "/api/v1/admin/access-control/policies";

/// The exact byte string both the CLI verifier and this fixture sign.
const PURPOSE: &[u8] = b"piping.access-control.issue-recovery-token.v1\0";

struct Approval {
    id: Uuid,
    audience: String,
    owner: Uuid,
    recipient: Uuid,
    role: Uuid,
    not_before: i64,
    not_after: i64,
}

impl Approval {
    fn message(&self) -> Vec<u8> {
        let mut message = PURPOSE.to_vec();
        message.extend_from_slice(self.id.as_bytes());
        message.extend_from_slice(self.owner.as_bytes());
        message.extend_from_slice(self.recipient.as_bytes());
        message.extend_from_slice(self.role.as_bytes());
        message.extend_from_slice(&self.not_before.to_be_bytes());
        message.extend_from_slice(&self.not_after.to_be_bytes());
        message.extend_from_slice(self.audience.as_bytes());
        message
    }

    fn document(&self, signatures: &[String]) -> Value {
        json!({
            "id": self.id,
            "audience": self.audience,
            "owner_user_id": self.owner,
            "recipient_user_id": self.recipient,
            "role_id": self.role,
            "not_before": self.not_before,
            "not_after": self.not_after,
            "signatures": signatures,
        })
    }
}

struct ApprovalKeys {
    private: [PKey<Private>; 2],
    public: [String; 2],
}

impl ApprovalKeys {
    fn generate() -> Result<Self, openssl::error::ErrorStack> {
        let first = PKey::generate_ed25519()?;
        let second = PKey::generate_ed25519()?;
        let public = [
            URL_SAFE_NO_PAD.encode(first.raw_public_key()?),
            URL_SAFE_NO_PAD.encode(second.raw_public_key()?),
        ];
        Ok(Self {
            private: [first, second],
            public,
        })
    }

    fn signatures(&self, message: &[u8]) -> Result<[String; 2], openssl::error::ErrorStack> {
        let mut first = Signer::new_without_digest(&self.private[0])?;
        let mut second = Signer::new_without_digest(&self.private[1])?;
        Ok([
            URL_SAFE_NO_PAD.encode(first.sign_oneshot_to_vec(message)?),
            URL_SAFE_NO_PAD.encode(second.sign_oneshot_to_vec(message)?),
        ])
    }

    fn authority(&self, audience: &str, owner: Uuid) -> Value {
        json!({
            "audience": audience,
            "owner_user_id": owner,
            "approver_public_keys": self.public,
        })
    }
}

struct Admin<'a> {
    app: &'a Router,
    cookie: &'a str,
}

impl<'a> Admin<'a> {
    fn new(app: &'a Router, cookie: &'a str) -> Self {
        Self { app, cookie }
    }

    async fn call(&self, method: &str, uri: &str, body: Option<Value>) -> TestResult<Value> {
        let body = body.map(|value| value.to_string());
        let (status, bytes) = common::request_with_auth(
            self.app,
            method,
            uri,
            body.as_deref(),
            Some(self.cookie),
            None,
        )
        .await?;
        if !status.is_success() {
            return Err(format!(
                "{method} {uri} answered {status}: {}",
                String::from_utf8_lossy(&bytes)
            )
            .into());
        }
        Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn create_role(&self, name: &str) -> TestResult<Uuid> {
        let created = self
            .call(
                "POST",
                ROLES,
                Some(json!({"name": name, "description": null})),
            )
            .await?;
        Ok(Uuid::parse_str(
            created["id"].as_str().ok_or("created role id")?,
        )?)
    }

    async fn create_manage_roles_policy(
        &self,
        name: &str,
        role: Uuid,
        targets: &[Uuid],
    ) -> TestResult {
        let resources: Vec<_> = targets
            .iter()
            .map(|target| format!("role:{target}"))
            .collect();
        self.call(
            "POST",
            POLICIES,
            Some(json!({
                "name": name,
                "description": null,
                "effect": "allow",
                "actions": ["MANAGE_ROLES"],
                "resource_types": ["ROLE"],
                "constraints": null,
                "subjects": [format!("role:{role}")],
                "resources": resources,
                "enabled": true,
            })),
        )
        .await?;
        Ok(())
    }

    async fn assign_role(&self, user: Uuid, role: Uuid) -> TestResult {
        self.call(
            "POST",
            ASSIGNMENTS,
            Some(json!({"user_id": user, "group_id": null, "role_id": role})),
        )
        .await?;
        Ok(())
    }
}

async fn seed_user(pool: &PgPool, label: &str) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::now_v7();
    let username = format!("ops315-{label}-{}", id.simple());
    sqlx::query(
        "INSERT INTO identity_user (id, username, email, status, auth_source) \
         VALUES ($1, $2, $3, 'active', 'local')",
    )
    .bind(id)
    .bind(&username)
    .bind(format!("{username}@test.local"))
    .execute(pool)
    .await?;
    Ok(id)
}

async fn count(pool: &PgPool, query: &'static str, user: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(query).bind(user).fetch_one(pool).await
}

async fn token_count(pool: &PgPool, user: Uuid) -> Result<i64, sqlx::Error> {
    count(
        pool,
        "SELECT COUNT(*) FROM auth_user_api_token WHERE user_id = $1",
        user,
    )
    .await
}

async fn session_count(pool: &PgPool, user: Uuid) -> Result<i64, sqlx::Error> {
    count(
        pool,
        "SELECT COUNT(*) FROM auth_session WHERE user_id = $1",
        user,
    )
    .await
}

async fn credential_count(pool: &PgPool, user: Uuid) -> Result<i64, sqlx::Error> {
    count(
        pool,
        "SELECT COUNT(*) FROM auth_user_credential WHERE user_id = $1",
        user,
    )
    .await
}

async fn seat_count(pool: &PgPool, user: Uuid) -> Result<i64, sqlx::Error> {
    count(
        pool,
        "SELECT COUNT(*) FROM license_seat_assignment \
         WHERE user_id = $1 AND revoked_at IS NULL",
        user,
    )
    .await
}

async fn recovery_audit_count(pool: &PgPool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_event \
         WHERE event_type = 'access_control.user_api_token.recovery_issued'",
    )
    .fetch_one(pool)
    .await
}

async fn assignment_count(pool: &PgPool, user: Uuid, role: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM rbac_role_assignment WHERE user_id = $1 AND role_id = $2",
    )
    .bind(user)
    .bind(role)
    .fetch_one(pool)
    .await
}

async fn invoke_cli(
    database_url: &str,
    authority: &Value,
    approval: &Value,
    dir: &Path,
    label: &str,
) -> TestResult<(std::process::Output, PathBuf)> {
    let approval_path = dir.join(format!("{label}-approval.json"));
    let output_path = dir.join(format!("{label}-token"));
    std::fs::write(&approval_path, serde_json::to_vec(approval)?)?;
    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_piping-backend"))
        .args(["access-control", "issue-recovery-token", "--approval-file"])
        .arg(&approval_path)
        .arg("--output-file")
        .arg(&output_path)
        .env_clear()
        .env("PIPING_RECOVERY_DATABASE_URL", database_url)
        .env("PIPING_RECOVERY_AUTHORITY_JSON", authority.to_string())
        .output()
        .await?;
    Ok((output, output_path))
}

async fn assert_refused(
    pool: &PgPool,
    database_url: &str,
    authority: &Value,
    approval: &Value,
    dir: &Path,
    label: &str,
    owner: Uuid,
) -> TestResult {
    let tokens_before = token_count(pool, owner).await?;
    let audits_before = recovery_audit_count(pool).await?;
    let (output, path) = invoke_cli(database_url, authority, approval, dir, label).await?;
    assert!(
        !output.status.success(),
        "approval {label} must be refused, but the CLI exited successfully"
    );
    assert!(
        !path.exists(),
        "approval {label} must not write a token file"
    );
    assert_eq!(
        token_count(pool, owner).await?,
        tokens_before,
        "approval {label} must not create a token row"
    );
    assert_eq!(
        recovery_audit_count(pool).await?,
        audits_before,
        "approval {label} must not create a recovery audit row"
    );
    Ok(())
}

async fn assign(
    app: &Router,
    token: &str,
    user: Uuid,
    role: Uuid,
) -> TestResult<(StatusCode, Value)> {
    let body = json!({"user_id": user, "group_id": null, "role_id": role}).to_string();
    let (status, bytes) =
        common::request_with_auth(app, "POST", ASSIGNMENTS, Some(&body), None, Some(token)).await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn recovery_approval_issues_one_bounded_pat_and_assignment_is_scope_limited() -> TestResult {
    let harness = isolated_app::harness("ops315_recovery", 8).await?;
    let pool = harness.state.db_pool.clone();
    let database_url = harness.state.settings.database.url.clone();
    let admin = Admin::new(&harness.app, harness.cookie.as_str());

    // The recovery owner is an active local account with no credential, no OIDC
    // binding and no session, but it holds a seat and role authority.
    let owner = seed_user(&pool, "owner").await?;
    let recipient = seed_user(&pool, "recipient").await?;
    let other_recipient = seed_user(&pool, "other-recipient").await?;
    sqlx::query("INSERT INTO license_seat_assignment (user_id) VALUES ($1)")
        .bind(owner)
        .execute(&pool)
        .await?;

    let role = admin.create_role("ops315-recovery-role").await?;
    let unrelated_role = admin.create_role("ops315-recovery-other-role").await?;
    admin
        .create_manage_roles_policy("ops315-recovery-policy", role, &[role, unrelated_role])
        .await?;
    admin.assign_role(owner, role).await?;

    assert_eq!(credential_count(&pool, owner).await?, 0);
    assert_eq!(session_count(&pool, owner).await?, 0);
    assert_eq!(seat_count(&pool, owner).await?, 1);

    let keys = ApprovalKeys::generate()?;
    let audience = format!("ops315-{}", Uuid::now_v7().simple());
    let authority = keys.authority(&audience, owner);
    let now = Utc::now().timestamp();
    let approval = Approval {
        id: Uuid::now_v7(),
        audience: audience.clone(),
        owner,
        recipient,
        role,
        not_before: now - 30,
        not_after: now + 300,
    };
    let signatures = keys.signatures(&approval.message())?;
    let dir = tempfile::tempdir()?;

    // One signature, a duplicated signature, a tampered recipient and an
    // already-expired signed window all refuse without a token, audit row or file.
    let mut single_signature = approval.document(&signatures);
    single_signature["signatures"] = json!([signatures[0].clone()]);
    assert_refused(
        &pool,
        &database_url,
        &authority,
        &single_signature,
        dir.path(),
        "single-signature",
        owner,
    )
    .await?;

    let mut duplicate_signature = approval.document(&signatures);
    duplicate_signature["signatures"] = json!([signatures[0].clone(), signatures[0].clone()]);
    assert_refused(
        &pool,
        &database_url,
        &authority,
        &duplicate_signature,
        dir.path(),
        "duplicate-signature",
        owner,
    )
    .await?;

    let mut tampered = approval.document(&signatures);
    tampered["recipient_user_id"] = json!(other_recipient);
    assert_refused(
        &pool,
        &database_url,
        &authority,
        &tampered,
        dir.path(),
        "tampered-recipient",
        owner,
    )
    .await?;

    let expired = Approval {
        id: Uuid::now_v7(),
        audience,
        owner,
        recipient,
        role,
        not_before: now - 600,
        not_after: now - 60,
    };
    let expired_signatures = keys.signatures(&expired.message())?;
    assert_refused(
        &pool,
        &database_url,
        &authority,
        &expired.document(&expired_signatures),
        dir.path(),
        "expired-window",
        owner,
    )
    .await?;
    println!(
        "recovery issuance: one or duplicate signature, tampered recipient and expired approval refused without writes"
    );

    // A valid approval issues one ordinary PAT in a new mode-0600 file. The raw
    // token never appears on stdout.
    let (output, token_path) = invoke_cli(
        &database_url,
        &authority,
        &approval.document(&signatures),
        dir.path(),
        "valid",
    )
    .await?;
    assert!(
        output.status.success(),
        "valid approval must issue a token (exit {})",
        output.status
    );
    let metadata = std::fs::metadata(&token_path)?;
    assert_eq!(
        metadata.permissions().mode() & 0o777,
        0o600,
        "recovery token file must be mode 0600"
    );
    let file_contents = std::fs::read_to_string(&token_path)?;
    let raw_token = file_contents.trim();
    assert!(
        raw_token.starts_with("pat_"),
        "the issued recovery token must be an ordinary PAT"
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.trim() == "recovery token issued",
        "the CLI must not print credential data"
    );

    assert_eq!(token_count(&pool, owner).await?, 1);
    assert_eq!(recovery_audit_count(&pool).await?, 1);
    assert_eq!(session_count(&pool, owner).await?, 0);
    let token_id: Uuid =
        sqlx::query_scalar("SELECT id FROM auth_user_api_token WHERE user_id = $1")
            .bind(owner)
            .fetch_one(&pool)
            .await?;
    let audit_target: Option<Uuid> = sqlx::query_scalar(
        "SELECT target_id FROM audit_event \
         WHERE id = $1 AND event_type = 'access_control.user_api_token.recovery_issued'",
    )
    .bind(approval.id)
    .fetch_one(&pool)
    .await?;
    assert_eq!(
        audit_target,
        Some(token_id),
        "the recovery audit row must be keyed by the approval id and name the issued token"
    );
    println!("recovery issuance: private PAT, atomic audit, zero owner sessions");

    // The token may assign exactly the approved role to exactly the approved
    // recipient. A different recipient and an unrelated role stay denied and
    // write no row.
    assert_eq!(assignment_count(&pool, recipient, role).await?, 0);
    let (status, body) = assign(&harness.app, raw_token, other_recipient, role).await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a different recipient must be denied: {body}"
    );
    assert_eq!(assignment_count(&pool, other_recipient, role).await?, 0);

    // Axum polls this body only after the initial bearer check. Expire the
    // fixture credential while the request is between authentication and write.
    let body_pool = pool.clone();
    let payload = json!({"user_id": recipient, "group_id": null, "role_id": role}).to_string();
    let body = Body::from_stream(futures_util::stream::once(async move {
        sqlx::query(
            "UPDATE auth_user_api_token SET expires_at = now() - interval '1 minute' WHERE id = $1",
        )
        .bind(token_id)
        .execute(&body_pool)
        .await?;
        Ok::<_, sqlx::Error>(Bytes::from(payload))
    }));
    let response = harness
        .app
        .clone()
        .oneshot(
            Request::post(ASSIGNMENTS)
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::AUTHORIZATION, format!("Bearer {raw_token}"))
                .body(body)?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let bytes = to_bytes(response.into_body(), 4096).await?;
    let error: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(error["reason_code"], json!("TOKEN_EXPIRED"));
    assert_eq!(assignment_count(&pool, recipient, role).await?, 0);
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT expires_at <= clock_timestamp() FROM auth_user_api_token WHERE id = $1",
        )
        .bind(token_id)
        .fetch_one(&pool)
        .await?,
        "the HTTP body must have expired the fixture token"
    );
    println!("role assignment: expiry during body extraction returned 401; no assignment");
    // Restore the original signed time in the fixture for the positive case.
    sqlx::query("UPDATE auth_user_api_token SET expires_at = $1 WHERE id = $2")
        .bind(chrono::DateTime::from_timestamp(approval.not_after, 0).ok_or("fixture expiry")?)
        .bind(token_id)
        .execute(&pool)
        .await?;

    let (status, body) = assign(&harness.app, raw_token, recipient, role).await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "the approved role/user pair must be assigned: {body}"
    );
    assert_eq!(assignment_count(&pool, recipient, role).await?, 1);

    let (status, body) = assign(&harness.app, raw_token, recipient, unrelated_role).await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "an unrelated role must be denied: {body}"
    );
    assert_eq!(assignment_count(&pool, recipient, unrelated_role).await?, 0);

    let (status, body) =
        common::request_with_auth(&harness.app, "GET", ROLES, None, None, Some(raw_token)).await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a recovery PAT must not reach unrelated routes: {}",
        String::from_utf8_lossy(&body)
    );

    // Replaying the same approval refuses and leaves exactly one token/audit row.
    let (replay, replay_path) = invoke_cli(
        &database_url,
        &authority,
        &approval.document(&signatures),
        dir.path(),
        "replay",
    )
    .await?;
    assert!(
        !replay.status.success(),
        "replaying an issued approval must be refused"
    );
    assert!(
        !replay_path.exists(),
        "a refused replay must not write a token file"
    );
    assert_eq!(token_count(&pool, owner).await?, 1);
    assert_eq!(recovery_audit_count(&pool).await?, 1);

    // Expiring the fixture token in place turns the same endpoint into a 401
    // TOKEN_EXPIRED before any write, with no clock sleep.
    sqlx::query(
        "UPDATE auth_user_api_token SET expires_at = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(token_id)
    .execute(&pool)
    .await?;
    let (status, body) = assign(&harness.app, raw_token, recipient, role).await?;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "an expired recovery token must be refused: {body}"
    );
    assert_eq!(body["code"], json!("TOKEN_EXPIRED"));
    assert_eq!(body["reason_code"], json!("TOKEN_EXPIRED"));
    assert_eq!(
        assignment_count(&pool, recipient, role).await?,
        1,
        "an expired token must not add an assignment row"
    );
    println!(
        "role assignment: approved pair allowed; other recipient, role, route, replay and expiry refused"
    );

    isolated_app::shutdown(harness).await?;
    Ok(())
}
