//! Product boundary tests for the read-only prospective create preview.
//!
//! Real REST, RBAC and PostgreSQL with a synthetic loopback PVE source. The
//! preview must make no write, no binding, no sync job and no provider call for
//! a taken, hidden, denied or wrong-provider identity.
mod common;
#[path = "common/isolated_app.rs"]
mod isolated_app;

use std::io::{Read, Write};
use std::net::{TcpListener as StdTcpListener, TcpStream};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc,
};
use std::time::Duration;

use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{ServerConfig, ServerConnection, StreamOwned};

use axum::{
    Json, Router,
    http::{Request, StatusCode},
    middleware::{self, Next},
    routing::get,
};
use chrono::{DateTime, Utc};
use piping_inventory_domain::access_control::application::CreateUserApiTokenInput;
use piping_inventory_domain::access_control::domain::{
    Action as AccessAction, ResourceType, UserApiTokenScope,
};
use piping_inventory_domain::custom_fields::domain::{
    CustomFieldType, FilterLogic, NewCustomFieldDefinition, UiEditable, UiVisible,
};
use piping_inventory_domain::inventory::application::mutation_context::{
    InternalMutationOrigin, InventoryMutationContext,
};
use piping_inventory_domain::inventory::infrastructure::persistence::repositories::write_transaction;
use piping_sync::domain::inventory_sync::InventoryIdentity;
use piping_sync::domain::{
    ConflictMode, EntityMapping, FieldMapping, InventoryEntity, MappingConfiguration,
    MappingConfigurationStatus, MappingDirection, MappingTarget, Provider, ProviderType,
    SourceEntity,
};
use piping_sync::infrastructure::persistence::{
    MappingConfigurationRepository, MappingVersionBase, ProviderRepository,
};
use serde_json::{Value, json};
use tokio::sync::Notify;
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

// ---------------------------------------------------------------------------
// Synthetic PVE GET endpoint (list + config only)
// ---------------------------------------------------------------------------

struct PveFeed {
    records: Vec<Value>,
    config: Value,
    list_calls: AtomicUsize,
    config_calls: AtomicUsize,
    config_requests: Mutex<Vec<(String, String)>>,
    stop: AtomicBool,
    pause_list: AtomicBool,
    visited: Notify,
    proceed: Mutex<Option<mpsc::Receiver<()>>>,
}

struct PveSource {
    base_url: String,
    port: u16,
    feed: Arc<PveFeed>,
    proceed: mpsc::Sender<()>,
}

impl PveSource {
    async fn start(records: Vec<Value>, config: Value) -> TestResult<Self> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = StdTcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let (proceed, proceed_rx) = mpsc::channel();
        let feed = Arc::new(PveFeed {
            records,
            config,
            list_calls: AtomicUsize::new(0),
            config_calls: AtomicUsize::new(0),
            config_requests: Mutex::new(Vec::new()),
            stop: AtomicBool::new(false),
            pause_list: AtomicBool::new(false),
            visited: Notify::new(),
            proceed: Mutex::new(Some(proceed_rx)),
        });
        let server_config = pve_server_config()?;
        let thread_feed = feed.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if thread_feed.stop.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = stream else {
                    continue;
                };
                let feed = thread_feed.clone();
                let config = server_config.clone();
                std::thread::spawn(move || {
                    let _ = pve_handle(stream, &feed, &config);
                });
            }
        });
        Ok(Self {
            base_url: format!("https://127.0.0.1:{port}"),
            port,
            feed,
            proceed,
        })
    }

    fn set_pause_list(&self, pause: bool) {
        self.feed.pause_list.store(pause, Ordering::SeqCst);
    }

    async fn wait_list(&self) {
        let _ = tokio::time::timeout(Duration::from_secs(5), self.feed.visited.notified()).await;
    }

    fn proceed(&self) {
        let _ = self.proceed.send(());
    }

    fn list_calls(&self) -> usize {
        self.feed.list_calls.load(Ordering::SeqCst)
    }

    fn config_calls(&self) -> usize {
        self.feed.config_calls.load(Ordering::SeqCst)
    }

    fn config_requests(&self) -> Vec<(String, String)> {
        self.feed
            .config_requests
            .lock()
            .expect("config request lock")
            .clone()
    }
}

impl Drop for PveSource {
    fn drop(&mut self) {
        self.feed.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }
}

fn pve_server_config() -> TestResult<Arc<ServerConfig>> {
    let dir = tempfile::tempdir()?;
    let cert_path = dir.path().join("cert.pem");
    let key_path = dir.path().join("key.pem");
    let status = std::process::Command::new("openssl")
        .args([
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=127.0.0.1",
            "-keyout",
        ])
        .arg(&key_path)
        .arg("-out")
        .arg(&cert_path)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()?;
    if !status.success() {
        return Err("pve fixture: openssl failed".into());
    }
    let cert_bytes = std::fs::read(&cert_path)?;
    let key_bytes = std::fs::read(&key_path)?;
    if cert_bytes.is_empty() || key_bytes.is_empty() {
        return Err("pve fixture: empty certificate material".into());
    }
    let cert_der = openssl::x509::X509::from_pem(&cert_bytes)?.to_der()?;
    let key_der = openssl::pkey::PKey::private_key_from_pem(&key_bytes)?.private_key_to_der()?;
    let certificate = CertificateDer::from(cert_der);
    let private_key = PrivateKeyDer::try_from(key_der)
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    let config = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![certificate], private_key)
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    Ok(Arc::new(config))
}

