//! A stock NetBox create, a Piping Site edit, and a NetBox read-back over TCP.
//! The same fixture also pulls one synthetic Manufacturer forward, one
//! DeviceType linked to it and one scoped Tag, and proves the pulls never write
//! to NetBox. One cell updates a stock Tenant's mapped `description` and proves
//! the TenantGroup and tags are untouched. One cell diverges a bound Site in one
//! reversible field, proves the shared engine records a manual conflict before
//! any NetBox write, and accepts the observation through the typed rebaseline
//! decision.
//! Run through `make netbox-test NETBOX_TEST_PROFILE=netbox-stock-site`.

#[path = "common/netbox_stock_fixture.rs"]
mod netbox_stock_fixture;

use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Write as _};
use std::net::SocketAddrV4;
use std::time::Duration;

use chrono::{DateTime, FixedOffset};
use reqwest::header::{AUTHORIZATION, COOKIE, ETAG, HeaderMap, HeaderName, IF_MATCH, SET_COOKIE};
use reqwest::{Client, Method, Response};
use serde_json::{Value, json};
use uuid::Uuid;

use netbox_stock_fixture::{CALLBACK_BASE, Fixture, NETBOX_INTERNAL, Targets};

type TestResult<T = ()> = Result<T, String>;

const OBSERVE_TIMEOUT: Duration = Duration::from_secs(90);
const OBSERVE_INTERVAL: Duration = Duration::from_millis(500);

const SOURCE_ENTITY: &str = "dcim.sites";
const TARGET_ENTITY: &str = "piping.inventory.site";
const BOTH_WAYS: [&str; 6] = [
    "name",
    "slug",
    "status",
    "description",
    "comments",
    "facility",
];
const FORWARD_ONLY: [&str; 10] = [
    "owner",
    "group",
    "tenant",
    "region",
    "latitude",
    "longitude",
    "time_zone",
    "tags",
    "shipping_address",
    "physical_address",
];

fn fields() -> impl Iterator<Item = &'static str> {
    BOTH_WAYS.into_iter().chain(FORWARD_ONLY)
}

fn require(condition: bool, message: &str) -> TestResult {
    if condition {
        Ok(())
    } else {
        Err(message.into())
    }
}

#[tokio::test]
async fn requires_external_runtime_stock_netbox_site_round_trip() -> TestResult {
    let fixture = Fixture::prepare().await?;
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|_| "cannot register fixture shutdown signal")?;
    writeln!(
        io::stderr(),
        "NetBox stock Site fixture project: {}",
        fixture.project
    )
    .map_err(|_| "cannot identify the fixture project in stderr")?;
    let outcome = tokio::select! {
        outcome = async {
            let targets = fixture.start().await?;
            round_trip(&fixture, &targets).await
        } => outcome,
        _ = tokio::signal::ctrl_c() => Err("NetBox stock Site test interrupted".into()),
        _ = terminate.recv() => Err("NetBox stock Site test terminated".into()),
    };
    let cleanup = fixture.cleanup().await;
    match (outcome, cleanup) {
        (Err(test), Err(cleanup)) => Err(format!("{test}; cleanup failed: {cleanup}")),
        (test, cleanup) => test.and(cleanup),
    }
}

#[tokio::test]
async fn requires_external_runtime_stock_manufacturer_native_update() -> TestResult {
    let fixture = Fixture::prepare().await?;
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|_| "cannot register fixture shutdown signal")?;
    writeln!(
        io::stderr(),
        "NetBox stock Manufacturer fixture project: {}",
        fixture.project
    )
    .map_err(|_| "cannot identify the fixture project in stderr")?;
    let outcome = tokio::select! {
        outcome = async {
            let targets = fixture.start().await?;
            manufacturer_native_update(&fixture, &targets).await
        } => outcome,
        _ = tokio::signal::ctrl_c() => Err("fixture interrupted".into()),
        _ = terminate.recv() => Err("fixture terminated".into()),
    };
    let cleanup = fixture.cleanup().await;
    match (outcome, cleanup) {
        (Err(test), Err(cleanup)) => Err(format!("{test}; cleanup failed: {cleanup}")),
        (test, cleanup) => test.and(cleanup),
    }
}

#[tokio::test]
async fn requires_external_runtime_stock_tenant_native_update() -> TestResult {
    let fixture = Fixture::prepare().await?;
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|_| "cannot register fixture shutdown signal")?;
    writeln!(
        io::stderr(),
        "NetBox stock Tenant fixture project: {}",
        fixture.project
    )
    .map_err(|_| "cannot identify the fixture project in stderr")?;
    let outcome = tokio::select! {
        outcome = async {
            let targets = fixture.start().await?;
            tenant_native_update(&fixture, &targets).await
        } => outcome,
        _ = tokio::signal::ctrl_c() => Err("fixture interrupted".into()),
        _ = terminate.recv() => Err("fixture terminated".into()),
    };
    let cleanup = fixture.cleanup().await;
    match (outcome, cleanup) {
        (Err(test), Err(cleanup)) => Err(format!("{test}; cleanup failed: {cleanup}")),
        (test, cleanup) => test.and(cleanup),
    }
}

#[tokio::test]
async fn requires_external_runtime_stock_tenant_tags_and_stale_etag() -> TestResult {
    let fixture = Fixture::prepare().await?;
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|_| "cannot register fixture shutdown signal")?;
    writeln!(
        io::stderr(),
        "NetBox stock Tenant tag/ETag fixture project: {}",
        fixture.project
    )
    .map_err(|_| "cannot identify the fixture project in stderr")?;
    let outcome = tokio::select! {
        outcome = async {
            let targets = fixture.start().await?;
            tenant_tags_and_stale_etag(&fixture, &targets).await
        } => outcome,
        _ = tokio::signal::ctrl_c() => Err("fixture interrupted".into()),
        _ = terminate.recv() => Err("fixture terminated".into()),
    };
    let cleanup = fixture.cleanup().await;
    match (outcome, cleanup) {
        (Err(test), Err(cleanup)) => Err(format!("{test}; cleanup failed: {cleanup}")),
        (test, cleanup) => test.and(cleanup),
    }
}

#[tokio::test]
async fn requires_external_runtime_stock_site_manual_conflict_rebaseline() -> TestResult {
    let fixture = Fixture::prepare().await?;
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|_| "cannot register fixture shutdown signal")?;
    writeln!(
        io::stderr(),
        "NetBox stock Site manual conflict fixture project: {}",
        fixture.project
    )
    .map_err(|_| "cannot identify the fixture project in stderr")?;
    let outcome = tokio::select! {
        outcome = async {
            let targets = fixture.start().await?;
            site_manual_conflict_rebaseline(&fixture, &targets).await
        } => outcome,
        _ = tokio::signal::ctrl_c() => Err("fixture interrupted".into()),
        _ = terminate.recv() => Err("fixture terminated".into()),
    };
    let cleanup = fixture.cleanup().await;
    match (outcome, cleanup) {
        (Err(test), Err(cleanup)) => Err(format!("{test}; cleanup failed: {cleanup}")),
        (test, cleanup) => test.and(cleanup),
    }
}

struct Endpoint {
    client: Client,
    address: SocketAddrV4,
    headers: HeaderMap,
}

impl Endpoint {
    fn new(client: Client, address: SocketAddrV4) -> Self {
        Self {
            client,
            address,
            headers: HeaderMap::new(),
        }
    }

    fn credential(&mut self, name: HeaderName, value: &str) -> TestResult {
        let mut header = value
            .parse::<reqwest::header::HeaderValue>()
            .map_err(|_| "invalid fixture HTTP credential")?;
        header.set_sensitive(true);
        self.headers.insert(name, header);
        Ok(())
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        expected: u16,
        body: Option<&Value>,
    ) -> TestResult<Response> {
        self.send_with_timeout(method, path, expected, body, Duration::from_secs(60))
            .await
    }

    /// Send one conditional write with an exact validator, mirroring the typed
    /// NetBox client: `If-Match` carries the server's own tag byte for byte,
    /// including the weak prefix and the quotes.
    async fn send_conditional(
        &self,
        method: Method,
        path: &str,
        validator: &str,
        expected: u16,
        body: &Value,
    ) -> TestResult {
        let response = self
            .client
            .request(method.clone(), format!("http://{}{path}", self.address))
            .headers(self.headers.clone())
            .header(IF_MATCH, validator)
            .timeout(Duration::from_secs(60))
            .json(body)
            .send()
            .await
            .map_err(|_| format!("{method} {path}: conditional request failed"))?;
        require(
            response.status().as_u16() == expected,
            &format!(
                "{method} {path}: conditional expected {expected}, got {}",
                response.status()
            ),
        )
    }

    async fn send_with_timeout(
        &self,
        method: Method,
        path: &str,
        expected: u16,
        body: Option<&Value>,
        timeout: Duration,
    ) -> TestResult<Response> {
        let mut request = self
            .client
            .request(method.clone(), format!("http://{}{path}", self.address))
            .headers(self.headers.clone())
            .timeout(timeout);
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request
            .send()
            .await
            .map_err(|_| format!("{method} {path}: request failed"))?;
        let observed = response.status().as_u16();
        if observed != expected {
            let text = response.text().await.unwrap_or_default();
            let bounded: String = text.chars().take(2000).collect();
            return Err(format!(
                "{method} {path}: expected {expected}, got {observed}: {bounded}"
            ));
        }
        Ok(response)
    }

    async fn get(&self, path: &str) -> TestResult<Value> {
        json_body(self.send(Method::GET, path, 200, None).await?).await
    }

    async fn post(&self, path: &str, status: u16, body: Option<&Value>) -> TestResult<Value> {
        json_body(self.send(Method::POST, path, status, body).await?).await
    }
}

async fn json_body(response: Response) -> TestResult<Value> {
    response
        .json()
        .await
        .map_err(|_| "invalid fixture HTTP JSON".into())
}

fn one_header(response: &Response, name: HeaderName) -> TestResult<String> {
    let headers = response.headers().get_all(name.clone());
    let mut headers = headers.iter();
    let first = headers.next().and_then(|header| header.to_str().ok());
    require(
        headers.next().is_none(),
        &format!("ambiguous {name} header"),
    )?;
    first
        .map(str::to_owned)
        .ok_or_else(|| format!("missing or invalid {name} header"))
}

fn id(value: &Value) -> TestResult<Uuid> {
    value
        .as_str()
        .and_then(|text| Uuid::parse_str(text).ok())
        .filter(|value| !value.is_nil())
        .ok_or_else(|| "missing or invalid resource UUID".into())
}

fn numeric_id(value: &Value) -> TestResult<u64> {
    value
        .as_u64()
        .filter(|value| *value > 0)
        .ok_or_else(|| "missing or invalid numeric resource ID".into())
}

/// NetBox spells a relation either as its integer id or as a brief object.
fn remote_relation(value: &Value) -> Option<u64> {
    match value {
        Value::Object(map) => map.get("id").and_then(Value::as_u64),
        other => other.as_u64(),
    }
}

fn mapping_ref(mapping: &Value) -> TestResult<String> {
    let logical = id(&mapping["logical_id"])?;
    let version = numeric_id(&mapping["version"])?;
    let reference = format!("{logical}:{version}");
    require(
        mapping["id"] == reference && mapping["version_id"].as_u64() == Some(version),
        "mapping did not return an immutable version",
    )?;
    Ok(reference)
}

async fn map_site(product: &Endpoint, marker: &str, provider: Uuid) -> TestResult<String> {
    let mappings: Vec<_> = fields()
        .map(|name| {
            let identity = json!({"op": "identity", "args": [{"field": name}]});
            let reverse = BOTH_WAYS.contains(&name).then(|| identity.clone());
            json!({
                "source_field": name, "target_field": name,
                "forward_transform": identity, "reverse_transform": reverse
            })
        })
        .collect();
    let path = "/api/v1/sync/mapping-configurations";
    let created = product
        .post(
            path,
            201,
            Some(&json!({
                "name": marker, "provider_id": provider, "direction": "bidirectional",
                "conflict_mode": "source_wins", "target": {"kind": "local_inventory"},
                "entity_mappings": [{
                    "source_entity": SOURCE_ENTITY, "target_entity": TARGET_ENTITY,
                    "enabled": true, "field_mappings": mappings
                }]
            })),
        )
        .await?;
    let reference = mapping_ref(&created)?;
    let persisted = product.get(&format!("{path}/{reference}")).await?;
    require(
        mapping_ref(&persisted)? == reference
            && id(&persisted["provider_id"])? == provider
            && persisted["status"] == "active"
            && persisted["direction"] == "bidirectional",
        "wrong active mapping version for the fixture provider",
    )?;
    let Some([entity]) = persisted["entity_mappings"].as_array().map(Vec::as_slice) else {
        return Err("expected one saved Site mapping".into());
    };
    let saved = entity["field_mappings"]
        .as_array()
        .ok_or("missing saved Site fields")?;
    require(
        entity["enabled"] == true
            && entity["source_entity"] == SOURCE_ENTITY
            && entity["target_entity"] == TARGET_ENTITY
            && saved.len() == fields().count(),
        "wrong saved Site entity or field count",
    )?;
    for name in fields() {
        let identity = json!({"operator": "identity", "args": {"field": name}});
        let field = saved
            .iter()
            .find(|field| field["target_field"] == name)
            .ok_or_else(|| format!("missing saved Site field: {name}"))?;
        let reverse = if BOTH_WAYS.contains(&name) {
            &identity
        } else {
            &Value::Null
        };
        require(
            field["enabled"] == true
                && field["source_field"] == name
                && field["forward_transform"] == identity
                && field.get("reverse_transform") == Some(reverse),
            &format!("wrong saved Site transform: {name}"),
        )?;
    }
    Ok(reference)
}

struct NetboxSite {
    value: Value,
    etag: String,
    modified: DateTime<FixedOffset>,
}

async fn read_site(netbox: &Endpoint, site: u64, name: &str, slug: &str) -> TestResult<NetboxSite> {
    let response = netbox
        .send(Method::GET, &format!("/api/dcim/sites/{site}/"), 200, None)
        .await?;
    let etag = one_header(&response, ETAG)?;
    let validator = etag.strip_prefix("W/").unwrap_or(&etag);
    require(
        validator.len() > 2 && validator.starts_with('"') && validator.ends_with('"'),
        "NetBox Site did not return an ETag",
    )?;
    let value = json_body(response).await?;
    let modified = value["last_updated"]
        .as_str()
        .and_then(|time| DateTime::parse_from_rfc3339(time).ok())
        .ok_or("missing NetBox Site last_updated")?;
    require(
        value["id"].as_u64() == Some(site)
            && value["name"] == name
            && value["slug"] == slug
            && fields().all(|field| value.get(field).is_some()),
        "unexpected NetBox Site identity or missing mapped fields",
    )?;
    Ok(NetboxSite {
        value,
        etag,
        modified,
    })
}

