//! One bounded, operator-selected Proxmox sample (PIP-477).
//!
//! The existing `GET /providers/{id}/sample-record?model=...` route owns
//! authorization: it checks Inventory and the exact provider Read/Execute before
//! this module resolves the token. This module then performs at most one list GET
//! and one detail GET for the selected record through the canonical checked
//! transport. It does not paginate, look for another record, import or write.
//!
//! Optional values that were not observed are omitted. They are never emitted as
//! zero or null. Configured RAM/vCPU come only from the detail config:
//! `configured_vcpus` is absent when QEMU has a `vcpus` hotplug override.
//! `pool` and `tags` come from the single `/cluster/resources` row. `tags` is
//! parsed into membership tokens; an absent key or a non-string value stays
//! absent/unknown, while an explicit empty string is a known empty membership.

use std::collections::BTreeSet;

use serde_json::{Map, Value, json};
use url::Url;

use crate::domain::SourceEntity;
use crate::domain::provider::{
    ProxmoxProviderConfig, parse_proxmox_base_url, valid_proxmox_node_name,
};
use piping_inventory_domain::errors::AppError;

use super::ProxmoxReadTransport;
use super::proxmox_source_catalogue::{ProxmoxSampleKind, proxmox_sample_kind};

/// One list response plus at most one config response. This is not a paginator.
const MAX_SAMPLE_BODY_BYTES: usize = 256 * 1024;

/// Read exactly one bounded sample for the operator-selected PVE model.
///
/// The caller has already authorized the exact provider and is responsible for
/// not treating this sample as a census or as a general read-page operation.
pub async fn proxmox_sample_record(
    config: &ProxmoxProviderConfig,
    token_secret: &str,
    model: &SourceEntity,
) -> Result<Value, AppError> {
    match proxmox_sample_kind(model) {
        Some(ProxmoxSampleKind::Nodes) => sample_node(config, token_secret).await,
        Some(ProxmoxSampleKind::Qemu) => sample_guest(config, token_secret, GuestKind::Qemu).await,
        Some(ProxmoxSampleKind::Lxc) => sample_guest(config, token_secret, GuestKind::Lxc).await,
        None => Err(AppError::Validation(
            "proxmox_sample:unsupported_model".to_string(),
        )),
    }
}

