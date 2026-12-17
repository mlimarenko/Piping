//! Launch authorization uses each selected target's own inventory facets.
//! Run only against isolated PostgreSQL and Redis fixtures with
//! `cargo test --test integration_rest playbook_batch_authorization_runtime -- --ignored --test-threads=1`.

use super::common::execution_image_resolver::ExecutionImageResolver;
use super::common::{
    TEST_ADMIN_PASSWORD, TEST_ADMIN_USERNAME, build_test_app_state, build_test_app_state_with,
    login_and_get_cookie, request, seed_device, unique_suffix,
};
use super::project_workspace::{WorkspaceFixture, seed_workspace};
use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode, header};
use piping_backend::contexts::playbooks::domain::{
    InventorySelection, ProjectEntry, ProjectEntryContent, RevisionChange,
};
use piping_backend::contexts::playbooks::infrastructure::persistence::{
    PlaybookRepository, SqlxPlaybookRepository,
};
use piping_inventory_domain::inventory::application::{
    ConnectionTargetAuthorizationFacets, resolve_connection_target_authorization_facets,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

/// Status of the second device: a facet value no other fan-out member carries.
const SECOND_DEVICE_STATUS: &str = "planned";

/// Fixed managed-launch wire paths; preview and confirm share one contract.
const MANAGED_LAUNCH_PREVIEW_PATH: &str = "/api/v1/playbooks/managed-launches/preview";
const MANAGED_LAUNCH_CONFIRM_PATH: &str = "/api/v1/playbooks/managed-launches";

/// The verdict a launch request must reach for its whole fan-out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BatchDecision {
    Allowed,
    Denied,
}

/// One connection-target DENY policy belonging to a single caller.
struct DenyLeg {
    actions: Value,
    /// `rbac_policy.resources`; `["*"]` for the attribute-scoped cases.
    resources: Value,
    /// `rbac_policy.constraints`; `None` becomes SQL NULL, i.e. a deny leg with
    /// no constraint at all (the deny must then fire for every target).
    constraints: Option<Value>,
}

impl DenyLeg {
    /// Constrain the deny to targets whose own facet equals `attributes`.
    fn attributes(attributes: Value) -> Self {
        Self {
            actions: json!(["CONNECT"]),
            resources: json!(["*"]),
            constraints: Some(json!({ "attributes": attributes })),
        }
    }

    /// Constrain the deny by target id only, in the canonical
    /// `connection_target:{id}` resource form.
    fn resources(resources: Vec<String>) -> Self {
        Self {
            actions: json!(["CONNECT"]),
            resources: json!(resources),
            constraints: None,
        }
    }

    fn action(mut self, action: &str) -> Self {
        self.actions = json!([action]);
        self
    }
}

struct BatchAuthorizationFixtures {
    workspace: WorkspaceFixture,
    target_set_id: Uuid,
    /// Fan-out in preview order (`sort_order`): first device, VM, second device,
    /// third device. The VM and the third device are deliberately NOT first, so a
    /// resolver that only honors the leading id is caught by their cases.
    ordered_target_ids: Vec<Uuid>,
    first_device_id: Uuid,
    first_site_id: Uuid,
    second_region_id: Uuid,
    third_site_id: Uuid,
    virtual_machine_tenant_id: Uuid,
    unused_tenant_id: Uuid,
}

fn boxed(error: impl std::fmt::Display) -> Box<dyn std::error::Error + Send + Sync> {
    Box::from(error.to_string())
}

/// Boot the shared test app with a loopback execution-image resolver bound for
/// the app's whole lifetime. A launch resolves the execution environment's
/// configured image through that contract before it persists a run group, so a
/// suite about launch authorization must not depend on an unreachable default
/// runner; returning the resolver keeps its listener bound while the app runs.
async fn test_state_with_image_resolver() -> Result<
    (piping_backend::app::AppState, ExecutionImageResolver),
    Box<dyn std::error::Error + Send + Sync>,
> {
    let resolver = ExecutionImageResolver::start().await?;
    let state = build_test_app_state_with(|settings| resolver.configure(settings)).await?;
    Ok((state, resolver))
}

async fn native_fixture_tx(
    pool: &PgPool,
) -> Result<sqlx::Transaction<'_, sqlx::Postgres>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin='native'")
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

async fn insert_tenant(
    pool: &PgPool,
    name: &str,
) -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    let id = Uuid::now_v7();
    let mut tx = native_fixture_tx(pool).await?;
    sqlx::query(
        "INSERT INTO tenancy_tenant (id, custom_field_data, name, slug, description, comments) \
         VALUES ($1, '{}', $2, $2, '', '')",
    )
    .bind(id)
    .bind(name)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(id)
}

async fn insert_region(
    pool: &PgPool,
    name: &str,
) -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    let id = Uuid::now_v7();
    let mut tx = native_fixture_tx(pool).await?;
    sqlx::query(
        "INSERT INTO dcim_region (id, custom_field_data, name, slug, description, lft, rght, \
         tree_id, level, comments) VALUES ($1, '{}', $2, $2, '', 0, 0, 0, 0, '')",
    )
    .bind(id)
    .bind(name)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(id)
}

async fn device_site(
    pool: &PgPool,
    device_id: Uuid,
) -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    Ok(
        sqlx::query_scalar("SELECT site_id FROM dcim_device WHERE id = $1")
            .bind(device_id)
            .fetch_one(pool)
            .await?,
    )
}