async fn terminal_event(
    targets: &Targets<'_>,
    query: &str,
    terminal: impl Fn(&Value) -> bool,
    step: &str,
) -> TestResult<Value> {
    tokio::time::timeout(OBSERVE_TIMEOUT, async {
        loop {
            let rows = targets.read_json(query).await?;
            let rows = rows.as_array().ok_or("invalid event observations")?;
            require(
                rows.len() <= 1,
                &format!("{step}: more than one matching event"),
            )?;
            if let Some(row) = rows.first().filter(|row| terminal(row)) {
                return Ok(row.clone());
            }
            tokio::time::sleep(OBSERVE_INTERVAL).await;
        }
    })
    .await
    .map_err(|_| format!("{step}: timed out"))?
}

async fn check_inbound(
    targets: &Targets<'_>,
    provider: Uuid,
    principal: Uuid,
    site: u64,
    request: Uuid,
) -> TestResult {
    let inbound = terminal_event(targets, &format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
            'status', e.status, 'request_id', e.request_id, 'source_actor', EXISTS (
                SELECT 1 FROM audit_event a WHERE a.target_id=e.source_id
                  AND a.event_type='sync.webhook.inbound.applied'
                  AND a.actor_kind='service_principal' AND a.actor_service_principal_id='{principal}'
                  AND a.metadata #>> '{{audit_context,correlation,causation_id}}'=e.id::text
            )
         )), '[]'::jsonb) FROM sync_webhook_event e
         WHERE e.source_id='{provider}' AND e.event_type='created' AND e.model='dcim.site'
           AND e.dedup_key LIKE '%:created:dcim.site:{site}'"
    ), |row| row["status"] == "failed" || (row["status"] == "applied" && row["source_actor"] == true),
    "stock create callback and its source audit").await?;
    require(
        inbound["status"] == "applied"
            && inbound["source_actor"] == true
            && id(&inbound["request_id"])? == request,
        "stock create was not applied by the correlated source principal",
    )
}

async fn baseline(
    targets: &Targets<'_>,
    domain: Uuid,
    site: u64,
    name: &str,
) -> TestResult<(Uuid, u64)> {
    let row = targets.read_json(&format!(
        "SELECT jsonb_build_object(
          'local_id', b.local_id, 'generation', s.local_generation, 'ack', s.acknowledged_generation,
          'fields', (SELECT jsonb_object_agg(f.source_field, jsonb_build_array(f.local_value, f.remote_value))
            FROM sync_live_field f WHERE f.domain_id=b.domain_id AND f.source_entity=b.source_entity
              AND f.local_id=b.local_id AND f.local_present AND f.remote_present),
          'unresolved', (SELECT count(*) FROM sync_live_conflict c
            WHERE c.domain_id=b.domain_id AND c.source_entity=b.source_entity AND c.local_id=b.local_id
              AND c.resolved_at IS NULL))
         FROM sync_inventory_binding b JOIN sync_live_state s
              USING (domain_id, source_entity, target_entity, external_id, local_id)
         WHERE b.domain_id='{domain}' AND b.source_entity='{SOURCE_ENTITY}'
           AND b.target_entity='{TARGET_ENTITY}' AND b.external_id='{site}' AND s.lifecycle='active'"
    )).await?;
    let generation = row["generation"]
        .as_u64()
        .ok_or("missing active Site binding/generation")?;
    let bound = row["fields"]
        .as_object()
        .ok_or("missing Site field baseline")?;
    require(
        row["ack"].as_u64() == Some(generation)
            && row["unresolved"] == 0
            && bound.len() == fields().count()
            && fields().all(|field| bound.contains_key(field))
            && bound.get("name") == Some(&json!([name, name])),
        "unexpected acknowledged Site baseline",
    )?;
    Ok((id(&row["local_id"])?, generation))
}

fn outbound_query(provider: Uuid, local: Uuid) -> String {
    format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', id, 'status', status, 'claim', claim_generation,
            'mapping', payload->>'mapping_version', 'error', last_error
         )), '[]'::jsonb) FROM sync_outbound_event
         WHERE source_id='{provider}' AND resource_type='{SOURCE_ENTITY}' AND operation='update'
           AND payload->>'local_id'='{local}'"
    )
}

fn outbound_update(row: &Value, mapping: &str) -> TestResult<Uuid> {
    require(
        row["status"] == "succeeded" && row["claim"] == 1 && row["mapping"] == mapping,
        "worker did not complete one update pinned to the saved Site mapping",
    )?;
    id(&row["id"])
}

async fn check_outbound(
    targets: &Targets<'_>,
    provider: Uuid,
    local: Uuid,
    mapping: &str,
) -> TestResult<Uuid> {
    let row = terminal_event(
        targets,
        &outbound_query(provider, local),
        |row| row["status"] == "succeeded" || row["status"] == "dead_letter",
        "outbound worker",
    )
    .await?;
    outbound_update(&row, mapping)
}

async fn settled_outbound(
    targets: &Targets<'_>,
    provider: Uuid,
    local: Uuid,
    mapping: &str,
    expected: Uuid,
) -> TestResult {
    // One re-read of the same observation; the identity of the completed
    // outbound record must not change across the settling tick.
    let rows = targets.read_json(&outbound_query(provider, local)).await?;
    let Some([row]) = rows.as_array().map(Vec::as_slice) else {
        return Err("expected exactly one settled outbound update for the Site".into());
    };
    require(
        outbound_update(row, mapping)? == expected,
        "settled outbound update is not the record the worker completed",
    )
}

struct Metrics {
    accepted: u64,
    gets: u64,
    patches: u64,
    successful_patches: u64,
    posts: u64,
    deletes: u64,
    outbox_ticks: u64,
}

fn counter(text: &str, metric: &str, labels: &[&str]) -> TestResult<u64> {
    text.lines()
        .filter_map(|line| {
            line.strip_prefix(metric)?
                .strip_prefix('{')?
                .split_once("} ")
        })
        .filter(|(tags, _)| {
            labels
                .iter()
                .all(|expected| tags.split(',').any(|tag| tag == *expected))
        })
        .try_fold(0, |total, (_, count)| {
            count
                .trim()
                .parse::<u64>()
                .map(|count| total + count)
                .map_err(|_| "invalid fixture metric counter".into())
        })
}

async fn metrics(endpoint: &Endpoint) -> TestResult<Metrics> {
    let text = endpoint
        .send(Method::GET, "/metrics", 200, None)
        .await?
        .text()
        .await
        .map_err(|_| "invalid fixture metrics response")?;
    let calls = "piping_external_calls_total";
    Ok(Metrics {
        accepted: counter(
            &text,
            "piping_http_requests_total",
            &[
                r#"method="POST""#,
                r#"route="/api/v1/webhooks/netbox/:uuid""#,
                r#"status="202""#,
            ],
        )?,
        gets: counter(
            &text,
            calls,
            &[
                r#"target="netbox""#,
                r#"operation="get""#,
                r#"outcome="success""#,
            ],
        )?,
        patches: counter(
            &text,
            calls,
            &[r#"target="netbox""#, r#"operation="patch""#],
        )?,
        successful_patches: counter(
            &text,
            calls,
            &[
                r#"target="netbox""#,
                r#"operation="patch""#,
                r#"outcome="success""#,
            ],
        )?,
        posts: counter(&text, calls, &[r#"target="netbox""#, r#"operation="post""#])?,
        deletes: counter(
            &text,
            calls,
            &[r#"target="netbox""#, r#"operation="delete""#],
        )?,
        outbox_ticks: counter(
            &text,
            "piping_worker_ticks_total",
            &[r#"worker="outbox""#, r#"outcome="ok""#],
        )?,
    })
}

/// Wait for a completed outbox tick that started after the acknowledged
/// generation, not for the tick that produced it.
async fn wait_for_outbox_tick(endpoint: &Endpoint, target: u64) -> TestResult<Metrics> {
    tokio::time::timeout(OBSERVE_TIMEOUT, async {
        loop {
            let observed = metrics(endpoint).await?;
            if observed.outbox_ticks >= target {
                return Ok(observed);
            }
            tokio::time::sleep(OBSERVE_INTERVAL).await;
        }
    })
    .await
    .map_err(|_| "subsequent outbox tick did not settle".to_string())?
}

async fn round_trip(fixture: &Fixture, targets: &Targets<'_>) -> TestResult {
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| "cannot create fixture HTTP client")?;
    let mut netbox = Endpoint::new(client.clone(), targets.netbox);
    netbox.credential(AUTHORIZATION, &format!("Token {}", fixture.netbox_token))?;
    require(
        netbox.get("/api/status/").await?["netbox-version"] == "4.7.1",
        "wrong stock NetBox version",
    )?;

    let mut product = Endpoint::new(client.clone(), targets.backend);
    let login = product
        .send(
            Method::POST,
            "/api/v1/auth/login",
            200,
            Some(&json!({"identifier": "admin", "password": fixture.admin_password()})),
        )
        .await?;
    let cookies: Vec<_> = login
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|value| {
            value
                .to_str()
                .ok()?
                .split_once(';')
                .map(|(cookie, _)| cookie)
        })
        .collect();
    require(!cookies.is_empty(), "local login did not issue a cookie")?;
    product.credential(COOKIE, &cookies.join("; "))?;
    let mut scrape = Endpoint::new(client, targets.backend);
    scrape.credential(
        AUTHORIZATION,
        &format!("Bearer {}", fixture.metrics_token()),
    )?;

    let marker = format!("site-{}", Uuid::new_v4().simple());
    let created = product
        .post(
            "/api/v1/providers",
            201,
            Some(&json!({
                "name": marker, "provider_type": "netbox", "is_enabled": true, "bootstrap": false,
                "config": {
                    "base_url": NETBOX_INTERNAL, "api_token": fixture.netbox_token,
                    "page_size": 100, "sync_mode": "bidirectional", "webhook_events": ["created"],
                    "webhook_secret": fixture.webhook_secret
                }
            })),
        )
        .await?;
    require(
        created["is_enabled"] == true && created["config"]["base_url"] == NETBOX_INTERNAL,
        "wrong fixture provider transport",
    )?;
    let provider = id(&created["id"])?;
    let source = format!("/api/v1/providers/{provider}");
    let principal = product.get(&format!("{source}/service-principal")).await?;
    require(
        principal["status"] == "active",
        "source principal is not active",
    )?;
    let domain = id(&principal["domain_id"])?;
    let actor = id(&principal["service_principal_id"])?;
    let mapping = map_site(&product, &marker, provider).await?;
    let boot = product
        .post(&format!("{source}/bootstrap"), 200, None)
        .await?;
    require(
        id(&boot["source_id"])? == provider && boot["status"] == "ready",
        "source bootstrap not ready",
    )?;
    let hook = boot["external_webhook_id"]
        .as_str()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|id| *id > 0)
        .ok_or("invalid NetBox webhook ID")?;
    let webhook = netbox.get(&format!("/api/extras/webhooks/{hook}/")).await?;
    require(
        webhook["payload_url"] == format!("{CALLBACK_BASE}/api/v1/webhooks/netbox/{provider}"),
        "stock webhook callback is not on the fixture network",
    )?;
    stock_pull_round_trip(&fixture, targets, &netbox, &product, &scrape).await?;
    let initial = metrics(&scrape).await?;

    let mut values = json!({
        "name": marker, "slug": marker, "status": "active",
        "description": marker, "comments": marker, "facility": marker,
    });
    let creation = netbox
        .send(Method::POST, "/api/dcim/sites/", 201, Some(&values))
        .await?;
    let request = Uuid::parse_str(&one_header(
        &creation,
        HeaderName::from_static("x-request-id"),
    )?)
    .map_err(|_| "invalid stock NetBox create request ID")?;
    let created = json_body(creation).await?;
    let site = numeric_id(&created["id"])?;
    require(
        created["slug"] == marker,
        "NetBox did not return the created Site",
    )?;
    let before = read_site(&netbox, site, &marker, &marker).await?;
    check_inbound(targets, provider, actor, site, request).await?;
    let (local, generation) = baseline(targets, domain, site, &marker).await?;
    let site_path = format!("/api/v1/inventory/sites/{local}");
    require(
        product.get(&site_path).await?["name"] == marker,
        "missing inbound local Site",
    )?;
    let inbound = metrics(&scrape).await?;
    require(
        inbound.accepted == initial.accepted + 1
            && inbound.gets > initial.gets
            && inbound.patches == initial.patches,
        "missing stock callback HTTP 202 or NetBox re-read before the local edit",
    )?;

    let updated = format!("{marker}-updated");
    values["name"] = json!(updated);
    let reply = json_body(
        product
            .send(Method::PUT, &site_path, 200, Some(&values))
            .await?,
    )
    .await?;
    require(
        reply["name"] == updated,
        "Piping did not return the local Site edit",
    )?;
    let outbound = check_outbound(targets, provider, local, &mapping).await?;
    let after = read_site(&netbox, site, &updated, &marker).await?;
    require(
        after.etag != before.etag && after.modified > before.modified,
        "NetBox Site version did not advance",
    )?;
    for field in fields().filter(|field| *field != "name") {
        require(
            before.value[field] == after.value[field],
            &format!("NetBox Site changed another field: {field}"),
        )?;
    }
    // The stock Site now carries a new real ETag. A conditional PATCH that still
    // presents the previous validator is refused by the source: no write and no
    // change record follows.
    let site_changes = object_changes(&netbox, "dcim.site", site).await?;
    netbox
        .send_conditional(
            Method::PATCH,
            &format!("/api/dcim/sites/{site}/"),
            &before.etag,
            412,
            &json!({"description": format!("{marker}-stale")}),
        )
        .await?;
    let unchanged = read_site(&netbox, site, &updated, &marker).await?;
    require(
        unchanged.etag == after.etag && unchanged.modified == after.modified,
        "a stale conditional PATCH moved the stock Site version",
    )?;
    for field in fields() {
        require(
            unchanged.value[field] == after.value[field],
            &format!("a stale conditional PATCH changed the stock Site: {field}"),
        )?;
    }
    require(
        object_changes(&netbox, "dcim.site", site).await? == site_changes,
        "a stale conditional PATCH wrote a stock Site ObjectChange",
    )?;
    let (bound, next) = baseline(targets, domain, site, &updated).await?;
    require(
        bound == local && next > generation,
        "acknowledged generation did not advance for the Site binding",
    )?;
    let dispatched = metrics(&scrape).await?;
    require(
        dispatched.patches == inbound.patches + 1
            && dispatched.successful_patches == inbound.successful_patches + 1,
        "expected exactly one successful NetBox PATCH by the worker",
    )?;
    // The accepted PATCH and its acknowledgement are visible before the tick
    // that performed them is counted, so this observed counter may or may not
    // include that tick. Two later completions prove one tick started after the
    // acknowledgement either way; the containing tick alone is not enough.
    let target = dispatched
        .outbox_ticks
        .checked_add(2)
        .ok_or("outbox tick counter overflow")?;
    let settled = wait_for_outbox_tick(&scrape, target).await?;
    require(
        settled.patches == dispatched.patches
            && settled.successful_patches == dispatched.successful_patches
            && settled.outbox_ticks >= target,
        "a subsequent outbox tick repeated or moved the NetBox PATCH",
    )?;
    let (confirmed, acknowledged) = baseline(targets, domain, site, &updated).await?;
    require(
        confirmed == local && acknowledged == next,
        "Site identity or acknowledged generation changed across the settling tick",
    )?;
    settled_outbound(targets, provider, local, &mapping, outbound).await
}

// ---------------------------------------------------------------------------
// Manufacturer, Tenant and DeviceType over the same stock source
// ---------------------------------------------------------------------------

const MANUFACTURER_SOURCE: &str = "dcim.manufacturers";
const MANUFACTURER_TARGET: &str = "piping.inventory.manufacturer";

// One owner for the repeated stock cell
// ---------------------------------------------------------------------------

/// The explicit differences of one mapped-scalar stock cell: its entity mapping,
/// NetBox and local paths, the one changed field and the fields whose value the
/// PATCH must leave intact.
struct MappedScalarCell<'a> {
    entity: MappedEntity<'a>,
    create_path: &'a str,
    detail_path: &'a str,
    local_path: &'a str,
    changed_field: &'a str,
    preserved_fields: &'a [&'a str],
}

