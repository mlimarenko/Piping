//! Bound selection preview and pull authorization with real policies, PostgreSQL
//! and synthetic VM observations from an addressed loopback source.
#[path = "integration_sync_bound_preview/addressed_pull.rs"]
mod addressed_pull;
mod common;
#[path = "common/isolated_app.rs"]
mod isolated_app;

use std::collections::{BTreeMap, BTreeSet};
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
    extract::{Request, State},
    http::{Method, StatusCode},
    middleware::{self, Next},
    routing::get,
};
use chrono::Utc;
use piping_inventory_domain::inventory::application::mutation_context::{
    InternalMutationOrigin, InventoryMutationContext,
};
use piping_inventory_domain::inventory::infrastructure::persistence::repositories::write_transaction;
use piping_sync::domain::inventory_sync::InventoryIdentity;
use piping_sync::domain::{
    ConflictMode, EntityMapping, FieldMapping, InventoryEntity, MappingConfiguration,
    MappingConfigurationStatus, MappingDirection, MappingTarget, Provider, ProviderType,
};
use piping_sync::infrastructure::persistence::{
    MappingConfigurationRepository, MappingVersionBase, ProviderRepository,
};
use serde_json::{Value, json};
use tokio::sync::Notify;
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct PveFeed {
    records: Vec<Value>,
    config: Value,
    accepted_token: Mutex<Option<Uuid>>,
    token_identity: String,
    api_token: Uuid,
    list_calls: AtomicUsize,
    config_calls: AtomicUsize,
    requests: Mutex<Vec<(String, String)>>,
    pause_list: AtomicBool,
    fail_list: AtomicBool,
    visited: Notify,
    proceed: Mutex<Option<mpsc::Receiver<()>>>,
}

struct PveSource {
    base_url: String,
    port: u16,
    feed: Arc<PveFeed>,
    proceed: mpsc::Sender<()>,
    stop: Arc<AtomicBool>,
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
            accepted_token: Mutex::new(None),
            token_identity: format!("observer-{port}@pve!preview"),
            api_token: Uuid::new_v4(),
            list_calls: AtomicUsize::new(0),
            config_calls: AtomicUsize::new(0),
            requests: Mutex::new(Vec::new()),
            pause_list: AtomicBool::new(false),
            fail_list: AtomicBool::new(false),
            visited: Notify::new(),
            proceed: Mutex::new(Some(proceed_rx)),
        });
        let server_config = pve_server_config()?;
        let stop = Arc::new(AtomicBool::new(false));
        let thread_feed = feed.clone();
        let thread_stop = stop.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if thread_stop.load(Ordering::SeqCst) {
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
            stop,
        })
    }

    fn set_pause_list(&self, pause: bool) {
        self.feed.pause_list.store(pause, Ordering::SeqCst);
    }

    fn set_fail_list(&self, fail: bool) {
        self.feed.fail_list.store(fail, Ordering::SeqCst);
    }

    /// Accept only `token` from here on. A runner that still carries the
    /// credential resolved before this call receives a real 401.
    fn set_accepted_token(&self, token: Uuid) {
        *self.feed.accepted_token.lock().expect("token lock") = Some(token);
    }

    async fn wait_list(&self) -> TestResult {
        tokio::time::timeout(Duration::from_secs(5), self.feed.visited.notified()).await?;
        Ok(())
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

    fn requests(&self) -> Vec<(String, String)> {
        self.feed.requests.lock().expect("request log").clone()
    }
}

impl Drop for PveSource {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }
}