/// Read exactly one QEMU guest named by its explicit VMID.
///
/// This is the bound-preview read, not the generic first-record sample: the
/// cluster-resources call is bounded, the exact `(type, vmid)` pair is selected
/// from it, and only that one guest's config is fetched. A missing VMID is a
/// refused observation, never another guest standing in for it.
pub(crate) async fn proxmox_sample_record_by_id(
    config: &ProxmoxProviderConfig,
    token_secret: &str,
    model: &SourceEntity,
    vmid: u64,
) -> Result<Value, AppError> {
    match proxmox_sample_kind(model) {
        Some(ProxmoxSampleKind::Qemu) => {
            sample_guest_selected(config, token_secret, GuestKind::Qemu, Some(vmid)).await
        }
        _ => Err(AppError::Validation(
            "proxmox_sample:unsupported_model".to_string(),
        )),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum GuestKind {
    Qemu,
    Lxc,
}

impl GuestKind {
    fn api_type(self) -> &'static str {
        match self {
            Self::Qemu => "qemu",
            Self::Lxc => "lxc",
        }
    }
}

async fn sample_node(
    config: &ProxmoxProviderConfig,
    token_secret: &str,
) -> Result<Value, AppError> {
    let url = api_url(&config.base_url, &["nodes"], None)?;
    let body =
        ProxmoxReadTransport::sample_get(config, token_secret, url, MAX_SAMPLE_BODY_BYTES).await?;
    let data = data_array(&body)?;
    let node = data.first().ok_or_else(no_sample)?;
    project_node(node)
}

async fn sample_guest(
    config: &ProxmoxProviderConfig,
    token_secret: &str,
    kind: GuestKind,
) -> Result<Value, AppError> {
    sample_guest_selected(config, token_secret, kind, None).await
}

async fn sample_guest_selected(
    config: &ProxmoxProviderConfig,
    token_secret: &str,
    kind: GuestKind,
    vmid: Option<u64>,
) -> Result<Value, AppError> {
    let url = api_url(
        &config.base_url,
        &["cluster", "resources"],
        Some(("type", "vm")),
    )?;
    let body =
        ProxmoxReadTransport::sample_get(config, token_secret, url, MAX_SAMPLE_BODY_BYTES).await?;
    let data = data_array(&body)?;
    let selected = match vmid {
        Some(vmid) => select_guest_by_vmid(&data, kind, vmid)?.ok_or_else(no_sample)?,
        None => select_guest(&data, kind).ok_or_else(no_sample)?,
    };
    let node = required_text(selected, "node")?;
    if !valid_proxmox_node_name(&node) {
        return Err(AppError::External(
            "proxmox_sample:invalid_node".to_string(),
        ));
    }
    let vmid = required_integer(selected, "vmid")?;
    let vmid_text = vmid.to_string();
    let config_url = api_url(
        &config.base_url,
        &[
            "nodes",
            node.as_str(),
            kind.api_type(),
            vmid_text.as_str(),
            "config",
        ],
        None,
    )?;
    // At most one detail for exactly the selected record. A failed detail is a
    // classified request error, not an absent optional field; the reader must
    // not search for another record.
    let detail = detail_config(
        ProxmoxReadTransport::sample_get(config, token_secret, config_url, MAX_SAMPLE_BODY_BYTES)
            .await,
    )?;
    project_guest(selected, kind, detail.as_ref())
}

/// One bounded QEMU list read for a neutral source page.
///
/// This is deliberately not a paginator: one response, distinct VMIDs only, and
/// no per-guest config read. The caller must treat an empty or ACL-filtered
/// response as unknown coverage, never as absence.
pub(crate) async fn proxmox_qemu_page(
    config: &ProxmoxProviderConfig,
    token_secret: &str,
) -> Result<Vec<Value>, AppError> {
    let url = api_url(
        &config.base_url,
        &["cluster", "resources"],
        Some(("type", "vm")),
    )?;
    let body =
        ProxmoxReadTransport::sample_get(config, token_secret, url, MAX_SAMPLE_BODY_BYTES).await?;
    let data = data_array(&body)?;
    project_qemu_page_values(&data)
}

fn project_qemu_page_values(data: &[Value]) -> Result<Vec<Value>, AppError> {
    let mut seen = BTreeSet::new();
    let mut records = Vec::new();
    for value in data {
        if value.get("type").and_then(Value::as_str) != Some(GuestKind::Qemu.api_type()) {
            continue;
        }
        let vmid = required_integer(value, "vmid")?;
        if !seen.insert(vmid) {
            return Err(AppError::Validation(
                "proxmox_sample:duplicate_vmid".to_string(),
            ));
        }
        records.push(project_guest(value, GuestKind::Qemu, None)?);
    }
    Ok(records)
}

fn select_guest<'a>(data: &'a [Value], kind: GuestKind) -> Option<&'a Value> {
    data.iter()
        .find(|value| value.get("type").and_then(Value::as_str) == Some(kind.api_type()))
}

fn select_guest_by_vmid<'a>(
    data: &'a [Value],
    kind: GuestKind,
    vmid: u64,
) -> Result<Option<&'a Value>, AppError> {
    let mut matches = data.iter().filter(|value| {
        value.get("type").and_then(Value::as_str) == Some(kind.api_type())
            && integer(value, "vmid") == Some(vmid)
    });
    let Some(first) = matches.next() else {
        return Ok(None);
    };
    if matches.next().is_some() {
        // The list does not prove incarnation or migration here: two rows with
        // the same VMID are not a unique bound guest, so the caller must not
        // issue a config request or report `included`.
        return Err(AppError::Validation(
            "proxmox_sample:ambiguous_vmid".to_string(),
        ));
    }
    Ok(Some(first))
}

fn project_node(value: &Value) -> Result<Value, AppError> {
    let mut out = Map::new();
    out.insert(
        "external_id".to_string(),
        json!(required_text(value, "node")?),
    );
    out.insert("status".to_string(), json!(required_text(value, "status")?));
    insert_integer(&mut out, "capacity_cpu_cores", value, "maxcpu");
    insert_integer(&mut out, "capacity_memory_bytes", value, "maxmem");
    insert_integer(&mut out, "capacity_disk_bytes", value, "maxdisk");
    insert_number(&mut out, "observed_cpu_ratio", value, "cpu");
    insert_integer(&mut out, "observed_mem_bytes", value, "mem");
    insert_integer(&mut out, "observed_disk_bytes", value, "disk");
    insert_integer(&mut out, "observed_uptime_s", value, "uptime");
    Ok(Value::Object(out))
}