/// One entity mapping inside the shared provider: every enabled field and the
/// subset carrying a reverse expression. The complete field list is what the
/// live-record preflight requires; the reverse subset is what may be sent.
#[derive(Clone, Copy)]
struct MappedEntity<'a> {
    source: &'a str,
    target: &'a str,
    content_type: &'a str,
    mapped_fields: &'a [&'a str],
    reverse_fields: &'a [&'a str],
}

/// How the cycle proves a stale stock write after the product PATCH.
#[derive(Clone, Copy, PartialEq, Eq)]
enum StaleCheck {
    /// A remote edit between the acknowledged baseline and the local edit must
    /// become a worker hold; the stock row must not be patched.
    WorkerHold,
    /// Re-present the pre-write stock ETag directly to NetBox. This is a
    /// fixture-admin request, not product-worker evidence: the stale validator
    /// must be refused with 412 and write no ObjectChange or stock change.
    StockEtag,
}

/// The fixture admin changes the stock data. The mapped provider gets its own
/// NetBox identity, so ObjectChange can distinguish a product PATCH from setup.
async fn provision_mapping_connector(
    admin: &Endpoint,
    username: &str,
    entities: &[MappedEntity<'_>],
) -> TestResult<String> {
    let password = format!("A{}", Uuid::new_v4().simple());
    let user = admin
        .post(
            "/api/users/users/",
            201,
            Some(&json!({"username": username, "password": password})),
        )
        .await?;
    let user_id = numeric_id(&user["id"])?;
    let read: BTreeSet<_> = entities.iter().map(|entity| entity.content_type).collect();
    let change: BTreeSet<_> = entities
        .iter()
        .filter(|entity| !entity.reverse_fields.is_empty())
        .map(|entity| entity.content_type)
        .collect();
    for (name, types, actions) in [
        ("read", read, vec!["view"]),
        ("write", change, vec!["change"]),
        (
            "callbacks",
            BTreeSet::from(["extras.webhook", "extras.eventrule"]),
            vec!["view", "add", "change"],
        ),
    ] {
        if !types.is_empty() {
            admin
                .post(
                    "/api/users/permissions/",
                    201,
                    Some(&json!({
                        "name": format!("{username}-{name}"),
                        "object_types": types, "actions": actions, "users": [user_id],
                    })),
                )
                .await?;
        }
    }

    // Provision with the connector's password, without the admin's header.
    let login = Endpoint::new(admin.client.clone(), admin.address);
    let issued = login
        .post(
            "/api/users/tokens/provision/",
            201,
            Some(&json!({
                "username": username, "password": password, "version": 2, "write_enabled": true,
            })),
        )
        .await?;
    require(
        issued["user"]["id"] == json!(user_id)
            && issued["user"]["username"] == username
            && issued["write_enabled"] == true,
        "stock connector token was not issued to the requested user",
    )?;
    let component = |name: &str| {
        issued
            .get(name)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric()))
            .ok_or("invalid stock connector credential")
    };
    Ok(format!("nbt_{}.{}", component("key")?, component("token")?))
}

/// Build the provider, its complete entity mappings and the bootstrap. The caller
/// names every entity it needs; relations are bound by their own webhook before
/// the dependent remote row is created.
async fn mapped_provider(
    fixture: &Fixture,
    session: &StockSession,
    marker: &str,
    entities: &[MappedEntity<'_>],
) -> TestResult<(Uuid, Uuid, String)> {
    let StockSession {
        netbox, product, ..
    } = session;
    let connector_token = provision_mapping_connector(netbox, marker, entities).await?;
    let created = product
        .post(
            "/api/v1/providers",
            201,
            Some(&json!({
                "name": marker, "provider_type": "netbox", "is_enabled": true, "bootstrap": false,
                "config": {
                    "base_url": NETBOX_INTERNAL, "api_token": connector_token,
                    "page_size": 100, "sync_mode": "bidirectional", "webhook_events": ["created"],
                    "webhook_secret": fixture.webhook_secret.clone()
                }
            })),
        )
        .await?;
    let provider = id(&created["id"])?;
    let principal = product
        .get(&format!("/api/v1/providers/{provider}/service-principal"))
        .await?;
    require(
        principal["status"] == "active",
        "source principal is not active",
    )?;
    let domain = id(&principal["domain_id"])?;
    let entity_mappings: Vec<_> = entities
        .iter()
        .map(|entity| {
            let mapped: Vec<_> = entity
                .mapped_fields
                .iter()
                .map(|name| {
                    let transform = json!({"op": "identity", "args": [{"field": name}]});
                    let reverse = entity
                        .reverse_fields
                        .contains(name)
                        .then(|| transform.clone());
                    json!({"source_field": name, "target_field": name,
                        "forward_transform": transform, "reverse_transform": reverse})
                })
                .collect();
            json!({"source_entity": entity.source, "target_entity": entity.target,
                "enabled": true, "field_mappings": mapped})
        })
        .collect();
    let mapping = product
        .post(
            "/api/v1/sync/mapping-configurations",
            201,
            Some(&json!({
                "name": marker, "provider_id": provider, "direction": "bidirectional",
                "conflict_mode": "source_wins", "target": {"kind": "local_inventory"},
                "entity_mappings": entity_mappings
            })),
        )
        .await?;
    let mapping = mapping_ref(&mapping)?;
    let boot = product
        .post(
            &format!("/api/v1/providers/{provider}/bootstrap"),
            200,
            None,
        )
        .await?;
    require(
        boot["status"] == "ready" && id(&boot["source_id"])? == provider,
        "source bootstrap not ready",
    )?;
    Ok((provider, domain, mapping))
}

/// Run the one repeated stock cycle: remote create, inbound callback and binding,
/// a native PUT, exactly one conditional PATCH with its read-back and
/// ObjectChange, an unchanged repeat and a stale hold. The caller states the
/// entity differences; this owner runs them. Returns the post-update detail.
async fn mapped_scalar_cycle(
    session: &StockSession,
    targets: &Targets<'_>,
    cell: &MappedScalarCell<'_>,
    marker: &str,
    provider: Uuid,
    domain: Uuid,
    mapping: &str,
    stale: StaleCheck,
    remote_create: Value,
    local_update: Value,
) -> TestResult<Value> {
    let StockSession {
        netbox,
        product,
        scrape,
    } = session;
    let before = metrics(scrape).await?;

    // The binding is established by NetBox's existing `created` webhook under
    // this mapping. This cycle never claims the snapshot-pull path.
    let remote = netbox
        .post(cell.create_path, 201, Some(&remote_create))
        .await?;
    let remote_id = numeric_id(&remote["id"])?;
    let inbound = terminal_event(
        targets,
        &format!(
            "SELECT coalesce(jsonb_agg(jsonb_build_object('status', status, 'error', last_error)), '[]'::jsonb)
             FROM sync_webhook_event WHERE source_id='{provider}' AND event_type='created'
               AND model='{model}' AND dedup_key LIKE '%:created:{model}:{remote_id}'",
            model = cell.entity.content_type
        ),
        |row| row["status"] == "applied" || row["status"] == "failed",
        &format!("{} inbound callback", cell.entity.content_type),
    )
    .await?;
    require(
        inbound["status"] == "applied",
        &format!(
            "{} inbound callback failed: {inbound}",
            cell.entity.content_type
        ),
    )?;
    let binding = unique_binding(
        targets,
        domain,
        cell.entity.source,
        cell.entity.target,
        remote_id,
    )
    .await?;
    let local = id(&binding["local_id"])?;
    let local_path = cell.local_path.replace("{id}", &local.to_string());
    let detail_path = cell.detail_path.replace("{id}", &remote_id.to_string());
    let original = product.get(&local_path).await?;
    require(
        original[cell.changed_field] == remote_create[cell.changed_field],
        &format!(
            "inbound {} did not establish its baseline",
            cell.entity.content_type
        ),
    )?;

    // Stock validator before the product write. Only the StockEtag cell keeps
    // it: it is re-presented by a direct fixture-admin request after the PATCH.
    let stale_etag = if stale == StaleCheck::StockEtag {
        let response = netbox.send(Method::GET, &detail_path, 200, None).await?;
        let etag = one_header(&response, ETAG)?;
        let _ = json_body(response).await?;
        Some(etag)
    } else {
        None
    };

    let expected_updated = local_update
        .get(cell.changed_field)
        .cloned()
        .ok_or("the local update must carry the authored field")?;
    let reply = json_body(
        product
            .send(Method::PUT, &local_path, 200, Some(&local_update))
            .await?,
    )
    .await?;
    require(
        reply[cell.changed_field] == expected_updated,
        &format!("native {} update did not persist", cell.entity.content_type),
    )?;
    let query = format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'status', status,
         'claim', claim_generation, 'mapping', payload->>'mapping_version', 'error', last_error)), '[]'::jsonb)
         FROM sync_outbound_event WHERE source_id='{provider}' AND resource_type='{}'
         AND operation='update' AND payload->>'local_id'='{local}'",
        cell.entity.source
    );
    let result = terminal_event(
        targets,
        &query,
        |row| row["status"] == "succeeded" || row["status"] == "dead_letter",
        &format!("{} outbound", cell.entity.content_type),
    )
    .await;
    let event = match result {
        Ok(event) => event,
        Err(error) => {
            let captures = targets.read_json(&format!(
                "SELECT coalesce(jsonb_agg(jsonb_build_object('operation', operation, 'origin', origin,
                 'old_description', first_preimage->>'description', 'new_description', final_state->>'description')), '[]'::jsonb)
                 FROM sync_captured_change WHERE source_entity='{}' AND local_id='{local}'",
                cell.entity.source
            )).await?;
            let events = targets.read_json(&format!(
                "SELECT coalesce(jsonb_agg(jsonb_build_object('operation', operation, 'status', status,
                 'attempts', attempts, 'error', last_error)), '[]'::jsonb) FROM sync_outbound_event
                 WHERE source_id='{provider}' AND resource_type='{}'",
                cell.entity.source
            )).await?;
            return Err(format!("{error}; captures={captures}; events={events}"));
        }
    };
    require(
        event["status"] == "succeeded" && event["claim"] == 1 && event["mapping"] == mapping,
        &format!(
            "{} outbound did not succeed on pinned mapping: {event}",
            cell.entity.content_type
        ),
    )?;
    let after = netbox.get(&detail_path).await?;
    require(
        after[cell.changed_field] == expected_updated,
        &format!(
            "stock NetBox did not retain the native {} update",
            cell.entity.content_type
        ),
    )?;
    for field in cell.preserved_fields {
        require(
            after[*field] == remote[*field],
            &format!(
                "the native {} update rewrote {field}",
                cell.entity.content_type
            ),
        )?;
    }
    let changes = object_changes(netbox, cell.entity.content_type, remote_id).await?;
    require(
        changes.len() == 2
            && changes
                .iter()
                .filter(|change| {
                    object_change_action(change) == Some("update") && change["user_name"] == marker
                })
                .count()
                == 1
            && changes
                .iter()
                .filter(|change| {
                    object_change_action(change) == Some("create")
                        && change["user_name"]
                            .as_str()
                            .is_some_and(|user| !user.is_empty() && user != marker)
                })
                .count()
                == 1,
        &format!(
            "stock NetBox did not record a fixture create and one connector update for {}",
            cell.entity.content_type
        ),
    )?;
    let observed = metrics(scrape).await?;
    require(
        observed.patches == before.patches + 1
            && observed.successful_patches == before.successful_patches + 1
            && observed.posts == before.posts
            && observed.deletes == before.deletes,
        &format!(
            "unexpected provider write counts for the native {} update",
            cell.entity.content_type
        ),
    )?;
    let target = observed
        .outbox_ticks
        .checked_add(1)
        .ok_or("outbox tick counter overflow")?;
    let settled = wait_for_outbox_tick(scrape, target).await?;
    require(
        settled.patches == observed.patches
            && settled.posts == observed.posts
            && settled.deletes == observed.deletes,
        &format!(
            "a later outbox tick repeated the {} write",
            cell.entity.content_type
        ),
    )?;
    require(
        targets
            .read_json(&query)
            .await?
            .as_array()
            .is_some_and(|rows| rows.len() == 1 && rows[0] == event),
        "the settled outbound event changed or duplicated",
    )?;

    // An identical native PUT is a no-op capture: no second PATCH and no extra
    // outbound update row.
    let _ = json_body(
        product
            .send(Method::PUT, &local_path, 200, Some(&local_update))
            .await?,
    )
    .await?;
    let next_tick = settled
        .outbox_ticks
        .checked_add(1)
        .ok_or("outbox tick counter overflow")?;
    let after_noop = wait_for_outbox_tick(scrape, next_tick).await?;
    require(
        after_noop.patches == settled.patches && after_noop.posts == settled.posts,
        &format!(
            "an unchanged {} PUT issued another NetBox write",
            cell.entity.content_type
        ),
    )?;
    require(
        targets
            .read_json(&query)
            .await?
            .as_array()
            .is_some_and(|rows| rows.len() == 1 && rows[0] == event),
        &format!(
            "an unchanged {} PUT dispatched another update",
            cell.entity.content_type
        ),
    )?;

    match stale {
        StaleCheck::StockEtag => {
            // Direct fixture-admin request, not the product worker. The product
            // PATCH already moved the stock ETag; the previous validator must be
            // refused with 412 and write nothing.
            let current = netbox.send(Method::GET, &detail_path, 200, None).await?;
            let current_etag = one_header(&current, ETAG)?;
            let current_value = json_body(current).await?;
            let old_etag = stale_etag.ok_or("missing pre-write stock ETag")?;
            require(
                current_etag != old_etag,
                "the product PATCH did not advance the stock ETag",
            )?;
            let changes = object_changes(netbox, cell.entity.content_type, remote_id).await?;
            let mut stale_patch = serde_json::Map::new();
            stale_patch.insert(
                cell.changed_field.to_string(),
                Value::String(format!("{marker}-stale")),
            );
            netbox
                .send_conditional(
                    Method::PATCH,
                    &detail_path,
                    &old_etag,
                    412,
                    &Value::Object(stale_patch),
                )
                .await?;
            let unchanged = netbox.send(Method::GET, &detail_path, 200, None).await?;
            let unchanged_etag = one_header(&unchanged, ETAG)?;
            let unchanged_value = json_body(unchanged).await?;
            require(
                unchanged_etag == current_etag && unchanged_value == current_value,
                "a stale conditional PATCH changed the stock row or its validator",
            )?;
            require(
                object_changes(netbox, cell.entity.content_type, remote_id).await? == changes,
                "a stale conditional PATCH wrote a stock ObjectChange",
            )?;
            let rebound = unique_binding(
                targets,
                domain,
                cell.entity.source,
                cell.entity.target,
                remote_id,
            )
            .await?;
            require(
                id(&rebound["local_id"])? == local,
                "the stale refusal moved the native binding",
            )?;
        }
        StaleCheck::WorkerHold => {
            // A remote edit between the acknowledged baseline and a local edit is
            // a conflict. Source-wins keeps the remote value locally and must not
            // PATCH the stock row.
            let response = netbox.send(Method::GET, &detail_path, 200, None).await?;
            let validator = one_header(&response, ETAG)?;
            let _ = json_body(response).await?;
            let remote_conflict = format!("{marker}-remote-conflict");
            let mut remote_patch = serde_json::Map::new();
            remote_patch.insert(
                cell.changed_field.to_string(),
                Value::String(remote_conflict.clone()),
            );
            netbox
                .send_conditional(
                    Method::PATCH,
                    &detail_path,
                    &validator,
                    200,
                    &Value::Object(remote_patch),
                )
                .await?;
            let local_conflict = format!("{marker}-local-conflict");
            let mut conflict_update = local_update
                .as_object()
                .cloned()
                .ok_or("the local update must be a JSON object")?;
            conflict_update.insert(
                cell.changed_field.to_string(),
                Value::String(local_conflict),
            );
            let _ = json_body(
                product
                    .send(
                        Method::PUT,
                        &local_path,
                        200,
                        Some(&Value::Object(conflict_update)),
                    )
                    .await?,
            )
            .await?;
            let held = terminal_event(
                targets,
                &format!("{query} AND status='dead_letter'"),
                |row| row["status"] == "dead_letter",
                &format!("{} conflict", cell.entity.content_type),
            )
            .await?;
            require(
                held["error"]
                    .as_str()
                    .is_some_and(|error| error.starts_with("LIVE_CONFLICT_REQUIRES_RESOLUTION:")),
                &format!("{} conflict did not hold: {held}", cell.entity.content_type),
            )?;
            let stock_after_conflict = netbox.get(&detail_path).await?;
            require(
                stock_after_conflict[cell.changed_field] == remote_conflict,
                &format!(
                    "a conflicted {} update overwrote the stock row",
                    cell.entity.content_type
                ),
            )?;
            let after_conflict = metrics(scrape).await?;
            require(
                after_conflict.patches == settled.patches
                    && after_conflict.successful_patches == settled.successful_patches,
                &format!(
                    "a conflicted {} update issued a PATCH",
                    cell.entity.content_type
                ),
            )?;
        }
    }
    Ok(after)
}

