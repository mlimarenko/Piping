use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Duration, Utc};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use uuid::Uuid;

use crate::errors::AppError;

const PURPOSE: &[u8] = b"piping.access-control.issue-recovery-token.v1\0";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RecoveryAuthority {
    audience: String,
    owner_user_id: Uuid,
    approver_public_keys: [String; 2],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovalInput {
    id: Uuid,
    audience: String,
    owner_user_id: Uuid,
    recipient_user_id: Uuid,
    role_id: Uuid,
    not_before: i64,
    not_after: i64,
    signatures: [String; 2],
}

/// Bound to the keys, audience and owner supplied by the trusted local launcher.
pub struct VerifiedRecoveryApproval {
    pub(super) id: Uuid,
    pub(super) audience: String,
    pub(super) owner_user_id: Uuid,
    pub(super) recipient_user_id: Uuid,
    pub(super) role_id: Uuid,
    pub(super) not_before: DateTime<Utc>,
    pub(super) not_after: DateTime<Utc>,
}

impl VerifiedRecoveryApproval {
    pub fn verify(approval: &[u8], authority: &str) -> Result<Self, AppError> {
        let authority: RecoveryAuthority =
            serde_json::from_str(authority).map_err(|_| refused())?;
        let approval: ApprovalInput = serde_json::from_slice(approval).map_err(|_| refused())?;
        let now = Utc::now();
        let not_before = DateTime::from_timestamp(approval.not_before, 0).ok_or_else(refused)?;
        let not_after = DateTime::from_timestamp(approval.not_after, 0).ok_or_else(refused)?;
        if approval.id.get_version_num() != 7
            || approval.audience.is_empty()
            || approval.audience.len() > 128
            || !approval
                .audience
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
            || approval.audience != authority.audience
            || approval.owner_user_id != authority.owner_user_id
            || approval.owner_user_id.is_nil()
            || approval.recipient_user_id.is_nil()
            || approval.owner_user_id == approval.recipient_user_id
            || approval.role_id.is_nil()
            || now < not_before
            || now >= not_after
            || not_after - not_before > Duration::minutes(15)
        {
            return Err(refused());
        }

        let [first, second] = authority.approver_public_keys;
        let key =
            |encoded: &str| VerifyingKey::from_bytes(&decode(encoded)?).map_err(|_| refused());
        let keys = [key(&first)?, key(&second)?];
        if keys
            .iter()
            .any(|key| key.is_weak() || !key.to_edwards().is_torsion_free())
            || keys[0].to_edwards() == keys[1].to_edwards()
        {
            return Err(refused());
        }
        let message = [
            PURPOSE,
            approval.id.as_bytes(),
            approval.owner_user_id.as_bytes(),
            approval.recipient_user_id.as_bytes(),
            approval.role_id.as_bytes(),
            &approval.not_before.to_be_bytes(),
            &approval.not_after.to_be_bytes(),
            approval.audience.as_bytes(),
        ]
        .concat();
        for (key, signature) in keys.iter().zip(&approval.signatures) {
            key.verify_strict(&message, &Signature::from_bytes(&decode(signature)?))
                .map_err(|_| refused())?;
        }
        Ok(Self {
            id: approval.id,
            audience: approval.audience,
            owner_user_id: approval.owner_user_id,
            recipient_user_id: approval.recipient_user_id,
            role_id: approval.role_id,
            not_before,
            not_after,
        })
    }

    pub(super) fn check_current(&self, now: DateTime<Utc>) -> Result<(), AppError> {
        if now < self.not_before || now >= self.not_after {
            return Err(refused());
        }
        Ok(())
    }
}

fn decode<const N: usize>(encoded: &str) -> Result<[u8; N], AppError> {
    URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| refused())?
        .try_into()
        .map_err(|_| refused())
}

fn refused() -> AppError {
    AppError::Forbidden("RECOVERY_APPROVAL_REFUSED".into())
}