fn pve_handle(
    stream: TcpStream,
    feed: &PveFeed,
    config: &Arc<ServerConfig>,
) -> std::io::Result<()> {
    let connection = ServerConnection::new(config.clone())
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    let mut tls = StreamOwned::new(connection, stream);
    let mut request = Vec::new();
    let mut chunk = [0_u8; 2048];
    loop {
        let read = tls.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        request.extend_from_slice(&chunk[..read]);
        if request.windows(4).any(|window| window == b"\r\n\r\n") || request.len() > 64 * 1024 {
            break;
        }
    }
    let request = String::from_utf8_lossy(&request);
    let (method, path) = request
        .lines()
        .next()
        .and_then(|line| {
            let mut parts = line.split_whitespace();
            Some((parts.next()?, parts.next()?))
        })
        .unwrap_or(("GET", "/"));
    let (status, body) = if path.contains("/cluster/resources") {
        feed.list_calls.fetch_add(1, Ordering::SeqCst);
        if feed.pause_list.swap(false, Ordering::SeqCst) {
            feed.visited.notify_one();
            let receiver = feed.proceed.lock().expect("proceed lock").take();
            if let Some(receiver) = receiver {
                let _ = receiver.recv_timeout(Duration::from_secs(5));
            }
        }
        ("200 OK", json!({"data": &feed.records}).to_string())
    } else if path.contains("/config") {
        feed.config_calls.fetch_add(1, Ordering::SeqCst);
        feed.config_requests
            .lock()
            .expect("config request lock")
            .push((method.to_string(), path.to_string()));
        ("200 OK", json!({"data": &feed.config}).to_string())
    } else {
        ("404 Not Found", "{}".to_string())
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    tls.write_all(response.as_bytes())?;
    tls.flush()
}

// ---------------------------------------------------------------------------
// NetBox-shaped endpoint used only to prove the provider type is checked first
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct NetboxFeed {
    requests: Arc<AtomicUsize>,
}

struct NetboxSource {
    base_url: String,
    feed: NetboxFeed,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for NetboxSource {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl NetboxSource {
    async fn start() -> TestResult<Self> {
        let feed = NetboxFeed::default();
        let received = feed.clone();
        let app = Router::new()
            .fallback(get(|| async { Json(json!({"results": [], "count": 0})) }))
            .with_state(())
            .layer(middleware::from_fn(
                move |request: Request<axum::body::Body>, next: Next| {
                    received.requests.fetch_add(1, Ordering::SeqCst);
                    next.run(request)
                },
            ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let server = tokio::spawn(async move {
            axum::serve(listener, app)
                .await
                .expect("serve synthetic NetBox source");
        });
        Ok(Self {
            base_url: format!("http://{address}"),
            feed,
            server,
        })
    }

    fn requests(&self) -> usize {
        self.feed.requests.load(Ordering::SeqCst)
    }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

fn pve_qemu_row(vmid: u64, name: &str) -> Value {
    json!({
        "type": "qemu",
        "vmid": vmid,
        "node": "pve-a",
        "name": name,
        "status": "stopped"
    })
}

fn pve_qemu_config(name: &str) -> Value {
    json!({"name": name, "memory": "1024", "cores": 2, "sockets": 1})
}

async fn create_pve_source(h: &isolated_app::Harness, remote: &PveSource) -> TestResult<Uuid> {
    let id = Uuid::now_v7();
    h.state
        .repositories
        .sync_providers
        .create(Provider {
            id,
            domain_id: id,
            name: format!("pve-prospective-fixture-{id}"),
            provider_type: ProviderType::Proxmox,
            config: json!({
                "base_url": remote.base_url,
                "token_identity": "root@pam!prospective",
                "api_token": "test-token-not-a-real-secret",
                "ssl_verify": false,
            }),
            is_enabled: false,
        })
        .await?;
    Ok(id)
}

async fn create_netbox_source(
    h: &isolated_app::Harness,
    remote: &NetboxSource,
) -> TestResult<Uuid> {
    let id = Uuid::now_v7();
    h.state
        .repositories
        .sync_providers
        .create(Provider {
            id,
            domain_id: id,
            name: format!("netbox-prospective-fixture-{id}"),
            provider_type: ProviderType::Netbox,
            config: json!({
                "base_url": remote.base_url,
                "sync_mode": "pull_only",
                "api_token": "test-token-not-a-real-secret",
            }),
            is_enabled: true,
        })
        .await?;
    Ok(id)
}

/// (`source_field`, `target_field`, `forward_transform_json`)
type FieldSpec = (&'static str, &'static str, Value);

fn identity(source: &str) -> Value {
    json!({"op": "identity", "args": [{"field": source}]})
}

fn literal(value: impl serde::Serialize) -> Value {
    json!({"op": "literal", "args": [value]})
}

/// The minimum a PVE QEMU create must map: the three observed fields plus the
/// non-null native columns represented by explicit literals.
fn creatable_fields() -> Vec<FieldSpec> {
    vec![
        ("name", "name", identity("name")),
        ("configured_vcpus", "vcpus", identity("configured_vcpus")),
        (
            "configured_memory_mib",
            "memory",
            identity("configured_memory_mib"),
        ),
        ("name", "comments", literal("")),
        ("name", "description", literal("")),
        ("name", "serial", literal("")),
        ("name", "start_on_boot", literal("")),
        ("name", "status", literal("active")),
    ]
}

async fn prospective_rule(
    h: &isolated_app::Harness,
    source: Uuid,
    logical_id: Uuid,
    vmid: u64,
    fields: &[FieldSpec],
) -> TestResult {
    let vm = InventoryEntity::VirtualMachine;
    let now = Utc::now();
    let configuration = MappingConfiguration {
        logical_id,
        version_id: 1,
        name: "PVE prospective create fixture".into(),
        description: None,
        source_provider_id: source,
        target: MappingTarget::LocalInventory,
        status: MappingConfigurationStatus::Active,
        direction: MappingDirection::Pull,
        conflict_mode: ConflictMode::SourceWins,
        absence_policy: Default::default(),
        selection: Some(serde_json::from_value(json!({
            "filters": {"pve.qemu-vms": {"include_ids": [vmid.to_string()]}}
        }))?),
        created_by: None,
        created_at: now,
        retired_at: None,
    };
    let entity = EntityMapping {
        id: Uuid::now_v7(),
        mapping_config_logical_id: logical_id,
        mapping_config_version_id: 1,
        source_entity: "pve.qemu-vms".into(),
        target_entity: vm.target_key(),
        enabled: true,
        created_at: now,
    };
    let fields: Vec<_> = fields
        .iter()
        .map(|(source_field, target_field, transform)| FieldMapping {
            id: Uuid::now_v7(),
            entity_mapping_id: entity.id,
            source_field: (*source_field).into(),
            target_field: (*target_field).into(),
            forward_transform_json: transform.clone(),
            reverse_transform_json: None,
            round_trip_critical: false,
            created_at: now,
        })
        .collect();
    h.state
        .repositories
        .sync_mapping_configurations
        .insert_new_version(
            &configuration,
            &[entity],
            &fields,
            MappingVersionBase::NewRule,
        )
        .await?;
    Ok(())
}

fn derived_target_id(domain: Uuid, vmid: u64) -> Uuid {
    InventoryIdentity::new(
        domain,
        SourceEntity::new("pve.qemu-vms").expect("source kind"),
        InventoryEntity::VirtualMachine,
        vmid.to_string(),
    )
    .local_id()
}

async fn insert_vm(connection: &mut sqlx::PgConnection, id: Uuid, name: &str) -> TestResult {
    sqlx::query(
        "INSERT INTO virtualization_virtualmachine \
         (id,name,status,comments,description,interface_count,virtual_disk_count,serial,start_on_boot,custom_field_data) \
         VALUES($1,$2,'active','','',0,0,'','false','{}')",
    )
    .bind(id)
    .bind(name)
    .execute(connection)
    .await?;
    Ok(())
}

async fn insert_binding(
    h: &isolated_app::Harness,
    domain: Uuid,
    external_id: &str,
    local_id: Uuid,
) -> TestResult {
    let mut tx = h.state.db_pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    sqlx::query(
        "INSERT INTO sync_inventory_binding(domain_id,source_entity,external_id,target_entity,local_id) \
         VALUES($1,'pve.qemu-vms',$2,$3,$4)",
    )
    .bind(domain)
    .bind(external_id)
    .bind(InventoryEntity::VirtualMachine.target_key())
    .bind(local_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn seed_live_state(
    h: &isolated_app::Harness,
    domain: Uuid,
    external_id: &str,
    local_id: Uuid,
) -> TestResult {
    sqlx::query(
        "INSERT INTO sync_live_state \
         (domain_id,source_entity,local_id,target_entity,external_id,mapping_fingerprint,lifecycle) \
         VALUES($1,'pve.qemu-vms',$2,$3,$4,'fixture','retired')",
    )
    .bind(domain)
    .bind(local_id)
    .bind(InventoryEntity::VirtualMachine.target_key())
    .bind(external_id)
    .execute(&h.state.db_pool)
    .await?;
    Ok(())
}

async fn seed_captured_change(
    h: &isolated_app::Harness,
    local_id: Uuid,
    external_id: &str,
) -> TestResult {
    // Capture triggers may not exist on every test schema, so the owner row is
    // inserted directly with the fixed-origin shape the real trigger writes.
    sqlx::query(
        "INSERT INTO sync_captured_change \
         (transaction_id,source_entity,local_id,operation,origin,created_at) \
         VALUES($1,$2,$3,'insert','native',now())",
    )
    .bind(chrono::Utc::now().timestamp_micros())
    .bind(InventoryEntity::VirtualMachine.source_key())
    .bind(local_id)
    .execute(&h.state.db_pool)
    .await?;
    let _ = external_id;
    Ok(())
}

async fn seed_create_claim(h: &isolated_app::Harness, local_id: Uuid) -> TestResult {
    sqlx::query(
        "INSERT INTO sync_inventory_create_claim (target_entity, local_id, owner_kind) \
         VALUES($1,$2,'legacy_uncertain')",
    )
    .bind(InventoryEntity::VirtualMachine.target_key())
    .bind(local_id)
    .execute(&h.state.db_pool)
    .await?;
    Ok(())
}

async fn policy(h: &isolated_app::Harness, user: Uuid, document: Value) -> TestResult {
    let mut document = document;
    document["name"] = json!(format!("prospective fixture {}", Uuid::now_v7()));
    document["subjects"] = json!([format!("user:{user}")]);
    document["enabled"] = json!(true);
    let body = document.to_string();
    let (status, bytes) = common::request_with_auth(
        &h.app,
        "POST",
        "/api/v1/admin/access-control/policies",
        Some(body.as_str()),
        Some(h.cookie.as_str()),
        None,
    )
    .await?;
    assert!(
        status.is_success(),
        "{status}: {}",
        String::from_utf8_lossy(&bytes)
    );
    Ok(())
}

async fn reader(
    h: &isolated_app::Harness,
    source: Uuid,
    native_create: bool,
) -> TestResult<(Uuid, String)> {
    let actor = isolated_app::LocalActor::create(h).await?;
    let user = actor.id;
    policy(h, user, json!({
        "effect":"allow", "resource_types":["inventory"], "actions":["EXECUTE"], "resources":["inventory:*"]
    })).await?;
    policy(h, user, json!({
        "effect":"allow", "resource_types":["connection_target"], "actions":["READ"], "resources":["*"]
    })).await?;
    policy(
        h,
        user,
        json!({
            "effect":"allow", "resource_types":["inventory"], "actions":["READ"],
            "resources":[format!("inventory:source:{source}")]
        }),
    )
    .await?;
    if native_create {
        policy(h, user, json!({
            "effect":"allow", "resource_types":["inventory"], "actions":["READ"], "resources":["inventory:*"]
        })).await?;
        policy(h, user, json!({
            "effect":"allow", "resource_types":["inventory"], "actions":["CREATE"], "resources":["inventory:*"]
        })).await?;
    }
    let cookie = actor.login(h).await?;
    Ok((user, cookie))
}

fn path(logical_id: Uuid) -> String {
    format!("/api/v1/sync/mapping-configurations/{logical_id}:1/prospective-create-preview")
}

async fn create_custom_field(
    h: &isolated_app::Harness,
    name: &str,
    required: bool,
    default_value: Option<Value>,
) -> TestResult {
    let content_type_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM inventory_content_type WHERE app_label='virtualization' AND model='virtualmachine'",
    )
    .fetch_one(&h.state.db_pool)
    .await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(async {
            h.state
                .services
                .custom_field_definitions
                .create(NewCustomFieldDefinition {
                    name: name.to_string(),
                    label: name.to_string(),
                    field_type: CustomFieldType::Text,
                    description: String::new(),
                    group_name: String::new(),
                    required,
                    enforce_unique: false,
                    is_secret: false,
                    default_value,
                    weight: 100,
                    validation_minimum: None,
                    validation_maximum: None,
                    validation_regex: String::new(),
                    validation_schema: None,
                    choice_set_id: None,
                    related_object_type_id: None,
                    related_object_filter: None,
                    ui_visible: UiVisible::Always,
                    ui_editable: UiEditable::Yes,
                    is_cloneable: false,
                    search_weight: 1000,
                    filter_logic: FilterLogic::Loose,
                    object_types: vec![content_type_id],
                    applicability: Default::default(),
                })
                .await
        })
        .await?;
    Ok(())
}

async fn create_pat(
    h: &isolated_app::Harness,
    user: Uuid,
    scopes: Vec<UserApiTokenScope>,
) -> TestResult<(Uuid, String)> {
    let issued = h
        .state
        .services
        .user_api_tokens
        .create_for_user(
            user,
            CreateUserApiTokenInput {
                name: format!("pip479 read-only {}", Uuid::now_v7()),
                scopes,
                expires_in_seconds: Some(3600),
            },
            Utc::now(),
        )
        .await?;
    Ok((issued.token.id, issued.raw_token))
}

fn pat_scope(action: AccessAction, resource_type: ResourceType) -> UserApiTokenScope {
    UserApiTokenScope {
        action,
        resource_type,
        resource_pattern: "*".into(),
    }
}

async fn token_times(
    h: &isolated_app::Harness,
    token_id: Uuid,
) -> TestResult<(Option<DateTime<Utc>>, DateTime<Utc>)> {
    let times = sqlx::query_as::<_, (Option<DateTime<Utc>>, DateTime<Utc>)>(
        "SELECT last_used_at, updated_at FROM auth_user_api_token WHERE id=$1",
    )
    .bind(token_id)
    .fetch_one(&h.state.db_pool)
    .await?;
    Ok(times)
}

async fn preview_with_token(
    app: &Router,
    token: &str,
    logical_id: Uuid,
) -> TestResult<(StatusCode, Value)> {
    let (status, body) =
        common::request_with_auth(app, "POST", &path(logical_id), None, None, Some(token)).await?;
    Ok((status, serde_json::from_slice(&body)?))
}

async fn preview(app: &Router, cookie: &str, logical_id: Uuid) -> TestResult<(StatusCode, Value)> {
    let (status, body) =
        common::request_with_auth(app, "POST", &path(logical_id), None, Some(cookie), None).await?;
    Ok((status, serde_json::from_slice(&body)?))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_positive_is_zero_write() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_positive", 14).await?;
    let result = positive_zero_write(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn positive_zero_write(h: &isolated_app::Harness) -> TestResult {
    let remote = PveSource::start(
        vec![pve_qemu_row(100, "prospective-one")],
        pve_qemu_config("prospective-one"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    prospective_rule(h, source, logical, 100, &creatable_fields()).await?;
    let (_user, cookie) = reader(h, source, true).await?;

    let native_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine")
            .fetch_one(&h.state.db_pool)
            .await?;
    let bindings_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(source)
            .fetch_one(&h.state.db_pool)
            .await?;
    let jobs_before: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_job")
        .fetch_one(&h.state.db_pool)
        .await?;
    let secrets_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM secret_usage_binding WHERE consumer_id=$1")
            .bind(source)
            .fetch_one(&h.state.db_pool)
            .await?;

    let (status, body) = preview(&h.app, &cookie, logical).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["intent"], "prospective_create");
    assert_eq!(body["action"], "create");
    assert_eq!(
        body["target_id"],
        derived_target_id(source, 100).to_string()
    );
    assert_eq!(body["fields"]["name"], "prospective-one");
    assert!(
        body["plan_digest"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );

    assert_eq!(remote.list_calls(), 1);
    assert_eq!(remote.config_calls(), 1);
    let config_requests = remote.config_requests();
    assert_eq!(config_requests.len(), 1, "one addressed config GET");
    let (method, config_path) = &config_requests[0];
    assert_eq!(method, "GET");
    assert!(
        config_path.ends_with("/qemu/100/config"),
        "the GET must address the exact VMID, got {config_path}"
    );
    let native_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine")
            .fetch_one(&h.state.db_pool)
            .await?;
    let bindings_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(source)
            .fetch_one(&h.state.db_pool)
            .await?;
    let jobs_after: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_job")
        .fetch_one(&h.state.db_pool)
        .await?;
    let secrets_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM secret_usage_binding WHERE consumer_id=$1")
            .bind(source)
            .fetch_one(&h.state.db_pool)
            .await?;
    assert_eq!(
        native_after, native_before,
        "preview must not insert a native VM"
    );
    assert_eq!(bindings_after, bindings_before, "preview must not bind");
    assert_eq!(
        jobs_after, jobs_before,
        "preview must not create a sync job"
    );
    assert_eq!(
        secrets_after, secrets_before,
        "preview must not write a secret binding"
    );
    assert!(
        !body.to_string().contains("test-token-not-a-real-secret"),
        "the preview must not echo a secret"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_refuses_owned_identity_before_io() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_owned", 14).await?;
    let result = owned_identity_before_io(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn owned_identity_before_io(h: &isolated_app::Harness) -> TestResult {
    // A binding for the exact domain/kind/VMID is enough; the preview must not
    // call PVE to learn whether the record exists.
    let bound_remote = PveSource::start(vec![], pve_qemu_config("unused")).await?;
    let bound_source = create_pve_source(h, &bound_remote).await?;
    let bound_logical = Uuid::now_v7();
    prospective_rule(h, bound_source, bound_logical, 200, &creatable_fields()).await?;
    insert_binding(h, bound_source, "200", derived_target_id(bound_source, 200)).await?;
    let (_bound_user, bound_cookie) = reader(h, bound_source, true).await?;
    let (bound_status, bound_body) = preview(&h.app, &bound_cookie, bound_logical).await?;
    assert_eq!(bound_status, StatusCode::CONFLICT, "{bound_body}");
    assert_eq!(bound_remote.list_calls(), 0);
    assert_eq!(bound_remote.config_calls(), 0);

    // An occupied derived native UUID without any binding is also an owner hit.
    let occupied_remote = PveSource::start(vec![], pve_qemu_config("unused")).await?;
    let occupied_source = create_pve_source(h, &occupied_remote).await?;
    let occupied_logical = Uuid::now_v7();
    prospective_rule(
        h,
        occupied_source,
        occupied_logical,
        201,
        &creatable_fields(),
    )
    .await?;
    let mut tx = h.state.db_pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    insert_vm(&mut tx, derived_target_id(occupied_source, 201), "occupied").await?;
    tx.commit().await?;
    let (_occupied_user, occupied_cookie) = reader(h, occupied_source, true).await?;
    let (occupied_status, occupied_body) =
        preview(&h.app, &occupied_cookie, occupied_logical).await?;
    assert_eq!(occupied_status, StatusCode::CONFLICT, "{occupied_body}");
    assert_eq!(occupied_remote.list_calls(), 0);
    assert_eq!(occupied_remote.config_calls(), 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_refuses_history_owners_before_io() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_history", 14).await?;
    let result = history_owners_before_io(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn history_owners_before_io(h: &isolated_app::Harness) -> TestResult {
    // Retired live state for the same identity.
    let live_remote = PveSource::start(vec![], pve_qemu_config("unused")).await?;
    let live_source = create_pve_source(h, &live_remote).await?;
    let live_logical = Uuid::now_v7();
    prospective_rule(h, live_source, live_logical, 300, &creatable_fields()).await?;
    seed_live_state(h, live_source, "300", derived_target_id(live_source, 300)).await?;
    let (_live_user, live_cookie) = reader(h, live_source, true).await?;
    let (live_status, live_body) = preview(&h.app, &live_cookie, live_logical).await?;
    assert_eq!(live_status, StatusCode::CONFLICT, "{live_body}");
    assert_eq!(live_remote.list_calls(), 0);

    // A captured native row at the derived UUID.
    let captured_remote = PveSource::start(vec![], pve_qemu_config("unused")).await?;
    let captured_source = create_pve_source(h, &captured_remote).await?;
    let captured_logical = Uuid::now_v7();
    prospective_rule(
        h,
        captured_source,
        captured_logical,
        301,
        &creatable_fields(),
    )
    .await?;
    seed_captured_change(h, derived_target_id(captured_source, 301), "301").await?;
    let (_captured_user, captured_cookie) = reader(h, captured_source, true).await?;
    let (captured_status, captured_body) =
        preview(&h.app, &captured_cookie, captured_logical).await?;
    assert_eq!(captured_status, StatusCode::CONFLICT, "{captured_body}");
    assert_eq!(captured_remote.list_calls(), 0);

    // An outbound create claim on the derived native row.
    let claim_remote = PveSource::start(vec![], pve_qemu_config("unused")).await?;
    let claim_source = create_pve_source(h, &claim_remote).await?;
    let claim_logical = Uuid::now_v7();
    prospective_rule(h, claim_source, claim_logical, 302, &creatable_fields()).await?;
    seed_create_claim(h, derived_target_id(claim_source, 302)).await?;
    let (_claim_user, claim_cookie) = reader(h, claim_source, true).await?;
    let (claim_status, claim_body) = preview(&h.app, &claim_cookie, claim_logical).await?;
    assert_eq!(claim_status, StatusCode::CONFLICT, "{claim_body}");
    assert_eq!(claim_remote.list_calls(), 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_refuses_denied_authority_before_io() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_denied", 14).await?;
    let result = denied_authority_before_io(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn denied_authority_before_io(h: &isolated_app::Harness) -> TestResult {
    let remote = PveSource::start(vec![], pve_qemu_config("unused")).await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    prospective_rule(h, source, logical, 400, &creatable_fields()).await?;
    // Source READ/EXECUTE and native object READ are present, but no native
    // CREATE grant. The preview must refuse before PVE I/O.
    let (_user, cookie) = reader(h, source, false).await?;
    let (status, body) = preview(&h.app, &cookie, logical).await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(remote.list_calls(), 0);
    assert_eq!(remote.config_calls(), 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL, Redis and a synthetic loopback source"]
async fn prospective_create_preview_refuses_wrong_provider_before_io() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_provider", 14).await?;
    let result = wrong_provider_before_io(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn wrong_provider_before_io(h: &isolated_app::Harness) -> TestResult {
    let remote = NetboxSource::start().await?;
    let source = create_netbox_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    // The mapping declares the PVE kind on a NetBox provider. The provider type
    // must be rejected before any external request is attempted.
    prospective_rule(h, source, logical, 500, &creatable_fields()).await?;
    let (_user, cookie) = reader(h, source, true).await?;
    let (status, body) = preview(&h.app, &cookie, logical).await?;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(remote.requests(), 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_blocked_has_no_id_or_fields() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_blocked", 14).await?;
    let result = blocked_has_no_id_or_fields(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn blocked_has_no_id_or_fields(h: &isolated_app::Harness) -> TestResult {
    let remote = PveSource::start(
        vec![pve_qemu_row(600, "prospective-blocked")],
        pve_qemu_config("prospective-blocked"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    // Only the three observed fields: the native required columns are unmapped,
    // so the shared planner must block instead of promising a create.
    let all = creatable_fields();
    let fields = &all[..3];
    prospective_rule(h, source, logical, 600, fields).await?;
    let (_user, cookie) = reader(h, source, true).await?;
    let (status, body) = preview(&h.app, &cookie, logical).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["action"], "blocked");
    assert!(body["target_id"].is_null(), "{body}");
    assert!(
        body["fields"]
            .as_object()
            .is_some_and(|fields| fields.is_empty())
    );
    let blockers = body["blockers"].as_array().expect("blockers");
    assert!(!blockers.is_empty());
    let wire = body.to_string();
    assert!(!wire.contains("local_id"), "{wire}");
    assert!(!wire.contains("target_local_id"), "{wire}");
    assert!(
        !wire.contains("prospective-blocked"),
        "no existing value may leak"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_blocks_required_custom_field() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_custom_field", 14).await?;
    let result = custom_field_blocked(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn custom_field_blocked(h: &isolated_app::Harness) -> TestResult {
    let remote = PveSource::start(
        vec![pve_qemu_row(700, "prospective-custom-field")],
        pve_qemu_config("prospective-custom-field"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    prospective_rule(h, source, logical, 700, &creatable_fields()).await?;
    let content_type_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM inventory_content_type WHERE app_label='virtualization' AND model='virtualmachine'",
    )
    .fetch_one(&h.state.db_pool)
    .await?;
    let field = format!("required_{}", Uuid::now_v7().simple());
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(async {
            h.state
                .services
                .custom_field_definitions
                .create(NewCustomFieldDefinition {
                    name: field.clone(),
                    label: field,
                    field_type: CustomFieldType::Text,
                    description: String::new(),
                    group_name: String::new(),
                    required: true,
                    enforce_unique: false,
                    is_secret: false,
                    default_value: None,
                    weight: 100,
                    validation_minimum: None,
                    validation_maximum: None,
                    validation_regex: String::new(),
                    validation_schema: None,
                    choice_set_id: None,
                    related_object_type_id: None,
                    related_object_filter: None,
                    ui_visible: UiVisible::Always,
                    ui_editable: UiEditable::Yes,
                    is_cloneable: false,
                    search_weight: 1000,
                    filter_logic: FilterLogic::Loose,
                    object_types: vec![content_type_id],
                    applicability: Default::default(),
                })
                .await
        })
        .await?;
    let (_user, cookie) = reader(h, source, true).await?;
    let (status, body) = preview(&h.app, &cookie, logical).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["action"], "blocked");
    assert!(body["target_id"].is_null(), "{body}");
    let blockers = body["blockers"].as_array().expect("blockers");
    assert!(
        blockers
            .iter()
            .any(|blocker| blocker["code"] == "custom_field_blocked"),
        "{body}"
    );
    let native: i64 = sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine")
        .fetch_one(&h.state.db_pool)
        .await?;
    assert_eq!(native, 0, "a missing required custom field must not write");
    Ok(())
}

/// A rule can supply a required native field that QEMU does not expose.
#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_preserves_authored_custom_field() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_authored_cf", 14).await?;
    let result = authored_custom_field(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn authored_custom_field(h: &isolated_app::Harness) -> TestResult {
    let remote = PveSource::start(
        vec![pve_qemu_row(710, "prospective-authored-cf")],
        pve_qemu_config("prospective-authored-cf"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    let mut fields = creatable_fields();
    fields.push((
        "name",
        "custom_fields",
        literal(json!({"note": "authored-value"})),
    ));
    prospective_rule(h, source, logical, 710, &fields).await?;
    create_custom_field(h, "note", true, None).await?;
    let (_user, cookie) = reader(h, source, true).await?;
    let (status, body) = preview(&h.app, &cookie, logical).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["action"], "create", "{body}");
    assert_eq!(
        body["target_id"],
        derived_target_id(source, 710).to_string()
    );
    let wire = body.to_string();
    assert!(!wire.contains("authored-value") && !wire.contains("custom_field_data"));
    assert!(body["fields"].get("custom_fields").is_none());
    assert!(
        body["blockers"]
            .as_array()
            .is_some_and(|blockers| blockers.is_empty()),
        "{body}"
    );
    let native: i64 = sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine")
        .fetch_one(&h.state.db_pool)
        .await?;
    assert_eq!(
        native, 0,
        "the read-only preview must not insert the authored value"
    );
    Ok(())
}

/// A personal API token that reaches the read-only preview must authenticate
/// without writing `last_used_at`/`updated_at`; a denied preview keeps the same
/// zero-write property.
#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_pat_does_not_touch_token() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_pat", 14).await?;
    let result = pat_without_local_touch(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn pat_without_local_touch(h: &isolated_app::Harness) -> TestResult {
    let remote = PveSource::start(
        vec![pve_qemu_row(720, "prospective-pat")],
        pve_qemu_config("prospective-pat"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    prospective_rule(h, source, logical, 720, &creatable_fields()).await?;
    let (user, _cookie) = reader(h, source, true).await?;

    let allowed = vec![
        pat_scope(AccessAction::Execute, ResourceType::Inventory),
        pat_scope(AccessAction::Read, ResourceType::Inventory),
        pat_scope(AccessAction::Create, ResourceType::Inventory),
        pat_scope(AccessAction::Read, ResourceType::ConnectionTarget),
    ];
    let (allowed_id, allowed_token) = create_pat(h, user, allowed).await?;
    let allowed_before = token_times(h, allowed_id).await?;
    let (status, body) = preview_with_token(&h.app, &allowed_token, logical).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["action"], "create", "{body}");
    assert_eq!(
        token_times(h, allowed_id).await?,
        allowed_before,
        "a supported read-only PAT preview must not touch the token row"
    );

    let (denied_id, denied_token) = create_pat(
        h,
        user,
        vec![pat_scope(AccessAction::Read, ResourceType::Inventory)],
    )
    .await?;
    let denied_before = token_times(h, denied_id).await?;
    let (status, body) = preview_with_token(&h.app, &denied_token, logical).await?;
    assert!(
        status.is_client_error(),
        "a token without EXECUTE must be refused: {status} {body}"
    );
    assert_eq!(
        token_times(h, denied_id).await?,
        denied_before,
        "a refused read-only PAT preview must not touch the token row"
    );
    Ok(())
}

/// A native READ/CREATE revocation during the provider read must refuse before
/// any result or upstream error code is visible.
#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_refuses_revoked_authority_after_io() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_revoke", 14).await?;
    let result = revoked_authority_after_io(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn revoked_authority_after_io(h: &isolated_app::Harness) -> TestResult {
    let remote = PveSource::start(
        vec![pve_qemu_row(800, "prospective-revoked")],
        pve_qemu_config("prospective-revoked"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    prospective_rule(h, source, logical, 800, &creatable_fields()).await?;
    let (user, cookie) = reader(h, source, true).await?;
    let native_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine")
            .fetch_one(&h.state.db_pool)
            .await?;
    let bindings_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(source)
            .fetch_one(&h.state.db_pool)
            .await?;

    remote.set_pause_list(true);
    let app = h.app.clone();
    let task_cookie = cookie.clone();
    let task = tokio::spawn(async move { preview(&app, &task_cookie, logical).await });
    remote.wait_list().await;
    policy(
        h,
        user,
        json!({
            "effect":"deny", "resource_types":["inventory"], "actions":["READ","CREATE"],
            "resources":["inventory:*"]
        }),
    )
    .await?;
    remote.proceed();
    let (status, body) = task.await??;
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "revoked authority must refuse"
    );
    assert!(body.get("fields").is_none(), "no fields on refusal");
    assert!(body.get("target_id").is_none(), "no target on refusal");
    let native_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine")
            .fetch_one(&h.state.db_pool)
            .await?;
    let bindings_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(source)
            .fetch_one(&h.state.db_pool)
            .await?;
    assert_eq!(native_after, native_before);
    assert_eq!(bindings_after, bindings_before);
    Ok(())
}

/// A binding created during the provider read must be refused by the post-I/O
/// identity check even though the pre-I/O check and the plan would succeed.
#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn prospective_create_preview_refuses_identity_taken_after_io() -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let h = isolated_app::harness("pip479_prospective_late_binding", 14).await?;
    let result = identity_taken_after_io(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn identity_taken_after_io(h: &isolated_app::Harness) -> TestResult {
    let remote = PveSource::start(
        vec![pve_qemu_row(801, "prospective-late-binding")],
        pve_qemu_config("prospective-late-binding"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    prospective_rule(h, source, logical, 801, &creatable_fields()).await?;
    let (_user, cookie) = reader(h, source, true).await?;
    let bindings_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(source)
            .fetch_one(&h.state.db_pool)
            .await?;

    remote.set_pause_list(true);
    let app = h.app.clone();
    let task_cookie = cookie.clone();
    let task = tokio::spawn(async move { preview(&app, &task_cookie, logical).await });
    remote.wait_list().await;
    insert_binding(h, source, "801", Uuid::now_v7()).await?;
    remote.proceed();
    let (status, body) = task.await??;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body.get("fields").is_none(), "{body}");
    assert!(body.get("target_id").is_none(), "{body}");
    let bindings_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(source)
            .fetch_one(&h.state.db_pool)
            .await?;
    assert_eq!(
        bindings_after,
        bindings_before + 1,
        "only the fixture binding"
    );
    let native: i64 = sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine")
        .fetch_one(&h.state.db_pool)
        .await?;
    assert_eq!(native, 0, "the preview must not write a native row");
    Ok(())
}