const MANUFACTURER_CELL: MappedScalarCell<'static> = MappedScalarCell {
    entity: MappedEntity {
        source: MANUFACTURER_SOURCE,
        target: MANUFACTURER_TARGET,
        content_type: "dcim.manufacturer",
        mapped_fields: &["name", "slug", "description", "comments", "owner", "tags"],
        reverse_fields: &["name", "slug", "description"],
    },
    create_path: "/api/dcim/manufacturers/",
    detail_path: "/api/dcim/manufacturers/{id}/",
    local_path: "/api/v1/inventory/manufacturers/{id}",
    changed_field: "description",
    preserved_fields: &["name", "slug"],
};

async fn manufacturer_native_update(fixture: &Fixture, targets: &Targets<'_>) -> TestResult {
    let session = stock_session(fixture, targets).await?;
    let marker = format!("manufacturer-{}", Uuid::new_v4().simple());
    let (provider, domain, mapping) =
        mapped_provider(fixture, &session, &marker, &[MANUFACTURER_CELL.entity]).await?;
    mapped_scalar_cycle(
        &session,
        targets,
        &MANUFACTURER_CELL,
        &marker,
        provider,
        domain,
        &mapping,
        StaleCheck::WorkerHold,
        json!({
            "name": marker, "slug": marker,
            "description": format!("{marker}-before")
        }),
        json!({
            "name": marker, "slug": marker,
            "description": format!("{marker}-native-update")
        }),
    )
    .await
    .map(|_| ())
}

// Tenant native update over the same stock source
// ---------------------------------------------------------------------------

const TENANT_SOURCE: &str = "tenancy.tenants";
const TENANT_TARGET: &str = "piping.inventory.tenant";
const TENANT_GROUP_SOURCE: &str = "tenancy.tenant-groups";
const TENANT_GROUP_TARGET: &str = "piping.inventory.tenantgroup";

struct StockSession {
    netbox: Endpoint,
    product: Endpoint,
    scrape: Endpoint,
}

/// The shared stock prologue: a NetBox token, a logged-in local operator and the
/// metrics scrape. Each cell starts from this exact observation.
async fn stock_session(fixture: &Fixture, targets: &Targets<'_>) -> TestResult<StockSession> {
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| "cannot create fixture HTTP client")?;
    let mut netbox = Endpoint::new(client.clone(), targets.netbox);
    netbox.credential(AUTHORIZATION, &format!("Token {}", fixture.netbox_token))?;
    require(
        netbox.get("/api/status/").await?["netbox-version"] == "4.7.1",
        "wrong stock NetBox version",
    )?;
    let mut product = Endpoint::new(client.clone(), targets.backend);
    let login = product
        .send(
            Method::POST,
            "/api/v1/auth/login",
            200,
            Some(&json!({
                "identifier": "admin",
                "password": fixture.admin_password(),
            })),
        )
        .await?;
    let cookies: Vec<_> = login
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|value| {
            value
                .to_str()
                .ok()?
                .split_once(';')
                .map(|(cookie, _)| cookie)
        })
        .collect();
    require(!cookies.is_empty(), "local login did not issue a cookie")?;
    product.credential(COOKIE, &cookies.join("; "))?;
    let mut scrape = Endpoint::new(client, targets.backend);
    scrape.credential(
        AUTHORIZATION,
        &format!("Bearer {}", fixture.metrics_token()),
    )?;
    Ok(StockSession {
        netbox,
        product,
        scrape,
    })
}

/// The Tenant entity is fully mapped but sends only its description. The
/// TenantGroup is a separate complete mapping: the live-record preflight needs
/// the relation bound before the Tenant may carry it.
const TENANT_GROUP_ENTITY: MappedEntity<'static> = MappedEntity {
    source: TENANT_GROUP_SOURCE,
    target: TENANT_GROUP_TARGET,
    content_type: "tenancy.tenantgroup",
    mapped_fields: &[
        "name",
        "slug",
        "description",
        "comments",
        "parent",
        "owner",
        "tags",
    ],
    reverse_fields: &[],
};

const TENANT_CELL: MappedScalarCell<'static> = MappedScalarCell {
    entity: MappedEntity {
        source: TENANT_SOURCE,
        target: TENANT_TARGET,
        content_type: "tenancy.tenant",
        mapped_fields: &[
            "name",
            "slug",
            "description",
            "comments",
            "group",
            "owner",
            "tags",
        ],
        reverse_fields: &["description"],
    },
    create_path: "/api/tenancy/tenants/",
    detail_path: "/api/tenancy/tenants/{id}/",
    local_path: "/api/v1/inventory/tenants/{id}",
    changed_field: "description",
    // The TenantGroup and the comments stay outside the reverse shape; the tags
    // are bound at create time. The one PATCH must leave all of them intact.
    preserved_fields: &["name", "slug", "comments", "group", "tags"],
};

/// One conditional mapped scalar reaches the same stock Tenant exactly once and
/// never rewrites its group, tags or any other field. The TenantGroup is pulled
/// and bound in the same mapping before the Tenant may carry it.
async fn tenant_native_update(fixture: &Fixture, targets: &Targets<'_>) -> TestResult {
    let session = stock_session(fixture, targets).await?;
    let marker = format!("tenant-{}", Uuid::new_v4().simple());
    let (provider, domain, mapping) = mapped_provider(
        fixture,
        &session,
        &marker,
        &[TENANT_GROUP_ENTITY, TENANT_CELL.entity],
    )
    .await?;
    let group_marker = format!("{marker}-group");
    let group = session
        .netbox
        .post(
            "/api/tenancy/tenant-groups/",
            201,
            Some(&json!({"name": group_marker, "slug": group_marker})),
        )
        .await?;
    let group_remote = numeric_id(&group["id"])?;
    let inbound = terminal_event(
        targets,
        &format!(
            "SELECT coalesce(jsonb_agg(jsonb_build_object('status', status, 'error', last_error)), '[]'::jsonb)
             FROM sync_webhook_event WHERE source_id='{provider}' AND event_type='created'
               AND model='tenancy.tenantgroup' AND dedup_key LIKE '%:created:tenancy.tenantgroup:{group_remote}'"
        ),
        |row| row["status"] == "applied" || row["status"] == "failed",
        "TenantGroup inbound callback",
    )
    .await?;
    require(
        inbound["status"] == "applied",
        &format!("TenantGroup inbound callback failed: {inbound}"),
    )?;
    let binding = unique_binding(
        targets,
        domain,
        TENANT_GROUP_SOURCE,
        TENANT_GROUP_TARGET,
        group_remote,
    )
    .await?;
    let local_group = id(&binding["local_id"])?;

    let after = mapped_scalar_cycle(
        &session,
        targets,
        &TENANT_CELL,
        &marker,
        provider,
        domain,
        &mapping,
        StaleCheck::WorkerHold,
        json!({
            "name": marker, "slug": marker,
            "description": format!("{marker}-before"),
            "comments": format!("{marker}-comments"),
            "group": group_remote
        }),
        json!({
            "name": marker, "slug": marker,
            "description": format!("{marker}-native-update"),
            "comments": format!("{marker}-comments"),
            "group_id": local_group
        }),
    )
    .await?;
    require(
        remote_relation(&after["group"]) == Some(group_remote),
        "the native Tenant update moved the TenantGroup",
    )
}

// Site manual conflict and rebaseline over the same stock source
// ---------------------------------------------------------------------------

const SITE_ENTITY: MappedEntity<'static> = MappedEntity {
    source: SOURCE_ENTITY,
    target: TARGET_ENTITY,
    content_type: "dcim.site",
    mapped_fields: &[
        "name",
        "slug",
        "status",
        "description",
        "comments",
        "facility",
        "owner",
        "group",
        "tenant",
        "region",
        "latitude",
        "longitude",
        "time_zone",
        "tags",
        "shipping_address",
        "physical_address",
    ],
    reverse_fields: &BOTH_WAYS,
};

fn observed_field<'a>(observation: &'a Value, name: &str) -> TestResult<&'a Value> {
    observation
        .as_array()
        .and_then(|fields| fields.iter().find(|field| field["field"] == name))
        .ok_or_else(|| format!("missing observed field: {name}"))
}

/// The one durable conflict and live baseline of a native Site.
async fn site_live_state(targets: &Targets<'_>, domain: Uuid, local: Uuid) -> TestResult<Value> {
    targets
        .read_json(&format!(
            "SELECT jsonb_build_object(
                'rows', (SELECT count(*) FROM sync_live_conflict c
                    WHERE c.domain_id='{domain}' AND c.source_entity='{SOURCE_ENTITY}'
                      AND c.local_id='{local}'),
                'resolved', (SELECT count(*) FROM sync_live_conflict c
                    WHERE c.domain_id='{domain}' AND c.source_entity='{SOURCE_ENTITY}'
                      AND c.local_id='{local}' AND c.resolved_at IS NOT NULL),
                'command_id', (SELECT c.decision_command_id FROM sync_live_conflict c
                    WHERE c.domain_id='{domain}' AND c.source_entity='{SOURCE_ENTITY}'
                      AND c.local_id='{local}'),
                'receipt', (SELECT c.decision_result FROM sync_live_conflict c
                    WHERE c.domain_id='{domain}' AND c.source_entity='{SOURCE_ENTITY}'
                      AND c.local_id='{local}'),
                'revision', (SELECT s.sync_revision FROM sync_live_state s
                    WHERE s.domain_id='{domain}' AND s.source_entity='{SOURCE_ENTITY}'
                      AND s.local_id='{local}'),
                'generation', (SELECT s.local_generation FROM sync_live_state s
                    WHERE s.domain_id='{domain}' AND s.source_entity='{SOURCE_ENTITY}'
                      AND s.local_id='{local}'),
                'acknowledged', (SELECT s.acknowledged_generation FROM sync_live_state s
                    WHERE s.domain_id='{domain}' AND s.source_entity='{SOURCE_ENTITY}'
                      AND s.local_id='{local}'),
                'description', (SELECT jsonb_build_array(f.local_present, f.local_value,
                     f.remote_present, f.remote_value) FROM sync_live_field f
                    WHERE f.domain_id='{domain}' AND f.source_entity='{SOURCE_ENTITY}'
                      AND f.local_id='{local}' AND f.source_field='description'),
                'comments', (SELECT jsonb_build_array(f.local_value, f.remote_value)
                    FROM sync_live_field f WHERE f.domain_id='{domain}'
                      AND f.source_entity='{SOURCE_ENTITY}' AND f.local_id='{local}'
                      AND f.source_field='comments'),
                'fields', (SELECT count(*) FROM sync_live_field f
                    WHERE f.domain_id='{domain}' AND f.source_entity='{SOURCE_ENTITY}'
                      AND f.local_id='{local}')
            )"
        ))
        .await
}

