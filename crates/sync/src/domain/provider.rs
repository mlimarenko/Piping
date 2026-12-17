use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;
use uuid::Uuid;

/// Configuration for a user-defined (non-NetBox) provider.
///
/// Validation probes `base_url` with an HTTP HEAD request.
/// Polling / event-subscription support is not implemented.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CustomProviderConfig {
    pub base_url: String,
    /// Bearer token sent as `Authorization: Bearer <token>` on probe requests.
    pub api_token: Option<String>,
    /// Override the auth header name (default: `Authorization`).
    pub auth_header: Option<String>,
    /// Whether to verify the TLS certificate (default: true).
    pub ssl_verify: Option<bool>,
}

/// Parse a `CustomProviderConfig` from the provider's `config` JSON value.
pub fn parse_custom_provider_config(config: &Value) -> Result<CustomProviderConfig, String> {
    let map = config
        .as_object()
        .ok_or_else(|| "Provider config must be a JSON object".to_string())?;

    let base_url = match map.get("base_url") {
        Some(Value::String(s)) if !s.trim().is_empty() => s.trim().to_string(),
        Some(Value::String(_)) | None => {
            return Err("Provider config base_url is required for Custom provider".to_string());
        }
        Some(_) => {
            return Err("Provider config base_url must be a string".to_string());
        }
    };

    let api_token = match map.get("api_token") {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(Value::String(_)) | None => None,
        Some(_) => return Err("Provider config api_token must be a string".to_string()),
    };

    let auth_header = match map.get("auth_header") {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(Value::String(_)) | None => None,
        Some(_) => return Err("Provider config auth_header must be a string".to_string()),
    };

    let ssl_verify = match map.get("ssl_verify") {
        Some(Value::Bool(b)) => Some(*b),
        None => None,
        Some(_) => return Err("Provider config ssl_verify must be a boolean".to_string()),
    };

    Ok(CustomProviderConfig {
        base_url,
        api_token,
        auth_header,
        ssl_verify,
    })
}

pub const SYNC_PROVIDER_CONSUMER_TYPE: &str = "sync_provider";
pub const SYNC_PROVIDER_FIELD_KEY_API_TOKEN: &str = "api_token";
pub const SYNC_PROVIDER_FIELD_KEY_WEBHOOK_SECRET: &str = "webhook_secret";

/// Configuration for a read-only Proxmox VE connection.
///
/// The API token secret never lives here. It is stored through the existing
/// `secret_usage_binding` row keyed by [`SYNC_PROVIDER_FIELD_KEY_API_TOKEN`], so
/// rotating the secret does not touch the transport's durable `domain_id`.
/// Only the non-secret token identity (`user@realm!tokenid`) is configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxmoxProviderConfig {
    pub base_url: String,
    /// Non-secret PVE token identity: `user@realm!tokenid`.
    pub token_identity: String,
    /// Whether to verify the TLS certificate (default: true).
    pub ssl_verify: Option<bool>,
    /// Explicit ACL paths to check; no cluster-wide discovery is implied.
    pub preflight_node: Option<String>,
    pub preflight_vmid: Option<u32>,
}

impl ProxmoxProviderConfig {
    /// Build the exact `Authorization` value for the PVE API token.
    ///
    /// The token secret is rejected when it could split or terminate the header,
    /// and neither the secret nor the resulting value is ever used in an error
    /// message.
    pub fn authorization_header_value(&self, token_secret: &str) -> Result<String, String> {
        validate_proxmox_token_secret(token_secret)?;
        Ok(format!(
            "PVEAPIToken={}={}",
            self.token_identity, token_secret
        ))
    }
}

/// Parse the one canonical PVE base URL.
///
/// The token travels in an `Authorization` header, so the origin must be HTTPS
/// and must not carry credentials, a query, a fragment or a malformed double
/// slash. The write validator and the request builder both call this function;
/// there is no second URL validator.
pub fn parse_proxmox_base_url(base_url: &str) -> Result<Url, String> {
    let invalid = || {
        "Provider config base_url must be a bare https URL without credentials, query or fragment"
            .to_string()
    };
    let url = Url::parse(base_url.trim()).map_err(|_| invalid())?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path().contains("//")
    {
        return Err(invalid());
    }
    Ok(url)
}

