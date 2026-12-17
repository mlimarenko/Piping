use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::execution_image::{ResolveImageRequest, ResolveImageResponse};
use crate::playbook_runner::{
    AcquireFailureCode, AcquireProjectRequest, AcquireProjectResponse, RunnerDispatchReceipt,
    RunnerJobRequest,
};

pub const API_PREFIX: &str = "/api/v1/playbooks/outbound-runners";
pub const HEARTBEAT_MAX_AGE_SECONDS: u32 = 60;
pub const ACQUISITION_BODY_LIMIT: usize = 16 * 1024 * 1024;
/// One offer, redemption and result must fit within a single heartbeat window.
pub const ACQUISITION_LEASE_SECONDS: u32 = 50;
pub const ACQUISITION_LEASE_STALE_REASON: &str = "endpoint_acquisition_lease_stale";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ControlAction {
    Enroll,
    Heartbeat,
    Claim,
    Redeem,
    Progress,
}

impl ControlAction {
    const fn suffix(self) -> &'static str {
        match self {
            Self::Enroll => "enroll",
            Self::Heartbeat => "heartbeat",
            Self::Claim => "claim",
            Self::Redeem => "redeem",
            Self::Progress => "progress",
        }
    }

    pub fn path(self, runner_id: Uuid) -> String {
        format!("{API_PREFIX}/{runner_id}/{}", self.suffix())
    }

    #[must_use]
    pub fn from_path(path: &str) -> Option<(Uuid, Self)> {
        let (runner_id, action) = path
            .strip_prefix(API_PREFIX)?
            .strip_prefix('/')?
            .split_once('/')?;
        let id = Uuid::parse_str(runner_id).ok()?;
        if id.is_nil() || id.hyphenated().to_string() != runner_id {
            return None;
        }
        let action = match action {
            "enroll" => Self::Enroll,
            "heartbeat" => Self::Heartbeat,
            "claim" => Self::Claim,
            "redeem" => Self::Redeem,
            "progress" => Self::Progress,
            _ => return None,
        };
        Some((id, action))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnrollRequest {
    pub grant: String,
    pub credential_sha256: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HeartbeatRequest {
    pub protocol_version: u16,
    pub generation: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerGeneration {
    pub generation: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunOffer {
    pub run_group_id: Uuid,
    pub lease_owner: String,
    pub revision_id: Uuid,
    pub image: String,
    pub image_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcquisitionOffer {
    pub acquisition_id: Uuid,
    pub image: ResolveImageRequest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "work",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum WorkOffer {
    Run(RunOffer),
    Acquisition(AcquisitionOffer),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RedeemWork {
    pub protocol_version: u16,
    pub generation: i64,
    pub work: WorkRedemption,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "work",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum WorkRedemption {
    Run {
        offer: RunOffer,
        image_ready: bool,
    },
    Acquisition {
        acquisition_id: Uuid,
        image: Option<ResolveImageResponse>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "work",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum RedeemedWork {
    Run(Box<RunnerJobRequest>),
    Acquisition(Box<AcquisitionWork>),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcquisitionWork {
    pub request: AcquireProjectRequest,
    pub timeout_seconds: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportWork {
    pub protocol_version: u16,
    pub generation: i64,
    pub work: WorkReport,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "work",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum WorkReport {
    Run {
        receipt: RunnerDispatchReceipt,
        request_start: bool,
    },
    Acquisition {
        acquisition_id: Uuid,
        result: Box<AcquisitionResult>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "status",
    content = "result",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum AcquisitionResult {
    Acquired(AcquireProjectResponse),
    Failed(AcquireFailureCode),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutboundDispatchProgress {
    pub stop_required: bool,
}

pub fn https_origin(value: &str) -> Result<Url, &'static str> {
    const INVALID: &str = "Outbound runner origin must be a bare HTTPS origin";
    let authority = value.strip_prefix("https://").ok_or(INVALID)?;
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if authority.is_empty()
        || !authority
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'[' | b']' | b':'))
    {
        return Err(INVALID);
    }
    let url = Url::parse(value).map_err(|_| INVALID)?;
    if url.host_str().is_none() {
        return Err(INVALID);
    }
    Ok(url)
}

#[must_use]
pub fn is_hex_value(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[must_use]
pub fn sha256_hex(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_path_names_one_runner_and_only_runner_actions() {
        let id = Uuid::from_u128(42);
        let path = ControlAction::Heartbeat.path(id);
        assert!(
            matches!(ControlAction::from_path(&path), Some((found, ControlAction::Heartbeat)) if found == id)
        );
        assert!(ControlAction::from_path(&format!("{path}/extra")).is_none());
        assert!(ControlAction::from_path(&format!("{API_PREFIX}/{id}/rotate")).is_none());
        assert!(ControlAction::from_path(&ControlAction::Enroll.path(Uuid::nil())).is_none());
        for action in [
            ControlAction::Claim,
            ControlAction::Redeem,
            ControlAction::Progress,
        ] {
            assert!(matches!(
                ControlAction::from_path(&action.path(id)),
                Some((found, parsed)) if found == id && parsed == action
            ));
        }
    }

    #[test]
    fn progress_requires_one_known_work_kind() {
        let run = serde_json::json!({
            "protocol_version": 1,
            "generation": 1,
            "work": {
                "kind": "run",
                "work": {
                    "request_start": false,
                    "receipt": {
                        "dispatch_id": Uuid::from_u128(1),
                        "run_group_id": Uuid::from_u128(2),
                        "dispatch_attempt": 1
                    }
                }
            }
        });
        assert!(matches!(
            serde_json::from_value::<ReportWork>(run.clone())
                .unwrap()
                .work,
            WorkReport::Run {
                request_start: false,
                ..
            }
        ));
        let mut mixed = run;
        mixed["work"]["work"]["acquisition_id"] = serde_json::json!(Uuid::from_u128(3));
        assert!(serde_json::from_value::<ReportWork>(mixed).is_err());
        let unknown_failure = serde_json::json!({
            "protocol_version": 1,
            "generation": 1,
            "work": {
                "kind": "acquisition",
                "work": {
                    "acquisition_id": Uuid::from_u128(1),
                    "result": {"status": "failed", "result": "untrusted diagnostic"}
                }
            }
        });
        assert!(serde_json::from_value::<ReportWork>(unknown_failure).is_err());
    }

    #[test]
    fn origin_cannot_redirect_credentials_via_url_components() {
        assert!(https_origin("https://runner.example:443").is_ok());
        for value in [
            "http://runner.example",
            "https://person@runner.example",
            "https://runner.example/control",
            "https://runner.example/../",
            "https://runner.example?forward=elsewhere",
            "https://runner.example/#fragment",
            "https://runner.example;other-command",
        ] {
            assert!(https_origin(value).is_err());
        }
    }
}