/// The Site binding is established by the real NetBox `created` webhook. A remote
/// conditional PATCH and a local native edit then diverge in `description`. The
/// outbound live observation, through the shared mapping engine, records one
/// `manual_conflict` before any NetBox write. Preview and the typed `rebaseline`
/// decision accept the observed divergence; a replayed command returns its
/// stored receipt without another mutation.
async fn site_manual_conflict_rebaseline(fixture: &Fixture, targets: &Targets<'_>) -> TestResult {
    let session = stock_session(fixture, targets).await?;
    let StockSession {
        netbox,
        product,
        scrape,
    } = &session;
    let marker = format!("site-manual-{}", Uuid::new_v4().simple());
    let (provider, domain, mapping) =
        mapped_provider(fixture, &session, &marker, &[SITE_ENTITY]).await?;

    let baseline_description = format!("{marker}-baseline");
    let remote_description = format!("{marker}-remote");
    let local_description = format!("{marker}-local");
    let comments = format!("{marker}-comments");
    let facility = format!("{marker}-fac");

    let created = json_body(
        netbox
            .send(
                Method::POST,
                "/api/dcim/sites/",
                201,
                Some(&json!({
                    "name": marker, "slug": marker, "status": "active",
                    "description": baseline_description, "comments": comments,
                    "facility": facility,
                })),
            )
            .await?,
    )
    .await?;
    let site = numeric_id(&created["id"])?;
    let inbound = terminal_event(
        targets,
        &format!(
            "SELECT coalesce(jsonb_agg(jsonb_build_object('status', status, 'error', last_error)), '[]'::jsonb)
             FROM sync_webhook_event WHERE source_id='{provider}' AND event_type='created'
               AND model='dcim.site' AND dedup_key LIKE '%:created:dcim.site:{site}'"
        ),
        |row| row["status"] == "applied" || row["status"] == "failed",
        "stock Site created callback",
    )
    .await?;
    require(
        inbound["status"] == "applied",
        &format!("stock Site created callback failed: {inbound}"),
    )?;
    let binding = unique_binding(targets, domain, SOURCE_ENTITY, TARGET_ENTITY, site).await?;
    let local = id(&binding["local_id"])?;
    let (acknowledged_local, _) = baseline(targets, domain, site, &marker).await?;
    require(
        acknowledged_local == local,
        "the created Site binding changed identity",
    )?;
    let site_path = format!("/api/v1/inventory/sites/{local}");
    let local_baseline = product.get(&site_path).await?;
    require(
        local_baseline["description"].as_str() == Some(baseline_description.as_str())
            && local_baseline["comments"].as_str() == Some(comments.as_str()),
        "the inbound Site did not establish its baseline",
    )?;

    // The remote editor writes a real NetBox conditional change first, so the
    // observation is settled before the local edit can make the worker read it.
    let before_edit = read_site(netbox, site, &marker, &marker).await?;
    netbox
        .send_conditional(
            Method::PATCH,
            &format!("/api/dcim/sites/{site}/"),
            &before_edit.etag,
            200,
            &json!({"description": remote_description}),
        )
        .await?;
    let remote_edit = read_site(netbox, site, &marker, &marker).await?;
    require(
        remote_edit.value["description"].as_str() == Some(remote_description.as_str())
            && remote_edit.value["comments"].as_str() == Some(comments.as_str()),
        "the remote Site edit was not retained",
    )?;
    let remote_changes = object_changes(netbox, "dcim.site", site).await?;
    require(
        remote_changes.len() == 2,
        "expected the stock create and one remote Site update",
    )?;

    // The local editor diverges in the same reversible field. The outbound
    // worker observes both sides through the shared mapping engine and must hold
    // a manual conflict instead of sending a conditional PATCH.
    let before_conflict = metrics(scrape).await?;
    let _ = json_body(
        product
            .send(
                Method::PUT,
                &site_path,
                200,
                Some(&json!({
                    "name": marker, "slug": marker, "status": "active",
                    "description": local_description, "comments": comments,
                    "facility": facility,
                })),
            )
            .await?,
    )
    .await?;
    let held = terminal_event(
        targets,
        &outbound_query(provider, local),
        |row| row["status"] == "dead_letter" || row["status"] == "succeeded",
        "Site manual conflict",
    )
    .await?;
    require(
        held["status"] == "dead_letter"
            && held["claim"].as_u64().is_some_and(|attempt| attempt > 0)
            && held["mapping"] == mapping,
        &format!("the Site conflict is not the pinned update: {held}"),
    )?;
    require(
        held["error"]
            .as_str()
            .is_some_and(|error| error.starts_with("LIVE_CONFLICT_REQUIRES_RESOLUTION:")),
        &format!("the Site update did not hold a live conflict: {held}"),
    )?;
    let stock_after_hold = read_site(netbox, site, &marker, &marker).await?;
    require(
        stock_after_hold.value["description"].as_str() == Some(remote_description.as_str())
            && stock_after_hold.value["comments"].as_str() == Some(comments.as_str()),
        "the conflicted update rewrote the stock Site",
    )?;
    let after_hold = metrics(scrape).await?;
    require(
        after_hold.patches == before_conflict.patches
            && after_hold.successful_patches == before_conflict.successful_patches
            && after_hold.posts == before_conflict.posts
            && after_hold.deletes == before_conflict.deletes,
        "the manual conflict dispatched a NetBox write",
    )?;
    require(
        object_changes(netbox, "dcim.site", site).await? == remote_changes,
        "the manual conflict wrote a stock Site ObjectChange",
    )?;

    let open = product
        .get(&format!(
            "/api/v1/sync/conflicts?provider_id={provider}&resolved=false"
        ))
        .await?;
    let open = open.as_array().ok_or("invalid open conflict list")?;
    let matching: Vec<_> = open
        .iter()
        .filter(|row| row["local_id"] == json!(local.to_string()))
        .collect();
    require(
        matching.len() == 1
            && matching[0]["reason"] == "manual_conflict"
            && matching[0]["source_entity"] == SOURCE_ENTITY
            && matching[0]["resolved"] == false,
        &format!("expected one open manual Site conflict: {open:?}"),
    )?;
    let conflict = id(&matching[0]["id"])?;

    let preview = product
        .post(
            &format!("/api/v1/sync/conflicts/{conflict}/preview?provider_id={provider}"),
            200,
            Some(&json!({})),
        )
        .await?;
    let decisions = preview["allowed_decisions"]
        .as_array()
        .ok_or("the conflict preview has no allowed decisions")?;
    require(
        preview["conflict_id"] == conflict.to_string()
            && preview["reason"] == "manual_conflict"
            && decisions
                .iter()
                .any(|decision| decision.as_str() == Some("rebaseline")),
        &format!("the preview does not offer rebaseline: {preview}"),
    )?;
    let observed = observed_field(&preview["observation"], "description")?;
    require(
        observed["local_present"] == true
            && observed["remote_present"] == true
            && observed["local"].as_str() == Some(local_description.as_str())
            && observed["remote"].as_str() == Some(remote_description.as_str()),
        "the preview does not carry the observed Site divergence",
    )?;

    let command_id = Uuid::now_v7();
    let command = json!({
        "command_id": command_id,
        "decision": "rebaseline",
        "expected_revision": preview["observation_revision"].clone(),
        "expected_fingerprint": preview["mapping_fingerprint"].clone(),
        "preview_token": preview["preview_token"].clone(),
    });
    let decisions_path =
        format!("/api/v1/sync/conflicts/{conflict}/decisions?provider_id={provider}");
    let before_decision = site_live_state(targets, domain, local).await?;
    let receipt = product.post(&decisions_path, 200, Some(&command)).await?;
    require(
        receipt["command_id"] == json!(command_id)
            && receipt["conflict_id"] == conflict.to_string()
            && receipt["decision"] == "rebaseline"
            && receipt["outcome"] == "applied"
            && receipt["resolved"] == true
            && receipt["outbound_event_id"].is_null()
            && receipt["preview_token"] == preview["preview_token"],
        &format!("the rebaseline receipt is wrong: {receipt}"),
    )?;

    // The decision accepts the observed values as the acknowledged baseline of
    // the native Site, without applying either side to the other row.
    let state = site_live_state(targets, domain, local).await?;
    let prior_revision = before_decision["revision"]
        .as_i64()
        .ok_or("the pre-decision Site revision is not an integer")?;
    let decided_revision = state["revision"]
        .as_i64()
        .ok_or("the post-decision Site revision is not an integer")?;
    require(
        prior_revision.checked_add(1) == Some(decided_revision),
        &format!(
            "the first rebaseline must advance exactly one revision: {before_decision} -> {state}"
        ),
    )?;
    require(
        state["rows"] == 1 && state["resolved"] == 1,
        &format!("the rebaseline did not record exactly one durable receipt: {state}"),
    )?;
    require(
        state["command_id"] == json!(command_id) && state["receipt"] == receipt,
        "the durable receipt is not the returned decision",
    )?;
    require(
        state["acknowledged"] == state["generation"],
        "the rebaseline did not acknowledge the current local generation",
    )?;
    require(
        state["description"] == json!([true, &local_description, true, &remote_description]),
        &format!("the rebaseline did not accept the observed Site field: {state}"),
    )?;
    require(
        state["comments"] == json!([&comments, &comments])
            && state["fields"].as_u64() == Some(fields().count() as u64),
        &format!("the rebaseline changed an unselected Site field: {state}"),
    )?;
    let local_after = product.get(&site_path).await?;
    require(
        local_after["description"].as_str() == Some(local_description.as_str())
            && local_after["comments"].as_str() == Some(comments.as_str()),
        "the rebaseline rewrote the native Site",
    )?;
    let remote_after = read_site(netbox, site, &marker, &marker).await?;
    require(
        remote_after.value["description"].as_str() == Some(remote_description.as_str())
            && remote_after.value["comments"].as_str() == Some(comments.as_str()),
        "the rebaseline wrote the stock Site",
    )?;
    let rebound = unique_binding(targets, domain, SOURCE_ENTITY, TARGET_ENTITY, site).await?;
    require(
        id(&rebound["local_id"])? == local,
        "the rebaseline moved the Site binding",
    )?;

    // The same command id returns the stored receipt and advances nothing.
    let replayed = product.post(&decisions_path, 200, Some(&command)).await?;
    require(
        replayed == receipt,
        "a repeated command returned a different receipt",
    )?;
    let replay_state = site_live_state(targets, domain, local).await?;
    require(
        replay_state["receipt"] == state["receipt"]
            && replay_state["revision"] == state["revision"]
            && replay_state["rows"] == 1
            && replay_state["resolved"] == 1,
        "a repeated command mutated the receipt or the acknowledged baseline",
    )?;

    let after_decision = metrics(scrape).await?;
    require(
        after_decision.patches == before_conflict.patches
            && after_decision.successful_patches == before_conflict.successful_patches
            && after_decision.posts == before_conflict.posts
            && after_decision.deletes == before_conflict.deletes,
        "the rebaseline dispatched a NetBox write",
    )?;
    let target = after_decision
        .outbox_ticks
        .checked_add(1)
        .ok_or("outbox tick counter overflow")?;
    let settled = wait_for_outbox_tick(scrape, target).await?;
    require(
        settled.patches == before_conflict.patches
            && settled.posts == before_conflict.posts
            && settled.deletes == before_conflict.deletes,
        "a later outbox tick wrote after the rebaseline",
    )?;
    require(
        targets
            .read_json(&outbound_query(provider, local))
            .await?
            .as_array()
            .is_some_and(|rows| rows.len() == 1 && rows[0] == held),
        "the rebaseline queued another Site outbound update",
    )?;
    require(
        object_changes(netbox, "dcim.site", site).await? == remote_changes,
        "the rebaseline wrote a stock Site ObjectChange",
    )
}

const DEVICE_TYPE_SOURCE: &str = "dcim.device-types";
const DEVICE_TYPE_TARGET: &str = "piping.inventory.devicetype";
const DEVICE_TYPE_CONTENT_TYPE: &str = "dcim.devicetype";
const TAG_SOURCE: &str = "extras.tags";
const TAG_TARGET: &str = "piping.inventory.tag";

/// The Tag entity is a complete mapping so a Tenant's non-empty tag list has a
/// local binding before the Tenant may carry it.
const TAG_ENTITY: MappedEntity<'static> = MappedEntity {
    source: TAG_SOURCE,
    target: TAG_TARGET,
    content_type: "extras.tag",
    mapped_fields: &[
        "name",
        "slug",
        "color",
        "description",
        "weight",
        "object_types",
    ],
    reverse_fields: &[],
};

/// One stock Tenant with a real synthetic tag and a TenantGroup. The product
/// sends exactly one conditional description PATCH and keeps the non-empty tag
/// IDs, group, comments and the native binding. A direct fixture-admin write
/// with the pre-write stock ETag must then be refused with 412 and leave no
/// ObjectChange or stock change; that request is not worker evidence.
async fn tenant_tags_and_stale_etag(fixture: &Fixture, targets: &Targets<'_>) -> TestResult {
    let session = stock_session(fixture, targets).await?;
    let marker = format!("tenant-tags-{}", Uuid::new_v4().simple());
    let (provider, domain, mapping) = mapped_provider(
        fixture,
        &session,
        &marker,
        &[TAG_ENTITY, TENANT_GROUP_ENTITY, TENANT_CELL.entity],
    )
    .await?;

    let tag_name = format!("{marker}-tag");
    let tag = session
        .netbox
        .post(
            "/api/extras/tags/",
            201,
            Some(&json!({"name": tag_name, "slug": tag_name})),
        )
        .await?;
    let tag_remote = numeric_id(&tag["id"])?;
    let tag_inbound = terminal_event(
        targets,
        &format!(
            "SELECT coalesce(jsonb_agg(jsonb_build_object('status', status, 'error', last_error)), '[]'::jsonb)
             FROM sync_webhook_event WHERE source_id='{provider}' AND event_type='created'
               AND model='extras.tag' AND dedup_key LIKE '%:created:extras.tag:{tag_remote}'"
        ),
        |row| row["status"] == "applied" || row["status"] == "failed",
        "Tag inbound callback",
    )
    .await?;
    require(
        tag_inbound["status"] == "applied",
        &format!("Tag inbound callback failed: {tag_inbound}"),
    )?;
    let _ = unique_binding(targets, domain, TAG_SOURCE, TAG_TARGET, tag_remote).await?;

    let group_marker = format!("{marker}-group");
    let group = session
        .netbox
        .post(
            "/api/tenancy/tenant-groups/",
            201,
            Some(&json!({"name": group_marker, "slug": group_marker})),
        )
        .await?;
    let group_remote = numeric_id(&group["id"])?;
    let group_inbound = terminal_event(
        targets,
        &format!(
            "SELECT coalesce(jsonb_agg(jsonb_build_object('status', status, 'error', last_error)), '[]'::jsonb)
             FROM sync_webhook_event WHERE source_id='{provider}' AND event_type='created'
               AND model='tenancy.tenantgroup' AND dedup_key LIKE '%:created:tenancy.tenantgroup:{group_remote}'"
        ),
        |row| row["status"] == "applied" || row["status"] == "failed",
        "TenantGroup inbound callback",
    )
    .await?;
    require(
        group_inbound["status"] == "applied",
        &format!("TenantGroup inbound callback failed: {group_inbound}"),
    )?;
    let binding = unique_binding(
        targets,
        domain,
        TENANT_GROUP_SOURCE,
        TENANT_GROUP_TARGET,
        group_remote,
    )
    .await?;
    let local_group = id(&binding["local_id"])?;

    let after = mapped_scalar_cycle(
        &session,
        targets,
        &TENANT_CELL,
        &marker,
        provider,
        domain,
        &mapping,
        StaleCheck::StockEtag,
        json!({
            "name": marker, "slug": marker,
            "description": format!("{marker}-before"),
            "comments": format!("{marker}-comments"),
            "group": group_remote,
            "tags": [tag_remote]
        }),
        json!({
            "name": marker, "slug": marker,
            "description": format!("{marker}-native-update"),
            "comments": format!("{marker}-comments"),
            "group_id": local_group
        }),
    )
    .await?;
    require(
        remote_relation(&after["group"]) == Some(group_remote),
        "the native Tenant update moved the TenantGroup",
    )?;
    require(
        after["tags"]
            .as_array()
            .is_some_and(|tags| tags.len() == 1 && tags[0]["id"].as_u64() == Some(tag_remote)),
        "the native Tenant update dropped or changed its tag",
    )?;
    Ok(())
}