fn project_guest(
    value: &Value,
    kind: GuestKind,
    config: Option<&Value>,
) -> Result<Value, AppError> {
    let mut out = Map::new();
    out.insert(
        "external_id".to_string(),
        json!(required_integer(value, "vmid")?.to_string()),
    );
    out.insert("name".to_string(), json!(required_text(value, "name")?));
    out.insert("node".to_string(), json!(required_text(value, "node")?));
    insert_text(&mut out, "status", value, "status");
    insert_text(&mut out, "pool", value, "pool");
    insert_tags(&mut out, value);
    insert_integer(&mut out, "observed_mem_bytes", value, "mem");
    insert_number(&mut out, "observed_cpu_ratio", value, "cpu");
    insert_integer(&mut out, "observed_uptime_s", value, "uptime");
    insert_boolean(&mut out, "template", value, "template");
    if let Some(config) = config {
        insert_integer(&mut out, "configured_memory_mib", config, "memory");
        insert_integer(&mut out, "configured_cores", config, "cores");
        insert_text(&mut out, "configured_ostype", config, "ostype");
        match kind {
            GuestKind::Qemu => {
                insert_integer(&mut out, "configured_sockets", config, "sockets");
                // A vcpus hotplug override makes sockets*cores an uncertain
                // authored value, so leave configured_vcpus absent. A checked
                // positive product avoids inventing u64::MAX or zero.
                if config.get("vcpus").is_none() {
                    if let (Some(sockets), Some(cores)) =
                        (integer(config, "sockets"), integer(config, "cores"))
                        && let Some(vcpus) = sockets.checked_mul(cores).filter(|vcpus| *vcpus > 0)
                    {
                        out.insert("configured_vcpus".to_string(), json!(vcpus));
                    }
                }
            }
            GuestKind::Lxc => {
                insert_integer(&mut out, "configured_vcpus", config, "cores");
                insert_integer(&mut out, "configured_swap_mib", config, "swap");
                insert_text(&mut out, "configured_arch", config, "arch");
                insert_text(&mut out, "configured_hostname", config, "hostname");
                insert_boolean(&mut out, "configured_unprivileged", config, "unprivileged");
            }
        }
    }
    Ok(Value::Object(out))
}

fn api_url(
    base_url: &str,
    segments: &[&str],
    query: Option<(&str, &str)>,
) -> Result<Url, AppError> {
    let invalid = || AppError::Validation("proxmox_sample:invalid_base_url".to_string());
    let mut url = parse_proxmox_base_url(base_url).map_err(|_| invalid())?;
    {
        let mut path = url.path_segments_mut().map_err(|_| invalid())?;
        path.pop_if_empty();
        path.push("api2").push("json");
        for segment in segments {
            path.push(segment);
        }
    }
    if let Some((key, value)) = query {
        url.query_pairs_mut().append_pair(key, value);
    }
    Ok(url)
}

fn data_array(body: &[u8]) -> Result<Vec<Value>, AppError> {
    let value: Value = serde_json::from_slice(body)
        .map_err(|_| AppError::External("proxmox_sample:response_encoding".to_string()))?;
    value
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| AppError::External("proxmox_sample:response_encoding".to_string()))
}

fn detail_config(result: Result<Vec<u8>, AppError>) -> Result<Option<Value>, AppError> {
    match result {
        Ok(body) => data_object(&body).map(Some),
        Err(error) => Err(error),
    }
}

fn data_object(body: &[u8]) -> Result<Value, AppError> {
    let value: Value = serde_json::from_slice(body)
        .map_err(|_| AppError::External("proxmox_sample:response_encoding".to_string()))?;
    value
        .get("data")
        .filter(|data| data.is_object())
        .cloned()
        .ok_or_else(|| AppError::External("proxmox_sample:response_encoding".to_string()))
}

