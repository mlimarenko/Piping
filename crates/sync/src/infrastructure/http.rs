//! One outbound HTTP client owner for sync adapters and webhooks.
//!
//! Every request path resolves the target once with
//! `piping_inventory_domain::shared::ssrf::check_ssrf_and_pin`, then pins those
//! exact answers here. Redirects stay disabled because a redirect target is never
//! re-validated, and proxy auto-detection stays disabled because an environment
//! proxy would connect to its own host and silently bypass the pin.

use std::net::SocketAddr;

use piping_inventory_domain::errors::AppError;

/// Build the client for one outbound request with certificate verification on.
pub fn pinned_ssrf_safe_client(
    timeout_secs: u64,
    host: &str,
    addrs: &[SocketAddr],
) -> Result<reqwest::Client, AppError> {
    pinned_ssrf_safe_client_with_tls(timeout_secs, true, host, addrs)
}

/// Build the client for one outbound request with an explicit TLS policy.
///
/// Callers that read a user-controlled TLS preference must still resolve and pin
/// the host first; this function only owns the transport settings.
pub fn pinned_ssrf_safe_client_with_tls(
    timeout_secs: u64,
    verify_tls: bool,
    host: &str,
    addrs: &[SocketAddr],
) -> Result<reqwest::Client, AppError> {
    // `build` only fails on TLS backend initialization; surface it as
    // `AppError::Internal` so the caller can report or record the failure
    // instead of panicking inside a request path.
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .danger_accept_invalid_certs(!verify_tls)
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .resolve_to_addrs(host, addrs)
        .build()
        .map_err(|error| AppError::Internal(format!("build SSRF-safe HTTP client: {error}")))
}