const PULL_TIMEOUT: Duration = Duration::from_secs(300);

/// Map every local inventory resource from the live stock source catalogue.
///
/// The standard pull refuses a partial manifest, so the mapping covers every
/// resource the local target declares. Only fields the source capability
/// actually grants are mapped, each with the identity transform and no reverse
/// expression.
async fn map_pull_catalogue(
    product: &Endpoint,
    provider: Uuid,
    marker: &str,
) -> TestResult<String> {
    let catalogue = product
        .get(&format!(
            "/api/v1/providers/{provider}/source-catalogue?direction=pull"
        ))
        .await?;
    let capabilities = catalogue["capabilities"]
        .as_array()
        .ok_or("the stock source catalogue has no capabilities")?;
    let mut allowed: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for capability in capabilities {
        let entity = capability["entity"]
            .as_str()
            .ok_or("a source capability has no entity")?;
        let fields = capability["fields"]
            .as_array()
            .ok_or_else(|| format!("source capability {entity} has no fields"))?;
        let entry = allowed.entry(entity.to_string()).or_default();
        for field in fields {
            let name = field
                .as_str()
                .ok_or_else(|| format!("source capability {entity} has a non-string field"))?;
            entry.insert(name.to_string());
        }
    }
    let targets = product
        .get("/api/v1/sync/targets/local-inventory/resources")
        .await?;
    let resources = targets["resources"]
        .as_array()
        .ok_or("the local inventory catalogue has no resources")?;
    let mut entity_mappings = Vec::with_capacity(resources.len());
    for resource in resources {
        let source_entity = resource["source_entity"]
            .as_str()
            .ok_or("a local resource has no source entity")?;
        let target_entity = resource["target_entity"]
            .as_str()
            .ok_or("a local resource has no target entity")?;
        let source_fields = allowed
            .get(source_entity)
            .ok_or_else(|| format!("the stock source catalogue does not expose {source_entity}"))?;
        let fields = resource["fields"]
            .as_array()
            .ok_or_else(|| format!("local resource {source_entity} has no fields"))?;
        let mut field_mappings = Vec::new();
        for field in fields {
            let name = field["name"].as_str().ok_or_else(|| {
                format!("local resource {source_entity} has a field without a name")
            })?;
            if !source_fields.contains(name) {
                continue;
            }
            field_mappings.push(json!({
                "source_field": name,
                "target_field": name,
                "forward_transform": {"op": "identity", "args": [{"field": name}]},
                "reverse_transform": null,
            }));
        }
        entity_mappings.push(json!({
            "source_entity": source_entity,
            "target_entity": target_entity,
            "enabled": true,
            "field_mappings": field_mappings,
        }));
    }
    let created = product
        .post(
            "/api/v1/sync/mapping-configurations",
            201,
            Some(&json!({
                "name": marker,
                "provider_id": provider,
                "direction": "pull",
                "conflict_mode": "source_wins",
                "target": {"kind": "local_inventory"},
                "entity_mappings": entity_mappings,
            })),
        )
        .await?;
    let reference = mapping_ref(&created)?;
    let persisted = product
        .get(&format!("/api/v1/sync/mapping-configurations/{reference}"))
        .await?;
    let saved = persisted["entity_mappings"]
        .as_array()
        .ok_or("the saved pull mapping has no entities")?;
    require(
        persisted["direction"] == "pull"
            && saved.len() == resources.len()
            && saved.iter().all(|entity| {
                entity["field_mappings"].as_array().is_some_and(|fields| {
                    fields
                        .iter()
                        .all(|field| field["reverse_transform"].is_null())
                })
            }),
        "the saved pull mapping is not forward-only over the whole catalogue",
    )?;
    Ok(reference)
}

async fn pull_catalogue(
    product: &Endpoint,
    provider: Uuid,
    mapping: &str,
    before: &Metrics,
    scrape: &Endpoint,
) -> TestResult {
    let job = product
        .send_with_timeout(
            Method::POST,
            "/api/v1/sync/jobs",
            200,
            Some(&json!({
                "provider_id": provider,
                "mapping_version": mapping,
            })),
            PULL_TIMEOUT,
        )
        .await?;
    let job = json_body(job).await?;
    require(
        job["status"] == "completed"
            && job["provider_id"] == provider.to_string()
            && job["mapping_version"] == mapping,
        "the standard Piping pull did not complete on the requested mapping",
    )?;
    let after = metrics(scrape).await?;
    require(
        after.gets > before.gets,
        "the standard pull did not read the stock source",
    )?;
    require(
        after.patches == before.patches
            && after.successful_patches == before.successful_patches
            && after.posts == before.posts
            && after.deletes == before.deletes,
        "the pull issued an outbound NetBox write",
    )
}

/// One provider binding per (domain, source entity, target entity, remote id).
async fn unique_binding(
    targets: &Targets<'_>,
    domain: Uuid,
    source: &str,
    target: &str,
    remote: u64,
) -> TestResult<Value> {
    let row = targets
        .read_json(&format!(
            "SELECT jsonb_build_object('local_id', b.local_id, 'rows', count(*) OVER ())
             FROM sync_inventory_binding b
             WHERE b.domain_id='{domain}' AND b.source_entity='{source}'
               AND b.target_entity='{target}' AND b.external_id='{remote}'"
        ))
        .await?;
    require(
        row["rows"] == 1 && id(&row["local_id"]).is_ok(),
        &format!("expected exactly one {source} binding"),
    )?;
    Ok(row)
}

async fn source_outbound(targets: &Targets<'_>, provider: Uuid, entity: &str) -> TestResult<Value> {
    targets
        .read_json(&format!(
            "SELECT coalesce(jsonb_agg(jsonb_build_object(
                'id', id, 'status', status, 'operation', operation
             )), '[]'::jsonb) FROM sync_outbound_event
             WHERE source_id='{provider}' AND resource_type='{entity}'"
        ))
        .await
}

fn object_change_action(change: &Value) -> Option<&str> {
    change["action"]
        .as_str()
        .or_else(|| change["action"]["value"].as_str())
}

async fn object_changes(
    netbox: &Endpoint,
    changed_type: &str,
    remote: u64,
) -> TestResult<Vec<Value>> {
    let page = netbox
        .get(&format!(
            "/api/core/object-changes/?changed_object_type={changed_type}\
             &changed_object_id={remote}&limit=100"
        ))
        .await?;
    let count = page["count"]
        .as_u64()
        .ok_or("the stock object change page has no count")?;
    let results = page["results"]
        .as_array()
        .ok_or("the stock object change page has no results")?;
    require(
        count == results.len() as u64 && count <= 100,
        "the stock object change page is incomplete",
    )?;
    require(
        results.iter().all(|change| {
            change["changed_object_type"] == changed_type
                && change["changed_object_id"] == json!(remote)
        }),
        "a stock object change belongs to another object",
    )?;
    Ok(results.clone())
}

/// The native DeviceType row behind the binding: its relation and the scalar
/// the fixture scalar PATCH rewrites.
async fn device_type_row(targets: &Targets<'_>, local: Uuid) -> TestResult<Value> {
    targets
        .read_json(&format!(
            "SELECT jsonb_build_object(
                'manufacturer_id', manufacturer_id, 'description', description
             ) FROM dcim_devicetype WHERE id='{local}'"
        ))
        .await
}

/// One bound Tag with its native content-type scope, read through the typed
/// registry join rather than a stored token list.
async fn tag_row(targets: &Targets<'_>, local: Uuid) -> TestResult<Value> {
    targets
        .read_json(&format!(
            "SELECT jsonb_build_object(
                'name', t.name, 'slug', t.slug,
                'rows', (SELECT count(*) FROM inventory_tag_object_type s WHERE s.tag_id=t.id),
                'distinct', (SELECT count(DISTINCT s.content_type_id) FROM inventory_tag_object_type s
                    WHERE s.tag_id=t.id),
                'tokens', (SELECT coalesce(jsonb_agg(c.app_label || '.' || c.model ORDER BY c.app_label || '.' || c.model), '[]'::jsonb)
                    FROM inventory_tag_object_type s JOIN inventory_content_type c ON c.id=s.content_type_id
                    WHERE s.tag_id=t.id)
             ) FROM inventory_tag t WHERE t.id='{local}'"
        ))
        .await
}

/// Sorted stock `app.model` tokens of one Tag scope list.
fn scope_tokens(value: &Value) -> Vec<String> {
    let mut tokens: Vec<String> = value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    tokens.sort_unstable();
    tokens
}