/// PVE node name accepted for an addressed `/nodes/<node>/...` read.
///
/// The preflight address and every detail URL share this contract: 1..=63
/// ASCII alphanumerics or `-`, starting and ending alphanumeric. A value that
/// fails it is not an address and must not be turned into a URL.
pub(crate) fn valid_proxmox_node_name(node: &str) -> bool {
    !node.is_empty()
        && node.len() <= 63
        && node.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        && node.as_bytes()[0].is_ascii_alphanumeric()
        && node.as_bytes()[node.len() - 1].is_ascii_alphanumeric()
}

/// Parse a [`ProxmoxProviderConfig`] from the provider's `config` JSON value.
///
/// The accepted keys are the connection and scoped preflight settings plus the
/// extracted `api_token` secret input. Any other key is rejected so an accidental
/// plaintext secret (for example `token_secret`) is never stored or echoed.
pub fn parse_proxmox_provider_config(config: &Value) -> Result<ProxmoxProviderConfig, String> {
    let map = config
        .as_object()
        .ok_or_else(|| "Provider config must be a JSON object".to_string())?;

    for key in map.keys() {
        let key = key.as_str();
        if !matches!(
            key,
            "base_url" | "token_identity" | "ssl_verify" | "preflight_node" | "preflight_vmid"
        ) && key != SYNC_PROVIDER_FIELD_KEY_API_TOKEN
        {
            return Err(format!(
                "Provider config key '{key}' is not supported for Proxmox provider"
            ));
        }
    }

    let base_url = match map.get("base_url") {
        Some(Value::String(s)) if !s.trim().is_empty() => parse_proxmox_base_url(s)?.to_string(),
        Some(Value::String(_)) | None => {
            return Err("Provider config base_url is required for Proxmox provider".to_string());
        }
        Some(_) => {
            return Err("Provider config base_url must be a string".to_string());
        }
    };

    let token_identity = match map.get("token_identity") {
        Some(Value::String(s)) if !s.trim().is_empty() => s.trim().to_string(),
        Some(Value::String(_)) | None => {
            return Err(
                "Provider config token_identity is required for Proxmox provider".to_string(),
            );
        }
        Some(_) => {
            return Err("Provider config token_identity must be a string".to_string());
        }
    };
    validate_proxmox_token_identity(&token_identity)?;

    let ssl_verify = match map.get("ssl_verify") {
        Some(Value::Bool(b)) => Some(*b),
        None => None,
        Some(_) => return Err("Provider config ssl_verify must be a boolean".to_string()),
    };

    let preflight_node = match map.get("preflight_node") {
        None => None,
        Some(Value::String(node)) if valid_proxmox_node_name(node) => Some(node.clone()),
        _ => return Err("Provider config preflight_node is invalid".to_string()),
    };
    let preflight_vmid = match map.get("preflight_vmid") {
        None => None,
        Some(value) => Some(
            value
                .as_u64()
                .filter(|v| (100..=999_999_999).contains(v))
                .ok_or_else(|| "Provider config preflight_vmid is invalid".to_string())?
                as u32,
        ),
    };
    if preflight_node.is_some() != preflight_vmid.is_some() {
        return Err("Provider config requires both preflight_node and preflight_vmid".to_string());
    }

    Ok(ProxmoxProviderConfig {
        base_url,
        token_identity,
        ssl_verify,
        preflight_node,
        preflight_vmid,
    })
}

