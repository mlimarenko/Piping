//! Read-only Proxmox VE transport for the standard connection check.
//!
//! Checks the configured node and VM ACL paths without enumerating resources.

use reqwest::header::{ACCEPT, AUTHORIZATION};
use serde::Deserialize;
use url::Url;

use crate::domain::provider::{ProxmoxVersion, parse_proxmox_base_url};
use crate::domain::{ProxmoxPreflight, ProxmoxProviderConfig, ProxmoxVerifiedScope};
use crate::infrastructure::http::pinned_ssrf_safe_client_with_tls;
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::shared::ssrf::check_ssrf_and_pin;

/// Bounded request timeout for the read-only connection check.
const PREFLIGHT_TIMEOUT_SECS: u64 = 10;
/// Bounded request timeout for one operator-requested sample read.
const SAMPLE_TIMEOUT_SECS: u64 = 10;
/// Cap each response so a hostile endpoint cannot stream unbounded data.
const MAX_BODY_BYTES: usize = 64 * 1024;

/// Read-only Proxmox transport.
pub struct ProxmoxReadTransport;

impl ProxmoxReadTransport {
    /// Check transport and the explicitly selected node and VM privileges.
    ///
    /// The token secret is supplied by the caller from the shared SecretStore;
    /// it is never read from provider config and never appears in an error.
    pub async fn preflight(
        config: &ProxmoxProviderConfig,
        token_secret: &str,
    ) -> Result<ProxmoxPreflight, AppError> {
        let node = config
            .preflight_node
            .as_deref()
            .ok_or_else(|| AppError::Validation("proxmox_preflight:scope_required".to_string()))?;
        let vmid = config
            .preflight_vmid
            .ok_or_else(|| AppError::Validation("proxmox_preflight:scope_required".to_string()))?;
        let url = version_url(&config.base_url)?;
        let authorization = config
            .authorization_header_value(token_secret)
            .map_err(AppError::Validation)?;
        let mut authorization = reqwest::header::HeaderValue::from_str(&authorization)
            .map_err(|_| AppError::Validation("proxmox_preflight:invalid_token_header".into()))?;
        authorization.set_sensitive(true);

        // Resolve once and pin the validated answers: a second resolution would
        // reopen DNS rebinding.
        let (host, addrs) = check_ssrf_and_pin(url.as_str()).await?;
        let client = pinned_ssrf_safe_client_with_tls(
            PREFLIGHT_TIMEOUT_SECS,
            config.ssl_verify.unwrap_or(true),
            &host,
            &addrs,
        )?;

        let body = get_bounded(&client, url, &authorization).await?;
        let envelope: VersionEnvelope = serde_json::from_slice(&body)
            .map_err(|_| AppError::External("proxmox_preflight:response_encoding".to_string()))?;
        let version = ProxmoxVersion::parse(&envelope.data.version)
            .map_err(|_| AppError::External("proxmox_preflight:invalid_version".to_string()))?;

        let permissions = permissions_url(&config.base_url)?;
        let scope = check_scope(&client, permissions, &authorization, node, vmid).await?;
        Ok(ProxmoxPreflight::new(version, scope))
    }

    /// Read one bounded JSON body for an operator-selected sample.
    ///
    /// The caller has already authorized the exact provider. The token secret is
    /// supplied from the shared SecretStore and never enters an error. The same
    /// canonical SSRF pin and TLS client as the connection check are used.
    pub(crate) async fn sample_get(
        config: &ProxmoxProviderConfig,
        token_secret: &str,
        url: Url,
        max_bytes: usize,
    ) -> Result<Vec<u8>, AppError> {
        let authorization = config
            .authorization_header_value(token_secret)
            .map_err(AppError::Validation)?;
        let mut authorization = reqwest::header::HeaderValue::from_str(&authorization)
            .map_err(|_| AppError::Validation("proxmox_sample:invalid_token_header".into()))?;
        authorization.set_sensitive(true);

        let (host, addrs) = check_ssrf_and_pin(url.as_str()).await?;
        let client = pinned_ssrf_safe_client_with_tls(
            SAMPLE_TIMEOUT_SECS,
            config.ssl_verify.unwrap_or(true),
            &host,
            &addrs,
        )?;
        sample_get_bounded(&client, url, &authorization, max_bytes).await
    }
}