fn no_sample() -> AppError {
    AppError::NotFound("proxmox_sample:no_records".to_string())
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn integer(value: &Value, key: &str) -> Option<u64> {
    let value = value.get(key)?;
    if let Some(number) = value.as_u64() {
        return Some(number);
    }
    value.as_str()?.parse::<u64>().ok()
}

fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

fn boolean(value: &Value, key: &str) -> Option<bool> {
    let value = value.get(key)?;
    if let Some(value) = value.as_bool() {
        return Some(value);
    }
    if let Some(value) = value.as_u64() {
        return Some(value != 0);
    }
    match value.as_str()? {
        "0" => Some(false),
        "1" => Some(true),
        _ => None,
    }
}

fn required_text(value: &Value, key: &str) -> Result<String, AppError> {
    text(value, key).ok_or_else(|| AppError::External(format!("proxmox_sample:missing_{key}")))
}

fn required_integer(value: &Value, key: &str) -> Result<u64, AppError> {
    integer(value, key).ok_or_else(|| AppError::External(format!("proxmox_sample:missing_{key}")))
}

fn insert_integer(out: &mut Map<String, Value>, target: &str, value: &Value, source: &str) {
    if let Some(value) = integer(value, source) {
        out.insert(target.to_string(), json!(value));
    }
}

fn insert_number(out: &mut Map<String, Value>, target: &str, value: &Value, source: &str) {
    if let Some(value) = number(value, source) {
        out.insert(target.to_string(), json!(value));
    }
}

fn insert_text(out: &mut Map<String, Value>, target: &str, value: &Value, source: &str) {
    if let Some(value) = text(value, source) {
        out.insert(target.to_string(), json!(value));
    }
}

fn insert_boolean(out: &mut Map<String, Value>, target: &str, value: &Value, source: &str) {
    if let Some(value) = boolean(value, source) {
        out.insert(target.to_string(), json!(value));
    }
}

/// A present string is the known tag membership; an absent key or a
/// non-string value stays absent so a selector reports Unknown instead of an
/// invented empty list. An empty string is a known empty membership.
fn insert_tags(out: &mut Map<String, Value>, value: &Value) {
    if let Some(tags) = value.get("tags").and_then(Value::as_str) {
        out.insert("tags".to_string(), json!(parse_tags(tags)));
    }
}

/// Mirror the PVE `split_list` contract for the tag config serialization:
/// NUL-separated when NUL is present, otherwise comma, semicolon or whitespace
/// separated. Empty tokens are dropped; the whole string is never one tag.
fn parse_tags(tags: &str) -> Vec<String> {
    if tags.contains('\0') {
        return tags
            .split('\0')
            .filter(|tag| !tag.is_empty())
            .map(str::to_owned)
            .collect();
    }
    tags.split(|character: char| character == ',' || character == ';' || character.is_whitespace())
        .filter(|tag| !tag.is_empty())
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde_json::json;

    use super::super::proxmox_source_catalogue::{
        PVE_LXC_CONTAINERS, PVE_NODES, PVE_QEMU_VMS, proxmox_source_catalogue,
    };
    use super::*;

    fn declared(model: &str) -> BTreeSet<String> {
        proxmox_source_catalogue()
            .expect("catalogue")
            .resources
            .into_iter()
            .find(|resource| resource.entity.as_str() == model)
            .expect("declared model")
            .fields
            .into_iter()
            .map(|field| field.name)
            .collect()
    }

    fn assert_declared(sample: &Value, model: &str) {
        let declared = declared(model);
        for key in sample.as_object().expect("object").keys() {
            assert!(declared.contains(key), "undeclared sample key {key}");
        }
    }

    fn qemu_row() -> Value {
        json!({
            "type": "qemu", "vmid": 100, "node": "pve-solo", "name": "pve-qemu-fixture",
            "status": "stopped", "maxcpu": 2, "maxmem": 1610612736, "mem": 0,
            "cpu": 0, "maxdisk": 0, "disk": 0, "uptime": 0, "template": 0
        })
    }

    fn qemu_config() -> Value {
        json!({
            "name": "pve-qemu-fixture", "memory": "1536", "ostype": "l26",
            "cores": 2, "sockets": 1
        })
    }

    fn lxc_row() -> Value {
        json!({
            "type": "lxc", "vmid": 200, "node": "pve-solo", "name": "pve-lxc-fixture",
            "status": "stopped", "maxcpu": 1, "maxmem": 536870912, "mem": 0,
            "cpu": 0, "maxdisk": 536870912, "disk": 0, "uptime": 0, "template": 0
        })
    }

    fn lxc_config() -> Value {
        json!({
            "hostname": "pve-lxc-fixture", "memory": 512, "cores": 1, "swap": 512,
            "arch": "amd64", "unprivileged": 1, "ostype": "unmanaged"
        })
    }

    #[test]
    fn qemu_project_uses_only_declared_names_and_a_full_config() {
        let sample =
            project_guest(&qemu_row(), GuestKind::Qemu, Some(&qemu_config())).expect("qemu sample");
        assert_declared(&sample, PVE_QEMU_VMS);
        assert_eq!(sample["external_id"], json!("100"));
        assert_eq!(sample["name"], json!("pve-qemu-fixture"));
        assert_eq!(sample["node"], json!("pve-solo"));
        assert_eq!(sample["configured_memory_mib"], json!(1536));
        assert_eq!(sample["configured_vcpus"], json!(2));
        assert_eq!(sample["configured_cores"], json!(2));
        assert_eq!(sample["configured_sockets"], json!(1));
        assert_eq!(sample["configured_ostype"], json!("l26"));
        assert_eq!(sample["observed_mem_bytes"], json!(0));
        for raw in [
            "maxmem", "maxcpu", "mem", "cpu", "memory", "cores", "sockets",
        ] {
            assert!(sample.get(raw).is_none(), "raw field leaked: {raw}");
        }
        for forbidden in ["digest", "vmgenid", "smbios1", "net0"] {
            assert!(
                sample.get(forbidden).is_none(),
                "sensitive field {forbidden}"
            );
        }
    }

    #[test]
    fn qemu_pool_and_tags_follow_the_pve_list_contract() {
        let mut row = qemu_row();
        row["pool"] = json!("prod");
        row["tags"] = json!("blue;green,red amber");
        let sample =
            project_guest(&row, GuestKind::Qemu, Some(&qemu_config())).expect("qemu sample");
        assert_declared(&sample, PVE_QEMU_VMS);
        assert_eq!(sample["pool"], json!("prod"));
        assert_eq!(sample["tags"], json!(["blue", "green", "red", "amber"]));

        row["pool"] = json!("");
        let empty_pool =
            project_guest(&row, GuestKind::Qemu, Some(&qemu_config())).expect("empty pool");
        assert_eq!(
            empty_pool["pool"],
            json!(""),
            "a present empty pool is not absent"
        );

        row["tags"] = json!("");
        let empty = project_guest(&row, GuestKind::Qemu, Some(&qemu_config())).expect("empty tags");
        assert_eq!(
            empty["tags"],
            json!([]),
            "an explicit empty string is a known empty membership"
        );

        row["tags"] = json!("one\0two");
        let nul = project_guest(&row, GuestKind::Qemu, Some(&qemu_config())).expect("nul tags");
        assert_eq!(nul["tags"], json!(["one", "two"]));

        for wrong in [json!(null), json!(42), json!(["one"])] {
            row["tags"] = wrong;
            let unknown =
                project_guest(&row, GuestKind::Qemu, Some(&qemu_config())).expect("wrong tags");
            assert!(
                unknown.get("tags").is_none(),
                "a non-string tags value is unknown, not empty"
            );
        }

        row.as_object_mut().expect("object").remove("tags");
        row["pool"] = json!(null);
        let absent =
            project_guest(&row, GuestKind::Qemu, Some(&qemu_config())).expect("absent pool");
        assert!(absent.get("tags").is_none(), "an absent key is unknown");
        assert!(absent.get("pool").is_none(), "a null pool is unknown");

        row.as_object_mut().expect("object").remove("pool");
        let absent =
            project_guest(&row, GuestKind::Qemu, Some(&qemu_config())).expect("absent fields");
        assert!(absent.get("tags").is_none());
        assert!(absent.get("pool").is_none());

        let mut page_row = qemu_row();
        page_row["pool"] = json!("prod");
        page_row["tags"] = json!("blue;green");
        let page = project_qemu_page_values(&[page_row]).expect("page");
        assert_eq!(page[0]["pool"], json!("prod"));
        assert_eq!(page[0]["tags"], json!(["blue", "green"]));
    }

    #[test]
    fn hotplug_vcpus_leaves_configured_vcpus_absent() {
        let mut config = qemu_config();
        config["vcpus"] = json!(1);
        let sample =
            project_guest(&qemu_row(), GuestKind::Qemu, Some(&config)).expect("qemu sample");
        assert!(sample.get("configured_vcpus").is_none());
        assert_eq!(sample["configured_sockets"], json!(1));
        assert_eq!(sample["configured_cores"], json!(2));
    }

    #[test]
    fn lxc_uses_config_cores_for_configured_vcpus() {
        let sample =
            project_guest(&lxc_row(), GuestKind::Lxc, Some(&lxc_config())).expect("lxc sample");
        assert_eq!(sample["configured_memory_mib"], json!(512));
        assert_eq!(sample["configured_vcpus"], json!(1));
        assert_eq!(sample["configured_swap_mib"], json!(512));
        assert_eq!(sample["configured_arch"], json!("amd64"));
        assert_eq!(sample["configured_hostname"], json!("pve-lxc-fixture"));
        assert_eq!(sample["configured_unprivileged"], json!(true));
    }

    #[test]
    fn limited_node_is_identity_and_status_only() {
        let sample = project_node(&json!({
            "type": "node", "node": "pve-solo", "status": "online",
            "id": "node/pve-solo", "level": ""
        }))
        .expect("node sample");
        assert_declared(&sample, PVE_NODES);
        let keys: BTreeSet<&str> = sample
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, BTreeSet::from(["external_id", "status"]));
        assert_eq!(sample["external_id"], json!("pve-solo"));
        assert_eq!(sample["status"], json!("online"));
        for zero in [
            "capacity_cpu_cores",
            "capacity_memory_bytes",
            "observed_mem_bytes",
        ] {
            assert!(sample.get(zero).is_none(), "invented zero {zero}");
        }
    }

    #[test]
    fn full_node_keeps_observed_statistics_when_present() {
        let sample = project_node(&json!({
            "type": "node", "node": "pve-solo", "status": "online",
            "maxcpu": 2, "maxmem": 2063896576u64, "maxdisk": 12036775936u64,
            "cpu": 0.00995520159283225, "mem": 1359572992u64, "disk": 3928281088u64,
            "uptime": 904
        }))
        .expect("node sample");
        assert_eq!(sample["capacity_cpu_cores"], json!(2));
        assert_eq!(sample["capacity_memory_bytes"], json!(2063896576));
        assert_eq!(sample["observed_uptime_s"], json!(904));
    }

    #[test]
    fn absent_list_values_are_omitted_not_zero() {
        let row = json!({
            "type": "qemu", "vmid": 100, "node": "pve-solo", "name": "pve-qemu-fixture"
        });
        let sample = project_guest(&row, GuestKind::Qemu, None).expect("list sample");
        for absent in [
            "status",
            "observed_mem_bytes",
            "observed_cpu_ratio",
            "observed_uptime_s",
            "template",
            "configured_memory_mib",
            "configured_vcpus",
        ] {
            assert!(sample.get(absent).is_none(), "unobserved field {absent}");
        }
    }

    #[test]
    fn empty_list_is_no_sample_and_never_a_census() {
        assert!(select_guest(&[], GuestKind::Qemu).is_none());
        assert!(select_guest(&[], GuestKind::Lxc).is_none());
        let only_lxc = vec![lxc_row()];
        assert!(select_guest(&only_lxc, GuestKind::Qemu).is_none());
        assert!(select_guest(&only_lxc, GuestKind::Lxc).is_some());
    }

    #[test]
    fn qemu_page_keeps_distinct_vmids_and_refuses_duplicates() {
        let distinct = vec![qemu_row(), {
            let mut second = qemu_row();
            second["vmid"] = json!(101);
            second["name"] = json!("second");
            second
        }];
        let page = project_qemu_page_values(&distinct).expect("distinct page");
        assert_eq!(page.len(), 2);
        assert_eq!(page[0]["external_id"], json!("100"));
        assert_eq!(page[1]["external_id"], json!("101"));
        assert!(
            project_qemu_page_values(&[])
                .expect("empty page")
                .is_empty()
        );

        let mut duplicate = qemu_row();
        duplicate["node"] = json!("pve-other");
        let error = project_qemu_page_values(&[qemu_row(), duplicate])
            .expect_err("duplicate vmid must fail");
        assert!(matches!(
            error,
            AppError::Validation(message) if message == "proxmox_sample:duplicate_vmid"
        ));
    }

    #[test]
    fn explicit_vmid_selects_that_guest_not_the_first_one() {
        let mut first = qemu_row();
        first["vmid"] = json!(100);
        first["name"] = json!("first-name");
        let mut second = qemu_row();
        second["vmid"] = json!(101);
        second["name"] = json!("second-name");
        let rows = vec![first.clone(), second.clone()];

        let selected = select_guest_by_vmid(&rows, GuestKind::Qemu, 101)
            .expect("unique lookup")
            .expect("exact guest");
        assert_eq!(selected["name"], json!("second-name"));
        assert!(
            select_guest_by_vmid(&rows, GuestKind::Qemu, 102)
                .expect("unique lookup")
                .is_none()
        );
        assert!(
            select_guest_by_vmid(&rows, GuestKind::Lxc, 100)
                .expect("unique lookup")
                .is_none()
        );

        let mut duplicate = second.clone();
        duplicate["node"] = json!("pve-other");
        let ambiguous = vec![first, second, duplicate];
        assert!(
            select_guest_by_vmid(&ambiguous, GuestKind::Qemu, 101).is_err(),
            "two list rows for one VMID must not choose one"
        );
    }

    #[tokio::test]
    async fn unsupported_model_is_rejected_before_any_http() {
        let config = ProxmoxProviderConfig {
            base_url: "https://pve.example:8006".to_string(),
            token_identity: "root@pam!piping".to_string(),
            ssl_verify: None,
            preflight_node: None,
            preflight_vmid: None,
        };
        let model = SourceEntity::new("pve.clusters").expect("entity");
        let error = proxmox_sample_record(&config, "one-time-token", &model)
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            AppError::Validation(message) if message == "proxmox_sample:unsupported_model"
        ));
    }

    #[test]
    fn failed_detail_is_a_classified_error_not_an_absent_optional_field() {
        for error in [
            AppError::Validation("proxmox_sample:unauthorized".to_string()),
            AppError::Validation("proxmox_sample:forbidden".to_string()),
            AppError::NotFound("proxmox_sample:not_found".to_string()),
            AppError::External("proxmox_sample:timeout".to_string()),
        ] {
            assert!(detail_config(Err(error)).is_err());
        }
    }

    #[test]
    fn successful_detail_must_be_an_object_and_missing_fields_stay_absent() {
        for body in [
            b"not-json".to_vec(),
            br#"{"data":null}"#.to_vec(),
            br#"{"data":[]}"#.to_vec(),
        ] {
            assert!(detail_config(Ok(body)).is_err());
        }
        let detail = detail_config(Ok(br#"{"data":{"cores":2,"sockets":1}}"#.to_vec()))
            .expect("detail")
            .expect("object");
        let sample =
            project_guest(&qemu_row(), GuestKind::Qemu, Some(&detail)).expect("projected sample");
        assert_eq!(sample["configured_vcpus"], json!(2));
        assert!(sample.get("configured_memory_mib").is_none());
    }

    #[test]
    fn vcpu_product_is_checked_and_positive() {
        let mut config = qemu_config();
        config["sockets"] = json!(u64::MAX);
        config["cores"] = json!(2);
        let sample = project_guest(&qemu_row(), GuestKind::Qemu, Some(&config)).expect("sample");
        assert!(sample.get("configured_vcpus").is_none());

        config["sockets"] = json!(0);
        let sample = project_guest(&qemu_row(), GuestKind::Qemu, Some(&config)).expect("sample");
        assert!(sample.get("configured_vcpus").is_none());
    }

    #[test]
    fn sample_urls_are_bounded_pve_paths() {
        let base = "https://pve.example:8006";
        assert_eq!(
            api_url(base, &["nodes"], None).expect("nodes url").as_str(),
            "https://pve.example:8006/api2/json/nodes"
        );
        assert_eq!(
            api_url(base, &["cluster", "resources"], Some(("type", "vm")))
                .expect("vm url")
                .as_str(),
            "https://pve.example:8006/api2/json/cluster/resources?type=vm"
        );
        assert_eq!(
            api_url(base, &["nodes", "pve-solo", "qemu", "100", "config"], None)
                .expect("config url")
                .as_str(),
            "https://pve.example:8006/api2/json/nodes/pve-solo/qemu/100/config"
        );
    }
}