fn validate_proxmox_token_identity(identity: &str) -> Result<(), String> {
    let invalid = || "Provider config token_identity must be user@realm!tokenid".to_string();
    if identity
        .chars()
        .any(|c| c.is_ascii_whitespace() || c.is_control())
        || identity.contains(&['=', ',', ';', '"', '\\', '/'][..])
    {
        return Err(invalid());
    }
    let Some((principal, token)) = identity.rsplit_once('!') else {
        return Err(invalid());
    };
    let Some((user, realm)) = principal.rsplit_once('@') else {
        return Err(invalid());
    };
    if user.is_empty() || realm.is_empty() || token.is_empty() || user.contains('@') {
        return Err(invalid());
    }
    let allowed = |value: &str| {
        value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    if !allowed(user) || !allowed(realm) || !allowed(token) {
        return Err(invalid());
    }
    Ok(())
}

fn validate_proxmox_token_secret(secret: &str) -> Result<(), String> {
    if secret.is_empty()
        || secret
            .chars()
            .any(|c| c.is_ascii_whitespace() || c.is_control())
        || secret.contains(&['=', ',', ';', '"'][..])
    {
        return Err(
            "Proxmox token secret contains characters that cannot form a request header"
                .to_string(),
        );
    }
    Ok(())
}

/// The bounded, normalized PVE version reported by `GET /version`.
///
/// Only numeric components are retained. The upstream string never reaches the
/// response or an error, so an arbitrary or empty body cannot be projected as a
/// version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ProxmoxVersion {
    pub major: u16,
    pub minor: u16,
    pub patch: u16,
}

impl ProxmoxVersion {
    /// Parse `major.minor` or `major.minor.patch`.
    ///
    /// Every component is a bounded decimal; `major.minor` normalizes to patch 0.
    /// An empty string, a non-decimal component, more than three components or a
    /// component above `u16::MAX` is rejected.
    pub fn parse(value: &str) -> Result<Self, String> {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return Err("PVE version is empty".to_string());
        }
        let mut components = trimmed.split('.');
        let major = parse_version_component(components.next())?;
        let minor = parse_version_component(components.next())?;
        let patch = match components.next() {
            Some(component) => parse_version_component(Some(component))?,
            None => 0,
        };
        if components.next().is_some() {
            return Err("PVE version has too many components".to_string());
        }
        Ok(Self {
            major,
            minor,
            patch,
        })
    }
}

fn parse_version_component(value: Option<&str>) -> Result<u16, String> {
    let value = value.ok_or_else(|| "PVE version is missing a component".to_string())?;
    if value.is_empty() || value.len() > 5 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("PVE version component is not a bounded decimal".to_string());
    }
    value
        .parse::<u16>()
        .map_err(|_| "PVE version component is out of range".to_string())
}

/// The exact node/VM paths and ACL grants observed by the connection check.
///
/// This is an ACL observation, not an inventory fact: it does not prove the VM
/// exists, is QEMU, or belongs to the node, and it grants no pool/tag/cluster-wide
/// read, full census, or create/write right.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
pub struct ProxmoxVerifiedScope {
    /// Selected node whose `/nodes/<node>` `Sys.Audit` was observed.
    pub node: String,
    /// Selected VMID whose `/vms/<vmid>` `VM.Audit` was observed.
    pub vmid: u32,
    pub node_grant: ProxmoxAuditGrant,
    pub vm_grant: ProxmoxAuditGrant,
}

impl ProxmoxVerifiedScope {
    #[must_use]
    pub fn new(node: String, vmid: u32) -> Self {
        Self {
            node,
            vmid,
            node_grant: ProxmoxAuditGrant::SysAudit,
            vm_grant: ProxmoxAuditGrant::VmAudit,
        }
    }
}

/// The two PVE ACL privileges the connection check actually observes.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
pub enum ProxmoxAuditGrant {
    #[serde(rename = "Sys.Audit")]
    SysAudit,
    #[serde(rename = "VM.Audit")]
    VmAudit,
}