async fn check_scope(
    client: &reqwest::Client,
    permissions_url: Url,
    authorization: &reqwest::header::HeaderValue,
    node: &str,
    vmid: u32,
) -> Result<ProxmoxVerifiedScope, AppError> {
    for (path, privilege) in [
        (format!("/nodes/{node}"), "Sys.Audit"),
        (format!("/vms/{vmid}"), "VM.Audit"),
    ] {
        let mut url = permissions_url.clone();
        url.query_pairs_mut().append_pair("path", &path);
        let body = get_bounded(client, url, authorization).await?;
        require_permission(&body, &path, privilege)?;
    }
    Ok(ProxmoxVerifiedScope::new(node.to_string(), vmid))
}

async fn get_bounded(
    client: &reqwest::Client,
    url: Url,
    authorization: &reqwest::header::HeaderValue,
) -> Result<Vec<u8>, AppError> {
    let mut response = client
        .get(url)
        .header(ACCEPT, "application/json")
        .header(AUTHORIZATION, authorization.clone())
        .send()
        .await
        .map_err(map_request_error)?;

    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(AppError::Validation(
            "proxmox_preflight:unauthorized".to_string(),
        ));
    }
    if status == reqwest::StatusCode::FORBIDDEN {
        return Err(AppError::Validation(
            "proxmox_preflight:forbidden".to_string(),
        ));
    }
    if status.is_redirection() {
        return Err(AppError::Validation(
            "proxmox_preflight:redirect_refused".to_string(),
        ));
    }
    if !status.is_success() {
        return Err(map_status(status));
    }

    read_bounded_body(&mut response).await
}

async fn sample_get_bounded(
    client: &reqwest::Client,
    url: Url,
    authorization: &reqwest::header::HeaderValue,
    max_bytes: usize,
) -> Result<Vec<u8>, AppError> {
    let mut response = client
        .get(url)
        .header(ACCEPT, "application/json")
        .header(AUTHORIZATION, authorization.clone())
        .send()
        .await
        .map_err(map_sample_request_error)?;

    let status = response.status();
    if let Some(error) = sample_status_error(status) {
        return Err(error);
    }

    read_bounded_body_with("proxmox_sample", &mut response, max_bytes).await
}

fn sample_status_error(status: reqwest::StatusCode) -> Option<AppError> {
    // Remote PVE 401/403 are provider-check failures, not the caller's local
    // session. The accepted preflight contract maps them to Validation (HTTP
    // 400) with a stable reason prefix so the shared web client does not start
    // local cookie refresh or /auth/me on an upstream token failure.
    if status == reqwest::StatusCode::UNAUTHORIZED {
        Some(AppError::Validation(
            "proxmox_sample:unauthorized".to_string(),
        ))
    } else if status == reqwest::StatusCode::FORBIDDEN {
        Some(AppError::Validation("proxmox_sample:forbidden".to_string()))
    } else if status == reqwest::StatusCode::NOT_FOUND {
        Some(AppError::NotFound("proxmox_sample:not_found".to_string()))
    } else if status.is_redirection() {
        Some(AppError::Validation(
            "proxmox_sample:redirect_refused".to_string(),
        ))
    } else if !status.is_success() {
        Some(map_sample_status(status))
    } else {
        None
    }
}

fn map_sample_request_error(error: reqwest::Error) -> AppError {
    if error.is_timeout() {
        AppError::External("proxmox_sample:timeout".to_string())
    } else if error.is_connect() {
        AppError::External("proxmox_sample:connect_failed".to_string())
    } else {
        AppError::External("proxmox_sample:request_failed".to_string())
    }
}

fn map_sample_status(status: reqwest::StatusCode) -> AppError {
    if status.is_server_error() {
        AppError::External("proxmox_sample:server_error".to_string())
    } else {
        AppError::Validation(format!(
            "proxmox_sample:unexpected_status_{}",
            status.as_u16()
        ))
    }
}