async fn stock_pull_round_trip(
    fixture: &Fixture,
    targets: &Targets<'_>,
    netbox: &Endpoint,
    product: &Endpoint,
    scrape: &Endpoint,
) -> TestResult {
    let marker = format!("manufacturer-{}", Uuid::new_v4().simple());
    let provider_body = product
        .post(
            "/api/v1/providers",
            201,
            Some(&json!({
                "name": marker, "provider_type": "netbox", "is_enabled": true, "bootstrap": false,
                "config": {
                    "base_url": NETBOX_INTERNAL,
                    "api_token": &fixture.netbox_token,
                    "page_size": 100,
                    "sync_mode": "pull_only",
                }
            })),
        )
        .await?;
    require(
        provider_body["is_enabled"] == true && provider_body["config"]["sync_mode"] == "pull_only",
        "wrong fixture manufacturer source mode",
    )?;
    let provider = id(&provider_body["id"])?;
    let principal = product
        .get(&format!("/api/v1/providers/{provider}/service-principal"))
        .await?;
    require(
        principal["status"] == "active",
        "manufacturer source principal is not active",
    )?;
    let domain = id(&principal["domain_id"])?;
    let mapping = map_pull_catalogue(product, provider, &format!("{marker}-pull")).await?;

    let old = format!("{marker}-old");
    let new = format!("{marker}-new");
    let comments = format!("{marker}-comments");
    let created = netbox
        .send(
            Method::POST,
            "/api/dcim/manufacturers/",
            201,
            Some(&json!({
                "name": marker, "slug": marker, "description": old, "comments": comments,
            })),
        )
        .await?;
    let created = json_body(created).await?;
    let remote = numeric_id(&created["id"])?;
    require(
        created["slug"] == marker && created["description"] == old,
        "NetBox did not return the created Manufacturer",
    )?;
    let listed = netbox.get("/api/dcim/manufacturers/?limit=10").await?;
    require(
        listed["count"] == 1
            && listed["results"]
                .as_array()
                .is_some_and(|rows| rows.len() == 1 && rows[0]["id"] == json!(remote)),
        "the stock source does not hold exactly the synthetic Manufacturer",
    )?;

    let device_model = format!("{marker}-model");
    let device_slug = format!("{marker}-dt");
    let created = netbox
        .send(
            Method::POST,
            "/api/dcim/device-types/",
            201,
            Some(&json!({
                "manufacturer": remote,
                "model": device_model,
                "slug": device_slug,
                "part_number": format!("{marker}-pn"),
                "u_height": 1,
                "description": old,
            })),
        )
        .await?;
    let created = json_body(created).await?;
    let device_remote = numeric_id(&created["id"])?;
    require(
        created["slug"] == device_slug
            && created["description"] == old
            && remote_relation(&created["manufacturer"]) == Some(remote),
        "NetBox did not return the created DeviceType for the fixture Manufacturer",
    )?;
    let listed = netbox.get("/api/dcim/device-types/?limit=10").await?;
    require(
        listed["count"] == 1
            && listed["results"]
                .as_array()
                .is_some_and(|rows| rows.len() == 1 && rows[0]["id"] == json!(device_remote)),
        "the stock source does not hold exactly the synthetic DeviceType",
    )?;

    // NetBox 4.7.1 `TagSerializer.object_types` is a writable content-type list
    // limited to taggable models; both scopes below are taggable stock models.
    let tag_name = format!("{marker}-tag");
    let created = netbox
        .send(
            Method::POST,
            "/api/extras/tags/",
            201,
            Some(&json!({
                "name": tag_name, "slug": tag_name, "object_types": ["dcim.site"],
            })),
        )
        .await?;
    let created = json_body(created).await?;
    let tag_remote = numeric_id(&created["id"])?;
    require(
        created["slug"] == tag_name && scope_tokens(&created["object_types"]) == ["dcim.site"],
        "NetBox did not return the created Tag with its one stock object type",
    )?;

    // One more real model with a linked relation in the same full-manifest pull.
    let tenant_group_name = format!("{marker}-tg");
    let created = netbox
        .send(
            Method::POST,
            "/api/tenancy/tenant-groups/",
            201,
            Some(&json!({"name": tenant_group_name, "slug": tenant_group_name})),
        )
        .await?;
    let created = json_body(created).await?;
    let tenant_group_remote = numeric_id(&created["id"])?;
    let tenant_name = format!("{marker}-tenant");
    let created = netbox
        .send(
            Method::POST,
            "/api/tenancy/tenants/",
            201,
            Some(&json!({
                "name": tenant_name,
                "slug": tenant_name,
                "group": tenant_group_remote,
                "description": old,
                "comments": comments,
            })),
        )
        .await?;
    let created = json_body(created).await?;
    let tenant_remote = numeric_id(&created["id"])?;
    require(
        created["slug"] == tenant_name
            && created["description"] == old
            && remote_relation(&created["group"]) == Some(tenant_group_remote),
        "NetBox did not return the created Tenant for the fixture group",
    )?;
    let local_before = product
        .get(&format!(
            "/api/v1/inventory/tenants?search={tenant_name}&limit=1"
        ))
        .await?;
    require(
        local_before["total"] == 0,
        "the local target already held the fixture Tenant",
    )?;

    // Stock virtualization flavour: ClusterType -> Cluster -> VirtualMachine
    // in the same canonical full pull, created only through NetBox REST.
    let cluster_type_name = format!("{marker}-ct");
    let created = netbox
        .send(
            Method::POST,
            "/api/virtualization/cluster-types/",
            201,
            Some(&json!({"name": cluster_type_name, "slug": cluster_type_name})),
        )
        .await?;
    let created = json_body(created).await?;
    let cluster_type_remote = numeric_id(&created["id"])?;
    let cluster_name = format!("{marker}-cluster");
    let created = netbox
        .send(
            Method::POST,
            "/api/virtualization/clusters/",
            201,
            Some(&json!({"name": cluster_name, "type": cluster_type_remote})),
        )
        .await?;
    let created = json_body(created).await?;
    let cluster_remote = numeric_id(&created["id"])?;
    require(
        created["name"] == cluster_name
            && remote_relation(&created["type"]) == Some(cluster_type_remote),
        "NetBox did not return the created Cluster for the fixture ClusterType",
    )?;
    let vm_name = format!("{marker}-vm");
    let created = netbox
        .send(
            Method::POST,
            "/api/virtualization/virtual-machines/",
            201,
            Some(&json!({
                "name": vm_name,
                "cluster": cluster_remote,
                "status": "active",
                "description": old,
                "comments": comments,
            })),
        )
        .await?;
    let created = json_body(created).await?;
    let vm_remote = numeric_id(&created["id"])?;
    require(
        created["name"] == vm_name && remote_relation(&created["cluster"]) == Some(cluster_remote),
        "NetBox did not return the created VirtualMachine for the fixture Cluster",
    )?;
    let local_vm_before = product
        .get(&format!(
            "/api/v1/inventory/virtual_machines?search={vm_name}&limit=1"
        ))
        .await?;
    require(
        local_vm_before["total"] == 0,
        "the local target already held the fixture VirtualMachine",
    )?;

    let before_first = metrics(scrape).await?;
    pull_catalogue(product, provider, &mapping, &before_first, scrape).await?;
    let binding = unique_binding(
        targets,
        domain,
        MANUFACTURER_SOURCE,
        MANUFACTURER_TARGET,
        remote,
    )
    .await?;
    let local_id = id(&binding["local_id"])?;
    let local_path = format!("/api/v1/inventory/manufacturers/{local_id}");
    let local = product.get(&local_path).await?;
    require(
        local["id"] == local_id.to_string() && local["description"] == old,
        "the pull did not create the bound Manufacturer with the old description",
    )?;
    let changes = object_changes(netbox, "dcim.manufacturer", remote).await?;
    require(
        changes.len() == 1 && object_change_action(&changes[0]) == Some("create"),
        "the first pull changed the stock source",
    )?;

    let tenant_group_binding = unique_binding(
        targets,
        domain,
        "tenancy.tenant-groups",
        "piping.inventory.tenantgroup",
        tenant_group_remote,
    )
    .await?;
    let tenant_group_local = id(&tenant_group_binding["local_id"])?;
    let local_group = product
        .get(&format!(
            "/api/v1/inventory/tenant_groups/{tenant_group_local}"
        ))
        .await?;
    require(
        local_group["name"] == tenant_group_name,
        "the pull did not bind the fixture TenantGroup",
    )?;

    let tenant_binding = unique_binding(
        targets,
        domain,
        "tenancy.tenants",
        "piping.inventory.tenant",
        tenant_remote,
    )
    .await?;
    let tenant_local = id(&tenant_binding["local_id"])?;
    let tenant_path = format!("/api/v1/inventory/tenants/{tenant_local}");
    let local_tenant = product.get(&tenant_path).await?;
    require(
        local_tenant["name"] == tenant_name
            && local_tenant["group_id"] == tenant_group_local.to_string()
            && local_tenant["description"] == old
            && local_tenant["comments"] == comments,
        "the pull did not bind the Tenant to its TenantGroup",
    )?;
    let local_after = product
        .get(&format!(
            "/api/v1/inventory/tenants?search={tenant_name}&limit=1"
        ))
        .await?;
    require(
        local_after["total"] == 1,
        "the pull did not add exactly one local Tenant",
    )?;
    let second_read = product.get(&tenant_path).await?;
    require(
        second_read == local_tenant,
        "the second local Tenant read changed the bound state",
    )?;
    let tenant_changes = object_changes(netbox, "tenancy.tenant", tenant_remote).await?;
    require(
        tenant_changes.len() == 1 && object_change_action(&tenant_changes[0]) == Some("create"),
        "the pull wrote to the stock Tenant",
    )?;
    require(
        source_outbound(targets, provider, "tenancy.tenants").await? == json!([]),
        "the full pull queued an outbound Tenant event",
    )?;

    let cluster_type_binding = unique_binding(
        targets,
        domain,
        "virtualization.cluster-types",
        "piping.inventory.clustertype",
        cluster_type_remote,
    )
    .await?;
    let cluster_type_local = id(&cluster_type_binding["local_id"])?;
    let local_cluster_type = product
        .get(&format!(
            "/api/v1/inventory/cluster_types/{cluster_type_local}"
        ))
        .await?;
    require(
        local_cluster_type["name"] == cluster_type_name,
        "the pull did not bind the fixture ClusterType",
    )?;
    let cluster_binding = unique_binding(
        targets,
        domain,
        "virtualization.clusters",
        "piping.inventory.cluster",
        cluster_remote,
    )
    .await?;
    let cluster_local = id(&cluster_binding["local_id"])?;
    let local_cluster = product
        .get(&format!("/api/v1/inventory/clusters/{cluster_local}"))
        .await?;
    let native_cluster = targets
        .read_json(&format!(
            "SELECT jsonb_build_object('type_id', type_id) FROM virtualization_cluster \
             WHERE id='{cluster_local}'"
        ))
        .await?;
    require(
        local_cluster["name"] == cluster_name
            && local_cluster["cluster_type_id"] == cluster_type_local.to_string()
            && native_cluster["type_id"] == cluster_type_local.to_string(),
        "the pull did not bind the Cluster to its ClusterType",
    )?;
    let vm_binding = unique_binding(
        targets,
        domain,
        "virtualization.virtual-machines",
        "piping.inventory.virtualmachine",
        vm_remote,
    )
    .await?;
    let vm_local = id(&vm_binding["local_id"])?;
    let vm_path = format!("/api/v1/inventory/virtual_machines/{vm_local}");
    let local_vm = product.get(&vm_path).await?;
    let native_vm = targets
        .read_json(&format!(
            "SELECT jsonb_build_object('cluster_id', cluster_id) FROM virtualization_virtualmachine \
             WHERE id='{vm_local}'"
        ))
        .await?;
    require(
        local_vm["name"] == vm_name
            && local_vm["cluster_id"] == cluster_local.to_string()
            && local_vm["description"] == old
            && native_vm["cluster_id"] == cluster_local.to_string(),
        "the pull did not bind the VirtualMachine to its Cluster",
    )?;
    let local_vm_after_first = product
        .get(&format!(
            "/api/v1/inventory/virtual_machines?search={vm_name}&limit=1"
        ))
        .await?;
    require(
        local_vm_after_first["total"] == 1,
        "the pull did not add exactly one local VirtualMachine",
    )?;
    let vm_changes = object_changes(netbox, "virtualization.virtualmachine", vm_remote).await?;
    require(
        vm_changes.len() == 1 && object_change_action(&vm_changes[0]) == Some("create"),
        "the first pull changed the stock VirtualMachine",
    )?;
    let cluster_changes = object_changes(netbox, "virtualization.cluster", cluster_remote).await?;
    require(
        cluster_changes.len() == 1 && object_change_action(&cluster_changes[0]) == Some("create"),
        "the first pull changed the stock Cluster",
    )?;
    // `selection-preview` resolve_cluster is not exercised here: its rule gate
    // requires a scoped single-VM mapping, while this cell keeps the canonical
    // full mapping; the declared native relations above are the boundary.
    let cluster_type_changes =
        object_changes(netbox, "virtualization.clustertype", cluster_type_remote).await?;
    require(
        cluster_type_changes.len() == 1
            && object_change_action(&cluster_type_changes[0]) == Some("create"),
        "the first pull changed the stock ClusterType",
    )?;

    let device_binding = unique_binding(
        targets,
        domain,
        DEVICE_TYPE_SOURCE,
        DEVICE_TYPE_TARGET,
        device_remote,
    )
    .await?;
    let device_local = id(&device_binding["local_id"])?;
    let device_path = format!("/api/v1/inventory/device_types/{device_local}");
    let local_device = product.get(&device_path).await?;
    require(
        local_device["id"] == device_local.to_string()
            && local_device["manufacturer_id"] == local_id.to_string()
            && local_device["model"] == device_model
            && local_device["slug"] == device_slug
            && local_device["description"] == old,
        "the pull did not create the DeviceType bound to the pulled Manufacturer",
    )?;
    let native = device_type_row(targets, device_local).await?;
    require(
        native["manufacturer_id"] == local_id.to_string() && native["description"] == old,
        "the native DeviceType row does not carry the bound Manufacturer UUID",
    )?;
    let device_changes = object_changes(netbox, DEVICE_TYPE_CONTENT_TYPE, device_remote).await?;
    require(
        device_changes.len() == 1 && object_change_action(&device_changes[0]) == Some("create"),
        "the first pull changed the stock DeviceType",
    )?;

    let tag_binding = unique_binding(targets, domain, TAG_SOURCE, TAG_TARGET, tag_remote).await?;
    let tag_local = id(&tag_binding["local_id"])?;
    let scopes = tag_row(targets, tag_local).await?;
    require(
        scopes["name"] == tag_name
            && scopes["slug"] == tag_name
            && scopes["rows"] == 1
            && scopes["distinct"] == 1
            && scopes["tokens"] == json!(["dcim.site"]),
        "the pull did not bind the Tag to exactly its one stock object type",
    )?;
    let tag_changes = object_changes(netbox, "extras.tag", tag_remote).await?;
    require(
        tag_changes.len() == 1 && object_change_action(&tag_changes[0]) == Some("create"),
        "the first pull changed the stock Tag",
    )?;

    let edit = netbox
        .send(
            Method::PATCH,
            &format!("/api/dcim/manufacturers/{remote}/"),
            200,
            Some(&json!({"description": new})),
        )
        .await?;
    let request = Uuid::parse_str(&one_header(&edit, HeaderName::from_static("x-request-id"))?)
        .map_err(|_| "invalid stock NetBox edit request ID")?;
    let edited = json_body(edit).await?;
    require(
        edited["id"] == json!(remote) && edited["description"] == new,
        "the fixture edit did not change its own Manufacturer",
    )?;
    let request_text = request.to_string();
    let changes = object_changes(netbox, "dcim.manufacturer", remote).await?;
    require(
        changes.len() == 2
            && changes
                .iter()
                .filter(|change| object_change_action(change) == Some("create"))
                .count()
                == 1
            && changes
                .iter()
                .filter(|change| object_change_action(change) == Some("update"))
                .count()
                == 1,
        "the fixture edit did not add exactly one stock update",
    )?;
    let update = changes
        .iter()
        .find(|change| object_change_action(change) == Some("update"))
        .ok_or("missing fixture update ObjectChange")?;
    require(
        update["request_id"].as_str() == Some(request_text.as_str()),
        "the only stock update is not the fixture edit",
    )?;

    let device_edit = netbox
        .send(
            Method::PATCH,
            &format!("/api/dcim/device-types/{device_remote}/"),
            200,
            Some(&json!({"description": new})),
        )
        .await?;
    let device_request = Uuid::parse_str(&one_header(
        &device_edit,
        HeaderName::from_static("x-request-id"),
    )?)
    .map_err(|_| "invalid stock NetBox DeviceType edit request ID")?;
    let device_edited = json_body(device_edit).await?;
    require(
        device_edited["id"] == json!(device_remote)
            && device_edited["description"] == new
            && remote_relation(&device_edited["manufacturer"]) == Some(remote),
        "the fixture edit did not change its own DeviceType",
    )?;
    let device_request_text = device_request.to_string();
    let device_changes = object_changes(netbox, DEVICE_TYPE_CONTENT_TYPE, device_remote).await?;
    require(
        device_changes.len() == 2
            && device_changes
                .iter()
                .filter(|change| object_change_action(change) == Some("create"))
                .count()
                == 1
            && device_changes
                .iter()
                .filter(|change| object_change_action(change) == Some("update"))
                .count()
                == 1,
        "the fixture edit did not add exactly one stock DeviceType update",
    )?;
    let device_update = device_changes
        .iter()
        .find(|change| object_change_action(change) == Some("update"))
        .ok_or("missing fixture DeviceType update ObjectChange")?;
    require(
        device_update["request_id"].as_str() == Some(device_request_text.as_str()),
        "the only stock DeviceType update is not the fixture edit",
    )?;

    // The fixture adds one second supported scope and keeps the first; it never
    // removes a scope or sends an empty list.
    let tag_edit = netbox
        .send(
            Method::PATCH,
            &format!("/api/extras/tags/{tag_remote}/"),
            200,
            Some(&json!({"object_types": ["dcim.site", "dcim.device"]})),
        )
        .await?;
    let tag_request = Uuid::parse_str(&one_header(
        &tag_edit,
        HeaderName::from_static("x-request-id"),
    )?)
    .map_err(|_| "invalid stock NetBox Tag edit request ID")?;
    let tag_edited = json_body(tag_edit).await?;
    require(
        tag_edited["id"] == json!(tag_remote)
            && scope_tokens(&tag_edited["object_types"]) == ["dcim.device", "dcim.site"],
        "the fixture edit did not add the second stock Tag object type",
    )?;
    let tag_request_text = tag_request.to_string();
    let tag_changes = object_changes(netbox, "extras.tag", tag_remote).await?;
    require(
        tag_changes.len() == 2
            && tag_changes
                .iter()
                .filter(|change| object_change_action(change) == Some("create"))
                .count()
                == 1
            && tag_changes
                .iter()
                .filter(|change| object_change_action(change) == Some("update"))
                .count()
                == 1,
        "the fixture edit did not add exactly one stock Tag update",
    )?;
    let tag_update = tag_changes
        .iter()
        .find(|change| object_change_action(change) == Some("update"))
        .ok_or("missing fixture Tag update ObjectChange")?;
    require(
        tag_update["request_id"].as_str() == Some(tag_request_text.as_str()),
        "the only stock Tag update is not the fixture edit",
    )?;

    let outbound = source_outbound(targets, provider, MANUFACTURER_SOURCE).await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the pull-only source queued an outbound Manufacturer update",
    )?;
    let outbound = source_outbound(targets, provider, DEVICE_TYPE_SOURCE).await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the pull-only source queued an outbound DeviceType write",
    )?;
    let outbound = source_outbound(targets, provider, TAG_SOURCE).await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the pull-only source queued an outbound Tag write",
    )?;
    // The fixture changes only the selected VM configuration between pulls; the
    // ClusterType/Cluster and every remote identity stay untouched.
    let vm_edit = netbox
        .send(
            Method::PATCH,
            &format!("/api/virtualization/virtual-machines/{vm_remote}/"),
            200,
            Some(&json!({"description": new})),
        )
        .await?;
    let vm_request = Uuid::parse_str(&one_header(
        &vm_edit,
        HeaderName::from_static("x-request-id"),
    )?)
    .map_err(|_| "invalid stock NetBox VM edit request ID")?;
    let vm_edited = json_body(vm_edit).await?;
    require(
        vm_edited["id"] == json!(vm_remote) && vm_edited["description"] == new,
        "the fixture edit did not change its own VirtualMachine",
    )?;
    let vm_request_text = vm_request.to_string();
    let vm_changes_after_edit =
        object_changes(netbox, "virtualization.virtualmachine", vm_remote).await?;
    require(
        vm_changes_after_edit.len() == 2,
        "the fixture edit did not add exactly one stock VirtualMachine update",
    )?;
    let vm_update = vm_changes_after_edit
        .iter()
        .find(|change| object_change_action(change) == Some("update"))
        .ok_or("missing fixture VirtualMachine update ObjectChange")?;
    require(
        vm_update["request_id"].as_str() == Some(vm_request_text.as_str()),
        "the only stock VirtualMachine update is not the fixture edit",
    )?;

    let before_second = metrics(scrape).await?;
    pull_catalogue(product, provider, &mapping, &before_second, scrape).await?;
    let target = before_second
        .outbox_ticks
        .checked_add(2)
        .ok_or("outbox tick counter overflow")?;
    let settled = wait_for_outbox_tick(scrape, target).await?;
    require(
        settled.patches == before_second.patches
            && settled.successful_patches == before_second.successful_patches
            && settled.posts == before_second.posts
            && settled.deletes == before_second.deletes,
        "an outbox tick wrote to the pull-only source",
    )?;

    // The repeated full pull must keep the Tenant and its group binding without
    // issuing any remote write; each normal run has its own job identity while
    // the inventory stays byte-stable.
    let group_rebound = unique_binding(
        targets,
        domain,
        "tenancy.tenant-groups",
        "piping.inventory.tenantgroup",
        tenant_group_remote,
    )
    .await?;
    require(
        group_rebound["local_id"] == tenant_group_local.to_string(),
        "the second pull rebound the TenantGroup to another native row",
    )?;
    let tenant_rebound = unique_binding(
        targets,
        domain,
        "tenancy.tenants",
        "piping.inventory.tenant",
        tenant_remote,
    )
    .await?;
    require(
        tenant_rebound["local_id"] == tenant_local.to_string(),
        "the second pull rebound the Tenant to another native row",
    )?;
    let tenant_after = product.get(&tenant_path).await?;
    require(
        tenant_after["id"] == tenant_local.to_string()
            && tenant_after["group_id"] == tenant_group_local.to_string()
            && tenant_after["description"] == old
            && tenant_after["comments"] == comments,
        "the second pull changed the Tenant or its native group relation",
    )?;
    let tenant_count_after = product
        .get(&format!(
            "/api/v1/inventory/tenants?search={tenant_name}&limit=1"
        ))
        .await?;
    require(
        tenant_count_after["total"] == 1,
        "the second pull changed the local Tenant count",
    )?;
    let group_changes = object_changes(netbox, "tenancy.tenantgroup", tenant_group_remote).await?;
    require(
        group_changes.len() == 1,
        "the second pull wrote to the stock TenantGroup",
    )?;
    let tenant_changes_after = object_changes(netbox, "tenancy.tenant", tenant_remote).await?;
    require(
        tenant_changes_after.len() == 1,
        "the second pull wrote to the stock Tenant",
    )?;
    let outbound = source_outbound(targets, provider, "tenancy.tenants").await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the second pull queued an outbound Tenant write",
    )?;
    let outbound = source_outbound(targets, provider, "tenancy.tenant-groups").await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the second pull queued an outbound TenantGroup write",
    )?;

    let cluster_type_rebound = unique_binding(
        targets,
        domain,
        "virtualization.cluster-types",
        "piping.inventory.clustertype",
        cluster_type_remote,
    )
    .await?;
    require(
        cluster_type_rebound["local_id"] == cluster_type_local.to_string(),
        "the second pull rebound the ClusterType to another native row",
    )?;
    let cluster_rebound = unique_binding(
        targets,
        domain,
        "virtualization.clusters",
        "piping.inventory.cluster",
        cluster_remote,
    )
    .await?;
    require(
        cluster_rebound["local_id"] == cluster_local.to_string(),
        "the second pull rebound the Cluster to another native row",
    )?;
    let vm_rebound = unique_binding(
        targets,
        domain,
        "virtualization.virtual-machines",
        "piping.inventory.virtualmachine",
        vm_remote,
    )
    .await?;
    require(
        vm_rebound["local_id"] == vm_local.to_string(),
        "the second pull rebound the VirtualMachine to another native row",
    )?;
    let vm_after = product.get(&vm_path).await?;
    let native_vm_after = targets
        .read_json(&format!(
            "SELECT jsonb_build_object('cluster_id', cluster_id) FROM virtualization_virtualmachine \
             WHERE id='{vm_local}'"
        ))
        .await?;
    require(
        vm_after["id"] == vm_local.to_string()
            && vm_after["cluster_id"] == cluster_local.to_string()
            && vm_after["description"] == new
            && native_vm_after["cluster_id"] == cluster_local.to_string(),
        "the second pull changed the VM cluster or failed to apply the new description",
    )?;
    let vm_count_after_second = product
        .get(&format!(
            "/api/v1/inventory/virtual_machines?search={vm_name}&limit=1"
        ))
        .await?;
    require(
        vm_count_after_second["total"] == 1,
        "the second pull changed the local VirtualMachine count",
    )?;
    let vm_changes_final =
        object_changes(netbox, "virtualization.virtualmachine", vm_remote).await?;
    require(
        vm_changes_final.len() == 2,
        "the second pull wrote to the stock VirtualMachine",
    )?;
    let cluster_changes_final =
        object_changes(netbox, "virtualization.cluster", cluster_remote).await?;
    require(
        cluster_changes_final.len() == 1,
        "the second pull wrote to the stock Cluster",
    )?;
    let cluster_type_changes_final =
        object_changes(netbox, "virtualization.clustertype", cluster_type_remote).await?;
    require(
        cluster_type_changes_final.len() == 1,
        "the second pull wrote to the stock ClusterType",
    )?;
    for source_entity in [
        "virtualization.virtual-machines",
        "virtualization.clusters",
        "virtualization.cluster-types",
    ] {
        let outbound = source_outbound(targets, provider, source_entity).await?;
        require(
            outbound.as_array().is_some_and(Vec::is_empty),
            &format!("the second pull queued an outbound {source_entity} write"),
        )?;
    }

    let rebound = unique_binding(
        targets,
        domain,
        MANUFACTURER_SOURCE,
        MANUFACTURER_TARGET,
        remote,
    )
    .await?;
    require(
        rebound["local_id"] == local_id.to_string(),
        "the second pull rebound the Manufacturer to another native row",
    )?;
    let local = product.get(&local_path).await?;
    require(
        local["id"] == local_id.to_string() && local["description"] == new,
        "the second pull did not apply the exact new description to the same native row",
    )?;
    let settled_source = netbox
        .get(&format!("/api/dcim/manufacturers/{remote}/"))
        .await?;
    require(
        settled_source["id"] == json!(remote) && settled_source["description"] == new,
        "Piping overwrote the stock Manufacturer row",
    )?;
    let changes = object_changes(netbox, "dcim.manufacturer", remote).await?;
    require(
        changes.len() == 2,
        "the second pull wrote to the stock source",
    )?;
    let outbound = source_outbound(targets, provider, MANUFACTURER_SOURCE).await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the pull-only source queued an outbound Manufacturer update",
    )?;

    let device_rebound = unique_binding(
        targets,
        domain,
        DEVICE_TYPE_SOURCE,
        DEVICE_TYPE_TARGET,
        device_remote,
    )
    .await?;
    require(
        device_rebound["local_id"] == device_local.to_string(),
        "the second pull rebound the DeviceType to another native row",
    )?;
    let local_device = product.get(&device_path).await?;
    require(
        local_device["id"] == device_local.to_string()
            && local_device["manufacturer_id"] == local_id.to_string()
            && local_device["description"] == new,
        "the second pull did not keep the DeviceType relation or apply the new description",
    )?;
    let native = device_type_row(targets, device_local).await?;
    require(
        native["manufacturer_id"] == local_id.to_string() && native["description"] == new,
        "the second pull did not retain the native DeviceType relation",
    )?;
    let settled_device = netbox
        .get(&format!("/api/dcim/device-types/{device_remote}/"))
        .await?;
    require(
        settled_device["id"] == json!(device_remote)
            && settled_device["description"] == new
            && remote_relation(&settled_device["manufacturer"]) == Some(remote),
        "Piping overwrote the stock DeviceType row",
    )?;
    let device_changes = object_changes(netbox, DEVICE_TYPE_CONTENT_TYPE, device_remote).await?;
    require(
        device_changes.len() == 2,
        "the second pull wrote to the stock DeviceType",
    )?;
    let outbound = source_outbound(targets, provider, DEVICE_TYPE_SOURCE).await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the second pull queued an outbound DeviceType write",
    )?;

    let tag_rebound = unique_binding(targets, domain, TAG_SOURCE, TAG_TARGET, tag_remote).await?;
    require(
        tag_rebound["local_id"] == tag_local.to_string(),
        "the second pull rebound the Tag to another native row",
    )?;
    let prior_scopes = tag_row(targets, tag_local).await?;
    require(
        prior_scopes["name"] == tag_name
            && prior_scopes["slug"] == tag_name
            && prior_scopes["rows"] == 2
            && prior_scopes["distinct"] == 2
            && prior_scopes["tokens"] == json!(["dcim.device", "dcim.site"]),
        "the second pull did not keep exactly the two unique stock Tag scopes",
    )?;
    let settled_tag = netbox
        .get(&format!("/api/extras/tags/{tag_remote}/"))
        .await?;
    require(
        settled_tag["id"] == json!(tag_remote)
            && scope_tokens(&settled_tag["object_types"]) == ["dcim.device", "dcim.site"],
        "Piping overwrote the stock Tag scope",
    )?;
    let tag_changes = object_changes(netbox, "extras.tag", tag_remote).await?;
    require(
        tag_changes.len() == 2,
        "the second pull wrote to the stock Tag",
    )?;
    let outbound = source_outbound(targets, provider, TAG_SOURCE).await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the second pull queued an outbound Tag write",
    )?;

    let restriction = netbox
        .send(
            Method::PATCH,
            &format!("/api/extras/tags/{tag_remote}/"),
            200,
            Some(&json!({"object_types": ["dcim.device"]})),
        )
        .await?;
    let request = Uuid::parse_str(&one_header(
        &restriction,
        HeaderName::from_static("x-request-id"),
    )?)
    .map_err(|_| "invalid stock NetBox Tag restriction request ID")?;
    let restricted = json_body(restriction).await?;
    require(
        restricted["id"] == json!(tag_remote)
            && restricted["name"] == tag_name
            && restricted["slug"] == tag_name
            && scope_tokens(&restricted["object_types"]) == ["dcim.device"],
        "the fixture did not restrict the stock Tag to exactly dcim.device",
    )?;
    let restriction_changes = object_changes(netbox, "extras.tag", tag_remote).await?;
    let request_text = request.to_string();
    require(
        restriction_changes.len() == 3
            && restriction_changes
                .iter()
                .filter(|change| object_change_action(change) == Some("create"))
                .count()
                == 1
            && restriction_changes
                .iter()
                .filter(|change| object_change_action(change) == Some("update"))
                .count()
                == 2
            && restriction_changes
                .iter()
                .filter(|change| {
                    object_change_action(change) == Some("update")
                        && change["request_id"].as_str() == Some(request_text.as_str())
                })
                .count()
                == 1,
        "the restriction did not produce exactly one associated stock Tag update",
    )?;

    let before_restriction_pull = metrics(scrape).await?;
    pull_catalogue(
        product,
        provider,
        &mapping,
        &before_restriction_pull,
        scrape,
    )
    .await?;
    let target = metrics(scrape)
        .await?
        .outbox_ticks
        .checked_add(2)
        .ok_or("outbox tick counter overflow")?;
    let settled = wait_for_outbox_tick(scrape, target).await?;
    require(
        settled.patches == before_restriction_pull.patches
            && settled.successful_patches == before_restriction_pull.successful_patches
            && settled.posts == before_restriction_pull.posts
            && settled.deletes == before_restriction_pull.deletes,
        "an outbox tick wrote after the Tag scope restriction",
    )?;
    let rebound = unique_binding(targets, domain, TAG_SOURCE, TAG_TARGET, tag_remote).await?;
    require(
        rebound["local_id"] == tag_local.to_string(),
        "the restriction pull rebound the Tag to another native row",
    )?;
    // The pull sees a shorter list, not the stock PATCH or proof that the list is complete.
    require(
        tag_row(targets, tag_local).await? == prior_scopes,
        "an unproven omission changed the native Tag scopes",
    )?;
    let outbound = source_outbound(targets, provider, TAG_SOURCE).await?;
    require(
        outbound.as_array().is_some_and(Vec::is_empty),
        "the restriction pull queued an outbound Tag write",
    )?;
    let settled_tag = netbox
        .get(&format!("/api/extras/tags/{tag_remote}/"))
        .await?;
    require(
        settled_tag["id"] == json!(tag_remote)
            && settled_tag["name"] == tag_name
            && settled_tag["slug"] == tag_name
            && scope_tokens(&settled_tag["object_types"]) == ["dcim.device"],
        "Piping overwrote the restricted stock Tag",
    )?;
    require(
        object_changes(netbox, "extras.tag", tag_remote).await? == restriction_changes,
        "the restriction pull changed the stock Tag ObjectChanges",
    )
}