/// Result of a read-only Proxmox transport check.
///
/// The selected node and VM privileges are checked, but do not establish
/// coverage of any other objects. Overall coverage remains unverified. The
/// verified scope names only the two addressed paths and grants.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
pub struct ProxmoxPreflight {
    pub version: ProxmoxVersion,
    pub access_coverage: ProxmoxAccessCoverage,
    pub verified_scope: ProxmoxVerifiedScope,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProxmoxAccessCoverage {
    /// The transport check cannot establish node or guest read coverage.
    Unverified,
}

impl ProxmoxPreflight {
    /// Cluster-wide ACL coverage is deliberately not inferred.
    #[must_use]
    pub fn new(version: ProxmoxVersion, verified_scope: ProxmoxVerifiedScope) -> Self {
        Self {
            version,
            access_coverage: ProxmoxAccessCoverage::Unverified,
            verified_scope,
        }
    }
}

/// Outcome of the standard provider connection check.
#[derive(Debug, Clone)]
pub enum SourceConnectionValidation {
    Connected(Provider),
    Proxmox {
        provider: Provider,
        preflight: ProxmoxPreflight,
    },
}

/// An endpoint change requires a new continuity decision for existing bindings;
/// endpoint equality alone never proves that two connections share an identity.
pub fn endpoint_changed(current: &Value, next: &Value) -> bool {
    let endpoint = |config: &Value| {
        config
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    endpoint(current) != endpoint(next)
}

/// Provider type enum
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProviderType {
    Netbox,
    Custom,
    Proxmox,
}

impl ProviderType {
    /// Canonical wire token, identical to the serialized value.
    #[must_use]
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Netbox => "netbox",
            Self::Custom => "custom",
            Self::Proxmox => "proxmox",
        }
    }
}

/// Provider domain model
///
/// `id` is the transport identity used by mappings, jobs and outbox work.
/// `domain_id` is the durable remote-inventory identity used by every binding
/// and live observation; it survives replacement of this transport.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Provider {
    pub id: Uuid,
    pub domain_id: Uuid,
    pub name: String,
    pub provider_type: ProviderType,
    pub config: Value,
    pub is_enabled: bool,
}