fn require_permission(body: &[u8], path: &str, privilege: &str) -> Result<(), AppError> {
    let denied = || AppError::Validation("proxmox_preflight:insufficient_scope".to_string());
    let value: serde_json::Value = serde_json::from_slice(body).map_err(|_| denied())?;
    let paths = value
        .get("data")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(denied)?;
    if paths.len() != 1 {
        return Err(denied());
    }
    let flag = paths
        .get(path)
        .and_then(serde_json::Value::as_object)
        .and_then(|privileges| privileges.get(privilege))
        .ok_or_else(denied)?;
    match flag {
        serde_json::Value::Bool(_) => Ok(()),
        serde_json::Value::Number(n) if n.as_u64().is_some_and(|v| v <= 1) => Ok(()),
        _ => Err(denied()),
    }
}

fn permissions_url(base_url: &str) -> Result<Url, AppError> {
    let mut url = version_url(base_url)?;
    url.path_segments_mut()
        .map_err(|_| AppError::Validation("proxmox_preflight:invalid_base_url".to_string()))?
        .pop()
        .push("access")
        .push("permissions");
    Ok(url)
}

#[derive(Deserialize)]
struct VersionEnvelope {
    data: VersionData,
}

#[derive(Deserialize)]
struct VersionData {
    version: String,
}

/// Build `GET /api2/json/version` from the one canonical base URL parser, so the
/// authenticated origin is exactly the validated configured one.
fn version_url(base_url: &str) -> Result<Url, AppError> {
    let invalid = || AppError::Validation("proxmox_preflight:invalid_base_url".to_string());
    let mut url = parse_proxmox_base_url(base_url).map_err(|_| invalid())?;
    url.path_segments_mut()
        .map_err(|_| invalid())?
        .pop_if_empty()
        .push("api2")
        .push("json")
        .push("version");
    Ok(url)
}

async fn read_bounded_body(response: &mut reqwest::Response) -> Result<Vec<u8>, AppError> {
    read_bounded_body_with("proxmox_preflight", response, MAX_BODY_BYTES).await
}