async fn insert_virtual_machine(
    pool: &PgPool,
    vm_id: Uuid,
    name: &str,
    site_id: Uuid,
    role_id: Uuid,
    tenant_id: Option<Uuid>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut tx = native_fixture_tx(pool).await?;
    sqlx::query(
        "INSERT INTO virtualization_virtualmachine (id, custom_field_data, name, status, comments, \
         description, interface_count, virtual_disk_count, serial, start_on_boot, site_id, role_id, \
         tenant_id) VALUES ($1, '{}', $2, 'active', '', '', 0, 0, '', '', $3, $4, $5)",
    )
    .bind(vm_id)
    .bind(name)
    .bind(site_id)
    .bind(role_id)
    .bind(tenant_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Device and site rows of the fan-out, plus the region only the second device's
/// site reaches.
struct DeviceSeeds {
    first_device_id: Uuid,
    second_device_id: Uuid,
    third_device_id: Uuid,
    first_site_id: Uuid,
    third_site_id: Uuid,
    device_role_id: Uuid,
    second_region_id: Uuid,
}

/// Seed the three fan-out devices with their sites and the region behind the
/// second device's site.
///
/// The region only exists through that site, so a region-scoped verdict can only
/// be reached if the resolution hopped site → region for that target.
async fn seed_devices_and_region(
    pool: &PgPool,
    prefix: &str,
    suffix: &str,
) -> Result<DeviceSeeds, Box<dyn std::error::Error + Send + Sync>> {
    let (first_device_id, _) = seed_device(pool, prefix).await?;
    let (second_device_id, _) = seed_device(pool, prefix).await?;
    let (third_device_id, _) = seed_device(pool, prefix).await?;
    let first_site_id = device_site(pool, first_device_id).await?;
    let second_site_id = device_site(pool, second_device_id).await?;
    let third_site_id = device_site(pool, third_device_id).await?;
    let device_role_id: Uuid = sqlx::query_scalar("SELECT role_id FROM dcim_device WHERE id = $1")
        .bind(first_device_id)
        .fetch_one(pool)
        .await?;

    let second_region_id = insert_region(pool, &format!("batch-authz-region-2-{suffix}")).await?;
    insert_region(pool, &format!("batch-authz-region-3-{suffix}")).await?;
    let mut tx = native_fixture_tx(pool).await?;
    sqlx::query("UPDATE dcim_site SET region_id = $2 WHERE id = $1")
        .bind(second_site_id)
        .bind(second_region_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    Ok(DeviceSeeds {
        first_device_id,
        second_device_id,
        third_device_id,
        first_site_id,
        third_site_id,
        device_role_id,
        second_region_id,
    })
}

/// Give each device its own tenant; the second device also gets the status facet
/// no other fan-out member carries, and the VM tenant is left unassigned so a
/// tenant-scoped verdict can only come from the VM's own row.
///
/// Returns `(virtual_machine_tenant_id, unused_tenant_id)`.
async fn seed_device_tenants(
    pool: &PgPool,
    suffix: &str,
    devices: &DeviceSeeds,
) -> Result<(Uuid, Uuid), Box<dyn std::error::Error + Send + Sync>> {
    let first_tenant_id = insert_tenant(pool, &format!("batch-authz-tenant-1-{suffix}")).await?;
    let second_tenant_id = insert_tenant(pool, &format!("batch-authz-tenant-2-{suffix}")).await?;
    let third_tenant_id = insert_tenant(pool, &format!("batch-authz-tenant-3-{suffix}")).await?;
    let virtual_machine_tenant_id =
        insert_tenant(pool, &format!("batch-authz-tenant-4-{suffix}")).await?;
    let unused_tenant_id =
        insert_tenant(pool, &format!("batch-authz-tenant-unused-{suffix}")).await?;

    let mut tx = native_fixture_tx(pool).await?;
    sqlx::query("UPDATE dcim_device SET tenant_id = $2 WHERE id = $1")
        .bind(devices.first_device_id)
        .bind(first_tenant_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE dcim_device SET tenant_id = $2, status = $3 WHERE id = $1")
        .bind(devices.second_device_id)
        .bind(second_tenant_id)
        .bind(SECOND_DEVICE_STATUS)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE dcim_device SET tenant_id = $2 WHERE id = $1")
        .bind(devices.third_device_id)
        .bind(third_tenant_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    Ok((virtual_machine_tenant_id, unused_tenant_id))
}

/// Seed a managed inventory with device and VM members in a stable order.
async fn seed_template_with_target_set(
    pool: &PgPool,
    suffix: &str,
    devices: &DeviceSeeds,
    virtual_machine_tenant_id: Uuid,
) -> Result<(WorkspaceFixture, Uuid, Vec<Uuid>), Box<dyn std::error::Error + Send + Sync>> {
    let virtual_machine_id = Uuid::now_v7();
    insert_virtual_machine(
        pool,
        virtual_machine_id,
        &format!("batch-authz-{suffix}-vm"),
        devices.first_site_id,
        devices.device_role_id,
        Some(virtual_machine_tenant_id),
    )
    .await?;

    // sort_order pins the preview order the authorization loop walks.
    let members = [
        (devices.first_device_id, "device", 0_i32),
        (virtual_machine_id, "virtual_machine", 1),
        (devices.second_device_id, "device", 2),
        (devices.third_device_id, "device", 3),
    ];
    let ordered_target_ids: Vec<Uuid> = members.iter().map(|(id, _, _)| *id).collect();

    let target_set_id = Uuid::now_v7();

    sqlx::query(
        "INSERT INTO playbook_target_set (id, name, mode, selector) \
         VALUES ($1, $2, 'static', '{}'::jsonb)",
    )
    .bind(target_set_id)
    .bind(format!("batch-authz-{suffix}"))
    .execute(pool)
    .await?;
    for (target_id, source_kind, sort_order) in members {
        sqlx::query(
            "INSERT INTO playbook_target_set_member (target_set_id, target_kind, target_id, \
             source_kind, source_id, sort_order) \
             VALUES ($1, 'connection_target', $2, $3, $4, $5)",
        )
        .bind(target_set_id)
        .bind(target_id)
        .bind(source_kind)
        .bind(target_id)
        .bind(sort_order)
        .execute(pool)
        .await?;
    }

    let workspace = seed_workspace(pool, InventorySelection::Managed { target_set_id }).await?;
    Ok((workspace, target_set_id, ordered_target_ids))
}

/// Seed four members whose authorization facets differ.
async fn seed_batch_authorization_fixtures(
    pool: &PgPool,
    suffix: &str,
) -> Result<BatchAuthorizationFixtures, Box<dyn std::error::Error + Send + Sync>> {
    let prefix = format!("batch-authz-{suffix}");
    let devices = seed_devices_and_region(pool, &prefix, suffix).await?;
    let (virtual_machine_tenant_id, unused_tenant_id) =
        seed_device_tenants(pool, suffix, &devices).await?;
    let (workspace, target_set_id, ordered_target_ids) =
        seed_template_with_target_set(pool, suffix, &devices, virtual_machine_tenant_id).await?;

    Ok(BatchAuthorizationFixtures {
        workspace,
        target_set_id,
        ordered_target_ids,
        first_device_id: devices.first_device_id,
        first_site_id: devices.first_site_id,
        second_region_id: devices.second_region_id,
        third_site_id: devices.third_site_id,
        virtual_machine_tenant_id,
        unused_tenant_id,
    })
}

/// Create a fresh local identity that logs in with the fixture credential.
async fn seed_caller_identity(
    pool: &PgPool,
) -> Result<(Uuid, String), Box<dyn std::error::Error + Send + Sync>> {
    let user_id = Uuid::now_v7();
    let username = format!("batch-authz-{}", unique_suffix());
    sqlx::query(
        "INSERT INTO identity_user (id, username, email, status, auth_source) \
         VALUES ($1, $2, $3, 'active', 'local')",
    )
    .bind(user_id)
    .bind(&username)
    .bind(format!("{username}@test.local"))
    .execute(pool)
    .await?;
    // Reuse the seeded admin's local credential so this suite owns no password
    // hashing of its own.
    sqlx::query(
        "INSERT INTO auth_user_credential (user_id, password_hash, password_changed_at) \
         SELECT $1, c.password_hash, now() FROM auth_user_credential c \
         JOIN identity_user u ON u.id = c.user_id WHERE u.username = $2",
    )
    .bind(user_id)
    .bind(TEST_ADMIN_USERNAME)
    .execute(pool)
    .await?;
    Ok((user_id, username))
}

async fn seed_actor_allow(
    pool: &PgPool,
    actions: Value,
    resource_types: Value,
    resources: Value,
) -> Result<(Uuid, String), Box<dyn std::error::Error + Send + Sync>> {
    let (user_id, username) = seed_caller_identity(pool).await?;
    sqlx::query(
        "INSERT INTO rbac_policy (id, name, effect, actions, resource_types, constraints, subjects, \
         resources, enabled) \
         VALUES ($1, $2, 'allow', $3, $4, NULL, $5, $6, true)",
    )
    .bind(Uuid::now_v7())
    .bind(format!("{username}-allow"))
    .bind(actions)
    .bind(resource_types)
    .bind(json!([format!("user:{user_id}")]))
    .bind(resources)
    .execute(pool)
    .await?;
    Ok((user_id, username))
}

async fn actor_cookie(
    app: &Router,
    actor: (Uuid, String),
) -> Result<(Uuid, String), Box<dyn std::error::Error + Send + Sync>> {
    let (user_id, username) = actor;
    let cookie = login_and_get_cookie(app, &username, TEST_ADMIN_PASSWORD)
        .await
        .ok_or_else(|| boxed("fresh caller login failed"))?;
    Ok((user_id, cookie))
}

/// Create a fresh caller with the current template/target delegation actions.
async fn new_caller(
    app: &Router,
    pool: &PgPool,
    deny: Option<DenyLeg>,
) -> Result<(Uuid, String), Box<dyn std::error::Error + Send + Sync>> {
    let actor = seed_actor_allow(
        pool,
        json!([
            "READ",
            "EXECUTE",
            "EXECUTE_NATIVE",
            "CONNECT",
            "DELEGATE_CREDENTIALS"
        ]),
        json!([
            "PLAYBOOK_PROJECT",
            "PLAYBOOK_PROJECT_REVISION",
            "PLAYBOOK_EXECUTION_ENVIRONMENT",
            "PLAYBOOK_JOB_TEMPLATE",
            "PLAYBOOK_TARGET_SET",
            "CONNECTION_TARGET"
        ]),
        json!(["*"]),
    )
    .await?;
    let user_id = actor.0;
    if let Some(deny) = deny {
        let sql = if deny.constraints.is_some() {
            "INSERT INTO rbac_policy (id, name, effect, actions, resource_types, subjects, resources, constraints, enabled) VALUES ($1, $2, 'deny', $3, $4, $5, $6, $7::jsonb, true)"
        } else {
            "INSERT INTO rbac_policy (id, name, effect, actions, resource_types, subjects, resources, constraints, enabled) VALUES ($1, $2, 'deny', $3, $4, $5, $6, NULL::jsonb, true)"
        };
        let mut query = sqlx::query(sql)
            .bind(Uuid::now_v7())
            .bind(format!("{user_id}-deny"))
            .bind(&deny.actions)
            .bind(json!(["CONNECTION_TARGET"]))
            .bind(json!([format!("user:{user_id}")]))
            .bind(&deny.resources);
        if let Some(constraints) = &deny.constraints {
            query = query.bind(constraints);
        }
        query.execute(pool).await?;
    }
    actor_cookie(app, actor).await
}

async fn new_caller_cookie(
    app: &Router,
    pool: &PgPool,
    deny: Option<DenyLeg>,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    Ok(new_caller(app, pool, deny).await?.1)
}

/// Addressed project/revision/environment reads, `ExecuteNative` on the project
/// and per-target delegation. No template or saved target set is granted.
async fn new_project_caller(
    app: &Router,
    pool: &PgPool,
    workspace: &WorkspaceFixture,
    target_ids: &[Uuid],
) -> Result<(Uuid, String), Box<dyn std::error::Error + Send + Sync>> {
    let mut resources = vec![
        workspace.project.id.to_string(),
        workspace.revision.revision_id.to_string(),
        workspace.execution_environment.id.to_string(),
    ];
    resources.extend(
        target_ids
            .iter()
            .map(|id| format!("connection_target:{id}")),
    );
    let actor = seed_actor_allow(
        pool,
        json!(["READ", "EXECUTE_NATIVE", "CONNECT", "DELEGATE_CREDENTIALS"]),
        json!([
            "PLAYBOOK_PROJECT",
            "PLAYBOOK_PROJECT_REVISION",
            "PLAYBOOK_EXECUTION_ENVIRONMENT",
            "CONNECTION_TARGET"
        ]),
        json!(resources),
    )
    .await?;
    actor_cookie(app, actor).await
}

/// Launch the seeded fan-out as a fresh caller, optionally carrying one DENY leg.
async fn launch_fan_out(
    app: &Router,
    pool: &PgPool,
    fixtures: &BatchAuthorizationFixtures,
    deny: Option<DenyLeg>,
    target_ids: Option<&[Uuid]>,
) -> Result<(StatusCode, Vec<u8>), Box<dyn std::error::Error + Send + Sync>> {
    let cookie = new_caller_cookie(app, pool, deny).await?;
    let body = json!({"target_ids": target_ids}).to_string();
    request(
        app,
        "POST",
        &format!(
            "/api/v1/playbooks/job-templates/{}/launch",
            fixtures.workspace.template.id
        ),
        Some(&body),
        Some(&cookie),
    )
    .await
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis fixtures"]
async fn launch_authorization_decides_each_targets_own_facets()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (state, resolver) = test_state_with_image_resolver().await?;
    let pool = state.db_pool.clone();
    let app = piping_backend::app::build_router(state);
    let suffix = unique_suffix();
    let fixtures = seed_batch_authorization_fixtures(&pool, &suffix).await?;

    // Positive control: the same fan-out, same fixtures, no DENY leg at all is
    // authorized and queued. Every later 403 below is therefore caused by that
    // case's connection-target DENY (the connection-target resource type is the
    // only difference), and the created runs are the authorized fan-out.
    let (status, body) = launch_fan_out(&app, &pool, &fixtures, None, None).await?;
    let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    assert_eq!(
        status,
        StatusCode::CREATED,
        "all-allowed fan-out must be authorized: {payload}"
    );
    assert_ordered_fan_out(&fixtures, &payload)?;

    // The accepted launch went through the runner contract: every resolution
    // named the template's configured execution image, and the answer had to
    // pass `validate_for` before the run group was persisted.
    let resolved = resolver.requests();
    let configured_image = &fixtures.workspace.execution_environment.image;
    assert!(
        !resolved.is_empty()
            && resolved
                .iter()
                .all(|request| &request.image == configured_image),
        "the launch must resolve the template's configured execution image: {resolved:?}"
    );

    let fixture_tenant = fixtures.virtual_machine_tenant_id.to_string();
    let first_site = fixtures.first_site_id.to_string();
    let second_region = fixtures.second_region_id.to_string();
    let third_site = fixtures.third_site_id.to_string();
    let unused_tenant = fixtures.unused_tenant_id.to_string();

    let cases: Vec<(&str, DenyLeg, BatchDecision)> = vec![
        (
            "the virtual machine's own tenant",
            DenyLeg::attributes(json!({ "tenant_id": fixture_tenant })),
            BatchDecision::Denied,
        ),
        (
            "the fourth member's own site",
            DenyLeg::attributes(json!({ "site_id": third_site })),
            BatchDecision::Denied,
        ),
        (
            "the third member's region, resolved through its site",
            DenyLeg::attributes(json!({ "region_id": second_region })),
            BatchDecision::Denied,
        ),
        (
            "the third member's own status",
            DenyLeg::attributes(json!({ "status": SECOND_DEVICE_STATUS })),
            BatchDecision::Denied,
        ),
        (
            "the first member by canonical resource id",
            DenyLeg::resources(vec![format!(
                "connection_target:{}",
                fixtures.first_device_id
            )]),
            BatchDecision::Denied,
        ),
        (
            "a facet value no member carries",
            DenyLeg::attributes(json!({ "tenant_id": unused_tenant })),
            BatchDecision::Allowed,
        ),
        (
            "the site the first member (but not the second or third) sits on",
            DenyLeg::attributes(json!({ "site_id": first_site })),
            BatchDecision::Denied,
        ),
    ];

    for (label, deny, expected) in cases {
        let groups_before = template_group_count(&pool, fixtures.workspace.template.id).await?;
        let (status, body) = launch_fan_out(&app, &pool, &fixtures, Some(deny), None).await?;
        let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        match expected {
            BatchDecision::Denied => {
                assert_eq!(
                    status,
                    StatusCode::FORBIDDEN,
                    "denying {label} must deny the fan-out: {payload}"
                );
                assert_eq!(payload["code"], json!("403"), "denying {label}: {payload}");
                assert_eq!(
                    template_group_count(&pool, fixtures.workspace.template.id).await?,
                    groups_before,
                    "denying {label} must persist no run group"
                );
            }
            BatchDecision::Allowed => {
                assert_eq!(
                    status,
                    StatusCode::CREATED,
                    "denying {label} must leave every target allowed: {payload}"
                );
                assert_ordered_fan_out(&fixtures, &payload)?;
            }
        }
    }

    cleanup_workspace(&pool, &fixtures).await?;
    Ok(())
}

async fn template_group_count(pool: &PgPool, template_id: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*) FROM playbook_run_group WHERE template_id = $1")
        .bind(template_id)
        .fetch_one(pool)
        .await
}

async fn template_run_count(pool: &PgPool, template_id: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM playbook_run r JOIN playbook_run_group g ON g.id = r.run_group_id \
         WHERE g.template_id = $1",
    )
    .bind(template_id)
    .fetch_one(pool)
    .await
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis fixtures"]
async fn selected_target_denied_delegation_cannot_launch()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (state, _resolver) = test_state_with_image_resolver().await?;
    let pool = state.db_pool.clone();
    let app = piping_backend::app::build_router(state);
    let fixtures = seed_batch_authorization_fixtures(&pool, &unique_suffix()).await?;
    let selected = fixtures.ordered_target_ids[0];
    let deny = DenyLeg::resources(vec![format!("connection_target:{selected}")])
        .action("DELEGATE_CREDENTIALS");
    let groups_before = template_group_count(&pool, fixtures.workspace.template.id).await?;
    let runs_before = template_run_count(&pool, fixtures.workspace.template.id).await?;

    let (status, body) =
        launch_fan_out(&app, &pool, &fixtures, Some(deny), Some(&[selected])).await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(
        template_group_count(&pool, fixtures.workspace.template.id).await?,
        groups_before
    );
    assert_eq!(
        template_run_count(&pool, fixtures.workspace.template.id).await?,
        runs_before
    );

    cleanup_workspace(&pool, &fixtures).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis fixtures"]
async fn selected_target_protocol_constraint_uses_server_fixed_ssh()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (state, _resolver) = test_state_with_image_resolver().await?;
    let pool = state.db_pool.clone();
    let app = piping_backend::app::build_router(state);
    let fixtures = seed_batch_authorization_fixtures(&pool, &unique_suffix()).await?;
    let selected = fixtures.ordered_target_ids[0];

    // Metadata is client-controlled, but is not the launch transport protocol.
    // The request DTO rejects an unknown top-level protocol field.
    for (protocol, expected) in [("rdp", StatusCode::CREATED), ("ssh", StatusCode::FORBIDDEN)] {
        let mut deny = DenyLeg::attributes(json!({ "protocol": protocol }));
        deny.resources = json!([format!("connection_target:{selected}")]);
        let cookie = new_caller_cookie(&app, &pool, Some(deny)).await?;
        let groups_before = template_group_count(&pool, fixtures.workspace.template.id).await?;
        let runs_before = template_run_count(&pool, fixtures.workspace.template.id).await?;
        let body = json!({"target_ids": [selected], "metadata": {"protocol": "rdp"}}).to_string();
        let (status, response) = request(
            &app,
            "POST",
            &format!(
                "/api/v1/playbooks/job-templates/{}/launch",
                fixtures.workspace.template.id
            ),
            Some(&body),
            Some(&cookie),
        )
        .await?;
        assert_eq!(
            status,
            expected,
            "{protocol}: {}",
            String::from_utf8_lossy(&response)
        );
        if expected == StatusCode::FORBIDDEN {
            assert_eq!(
                template_group_count(&pool, fixtures.workspace.template.id).await?,
                groups_before
            );
            assert_eq!(
                template_run_count(&pool, fixtures.workspace.template.id).await?,
                runs_before
            );
        }
    }

    cleanup_workspace(&pool, &fixtures).await?;
    Ok(())
}

async fn cleanup_workspace(
    pool: &PgPool,
    fixtures: &BatchAuthorizationFixtures,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    sqlx::query("DELETE FROM playbook_run_group WHERE template_id = $1")
        .bind(fixtures.workspace.template.id)
        .execute(pool)
        .await?;
    fixtures.workspace.cleanup(pool).await?;
    sqlx::query("DELETE FROM playbook_target_set WHERE id = $1")
        .bind(fixtures.target_set_id)
        .execute(pool)
        .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis fixtures"]
async fn selected_targets_are_the_only_targets_authorized_and_persisted()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (state, _resolver) = test_state_with_image_resolver().await?;
    let pool = state.db_pool.clone();
    let app = piping_backend::app::build_router(state);
    let fixtures = seed_batch_authorization_fixtures(&pool, &unique_suffix()).await?;
    let selected = fixtures.ordered_target_ids[0];
    let denied = fixtures.ordered_target_ids[1];
    let deny = || DenyLeg::resources(vec![denied.to_string()]);

    let (status, body) =
        launch_fan_out(&app, &pool, &fixtures, Some(deny()), Some(&[selected])).await?;
    let payload: Value = serde_json::from_slice(&body)?;
    assert_eq!(status, StatusCode::CREATED, "{payload}");
    let group_id: Uuid = payload["run_group"]["id"]
        .as_str()
        .ok_or("run group id missing")?
        .parse()?;
    let spec: Value =
        sqlx::query_scalar("SELECT launch_spec FROM playbook_run_group WHERE id = $1")
            .bind(group_id)
            .fetch_one(&pool)
            .await?;
    assert_eq!(spec["targets"].as_array().map(Vec::len), Some(1));
    assert_eq!(spec["targets"][0]["target_id"], json!(selected));
    assert_eq!(payload["runs"].as_array().map(Vec::len), Some(1));
    assert_eq!(payload["runs"][0]["target_id"], json!(selected));
    let persisted_targets: Vec<Option<Uuid>> =
        sqlx::query_scalar("SELECT target_id FROM playbook_run WHERE run_group_id = $1")
            .bind(group_id)
            .fetch_all(&pool)
            .await?;
    assert_eq!(persisted_targets, vec![Some(selected)]);

    for selection in [None, Some(vec![denied]), Some(vec![selected, denied])] {
        let (status, body) =
            launch_fan_out(&app, &pool, &fixtures, Some(deny()), selection.as_deref()).await?;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "a denied selected target must reject the launch: {}",
            String::from_utf8_lossy(&body)
        );
        assert_eq!(
            template_group_count(&pool, fixtures.workspace.template.id).await?,
            1,
            "rejected selections must persist no run group"
        );
    }
    cleanup_workspace(&pool, &fixtures).await?;
    Ok(())
}

fn assert_ordered_fan_out(
    fixtures: &BatchAuthorizationFixtures,
    payload: &Value,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let created: Vec<String> = payload["runs"]
        .as_array()
        .ok_or_else(|| boxed("created run group without runs"))?
        .iter()
        .filter_map(|run| run["target_id"].as_str().map(str::to_string))
        .collect();
    let expected: Vec<String> = fixtures
        .ordered_target_ids
        .iter()
        .map(Uuid::to_string)
        .collect();
    assert_eq!(
        created, expected,
        "one run per authorized target, in preview order, and only those targets"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis (make test / dev stack)"]
async fn batched_facet_resolver_reports_each_targets_own_facet_set()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let state = build_test_app_state().await.map_err(boxed)?;
    let pool = state.db_pool.clone();
    let suffix = unique_suffix();
    let prefix = format!("batch-authz-resolver-{suffix}");

    let (device_id, _) = seed_device(&pool, &prefix).await?;
    let site_id = device_site(&pool, device_id).await?;
    let region_id = insert_region(&pool, &format!("batch-authz-resolver-region-{suffix}")).await?;
    let device_tenant_id =
        insert_tenant(&pool, &format!("batch-authz-resolver-dev-{suffix}")).await?;
    let mut tx = native_fixture_tx(&pool).await?;
    sqlx::query("UPDATE dcim_site SET region_id = $2 WHERE id = $1")
        .bind(site_id)
        .bind(region_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE dcim_device SET tenant_id = $2, status = $3 WHERE id = $1")
        .bind(device_id)
        .bind(device_tenant_id)
        .bind(SECOND_DEVICE_STATUS)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let device_role_id: Uuid = sqlx::query_scalar("SELECT role_id FROM dcim_device WHERE id = $1")
        .bind(device_id)
        .fetch_one(&pool)
        .await?;
    let virtual_machine_tenant_id =
        insert_tenant(&pool, &format!("batch-authz-resolver-vm-{suffix}")).await?;
    let virtual_machine_id = Uuid::now_v7();
    insert_virtual_machine(
        &pool,
        virtual_machine_id,
        &format!("{prefix}-vm"),
        site_id,
        device_role_id,
        Some(virtual_machine_tenant_id),
    )
    .await?;
    // Same UUID in both target tables: the resolver documents that the device row
    // wins, and the VM facet must not overwrite it.
    let shadowed_vm_tenant_id =
        insert_tenant(&pool, &format!("batch-authz-resolver-shadow-{suffix}")).await?;
    insert_virtual_machine(
        &pool,
        device_id,
        &format!("{prefix}-shadow-vm"),
        site_id,
        device_role_id,
        Some(shadowed_vm_tenant_id),
    )
    .await?;
    let unknown_target_id = Uuid::now_v7();

    let facets = resolve_connection_target_authorization_facets(
        &pool,
        &[device_id, virtual_machine_id, unknown_target_id],
    )
    .await?;

    assert_eq!(
        facets.len(),
        2,
        "known targets are reported and unknown ids stay absent so callers fail closed"
    );
    let device = facets
        .get(&device_id)
        .ok_or_else(|| boxed("device facets missing"))?;
    assert_eq!(
        device.tenant_id,
        Some(device_tenant_id),
        "the device row wins over the VM row sharing its UUID"
    );

    let virtual_machine = facets
        .get(&virtual_machine_id)
        .ok_or_else(|| boxed("virtual machine facets missing"))?;
    assert_eq!(
        virtual_machine.tenant_id,
        Some(virtual_machine_tenant_id),
        "a VM target keeps its own facets rather than the device's"
    );
    assert_eq!(virtual_machine.site_id, Some(site_id));

    let empty: Vec<Uuid> = Vec::new();
    assert!(
        resolve_connection_target_authorization_facets(&pool, &empty)
            .await?
            .is_empty(),
        "an empty fan-out resolves nothing"
    );
    let expected = ConnectionTargetAuthorizationFacets {
        role_id: Some(device_role_id),
        site_id: Some(site_id),
        region_id: Some(region_id),
        tenant_id: Some(device_tenant_id),
        platform_id: None,
        cluster_id: None,
        status: Some(SECOND_DEVICE_STATUS.to_string()),
    };
    assert_eq!(
        *device, expected,
        "one resolver pass must report this target's own row facets"
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Managed launch preview/confirm: explicit selection, signed proof, live checks.
// ---------------------------------------------------------------------------

async fn managed_post(
    app: &Router,
    uri: &str,
    body: &Value,
    cookie: &str,
) -> Result<(StatusCode, HeaderMap, Value), Box<dyn std::error::Error + Send + Sync>> {
    let request = Request::builder()
        .method("POST")
        .uri(uri)
        .header("cookie", cookie)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))?;
    let response = app.clone().oneshot(request).await?;
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await?;
    Ok((status, headers, serde_json::from_slice(&bytes)?))
}

fn assert_no_store(headers: &HeaderMap) {
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
}

fn template_launch(
    fixtures: &BatchAuthorizationFixtures,
    target_ids: &[Uuid],
    revision_id: Uuid,
) -> Value {
    json!({
        "source": {
            "kind": "template",
            "template_id": fixtures.workspace.template.id,
            "revision_id": revision_id,
        },
        "target_ids": target_ids,
    })
}

fn project_launch(workspace: &WorkspaceFixture, target_ids: &[Uuid]) -> Value {
    json!({
        "source": {
            "kind": "project",
            "project_id": workspace.project.id,
            "revision_id": workspace.revision.revision_id,
            "playbook_path": "site.yml",
            "execution_environment_id": workspace.execution_environment.id,
        },
        "target_ids": target_ids,
        "overrides": { "extra_vars": {} },
    })
}

fn confirm_body(launch: &Value, expected_launch_digest: &str) -> Value {
    json!({ "launch": launch, "expected_launch_digest": expected_launch_digest })
}

fn launch_digest(preview: &Value) -> String {
    let digest = preview["launch_digest"]
        .as_str()
        .expect("managed launch preview digest");
    assert!(digest.starts_with("v1."), "{digest}");
    digest.to_string()
}

async fn assert_refused_at(
    app: &Router,
    uri: &str,
    body: &Value,
    cookie: &str,
    expected: &[StatusCode],
    label: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (status, _, payload) = managed_post(app, uri, body, cookie).await?;
    assert!(expected.contains(&status), "{label}: {status} {payload}");
    let code = match status {
        StatusCode::BAD_REQUEST => "VALIDATION_ERROR",
        StatusCode::CONFLICT => "CONFLICT",
        StatusCode::FORBIDDEN => "403",
        _ => unreachable!(),
    };
    assert_eq!(payload["code"], json!(code), "{label}: {payload}");
    Ok(())
}

async fn confirm_refused(
    app: &Router,
    launch: &Value,
    digest: &str,
    cookie: &str,
    expected: &[StatusCode],
    label: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    assert_refused_at(
        app,
        MANAGED_LAUNCH_CONFIRM_PATH,
        &confirm_body(launch, digest),
        cookie,
        expected,
        label,
    )
    .await
}

fn assert_preview(
    preview: &Value,
    workspace: &WorkspaceFixture,
    revision_id: Uuid,
    expected_targets: &[Uuid],
) {
    for (field, expected) in [
        ("revision_id", json!(revision_id)),
        ("tree_sha256", json!(workspace.revision.tree_sha256)),
        (
            "execution_environment_id",
            json!(workspace.execution_environment.id),
        ),
        (
            "image_digest",
            json!(
                workspace
                    .execution_environment
                    .image
                    .split_once('@')
                    .unwrap()
                    .1
            ),
        ),
        ("playbook_paths", json!(workspace.template.playbook_paths)),
    ] {
        assert_eq!(preview[field], expected, "{field}");
    }
    launch_digest(preview);
    assert!(
        preview.get("dispatch_id").is_none()
            && preview.get("secret_env").is_none()
            && preview.get("secret_refs").is_none()
    );
    let targets = preview["targets"].as_array().unwrap();
    let mut actual: Vec<Uuid> = targets
        .iter()
        .map(|target| target["target_id"].as_str().unwrap().parse().unwrap())
        .collect();
    assert!(targets.iter().all(|target| {
        target["source_id"].is_string()
            && target["hostname"]
                .as_str()
                .is_some_and(|name| !name.is_empty())
    }));
    let mut expected = expected_targets.to_vec();
    actual.sort_unstable();
    expected.sort_unstable();
    assert_eq!(actual, expected);
}

async fn assert_confirmed(
    pool: &PgPool,
    workspace: &WorkspaceFixture,
    preview: &Value,
    created: &Value,
    template_id: Option<Uuid>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let group = &created["run_group"];
    let spec = &group["launch_spec"];
    if let Some(template_id) = template_id {
        assert_eq!(group["template_id"], json!(template_id));
    }
    assert_eq!(spec["targets"], preview["targets"]);
    assert_eq!(spec["revision_id"], preview["revision_id"]);
    assert_eq!(spec["tree_sha256"], preview["tree_sha256"]);
    let preview_targets = preview["targets"].as_array().expect("preview targets");
    let runs = created["runs"].as_array().expect("created runs");
    assert_eq!(runs.len(), preview_targets.len());
    for (run, target) in runs.iter().zip(preview_targets) {
        assert_eq!(run["target_id"], target["target_id"]);
        assert_eq!(run["hostname"], target["hostname"]);
    }
    let group_id: Uuid = group["id"].as_str().expect("run group id").parse()?;
    let (stored, stored_template, stored_project): (Value, Option<Uuid>, Option<String>) =
        sqlx::query_as(
            "SELECT launch_spec, template_id, launch_spec->>'project_id' \
             FROM playbook_run_group WHERE id = $1",
        )
        .bind(group_id)
        .fetch_one(pool)
        .await?;
    assert_eq!(stored, *spec);
    assert_eq!(stored_template, template_id);
    assert_eq!(stored_project, Some(workspace.project.id.to_string()));
    Ok(())
}

async fn project_group_count(pool: &PgPool, project_id: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM playbook_run_group \
         WHERE template_id IS NULL AND launch_spec->>'project_id' = $1",
    )
    .bind(project_id.to_string())
    .fetch_one(pool)
    .await
}

async fn project_template_count(pool: &PgPool, project_id: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*) FROM playbook_job_template WHERE project_id = $1")
        .bind(project_id)
        .fetch_one(pool)
        .await
}

async fn cleanup_project_workspace(
    pool: &PgPool,
    workspace: &WorkspaceFixture,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    sqlx::query("DELETE FROM playbook_run_group WHERE launch_spec->>'project_id' = $1")
        .bind(workspace.project.id.to_string())
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM playbook_job_template WHERE project_id = $1")
        .bind(workspace.project.id)
        .execute(pool)
        .await?;
    workspace.cleanup(pool).await
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis fixtures"]
async fn managed_template_launch_is_exact_and_refuses_tamper_drift_revocation()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (state, _resolver) = test_state_with_image_resolver().await?;
    let pool = state.db_pool.clone();
    let app = piping_backend::app::build_router(state.clone());
    let fixtures = seed_batch_authorization_fixtures(&pool, &unique_suffix()).await?;
    let (user_id, cookie) = new_caller(&app, &pool, None).await?;
    let (_, other) = new_caller(&app, &pool, None).await?;
    let revision_id = fixtures.workspace.revision.revision_id;
    let first = fixtures.ordered_target_ids[0];
    let second = fixtures.ordered_target_ids[1];
    let template_id = fixtures.workspace.template.id;
    let two = template_launch(&fixtures, &[first, second], revision_id);
    let one = template_launch(&fixtures, &[first], revision_id);

    // One exact one-off template run: preview proves the selection, confirm
    // persists the same snapshot and children.
    let (status, headers, preview_one) =
        managed_post(&app, MANAGED_LAUNCH_PREVIEW_PATH, &one, &cookie).await?;
    assert_eq!(status, StatusCode::OK, "{preview_one}");
    assert_no_store(&headers);
    assert_preview(&preview_one, &fixtures.workspace, revision_id, &[first]);
    assert_eq!(
        template_group_count(&pool, template_id).await?,
        0,
        "preview writes no run group"
    );
    let (status, headers, created) = managed_post(
        &app,
        MANAGED_LAUNCH_CONFIRM_PATH,
        &confirm_body(&one, &launch_digest(&preview_one)),
        &cookie,
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_no_store(&headers);
    assert_confirmed(
        &pool,
        &fixtures.workspace,
        &preview_one,
        &created,
        Some(template_id),
    )
    .await?;
    let groups_before = template_group_count(&pool, template_id).await?;
    let runs_before = template_run_count(&pool, template_id).await?;
    assert_eq!((groups_before, runs_before), (1, 1));

    let digest_one = launch_digest(&preview_one);
    let (status, _, preview_two) =
        managed_post(&app, MANAGED_LAUNCH_PREVIEW_PATH, &two, &cookie).await?;
    assert_eq!(status, StatusCode::OK, "{preview_two}");
    let digest_two = launch_digest(&preview_two);

    // A proof is bound to both the selection and the authenticated caller.
    let conflict = [StatusCode::CONFLICT];
    confirm_refused(
        &app,
        &two,
        &digest_one,
        &cookie,
        &conflict,
        "changed selection",
    )
    .await?;
    confirm_refused(&app, &one, &digest_two, &cookie, &conflict, "swapped proof").await?;
    confirm_refused(
        &app,
        &one,
        &digest_one,
        &other,
        &conflict,
        "another caller's proof",
    )
    .await?;
    let validation = [StatusCode::BAD_REQUEST];
    for (label, launch) in [
        (
            "an empty selection",
            template_launch(&fixtures, &[], revision_id),
        ),
        (
            "a duplicate selection",
            template_launch(&fixtures, &[first, first], revision_id),
        ),
    ] {
        assert_refused_at(
            &app,
            MANAGED_LAUNCH_PREVIEW_PATH,
            &launch,
            &cookie,
            &validation,
            label,
        )
        .await?;
    }

    // A native template is not a managed composition; restore the managed
    // inventory so the drift cases below still exercise their own cause.
    let inventory: Value =
        sqlx::query_scalar("SELECT inventory FROM playbook_job_template WHERE id = $1")
            .bind(template_id)
            .fetch_one(&pool)
            .await?;
    sqlx::query(
        "UPDATE playbook_job_template SET inventory = \
         '{\"kind\":\"native\",\"sources\":[\"inventory.yml\"],\"ssh_record_id\":null}'::jsonb \
         WHERE id = $1",
    )
    .bind(template_id)
    .execute(&pool)
    .await?;
    let native = template_launch(&fixtures, &[first], revision_id);
    assert_refused_at(
        &app,
        MANAGED_LAUNCH_PREVIEW_PATH,
        &native,
        &cookie,
        &validation,
        "native source",
    )
    .await?;
    sqlx::query("UPDATE playbook_job_template SET inventory = $2 WHERE id = $1")
        .bind(template_id)
        .bind(inventory)
        .execute(&pool)
        .await?;

    // The selected target's resolved identity drifts after preview, so the same
    // proof cannot be reproduced. The inventory trigger needs the same synthetic
    // native origin that `seed_device` establishes for its own write transaction.
    let mut tx = native_fixture_tx(&pool).await?;
    sqlx::query("UPDATE dcim_device SET name = $2 WHERE id = $1")
        .bind(first)
        .bind(format!("managed-drift-{}", unique_suffix()))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    confirm_refused(
        &app,
        &two,
        &digest_two,
        &cookie,
        &[StatusCode::BAD_REQUEST, StatusCode::CONFLICT],
        "changed composition",
    )
    .await?;

    // A new revision under a current template moves the resolved source.
    sqlx::query(
        "UPDATE playbook_job_template SET revision_selection = '{\"kind\":\"current\"}'::jsonb \
         WHERE id = $1",
    )
    .bind(template_id)
    .execute(&pool)
    .await?;
    let drifted_launch = template_launch(&fixtures, &[first], revision_id);
    let (status, _, preview) =
        managed_post(&app, MANAGED_LAUNCH_PREVIEW_PATH, &drifted_launch, &cookie).await?;
    assert_eq!(status, StatusCode::OK, "{preview}");
    let drifted_digest = launch_digest(&preview);
    let revision_b = SqlxPlaybookRepository::new(pool.clone())
        .change_project_revision(
            fixtures.workspace.project.id,
            revision_id,
            vec![RevisionChange::Put {
                entry: ProjectEntry {
                    path: "site.yml".into(),
                    content: ProjectEntryContent::File {
                        bytes: b"- hosts: all\n  tasks:\n    - ansible.builtin.debug:\n        msg: moved\n"
                            .to_vec(),
                        executable: false,
                    },
                },
            }],
            None,
        )
        .await?;
    confirm_refused(
        &app,
        &drifted_launch,
        &drifted_digest,
        &cookie,
        &conflict,
        "new current revision",
    )
    .await?;

    // The same authenticated session previews the new revision, then loses its
    // grants before confirmation.
    let revoked_launch = template_launch(&fixtures, &[first], revision_b.revision_id);
    let (status, _, revoked_preview) =
        managed_post(&app, MANAGED_LAUNCH_PREVIEW_PATH, &revoked_launch, &cookie).await?;
    assert_eq!(status, StatusCode::OK, "{revoked_preview}");
    let revoked_digest = launch_digest(&revoked_preview);
    let updated = sqlx::query(
        "UPDATE rbac_policy SET actions = actions - 'EXECUTE' \
         WHERE effect = 'allow' AND subjects @> $1::jsonb AND actions ? 'EXECUTE'",
    )
    .bind(json!([format!("user:{user_id}")]))
    .execute(&pool)
    .await?;
    assert_eq!(updated.rows_affected(), 1);
    let mut redis = state.redis.clone();
    let _: i64 = redis::cmd("INCR")
        .arg("access_control:policies:version")
        .query_async(&mut redis)
        .await?;
    confirm_refused(
        &app,
        &revoked_launch,
        &revoked_digest,
        &cookie,
        &[StatusCode::FORBIDDEN],
        "revoked template Execute with the read and target grants still present",
    )
    .await?;

    assert_eq!(
        template_group_count(&pool, template_id).await?,
        groups_before,
        "every refusal persists no run group"
    );
    assert_eq!(
        template_run_count(&pool, template_id).await?,
        runs_before,
        "every refusal persists no run"
    );
    cleanup_workspace(&pool, &fixtures).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis fixtures"]
async fn managed_template_launch_intersects_explicit_selection_with_saved_membership()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (state, _resolver) = test_state_with_image_resolver().await?;
    let pool = state.db_pool.clone();
    let app = piping_backend::app::build_router(state);
    let fixtures = seed_batch_authorization_fixtures(&pool, &unique_suffix()).await?;
    let (_, cookie) = new_caller(&app, &pool, None).await?;
    let revision_id = fixtures.workspace.revision.revision_id;
    let first = fixtures.ordered_target_ids[0];
    let third = fixtures.ordered_target_ids[3];

    // The request names two of the four saved members in the reverse of the
    // membership order. Preview returns the intersection in saved-set order and
    // leaves the unselected saved members out.
    let launch = template_launch(&fixtures, &[third, first], revision_id);
    let (status, _, preview) =
        managed_post(&app, MANAGED_LAUNCH_PREVIEW_PATH, &launch, &cookie).await?;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_preview(&preview, &fixtures.workspace, revision_id, &[first, third]);
    let preview_ids: Vec<Uuid> = preview["targets"]
        .as_array()
        .expect("preview targets")
        .iter()
        .map(|target| target["target_id"].as_str().unwrap().parse().unwrap())
        .collect();
    assert_eq!(
        preview_ids,
        vec![first, third],
        "saved membership order and no unselected member"
    );

    // A selected id whose membership row is gone must not fall back to the whole
    // saved set: the exact-selection check rejects the launch instead.
    sqlx::query(
        "DELETE FROM playbook_target_set_member WHERE target_set_id = $1 AND target_id = $2",
    )
    .bind(fixtures.target_set_id)
    .bind(third)
    .execute(&pool)
    .await?;
    assert_refused_at(
        &app,
        MANAGED_LAUNCH_PREVIEW_PATH,
        &launch,
        &cookie,
        &[StatusCode::CONFLICT],
        "selection no longer in the saved set",
    )
    .await?;
    cleanup_workspace(&pool, &fixtures).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis fixtures"]
async fn managed_project_launch_persists_no_template_or_target_set()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (state, _resolver) = test_state_with_image_resolver().await?;
    let pool = state.db_pool.clone();
    let app = piping_backend::app::build_router(state);
    let workspace = seed_workspace(
        &pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    SqlxPlaybookRepository::new(pool.clone())
        .delete_job_template(workspace.template.id)
        .await?;
    let suffix = unique_suffix();
    let (first, _) = seed_device(&pool, &format!("managed-project-{suffix}")).await?;
    let (second, _) = seed_device(&pool, &format!("managed-project-{suffix}")).await?;
    seed_device(&pool, &format!("managed-project-unselected-{suffix}")).await?;
    let targets = [first, second];
    let (_, cookie) = new_project_caller(&app, &pool, &workspace, &targets).await?;
    let project_id = workspace.project.id;
    let launch = project_launch(&workspace, &targets);
    assert_eq!(project_template_count(&pool, project_id).await?, 0);
    assert_eq!(project_group_count(&pool, project_id).await?, 0);

    let (status, headers, preview) =
        managed_post(&app, MANAGED_LAUNCH_PREVIEW_PATH, &launch, &cookie).await?;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_no_store(&headers);
    assert_preview(
        &preview,
        &workspace,
        workspace.revision.revision_id,
        &targets,
    );
    assert_eq!(
        project_template_count(&pool, project_id).await?,
        0,
        "project preview writes no template row"
    );
    assert_eq!(
        project_group_count(&pool, project_id).await?,
        0,
        "project preview writes no run group"
    );

    let (status, headers, created) = managed_post(
        &app,
        MANAGED_LAUNCH_CONFIRM_PATH,
        &confirm_body(&launch, &launch_digest(&preview)),
        &cookie,
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_no_store(&headers);
    assert_confirmed(&pool, &workspace, &preview, &created, None).await?;
    assert_eq!(
        project_template_count(&pool, project_id).await?,
        0,
        "project confirm creates no template row"
    );
    assert_eq!(project_group_count(&pool, project_id).await?, 1);
    cleanup_project_workspace(&pool, &workspace).await?;
    Ok(())
}