impl Provider {
    /// Remote mutations require an explicitly bidirectional NetBox source.
    pub fn allows_remote_writes(&self) -> bool {
        self.provider_type == ProviderType::Netbox
            && self.config.get("sync_mode").and_then(Value::as_str) == Some("bidirectional")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn proxmox_config_separates_identity_from_the_secret() {
        let config = json!({
            "base_url": "https://pve.example:8006",
            "token_identity": "root@pam!piping",
            "ssl_verify": true
        });
        let parsed = parse_proxmox_provider_config(&config).expect("valid Proxmox config");
        assert_eq!(parsed.token_identity, "root@pam!piping");
        assert_eq!(parsed.ssl_verify, Some(true));
        assert_eq!(
            parsed
                .authorization_header_value("00000000-0000-0000-0000-000000000000")
                .expect("valid header"),
            "PVEAPIToken=root@pam!piping=00000000-0000-0000-0000-000000000000"
        );
    }

    #[test]
    fn proxmox_scope_requires_a_safe_node_and_vmid_pair() {
        let config = json!({
            "base_url": "https://pve.example:8006",
            "token_identity": "user@pve!piping",
            "preflight_node": "fixture-node",
            "preflight_vmid": 101
        });
        let parsed = parse_proxmox_provider_config(&config).unwrap();
        assert_eq!(parsed.preflight_node.as_deref(), Some("fixture-node"));
        assert_eq!(parsed.preflight_vmid, Some(101));
        for (node, vmid) in [
            ("../other", json!(101)),
            ("fixture", json!(99)),
            ("fixture", json!("101")),
        ] {
            let mut invalid = config.clone();
            invalid["preflight_node"] = json!(node);
            invalid["preflight_vmid"] = vmid;
            assert!(parse_proxmox_provider_config(&invalid).is_err());
        }
        let mut missing = config;
        missing.as_object_mut().unwrap().remove("preflight_vmid");
        assert!(parse_proxmox_provider_config(&missing).is_err());
    }

    #[test]
    fn proxmox_config_rejects_a_malformed_or_injectable_identity() {
        for identity in [
            "root@pam",
            "root!piping",
            "root@pam!piping=extra",
            "root @pam!piping",
            "root@pam!pip ing",
            "root@pam!pip/ing",
        ] {
            let config = json!({
                "base_url": "https://pve.example:8006",
                "token_identity": identity
            });
            assert!(
                parse_proxmox_provider_config(&config).is_err(),
                "{identity} must be rejected"
            );
        }
    }

    #[test]
    fn proxmox_config_rejects_unknown_or_plaintext_secret_keys() {
        for key in ["token_secret", "secret", "password"] {
            let mut config = json!({
                "base_url": "https://pve.example:8006",
                "token_identity": "root@pam!piping"
            });
            config
                .as_object_mut()
                .expect("config object")
                .insert(key.to_string(), json!("must-not-be-stored"));
            assert!(
                parse_proxmox_provider_config(&config).is_err(),
                "{key} must be rejected"
            );
        }
        let config = json!({
            "base_url": "https://pve.example:8006",
            "token_identity": "root@pam!piping",
            "api_token": "00000000-0000-0000-0000-000000000000"
        });
        assert!(parse_proxmox_provider_config(&config).is_ok());
    }

    #[test]
    fn proxmox_secret_cannot_break_the_authorization_header() {
        let config = ProxmoxProviderConfig {
            base_url: "https://pve.example:8006".to_string(),
            token_identity: "root@pam!piping".to_string(),
            ssl_verify: None,
            preflight_node: None,
            preflight_vmid: None,
        };
        for secret in [
            "",
            "token\r\nInjected: yes",
            "token with space",
            "token=value",
        ] {
            assert!(
                config.authorization_header_value(secret).is_err(),
                "{secret:?} must be rejected"
            );
        }
    }

    #[test]
    fn version_check_does_not_claim_acl_coverage() {
        let version = ProxmoxVersion::parse("9.2.13").expect("valid PVE version");
        let scope = ProxmoxVerifiedScope::new("pve-fixture".to_string(), 101);
        let preflight = ProxmoxPreflight::new(version, scope.clone());
        assert_eq!(preflight.access_coverage, ProxmoxAccessCoverage::Unverified);
        assert_eq!(
            preflight.version,
            ProxmoxVersion {
                major: 9,
                minor: 2,
                patch: 13
            }
        );
        assert_eq!(preflight.verified_scope, scope);
        let encoded = serde_json::to_value(&preflight).expect("preflight serializes");
        assert_eq!(encoded["verified_scope"]["node"], "pve-fixture");
        assert_eq!(encoded["verified_scope"]["vmid"], 101);
        assert_eq!(encoded["verified_scope"]["node_grant"], "Sys.Audit");
        assert_eq!(encoded["verified_scope"]["vm_grant"], "VM.Audit");
    }

    #[test]
    fn proxmox_config_rejects_an_untrusted_base_url() {
        for base_url in [
            "http://pve.example:8006",
            "https://user@example.invalid:8006",
            "https://user:secret@example.invalid:8006",
            "https://pve.example:8006/?a=b",
            "https://pve.example:8006/#fragment",
            "https://pve.example:8006/pve//",
            "ftp://pve.example:8006",
        ] {
            let config = json!({
                "base_url": base_url,
                "token_identity": "root@pam!piping"
            });
            assert!(
                parse_proxmox_provider_config(&config).is_err(),
                "{base_url} must be rejected before storage"
            );
        }
    }

    #[test]
    fn proxmox_config_parses_the_canonical_base_url() {
        let config = json!({
            "base_url": "  https://pve.example:8006  ",
            "token_identity": "root@pam!piping"
        });
        let parsed = parse_proxmox_provider_config(&config).expect("valid Proxmox config");
        assert_eq!(parsed.base_url, "https://pve.example:8006/");
    }

    #[test]
    fn proxmox_version_accepts_only_bounded_numeric_components() {
        let parsed = ProxmoxVersion::parse("9.2").expect("major.minor is accepted");
        assert_eq!(
            parsed,
            ProxmoxVersion {
                major: 9,
                minor: 2,
                patch: 0
            }
        );
        for value in [
            "",
            "   ",
            "9",
            "9.x",
            "9.2.3.4",
            "65536.1",
            "9.2.-1",
            "9.2.3-beta",
            "999999999999.1",
        ] {
            assert!(
                ProxmoxVersion::parse(value).is_err(),
                "{value:?} must be rejected"
            );
        }
    }

    #[test]
    fn token_secret_rotation_is_not_an_endpoint_change() {
        let current = json!({
            "base_url": "https://pve.example:8006",
            "token_identity": "root@pam!piping"
        });
        let rotated = json!({
            "base_url": "https://pve.example:8006",
            "token_identity": "root@pam!piping",
            "api_token": "00000000-0000-0000-0000-000000000000"
        });
        assert!(!endpoint_changed(&current, &rotated));
    }
}