async fn read_bounded_body_with(
    prefix: &str,
    response: &mut reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, AppError> {
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes as u64)
    {
        return Err(AppError::External(format!("{prefix}:response_too_large")));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| AppError::External(format!("{prefix}:response_read")))?
    {
        if body.len() + chunk.len() > max_bytes {
            return Err(AppError::External(format!("{prefix}:response_too_large")));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Classify a transport failure without echoing a URL, header or token.
fn map_request_error(error: reqwest::Error) -> AppError {
    if error.is_timeout() {
        AppError::External("proxmox_preflight:timeout".to_string())
    } else if error.is_connect() {
        AppError::External("proxmox_preflight:connect_failed".to_string())
    } else {
        AppError::External("proxmox_preflight:request_failed".to_string())
    }
}

/// Classify a non-success response without echoing response headers or body.
fn map_status(status: reqwest::StatusCode) -> AppError {
    if status.is_server_error() {
        AppError::External("proxmox_preflight:server_error".to_string())
    } else {
        AppError::Validation(format!(
            "proxmox_preflight:unexpected_status_{}",
            status.as_u16()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::ProxmoxAuditGrant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn scoped_fixture(vm_allowed: bool) -> Result<ProxmoxVerifiedScope, AppError> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for (expected, body) in [
                (
                    "path=%2Fnodes%2Ffixture",
                    r#"{"data":{"/nodes/fixture":{"Sys.Audit":0}}}"#,
                ),
                (
                    "path=%2Fvms%2F101",
                    if vm_allowed {
                        r#"{"data":{"/vms/101":{"VM.Audit":0}}}"#
                    } else {
                        r#"{"data":{}}"#
                    },
                ),
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut bytes = vec![0; 8192];
                let n = stream.read(&mut bytes).await.unwrap();
                let request = String::from_utf8_lossy(&bytes[..n]);
                assert!(request.starts_with("GET /api2/json/access/permissions?"));
                assert!(request.contains(expected));
                assert!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: pveapitoken=")
                );
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let client = reqwest::Client::new();
        let endpoint = Url::parse(&format!("http://{addr}/api2/json/access/permissions")).unwrap();
        let authorization =
            reqwest::header::HeaderValue::from_static("PVEAPIToken=test@pve!test=fixture");
        let result = check_scope(&client, endpoint, &authorization, "fixture", 101).await;
        server.await.unwrap();
        result
    }

    #[tokio::test]
    async fn scoped_permissions_accept_nonpropagating_grants() {
        let scope = scoped_fixture(true).await.unwrap();
        assert_eq!(scope.node, "fixture");
        assert_eq!(scope.vmid, 101);
        assert_eq!(scope.node_grant, ProxmoxAuditGrant::SysAudit);
        assert_eq!(scope.vm_grant, ProxmoxAuditGrant::VmAudit);
    }

    #[tokio::test]
    async fn scoped_permissions_reject_valid_token_without_vm_audit() {
        let error = scoped_fixture(false).await.unwrap_err();
        assert!(
            error
                .to_string()
                .contains("proxmox_preflight:insufficient_scope")
        );
    }

    #[test]
    fn scoped_permissions_reject_incomplete_or_unscoped_response() {
        for body in [
            r#"{}"#,
            r#"{"data":{"/vms/101":{}}}"#,
            r#"{"data":{"/vms/101":{"VM.Audit":null}}}"#,
            r#"{"data":{"/vms/101":{"VM.Audit":1},"/vms/102":{"VM.Audit":1}}}"#,
        ] {
            assert!(require_permission(body.as_bytes(), "/vms/101", "VM.Audit").is_err());
        }
    }

    #[test]
    fn version_url_keeps_a_base_path_and_adds_no_query() {
        let url = version_url("https://pve.example:8006/pve").expect("valid base URL");
        assert_eq!(
            url.as_str(),
            "https://pve.example:8006/pve/api2/json/version"
        );
    }

    #[test]
    fn version_url_rejects_userinfo_query_and_fragment() {
        for base in [
            "https://user@example.invalid:8006",
            "https://pve.example:8006/?a=b",
            "https://pve.example:8006/#fragment",
            "https://pve.example:8006/pve//",
            "http://pve.example:8006",
            "ftp://pve.example:8006",
        ] {
            assert!(version_url(base).is_err(), "{base} must be rejected");
        }
    }

    #[test]
    fn version_response_requires_a_bounded_version() {
        assert!(serde_json::from_str::<VersionEnvelope>(r#"{"data":{}}"#).is_err());
        let empty: VersionEnvelope =
            serde_json::from_str(r#"{"data":{"version":""}}"#).expect("empty field decodes");
        assert!(ProxmoxVersion::parse(&empty.data.version).is_err());
        let valid: VersionEnvelope =
            serde_json::from_str(r#"{"data":{"version":"8.2.4"}}"#).expect("valid version");
        assert!(ProxmoxVersion::parse(&valid.data.version).is_ok());
    }

    #[test]
    fn status_mapping_never_echoes_the_token_value() {
        let sentinel = "00000000-0000-0000-0000-000000000000";
        for status in [
            reqwest::StatusCode::UNAUTHORIZED,
            reqwest::StatusCode::FORBIDDEN,
            reqwest::StatusCode::FOUND,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            let error = map_status(status).to_string();
            assert!(!error.contains(sentinel));
            assert!(!error.contains("PVEAPIToken"));
        }
    }

    #[test]
    fn sample_status_classifies_remote_refusal_separately() {
        match sample_status_error(reqwest::StatusCode::UNAUTHORIZED) {
            Some(AppError::Validation(message)) => {
                assert_eq!(message, "proxmox_sample:unauthorized")
            }
            other => panic!("unexpected 401 mapping: {other:?}"),
        }
        match sample_status_error(reqwest::StatusCode::FORBIDDEN) {
            Some(AppError::Validation(message)) => assert_eq!(message, "proxmox_sample:forbidden"),
            other => panic!("unexpected 403 mapping: {other:?}"),
        }
        match sample_status_error(reqwest::StatusCode::NOT_FOUND) {
            Some(AppError::NotFound(message)) => assert_eq!(message, "proxmox_sample:not_found"),
            other => panic!("unexpected 404 mapping: {other:?}"),
        }
        assert!(matches!(
            sample_status_error(reqwest::StatusCode::INTERNAL_SERVER_ERROR),
            Some(AppError::External(_))
        ));
        assert!(matches!(
            sample_status_error(reqwest::StatusCode::BAD_REQUEST),
            Some(AppError::Validation(_))
        ));
        assert!(sample_status_error(reqwest::StatusCode::OK).is_none());
    }
}