fn pve_server_config() -> TestResult<Arc<ServerConfig>> {
    // One ephemeral self-signed pair for this ignored loopback fixture only.
    // The key is written only inside a private tempdir; the process exit, file
    // bounds and cleanup are checked and nothing is printed.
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
    if cert_bytes.is_empty()
        || cert_bytes.len() > 16 * 1024
        || key_bytes.is_empty()
        || key_bytes.len() > 16 * 1024
    {
        return Err("pve fixture: openssl bounds".into());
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
        if request.windows(4).any(|window| window == &b"\r\n\r\n"[..]) || request.len() > 64 * 1024
        {
            break;
        }
    }
    let request = String::from_utf8_lossy(&request);
    let mut request_line = request
        .lines()
        .next()
        .unwrap_or_default()
        .split_whitespace();
    let method = request_line.next().unwrap_or_default();
    let path = request_line.next().unwrap_or("/");
    feed.requests
        .lock()
        .expect("request log")
        .push((method.to_string(), path.to_string()));
    let accepted = feed
        .accepted_token
        .lock()
        .expect("token lock")
        .unwrap_or(feed.api_token);
    let expected = format!("PVEAPIToken={}={}", feed.token_identity, accepted);
    let authorized = request
        .lines()
        .skip(1)
        .take_while(|line| !line.is_empty())
        .any(|line| {
            line.split_once(':').is_some_and(|(key, value)| {
                key.eq_ignore_ascii_case("authorization") && value.trim() == expected
            })
        });
    let (status, body) = if !authorized {
        ("401 Unauthorized", "{}".to_string())
    } else if path.contains("/cluster/resources") {
        feed.list_calls.fetch_add(1, Ordering::SeqCst);
        if feed.pause_list.swap(false, Ordering::SeqCst) {
            feed.visited.notify_one();
            let receiver = feed.proceed.lock().expect("proceed lock").take();
            if let Some(receiver) = receiver {
                receiver
                    .recv_timeout(Duration::from_secs(10))
                    .map_err(std::io::Error::other)?;
            }
        }
        if feed.fail_list.load(Ordering::SeqCst) {
            (
                "500 Internal Server Error",
                json!({"errors": ["synthetic upstream failure"]}).to_string(),
            )
        } else {
            ("200 OK", json!({"data": &feed.records}).to_string())
        }
    } else if path.contains("/config") {
        feed.config_calls.fetch_add(1, Ordering::SeqCst);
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

#[derive(Clone, Default)]
struct Feed {
    requests: Arc<AtomicUsize>,
    mutations: Arc<AtomicUsize>,
    pause: Arc<AtomicBool>,
    visited: Arc<Notify>,
    proceed: Arc<Notify>,
    records: Arc<Vec<Value>>,
}

struct Source {
    base_url: String,
    feed: Feed,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Source {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Source {
    async fn start(records: Vec<Value>) -> TestResult<Self> {
        let feed = Feed {
            records: Arc::new(records),
            ..Feed::default()
        };
        let received = feed.clone();
        let app = Router::new()
            .route("/api/schema/", get(schema))
            .route("/api/virtualization/virtual-machines/", get(records_page))
            .with_state(feed.clone())
            .layer(middleware::from_fn(move |request: Request, next: Next| {
                received.requests.fetch_add(1, Ordering::SeqCst);
                if request.method() != Method::GET {
                    received.mutations.fetch_add(1, Ordering::SeqCst);
                }
                next.run(request)
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let server = tokio::spawn(async move {
            axum::serve(listener, app)
                .await
                .expect("serve synthetic VM source");
        });
        Ok(Self {
            base_url: format!("http://{address}"),
            feed,
            server,
        })
    }
}

async fn schema() -> Json<Value> {
    Json(json!({
        "openapi":"3.0.0",
        "paths": {
            "/api/virtualization/virtual-machines/": {"get": {}},
            "/api/virtualization/virtual-machines/{id}/": {"get": {
                "responses": {"200":{"content":{"application/json":{"schema":{
                    "$ref":"#/components/schemas/VirtualMachine"
                }}}}}
            }}
        },
        "components": {"schemas":{
            "VirtualMachine":{"type":"object","properties":{
                "id":{"type":"integer"}, "name":{"type":"string"},
                "memory":{"type":"integer"}, "vcpus":{"type":"number"},
                "pool":{"type":"string"}, "cluster":{"type":"object"}
            }}
        }}
    }))
}

async fn records_page(State(feed): State<Feed>) -> Json<Value> {
    if feed.pause.swap(false, Ordering::SeqCst) {
        feed.visited.notify_one();
        feed.proceed.notified().await;
    }
    Json(json!({
        "count": feed.records.len(), "next": null, "previous": null,
        "results": feed.records.as_ref()
    }))
}

async fn create_source(h: &isolated_app::Harness, source: &Source) -> TestResult<Uuid> {
    let id = Uuid::now_v7();
    h.state.repositories.sync_providers.create(Provider {
        id,
        domain_id: id,
        name: format!("preview-fixture-{id}"),
        provider_type: ProviderType::Netbox,
        config: json!({"base_url":source.base_url, "sync_mode":"pull_only", "api_token":Uuid::now_v7().to_string()}),
        is_enabled: true,
    }).await?;
    Ok(id)
}

async fn create_pve_source(h: &isolated_app::Harness, remote: &PveSource) -> TestResult<Uuid> {
    let id = Uuid::now_v7();
    h.state
        .repositories
        .sync_providers
        .create(Provider {
            id,
            domain_id: id,
            name: format!("pve-preview-fixture-{id}"),
            provider_type: ProviderType::Proxmox,
            config: json!({
                "base_url": remote.base_url,
                "token_identity": remote.feed.token_identity,
                "ssl_verify": false,
                "api_token": remote.feed.api_token,
            }),
            is_enabled: false,
        })
        .await?;
    Ok(id)
}

async fn pve_rule(
    h: &isolated_app::Harness,
    source: Uuid,
    logical_id: Uuid,
    vmid: u64,
) -> TestResult {
    pve_rule_with_filters(h, source, logical_id, vmid, None, None, None).await
}

async fn pve_rule_with_filters(
    h: &isolated_app::Harness,
    source: Uuid,
    logical_id: Uuid,
    vmid: u64,
    pool: Option<&str>,
    tags: Option<&str>,
    exclude_tags: Option<&str>,
) -> TestResult {
    let include_ids = [vmid.to_string()];
    let exclude_ids: Vec<String> = Vec::new();
    pve_rule_selection(
        h,
        source,
        logical_id,
        &include_ids,
        &exclude_ids,
        pool,
        tags,
        exclude_tags,
    )
    .await
}

async fn pve_rule_selection(
    h: &isolated_app::Harness,
    source: Uuid,
    logical_id: Uuid,
    include_ids: &[String],
    exclude_ids: &[String],
    pool: Option<&str>,
    tags: Option<&str>,
    exclude_tags: Option<&str>,
) -> TestResult {
    let vm = InventoryEntity::VirtualMachine;
    let now = Utc::now();
    let mut include = Vec::new();
    if let Some(pool) = pool {
        include.push(json!({"field": "pool", "equals": pool}));
    }
    if let Some(tags) = tags {
        include.push(json!({"field": "tags", "contains": tags}));
    }
    let mut exclude = Vec::new();
    if let Some(exclude_tags) = exclude_tags {
        exclude.push(json!({"field": "tags", "contains": exclude_tags}));
    }
    let configuration = MappingConfiguration {
        logical_id,
        version_id: 1,
        name: "PVE bound preview fixture".into(),
        description: None,
        source_provider_id: source,
        target: MappingTarget::LocalInventory,
        status: MappingConfigurationStatus::Active,
        direction: MappingDirection::Pull,
        conflict_mode: ConflictMode::SourceWins,
        absence_policy: Default::default(),
        selection: Some(serde_json::from_value(json!({
            "filters": {"pve.qemu-vms": {
                "include_ids": include_ids,
                "exclude_ids": exclude_ids,
                "include": include,
                "exclude": exclude
            }}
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
    let fields: Vec<_> = [
        ("name", "name"),
        ("configured_vcpus", "vcpus"),
        ("configured_memory_mib", "memory"),
    ]
    .into_iter()
    .map(|(source, target)| FieldMapping {
        id: Uuid::now_v7(),
        entity_mapping_id: entity.id,
        source_field: source.into(),
        target_field: target.into(),
        forward_transform_json: json!({"op":"identity","args":[{"field":source}]}),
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

async fn bind_pve_vm(
    h: &isolated_app::Harness,
    source: Uuid,
    n: u128,
    external_id: &str,
) -> TestResult<Uuid> {
    let id = Uuid::from_u128(n);
    let mut tx = h.state.db_pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    insert_vm(&mut tx, id, &format!("pve-native-{n}")).await?;
    sqlx::query(
        "INSERT INTO sync_inventory_binding(domain_id,source_entity,external_id,target_entity,local_id) \
         VALUES($1,'pve.qemu-vms',$2,$3,$4)",
    )
    .bind(source)
    .bind(external_id)
    .bind(InventoryEntity::VirtualMachine.target_key())
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(id)
}

async fn create_native_vm(h: &isolated_app::Harness, id: Uuid) -> TestResult {
    let mut tx = h.state.db_pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    insert_vm(&mut tx, id, "rebound-native").await?;
    tx.commit().await?;
    Ok(())
}

async fn rebind_pve_vm(
    h: &isolated_app::Harness,
    source: Uuid,
    external_id: &str,
    local_id: Uuid,
) -> TestResult {
    let mut tx = h.state.db_pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    sqlx::query(
        "UPDATE sync_inventory_binding SET local_id=$1 \
         WHERE domain_id=$2 AND source_entity='pve.qemu-vms' AND external_id=$3",
    )
    .bind(local_id)
    .bind(source)
    .bind(external_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn rule(
    h: &isolated_app::Harness,
    source: Uuid,
    logical_id: Uuid,
    version: i32,
    predicates: &[&str],
    cluster: bool,
) -> TestResult {
    let vm = InventoryEntity::VirtualMachine;
    let now = Utc::now();
    let base = if version == 1 {
        MappingVersionBase::NewRule
    } else {
        MappingVersionBase::FromVersion(version - 1)
    };
    let configuration = MappingConfiguration {
        logical_id,
        version_id: version,
        name: "Bound preview fixture".into(),
        description: None,
        source_provider_id: source,
        target: MappingTarget::LocalInventory,
        status: MappingConfigurationStatus::Active,
        direction: MappingDirection::Pull,
        conflict_mode: ConflictMode::SourceWins,
        absence_policy: Default::default(),
        selection: Some(serde_json::from_value(json!({
            "filters": {(vm.source_key()): {
                "include": predicates.iter().map(|field| {
                    json!({"field":field,"equals":"match"})
                }).collect::<Vec<_>>()
            }}
        }))?),
        created_by: None,
        created_at: now,
        retired_at: None,
    };
    let entity = EntityMapping {
        id: Uuid::now_v7(),
        mapping_config_logical_id: logical_id,
        mapping_config_version_id: version,
        source_entity: vm.source_key().into(),
        target_entity: vm.target_key(),
        enabled: true,
        created_at: now,
    };
    let fields: Vec<_> = ["name", "cluster"]
        .into_iter()
        .filter(|field| cluster || *field == "name")
        .map(|field| FieldMapping {
            id: Uuid::now_v7(),
            entity_mapping_id: entity.id,
            source_field: field.into(),
            target_field: field.into(),
            forward_transform_json: json!({"op":"identity","args":[{"field":field}]}),
            reverse_transform_json: None,
            round_trip_critical: false,
            created_at: now,
        })
        .collect();
    h.state
        .repositories
        .sync_mapping_configurations
        .insert_new_version(&configuration, &[entity], &fields, base)
        .await?;
    Ok(())
}

async fn bind_fixture(
    h: &isolated_app::Harness,
    source: Uuid,
    entity: InventoryEntity,
    n: u128,
    external_id: &str,
) -> TestResult<Uuid> {
    let id = Uuid::from_u128(n);
    let mut tx = h.state.db_pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    if entity == InventoryEntity::VirtualMachine {
        insert_vm(&mut tx, id, &format!("native-{n}")).await?;
    } else {
        sqlx::query(
            "INSERT INTO virtualization_cluster(id,name,status,comments,description,custom_field_data,type_id) \
             SELECT $1,$2,'active','','','{}',id FROM virtualization_clustertype \
             WHERE slug='virtualization'",
        ).bind(id).bind(format!("native-cluster-{n}")).execute(&mut *tx).await?;
    }
    sqlx::query(
        "INSERT INTO sync_inventory_binding(domain_id,source_entity,external_id,target_entity,local_id) \
         VALUES($1,$2,$3,$4,$5)",
    ).bind(source).bind(entity.source_key()).bind(external_id).bind(entity.target_key()).bind(id)
     .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(id)
}

async fn insert_vm(connection: &mut sqlx::PgConnection, id: Uuid, name: &str) -> TestResult {
    sqlx::query(
        "INSERT INTO virtualization_virtualmachine \
         (id,name,status,comments,description,interface_count,virtual_disk_count,serial,start_on_boot,custom_field_data) \
         VALUES($1,$2,'active','','',0,0,'','','{}')",
    )
    .bind(id)
    .bind(name)
    .execute(connection)
    .await?;
    Ok(())
}

async fn policy(h: &isolated_app::Harness, user: Uuid, mut document: Value) -> TestResult<Uuid> {
    document["name"] = json!(format!("preview fixture {}", Uuid::now_v7()));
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
    let response: Value = serde_json::from_slice(&bytes)?;
    Ok(Uuid::parse_str(
        response["id"].as_str().ok_or("missing policy ID")?,
    )?)
}

async fn reader(
    h: &isolated_app::Harness,
    source: Uuid,
    source_read: bool,
) -> TestResult<(Uuid, String)> {
    let actor = isolated_app::LocalActor::create(h).await?;
    let user = actor.id;
    policy(h, user, json!({
        "effect":"allow", "resource_types":["inventory"], "actions":["EXECUTE"], "resources":["inventory:*"]
    })).await?;
    policy(h, user, json!({
        "effect":"allow", "resource_types":["connection_target"], "actions":["READ"], "resources":["*"]
    })).await?;
    if source_read {
        grant_source_read(h, user, source).await?;
    }
    let cookie = actor.login(h).await?;
    Ok((user, cookie))
}

async fn grant_source_read(
    h: &isolated_app::Harness,
    user: Uuid,
    source: Uuid,
) -> TestResult<Uuid> {
    policy(
        h,
        user,
        json!({
            "effect":"allow", "resource_types":["inventory"], "actions":["READ"],
            "resources":[format!("inventory:source:{source}")]
        }),
    )
    .await
}

async fn grant_native_read(h: &isolated_app::Harness, user: Uuid, ids: &[Uuid]) -> TestResult {
    policy(
        h,
        user,
        json!({
            "effect":"allow", "resource_types":["inventory"], "actions":["READ"],
            "resources":ids.iter().map(|id| format!("inventory:{id}")).collect::<Vec<_>>()
        }),
    )
    .await?;
    Ok(())
}

fn path(rule: Uuid, query: &str) -> String {
    format!("/api/v1/sync/mapping-configurations/{rule}:1/selection-preview{query}")
}

async fn request(app: &Router, cookie: &str, uri: &str) -> TestResult<(StatusCode, Value)> {
    let (status, body) =
        common::request_with_auth(app, "POST", uri, None, Some(cookie), None).await?;
    Ok((status, serde_json::from_slice(&body)?))
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and uses a synthetic loopback source"]
async fn saved_bound_preview_and_pasted_sample_keep_separate_authority() -> TestResult {
    let h = isolated_app::harness("pip475_preview_seam", 14).await?;
    let result = preview_authority_seam(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn preview_authority_seam(h: &isolated_app::Harness) -> TestResult {
    let remote = Source::start(vec![json!({"id":701175,"name":"match"})]).await?;
    let source = create_source(h, &remote).await?;
    let logical_id = Uuid::now_v7();
    rule(h, source, logical_id, 1, &["name"], false).await?;
    let vm_kind = InventoryEntity::VirtualMachine;
    let local = bind_fixture(h, source, vm_kind, 175, "701175").await?;
    let (user, cookie) = reader(h, source, true).await?;
    grant_native_read(h, user, &[local]).await?;

    let bound_path = path(logical_id, "?limit=1");
    let (status, saved) = request(&h.app, &cookie, &bound_path).await?;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["scope"], "visible_bound_virtual_machines");
    assert_eq!(saved["mapping_version"], format!("{logical_id}:1"));
    assert_eq!(saved["items"][0]["local_id"], local.to_string());
    assert_eq!(saved["items"][0]["reason"], json!({"reason": "matched"}));
    let source_reads = remote.feed.requests.load(Ordering::SeqCst);
    assert_eq!(source_reads, 2);

    let sample_path = "/api/v1/sync/mapping-configurations/preview";
    let target = vm_kind.target_key();
    let draft = json!({
        "mapping_config": {
            "name": "Unsaved transform",
            "source_provider_id": source,
            "target": {"kind": "local_inventory"},
            "direction": "pull",
            "conflict_mode": "source_wins",
            "entity_mappings": [{
                "source_entity": vm_kind.source_key(),
                "target_entity": target.as_str(),
                "field_mappings": [{
                    "source_field": "name",
                    "target_field": "name",
                    "forward_transform": {"operator": "trim", "args": {"field": "name"}}
                }]
            }]
        },
        "sample_record": {"name": "  pasted draft  "}
    })
    .to_string();
    let post_sample = || {
        common::request_with_auth(
            &h.app,
            "POST",
            sample_path,
            Some(draft.as_str()),
            Some(cookie.as_str()),
            None,
        )
    };
    assert_eq!(post_sample().await?.0, StatusCode::FORBIDDEN);
    for (action, effect) in [("READ", "allow"), ("EXECUTE", "deny")] {
        policy(
            h,
            user,
            json!({
                "effect":effect, "resource_types":["inventory"], "actions":[action],
                "resources":["inventory:*"]
            }),
        )
        .await?;
    }
    let (status, bytes) = post_sample().await?;
    let pasted: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(status, StatusCode::OK, "{pasted}");
    assert_eq!(pasted["result"][target.as_str()]["name"], "pasted draft");
    assert!(pasted.get("items").is_none());
    assert!(pasted.get("total").is_none());
    assert_eq!(
        request(&h.app, &cookie, &bound_path).await?.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(remote.feed.requests.load(Ordering::SeqCst), source_reads);
    assert_eq!(remote.feed.mutations.load(Ordering::SeqCst), 0);
    let versions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mapping_configurations WHERE logical_id=$1")
            .bind(logical_id)
            .fetch_one(&h.state.db_pool)
            .await?;
    assert_eq!(versions, 1);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and uses a synthetic loopback source"]
async fn bound_selection_preview_filters_before_count_and_page() -> TestResult {
    let h = isolated_app::harness("pip486_bound_page", 14).await?;
    let result = filters_before_count_and_page(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn filters_before_count_and_page(h: &isolated_app::Harness) -> TestResult {
    let remote = Source::start(vec![
        json!({"id":701100,"name":"match"}),
        json!({"id":701103}),
        json!({"id":701102,"name":"no"}),
        json!({"id":701104,"name":"match"}),
        json!({"id":701101,"name":"match"}),
        json!({"id":701105,"name":"match"}),
        json!({"id":701106,"name":"match"}),
    ])
    .await?;
    let source = create_source(h, &remote).await?;
    let selection = Uuid::now_v7();
    rule(h, source, selection, 1, &["name"], false).await?;
    let vm = InventoryEntity::VirtualMachine;
    let hidden = bind_fixture(h, source, vm, 1, "701100").await?;
    let included = bind_fixture(h, source, vm, 2, "701101").await?;
    let excluded = bind_fixture(h, source, vm, 3, "701102").await?;
    let unknown = bind_fixture(h, source, vm, 4, "701103").await?;
    let hidden_host = bind_fixture(h, source, vm, 5, "701105").await?;
    let denied_by_domain = bind_fixture(h, source, vm, 6, "701106").await?;
    // A readable row at the derived UUID still has no stored binding.
    let unbound = InventoryIdentity::netbox(source, vm, &json!(701104))?.local_id();
    let mut tx = h.state.db_pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    insert_vm(&mut tx, unbound, "unbound").await?;
    tx.commit().await?;
    let (actor, cookie) = reader(h, source, true).await?;
    grant_native_read(
        h,
        actor,
        &[
            included,
            excluded,
            unknown,
            hidden_host,
            denied_by_domain,
            unbound,
        ],
    )
    .await?;
    policy(
        h,
        actor,
        json!({
            "effect":"deny", "resource_types":["connection_target"], "actions":["READ"],
            "resources":[format!("connection_target:{hidden_host}")]
        }),
    )
    .await?;
    policy(
        h,
        actor,
        json!({
            "effect":"deny", "resource_types":["inventory"], "actions":["READ"],
            "resources":[format!("inventory:{denied_by_domain}")],
            "constraints":{"sync_domain_id":source}
        }),
    )
    .await?;
    let (status, page) = request(&h.app, &cookie, &path(selection, "?limit=2")).await?;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["scope"], "visible_bound_virtual_machines");
    assert_eq!(page["total"], 3);
    assert_eq!(page["items"].as_array().map(Vec::len), Some(2));
    assert_eq!(page["items"][0]["local_id"], json!(included));
    assert_eq!(page["items"][0]["outcome"], "included");
    assert_eq!(page["items"][0]["reason"], json!({"reason":"matched"}));
    assert_eq!(page["items"][1]["local_id"], json!(excluded));
    assert_eq!(page["items"][1]["outcome"], "excluded");
    assert_eq!(
        page["items"][1]["reason"],
        json!({"reason":"include_not_matched","field":"name"})
    );
    let (_, tail) = request(&h.app, &cookie, &path(selection, "?limit=2&offset=2")).await?;
    assert_eq!(tail["total"], 3);
    assert_eq!(tail["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(tail["items"][0]["local_id"], json!(unknown));
    assert_eq!(tail["items"][0]["outcome"], "unknown");
    assert_eq!(
        tail["items"][0]["reason"],
        json!({"reason":"include_unknown","field":"name"})
    );
    assert_eq!(remote.feed.mutations.load(Ordering::SeqCst), 0);
    let (name, last_seen_job): (String, Option<Uuid>) = sqlx::query_as(
        "SELECT vm.name,b.last_seen_job_id FROM virtualization_virtualmachine vm \
         JOIN sync_inventory_binding b ON b.local_id = vm.id \
         WHERE vm.id = $1 AND b.domain_id = $2",
    )
    .bind(included)
    .bind(source)
    .fetch_one(&h.state.db_pool)
    .await?;
    assert_eq!((name.as_str(), last_seen_job), ("native-2", None));
    let wire = format!("{page}{tail}");
    for private in [
        hidden.to_string(),
        hidden_host.to_string(),
        denied_by_domain.to_string(),
        unbound.to_string(),
        "701104".into(),
        "external_id".into(),
    ] {
        assert!(!wire.contains(&private));
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and uses a synthetic loopback source"]
async fn saved_bound_preview_isolates_colliding_source_domains() -> TestResult {
    let h = isolated_app::harness("pip486_bound_domains", 14).await?;
    let result = colliding_source_domains(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn colliding_source_domains(h: &isolated_app::Harness) -> TestResult {
    let records = vec![
        json!({"id":704101,"name":"match"}),
        json!({"id":704102,"name":"match"}),
    ];
    let remote_a = Source::start(records.clone()).await?;
    let remote_b = Source::start(records).await?;
    let source_a = create_source(h, &remote_a).await?;
    let source_b = create_source(h, &remote_b).await?;
    let selection = Uuid::now_v7();
    rule(h, source_a, selection, 1, &["name"], false).await?;
    let kind = InventoryEntity::VirtualMachine;
    let b_collision = bind_fixture(h, source_b, kind, 401, "704101").await?;
    let b_only = bind_fixture(h, source_b, kind, 402, "704102").await?;
    let a_collision = bind_fixture(h, source_a, kind, 403, "704101").await?;
    let (actor, cookie) = reader(h, source_a, true).await?;
    grant_native_read(h, actor, &[a_collision, b_collision, b_only]).await?;

    let (status, page) = request(&h.app, &cookie, &path(selection, "?limit=1")).await?;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["total"], 1);
    assert_eq!(page["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(page["items"][0]["local_id"], json!(a_collision));
    assert_eq!(page["items"][0]["outcome"], "included");
    let (status, tail) = request(&h.app, &cookie, &path(selection, "?limit=1&offset=1")).await?;
    assert_eq!(status, StatusCode::OK, "{tail}");
    assert_eq!(tail["total"], 1);
    assert_eq!(tail["items"].as_array().map(Vec::len), Some(0));
    let wire = format!("{page}{tail}");
    for private in [source_b, b_collision, b_only] {
        assert!(!wire.contains(&private.to_string()));
    }
    assert!(remote_a.feed.requests.load(Ordering::SeqCst) > 0);
    assert_eq!(remote_b.feed.requests.load(Ordering::SeqCst), 0);
    assert_eq!(remote_a.feed.mutations.load(Ordering::SeqCst), 0);
    assert_eq!(remote_b.feed.mutations.load(Ordering::SeqCst), 0);
    let rows: Vec<(Uuid, String, Option<Uuid>)> = sqlx::query_as(
        "SELECT vm.id,vm.name,b.last_seen_job_id FROM virtualization_virtualmachine vm \
         JOIN sync_inventory_binding b ON b.local_id=vm.id WHERE vm.id = ANY($1) ORDER BY vm.id",
    )
    .bind(&[b_collision, b_only, a_collision][..])
    .fetch_all(&h.state.db_pool)
    .await?;
    assert_eq!(
        rows,
        vec![
            (b_collision, "native-401".into(), None),
            (b_only, "native-402".into(), None),
            (a_collision, "native-403".into(), None),
        ]
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and uses a synthetic loopback source"]
async fn bound_selection_preview_hides_unreadable_dependency_and_refuses_unprovable_field()
-> TestResult {
    let h = isolated_app::harness("pip486_bound_relation", 14).await?;
    let result = hidden_relation_and_field(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn hidden_relation_and_field(h: &isolated_app::Harness) -> TestResult {
    let remote = Source::start(vec![
        json!({"id":702101,"name":"match","cluster":{"id":81}}),
        json!({"id":702102,"name":"match","cluster":{"id":82}}),
    ])
    .await?;
    let source = create_source(h, &remote).await?;
    let selection = Uuid::now_v7();
    rule(h, source, selection, 1, &["name", "pool"], false).await?;
    let (actor, cookie) = reader(h, source, true).await?;
    let (status, unsupported) = request(&h.app, &cookie, &path(selection, "")).await?;
    assert!(status.is_client_error(), "{unsupported}");
    assert!(
        unsupported.to_string().contains("unsupported_rule"),
        "{unsupported}"
    );
    assert!(unsupported.get("total").is_none());
    assert!(unsupported.get("items").is_none());
    assert!(!unsupported.to_string().contains("pool"));
    assert_eq!(remote.feed.requests.load(Ordering::SeqCst), 0);

    rule(h, source, selection, 2, &["name"], true).await?;
    let cl_visible = bind_fixture(h, source, InventoryEntity::Cluster, 81, "81").await?;
    let cl_hidden = bind_fixture(h, source, InventoryEntity::Cluster, 82, "82").await?;
    let vm_visible =
        bind_fixture(h, source, InventoryEntity::VirtualMachine, 121, "702101").await?;
    let vm_hidden = bind_fixture(h, source, InventoryEntity::VirtualMachine, 122, "702102").await?;
    grant_native_read(h, actor, &[cl_visible, vm_visible, vm_hidden]).await?;
    let uri = format!("/api/v1/sync/mapping-configurations/{selection}:2/selection-preview");
    let (status, page) = request(&h.app, &cookie, &uri).await?;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["total"], 1);
    assert_eq!(page["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(page["items"][0]["local_id"], json!(vm_visible));
    assert_eq!(page["items"][0]["cluster_id"], json!(cl_visible));
    for private in [
        cl_hidden.to_string(),
        vm_hidden.to_string(),
        "702102".into(),
    ] {
        assert!(!page.to_string().contains(&private));
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and uses a synthetic loopback source"]
async fn bound_selection_preview_checks_admission_before_io_and_rechecks_before_emission()
-> TestResult {
    let h = isolated_app::harness("pip486_bound_race", 14).await?;
    let result = changes_during_observation(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn changes_during_observation(h: &isolated_app::Harness) -> TestResult {
    let remote = Source::start(vec![json!({"id":703100,"name":"match"})]).await?;
    let source = create_source(h, &remote).await?;
    let selection = Uuid::now_v7();
    rule(h, source, selection, 1, &["name"], false).await?;
    let vm = bind_fixture(h, source, InventoryEntity::VirtualMachine, 301, "703100").await?;
    let (unadmitted, cookie) = reader(h, source, false).await?;
    grant_native_read(h, unadmitted, &[vm]).await?;
    let url = path(selection, "");
    assert_eq!(
        request(&h.app, &cookie, &url).await?.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(remote.feed.requests.load(Ordering::SeqCst), 0);

    grant_source_read(h, unadmitted, source).await?;
    let (second, second_cookie) = reader(h, source, true).await?;
    grant_native_read(h, second, &[vm]).await?;
    for (expected, cookie) in [
        (StatusCode::FORBIDDEN, cookie),
        (StatusCode::CONFLICT, second_cookie),
    ] {
        remote.feed.pause.store(true, Ordering::SeqCst);
        let app = h.app.clone();
        let url = url.clone();
        let response = tokio::spawn(async move { request(&app, &cookie, &url).await });
        tokio::time::timeout(Duration::from_secs(10), remote.feed.visited.notified()).await?;
        if expected == StatusCode::FORBIDDEN {
            policy(
                h,
                unadmitted,
                json!({
                    "effect":"deny", "resource_types":["inventory"], "actions":["EXECUTE"],
                    "resources":[format!("inventory:source:{source}")],
                    "constraints":{"sync_domain_id":source}
                }),
            )
            .await?;
        } else {
            rule(h, source, selection, 2, &["name"], false).await?;
        }
        remote.feed.proceed.notify_one();
        let (status, body) = tokio::time::timeout(Duration::from_secs(10), response).await???;
        assert_eq!(status, expected, "{body}");
        assert!(body.get("items").is_none());
        assert!(body.get("total").is_none());
        assert!(!body.to_string().contains(&vm.to_string()));
    }
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_job WHERE provider_id=$1")
        .bind(source)
        .fetch_one(&h.state.db_pool)
        .await?;
    assert_eq!(jobs, 0);
    Ok(())
}

fn pve_qemu_row(vmid: u64, node: &str, name: &str) -> Value {
    json!({
        "type": "qemu",
        "vmid": vmid,
        "node": node,
        "name": name,
        "status": "stopped"
    })
}

fn pve_selection_row(
    vmid: u64,
    node: &str,
    name: &str,
    pool: Option<&str>,
    tags: Option<&str>,
) -> Value {
    let mut row = pve_qemu_row(vmid, node, name);
    if let Some(pool) = pool {
        row["pool"] = json!(pool);
    }
    if let Some(tags) = tags {
        row["tags"] = json!(tags);
    }
    row
}

fn pve_qemu_config(name: &str) -> Value {
    json!({"name": name, "memory": "1024", "cores": 2, "sockets": 1})
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn pve_bound_preview_is_addressed_and_does_not_leak_upstream() -> TestResult {
    let h = isolated_app::harness("pip482_pve_preview", 14).await?;
    let result = pve_preview_projection_cases(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn pve_bound_preview_authority_changes_are_not_disclosed() -> TestResult {
    let h = isolated_app::harness("pip482_pve_preview_authority", 14).await?;
    let result = pve_preview_authority_cases(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn pve_preview_projection_cases(h: &isolated_app::Harness) -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);

    // Missing and hidden bindings are indistinguishable and make no source call.
    {
        let missing_remote = PveSource::start(vec![], pve_qemu_config("unused")).await?;
        let missing_source = create_pve_source(h, &missing_remote).await?;
        let missing_rule = Uuid::now_v7();
        pve_rule(h, missing_source, missing_rule, 501).await?;
        let (_missing_user, missing_cookie) = reader(h, missing_source, true).await?;
        let (missing_status, missing) =
            request(&h.app, &missing_cookie, &path(missing_rule, "?limit=10")).await?;
        assert_eq!(missing_status, StatusCode::NOT_FOUND, "{missing}");
        assert_eq!(missing_remote.list_calls(), 0);
        assert_eq!(missing_remote.config_calls(), 0);

        let hidden_remote = PveSource::start(vec![], pve_qemu_config("unused")).await?;
        let hidden_source = create_pve_source(h, &hidden_remote).await?;
        let hidden_rule = Uuid::now_v7();
        pve_rule(h, hidden_source, hidden_rule, 502).await?;
        bind_pve_vm(h, hidden_source, 502, "502").await?;
        let (_hidden_user, hidden_cookie) = reader(h, hidden_source, true).await?;
        let (hidden_status, hidden) =
            request(&h.app, &hidden_cookie, &path(hidden_rule, "?limit=10")).await?;
        assert_eq!(hidden_status, StatusCode::NOT_FOUND, "{hidden}");
        assert_eq!(missing["code"], hidden["code"]);
        assert_eq!(hidden_remote.list_calls(), 0);
        assert_eq!(hidden_remote.config_calls(), 0);
    }

    // Two list rows for one VMID are ambiguous: one list read, no config, no included row.
    {
        let remote = PveSource::start(
            vec![
                pve_qemu_row(601, "pve-a", "first"),
                pve_qemu_row(601, "pve-b", "second"),
            ],
            pve_qemu_config("unused"),
        )
        .await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule(h, source, logical, 601).await?;
        let local = bind_pve_vm(h, source, 601, "601").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;

        let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=10")).await?;
        assert_ne!(status, StatusCode::OK, "{body}");
        assert_eq!(remote.list_calls(), 1);
        assert_eq!(remote.config_calls(), 0);
        let wire = body.to_string();
        assert!(!wire.contains("first"));
        assert!(!wire.contains("second"));
        assert!(!wire.contains("included"));
    }

    // One exact VMID is a normal bound response with one list and one config read.
    {
        let remote = PveSource::start(
            vec![pve_qemu_row(701, "pve-a", "selected")],
            pve_qemu_config("selected"),
        )
        .await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule(h, source, logical, 701).await?;
        let local = bind_pve_vm(h, source, 701, "701").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;

        let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=10")).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["local_id"], local.to_string());
        assert_eq!(body["items"][0]["outcome"], "included");
        assert_eq!(remote.list_calls(), 1);
        assert_eq!(remote.config_calls(), 1);
    }

    // One exact VM with confirmed pool/tags fields is selected by the separate
    // filter projection; filter-only fields never appear in the response.
    {
        let mut row = pve_qemu_row(1001, "pve-a", "filtered-vm");
        row["pool"] = json!("prod");
        row["tags"] = json!("blue,gold");
        let remote = PveSource::start(vec![row], pve_qemu_config("filtered-vm")).await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule_with_filters(h, source, logical, 1001, Some("prod"), Some("blue"), None).await?;
        let local = bind_pve_vm(h, source, 1001, "1001").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;

        let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=10")).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["local_id"], local.to_string());
        assert_eq!(body["items"][0]["outcome"], "included");
        let wire = body.to_string();
        assert!(!wire.contains("prod"));
        assert!(!wire.contains("blue"));
        assert!(!wire.contains("gold"));
        assert_eq!(remote.list_calls(), 1);
        assert_eq!(remote.config_calls(), 1);
    }

    // An absent pool field is not an empty string or a match: the decision is unknown.
    {
        let remote = PveSource::start(
            vec![pve_qemu_row(1002, "pve-a", "no-pool")],
            pve_qemu_config("no-pool"),
        )
        .await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule_with_filters(h, source, logical, 1002, Some("prod"), None, None).await?;
        let local = bind_pve_vm(h, source, 1002, "1002").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;

        let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=10")).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["outcome"], "unknown");
        assert!(!body.to_string().contains("prod"));
        assert_eq!(remote.list_calls(), 1);
        assert_eq!(remote.config_calls(), 1);
    }

    // A definite exclude tag beats a matching pool; an absent tag is Unknown.
    {
        let mut excluded_row = pve_qemu_row(1003, "pve-a", "excluded-by-tag");
        excluded_row["pool"] = json!("prod");
        excluded_row["tags"] = json!("blocked,blue");
        let remote =
            PveSource::start(vec![excluded_row], pve_qemu_config("excluded-by-tag")).await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule_with_filters(
            h,
            source,
            logical,
            1003,
            Some("prod"),
            None,
            Some("blocked"),
        )
        .await?;
        let local = bind_pve_vm(h, source, 1003, "1003").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;
        let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=10")).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["outcome"], "excluded");
        assert!(!body.to_string().contains("blocked"));

        let mut unknown_row = pve_qemu_row(1004, "pve-a", "unknown-by-tag");
        unknown_row["pool"] = json!("prod");
        let unknown_remote =
            PveSource::start(vec![unknown_row], pve_qemu_config("unknown-by-tag")).await?;
        let unknown_source = create_pve_source(h, &unknown_remote).await?;
        let unknown_logical = Uuid::now_v7();
        pve_rule_with_filters(
            h,
            unknown_source,
            unknown_logical,
            1004,
            Some("prod"),
            None,
            Some("blocked"),
        )
        .await?;
        let unknown_local = bind_pve_vm(h, unknown_source, 1004, "1004").await?;
        let (unknown_user, unknown_cookie) = reader(h, unknown_source, true).await?;
        grant_native_read(h, unknown_user, &[unknown_local]).await?;
        let (status, body) =
            request(&h.app, &unknown_cookie, &path(unknown_logical, "?limit=10")).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["outcome"], "unknown");
        assert!(!body.to_string().contains("blocked"));
    }
    Ok(())
}

async fn pve_preview_authority_cases(h: &isolated_app::Harness) -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);

    // Revocation between observed read and post-I/O snapshot is a generic refusal.
    {
        let remote = PveSource::start(
            vec![pve_qemu_row(801, "pve-a", "revoked")],
            pve_qemu_config("revoked"),
        )
        .await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule(h, source, logical, 801).await?;
        let local = bind_pve_vm(h, source, 801, "801").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;
        remote.set_pause_list(true);

        let app = h.app.clone();
        let uri = path(logical, "?limit=10");
        let task = tokio::spawn(async move { request(&app, &cookie, &uri).await });
        remote.wait_list().await?;
        policy(
            h,
            user,
            json!({
                "effect":"deny", "resource_types":["inventory"], "actions":["READ"],
                "resources":[format!("inventory:{local}")]
            }),
        )
        .await?;
        remote.proceed();
        let (status, body) = task.await??;
        assert_ne!(status, StatusCode::OK, "{body}");
        let wire = body.to_string();
        assert!(!wire.contains("proxmox_sample"));
        assert!(!wire.contains("observation_unavailable"));
        assert_eq!(remote.list_calls(), 1);
    }

    // Rebind between snapshots must not return the old or a new bound row.
    {
        let remote = PveSource::start(
            vec![pve_qemu_row(901, "pve-a", "rebound")],
            pve_qemu_config("rebound"),
        )
        .await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule(h, source, logical, 901).await?;
        let local = bind_pve_vm(h, source, 901, "901").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;
        let rebound = Uuid::from_u128(9_901);
        create_native_vm(h, rebound).await?;
        grant_native_read(h, user, &[rebound]).await?;
        remote.set_pause_list(true);

        let app = h.app.clone();
        let uri = path(logical, "?limit=10");
        let task = tokio::spawn(async move { request(&app, &cookie, &uri).await });
        remote.wait_list().await?;
        rebind_pve_vm(h, source, "901", rebound).await?;
        remote.proceed();
        let (status, body) = task.await??;
        assert_ne!(status, StatusCode::OK, "{body}");
        let wire = body.to_string();
        assert!(!wire.contains("proxmox_sample"));
        assert!(!wire.contains("observation_unavailable"));
        assert_eq!(remote.list_calls(), 1);
    }

    // Upstream failure plus lost native authority must not disclose the upstream error.
    {
        let remote = PveSource::start(
            vec![pve_qemu_row(951, "pve-a", "failing")],
            pve_qemu_config("failing"),
        )
        .await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule(h, source, logical, 951).await?;
        let local = bind_pve_vm(h, source, 951, "951").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;
        remote.set_pause_list(true);
        remote.set_fail_list(true);

        let app = h.app.clone();
        let uri = path(logical, "?limit=10");
        let task = tokio::spawn(async move { request(&app, &cookie, &uri).await });
        remote.wait_list().await?;
        policy(
            h,
            user,
            json!({
                "effect":"deny", "resource_types":["inventory"], "actions":["READ"],
                "resources":[format!("inventory:{local}")]
            }),
        )
        .await?;
        remote.proceed();
        let (status, body) = task.await??;
        assert_ne!(status, StatusCode::OK, "{body}");
        let wire = body.to_string();
        assert!(!wire.contains("proxmox_sample"));
        assert!(!wire.contains("observation_unavailable"));
        assert_eq!(remote.list_calls(), 1);
        assert_eq!(remote.config_calls(), 0);
    }

    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn pve_bound_preview_requires_addressed_node_for_detail() -> TestResult {
    let h = isolated_app::harness("pip482_pve_node", 14).await?;
    let result = pve_node_address_cases(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn pve_node_address_cases(h: &isolated_app::Harness) -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);

    // A legitimate row is addressed by the exact list and detail GET URIs.
    {
        let remote = PveSource::start(
            vec![pve_qemu_row(1006, "pve-a", "addressed")],
            pve_qemu_config("addressed"),
        )
        .await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule(h, source, logical, 1006).await?;
        let local = bind_pve_vm(h, source, 1006, "1006").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;

        let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=10")).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            remote.requests(),
            vec![
                (
                    "GET".to_string(),
                    "/api2/json/cluster/resources?type=vm".to_string(),
                ),
                (
                    "GET".to_string(),
                    "/api2/json/nodes/pve-a/qemu/1006/config".to_string(),
                ),
            ]
        );
        assert_eq!(remote.list_calls(), 1);
        assert_eq!(remote.config_calls(), 1);
    }

    // An empty node is not an address: one list GET, zero detail GET.
    {
        let remote = PveSource::start(
            vec![pve_qemu_row(1005, "", "empty-node")],
            pve_qemu_config("unused"),
        )
        .await?;
        let source = create_pve_source(h, &remote).await?;
        let logical = Uuid::now_v7();
        pve_rule(h, source, logical, 1005).await?;
        let local = bind_pve_vm(h, source, 1005, "1005").await?;
        let (user, cookie) = reader(h, source, true).await?;
        grant_native_read(h, user, &[local]).await?;

        let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=10")).await?;
        assert_ne!(status, StatusCode::OK, "{body}");
        assert!(!body.to_string().contains("empty-node"));
        assert_eq!(
            remote.requests(),
            vec![(
                "GET".to_string(),
                "/api2/json/cluster/resources?type=vm".to_string(),
            )]
        );
        assert_eq!(remote.list_calls(), 1);
        assert_eq!(remote.config_calls(), 0);
    }

    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn pve_bound_preview_reads_one_selection_page_without_config_fanout() -> TestResult {
    let h = isolated_app::harness("pip482_pve_selection", 14).await?;
    let result = pve_selection_page_case(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn pve_selection_page_case(h: &isolated_app::Harness) -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let remote = PveSource::start(
        vec![
            pve_selection_row(100, "pve-a", "pve-100", Some("prod"), Some("blue;selected")),
            pve_selection_row(101, "pve-a", "pve-101", Some("prod"), Some("blue;test")),
            pve_selection_row(102, "pve-a", "pve-102", Some("stage"), Some("blue")),
            pve_selection_row(103, "pve-a", "pve-103", Some("prod"), Some("blue")),
            pve_selection_row(104, "pve-a", "pve-104", Some("prod"), None),
            pve_selection_row(105, "pve-a", "pve-105", Some("prod"), Some("blue")),
            pve_selection_row(106, "pve-a", "pve-106", Some("prod"), Some("blue")),
        ],
        pve_qemu_config("unused"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let other = PveSource::start(
        vec![pve_selection_row(
            100,
            "pve-b",
            "b-only-vm",
            Some("prod"),
            Some("blue"),
        )],
        pve_qemu_config("b-only-vm"),
    )
    .await?;
    let other_source = create_pve_source(h, &other).await?;
    assert_ne!(remote.base_url, other.base_url);
    assert!(remote.feed.api_token != other.feed.api_token);
    let colliding = bind_pve_vm(h, other_source, 200_100, "100").await?;
    pve_rule(h, other_source, Uuid::now_v7(), 100).await?;
    let logical = Uuid::now_v7();
    let include_ids: Vec<String> = Vec::new();
    let exclude_ids = vec!["103".to_string()];
    pve_rule_selection(
        h,
        source,
        logical,
        &include_ids,
        &exclude_ids,
        Some("prod"),
        None,
        Some("test"),
    )
    .await?;

    let mut bound = Vec::new();
    for (n, external) in [
        (100_u128, "100"),
        (101, "101"),
        (102, "102"),
        (103, "103"),
        (104, "104"),
        (106, "106"),
    ] {
        bound.push(bind_pve_vm(h, source, n, external).await?);
    }
    // 105 has no binding; 106 is bound but not readable by this actor.
    let (user, cookie) = reader(h, source, true).await?;
    grant_native_read(h, user, &bound[..5]).await?;
    grant_source_read(h, user, other_source).await?;
    grant_native_read(h, user, &[colliding]).await?;

    let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=50")).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["scope"], "visible_bound_virtual_machines");
    assert_eq!(body["total"], 5);
    let items = body["items"].as_array().expect("items");
    assert_eq!(items.len(), 5);
    let expected_ids: BTreeSet<String> = bound[..5].iter().map(ToString::to_string).collect();
    let actual_ids: BTreeSet<String> = items
        .iter()
        .map(|item| item["local_id"].as_str().expect("local id").to_string())
        .collect();
    assert_eq!(actual_ids, expected_ids);
    let mut outcomes = BTreeMap::new();
    let mut reasons = BTreeMap::new();
    for item in items {
        let local_id = item["local_id"].as_str().expect("local id").to_string();
        outcomes.insert(
            local_id.clone(),
            item["outcome"].as_str().expect("outcome").to_string(),
        );
        reasons.insert(local_id, item["reason"].clone());
    }
    assert_eq!(outcomes[&bound[0].to_string()], "included");
    assert_eq!(outcomes[&bound[1].to_string()], "excluded");
    assert_eq!(outcomes[&bound[2].to_string()], "excluded");
    assert_eq!(outcomes[&bound[3].to_string()], "excluded");
    assert_eq!(outcomes[&bound[4].to_string()], "unknown");
    assert_eq!(
        reasons[&bound[1].to_string()],
        json!({"reason": "exclude_matched", "field": "tags"})
    );
    assert_eq!(
        reasons[&bound[2].to_string()],
        json!({"reason": "include_not_matched", "field": "pool"})
    );
    assert_eq!(
        reasons[&bound[3].to_string()],
        json!({"reason": "object_id_excluded"})
    );
    assert_eq!(
        reasons[&bound[4].to_string()],
        json!({"reason": "exclude_unknown", "field": "tags"})
    );

    assert_eq!(
        remote.requests(),
        vec![(
            "GET".to_string(),
            "/api2/json/cluster/resources?type=vm".to_string(),
        )]
    );
    assert_eq!(remote.list_calls(), 1);
    assert_eq!(remote.config_calls(), 0);
    assert!(other.requests().is_empty(), "a rule for A contacted B");
    let wire = body.to_string();
    assert!(!wire.contains("b-only-vm") && !wire.contains(&colliding.to_string()));
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn pve_bound_preview_without_visible_vm_does_not_read_upstream() -> TestResult {
    let h = isolated_app::harness("pip482_pve_no_visible", 14).await?;
    let result = pve_no_visible_vm_case(&h).await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

async fn pve_no_visible_vm_case(h: &isolated_app::Harness) -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let remote = PveSource::start(
        vec![pve_selection_row(
            200,
            "pve-a",
            "pve-200",
            Some("prod"),
            Some("blue"),
        )],
        pve_qemu_config("unused"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    bind_pve_vm(h, source, 200, "200").await?;
    let include_ids: Vec<String> = Vec::new();
    let exclude_ids: Vec<String> = Vec::new();
    pve_rule_selection(
        h,
        source,
        logical,
        &include_ids,
        &exclude_ids,
        Some("prod"),
        None,
        None,
    )
    .await?;

    // Source read is granted; no native VM READ address is visible to this actor.
    let (_user, cookie) = reader(h, source, true).await?;
    let (status, body) = request(&h.app, &cookie, &path(logical, "?limit=50")).await?;

    assert!(remote.requests().is_empty());
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert!(body.get("items").is_none());
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis and a synthetic loopback PVE source"]
async fn pve_bound_preview_page_rechecks_access_and_bindings_during_io() -> TestResult {
    let h = isolated_app::harness("pip482_pve_page_change", 14).await?;
    let result = async {
        pve_page_identity_change_case(&h, 300, PageChange::RevokeRead).await?;
        pve_page_identity_change_case(&h, 301, PageChange::RemoveBinding).await?;
        pve_page_identity_change_case(&h, 302, PageChange::ReplaceBinding).await
    }
    .await;
    let cleanup = isolated_app::shutdown(h).await;
    result?;
    cleanup
}

enum PageChange {
    RevokeRead,
    RemoveBinding,
    ReplaceBinding,
}

async fn pve_page_identity_change_case(
    h: &isolated_app::Harness,
    vmid: u64,
    change: PageChange,
) -> TestResult {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let name = format!("pve-{vmid}");
    let remote = PveSource::start(
        vec![pve_selection_row(
            vmid,
            "pve-a",
            &name,
            Some("prod"),
            Some("blue"),
        )],
        pve_qemu_config("unused"),
    )
    .await?;
    let source = create_pve_source(h, &remote).await?;
    let logical = Uuid::now_v7();
    let include_ids: Vec<String> = Vec::new();
    let exclude_ids: Vec<String> = Vec::new();
    pve_rule_selection(
        h,
        source,
        logical,
        &include_ids,
        &exclude_ids,
        Some("prod"),
        None,
        None,
    )
    .await?;
    let external = vmid.to_string();
    let local = bind_pve_vm(h, source, u128::from(vmid), &external).await?;
    let (user, cookie) = reader(h, source, true).await?;
    grant_native_read(h, user, &[local]).await?;
    let replacement = Uuid::now_v7();
    if matches!(change, PageChange::ReplaceBinding) {
        create_native_vm(h, replacement).await?;
        grant_native_read(h, user, &[replacement]).await?;
    }
    remote.set_pause_list(true);

    let app = h.app.clone();
    let uri = path(logical, "?limit=50");
    let task = tokio::spawn(async move { request(&app, &cookie, &uri).await });
    remote.wait_list().await?;
    match change {
        PageChange::RevokeRead => {
            policy(
                h,
                user,
                json!({
                    "effect":"deny", "resource_types":["inventory"], "actions":["READ"],
                    "resources":[format!("inventory:{local}")]
                }),
            )
            .await?;
        }
        PageChange::RemoveBinding => {
            let result = sqlx::query(
                "DELETE FROM sync_inventory_binding WHERE domain_id=$1 AND source_entity='pve.qemu-vms' \
                 AND external_id=$2 AND target_entity=$3 AND local_id=$4"
            ).bind(source).bind(&external).bind(InventoryEntity::VirtualMachine.target_key())
                .bind(local).execute(&h.state.db_pool).await?;
            assert_eq!(result.rows_affected(), 1);
        }
        PageChange::ReplaceBinding => rebind_pve_vm(h, source, &external, replacement).await?,
    }
    remote.proceed();
    let (status, body) = task.await??;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    let wire = body.to_string();
    for unseen in [&name, &local.to_string(), &replacement.to_string()] {
        assert!(!wire.contains(unseen.as_str()));
    }
    assert!(body.get("items").is_none() && body.get("total").is_none());
    assert_eq!(remote.list_calls(), 1);
    assert_eq!(remote.config_calls(), 0);
    Ok(())
}
