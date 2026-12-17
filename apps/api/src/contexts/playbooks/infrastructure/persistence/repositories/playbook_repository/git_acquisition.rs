use chrono::{DateTime, Utc};
use piping_contracts::execution_image::ResolveImageRequest;
use piping_contracts::outbound_runner::{
    ACQUISITION_LEASE_SECONDS, ACQUISITION_LEASE_STALE_REASON, AcquisitionOffer,
};
use piping_contracts::playbook_runner::AcquireFailureCode;
use piping_inventory_domain::audit::{
    domain::AuditEvent, infrastructure::persistence::insert_audit_event,
};
use piping_inventory_domain::errors::{AppError, classify_sqlx_error_owned};
use piping_inventory_domain::shared::request_context::RequestContext;
use serde::{Deserialize, Serialize};
use sqlx::{Acquire, Postgres, Transaction, types::Json};
use uuid::Uuid;

use super::sqlx_impl::{lock_lease_recipient, lock_ready_outbound_runner};
use super::{RunLeaseQueue, SqlxPlaybookRepository, workspace_revision};
use crate::contexts::playbooks::domain::{
    OutboundRecipient, PlaybookExecutionEnvironment, Project, ProjectEntry,
};

pub(crate) struct NewAcquisition<'a> {
    pub id: Uuid,
    pub recipient: OutboundRecipient,
    pub project: &'a Project,
    pub environment: &'a PlaybookExecutionEnvironment,
    pub context: &'a RequestContext,
    pub user_id: Uuid,
    pub api_token_id: Option<Uuid>,
    pub image_request: ResolveImageRequest,
}

#[derive(sqlx::FromRow)]
pub(crate) struct AcquisitionLease {
    pub acquisition_id: Uuid,
    pub project_id: Uuid,
    pub base_revision_id: Option<Uuid>,
    pub environment_id: Uuid,
    pub user_id: Uuid,
    pub api_token_id: Option<Uuid>,
    pub request_id: String,
    pub request_ip: Option<String>,
    pub image_request: Json<ResolveImageRequest>,
    pub credential_version: Option<String>,
    #[sqlx(json)]
    pub recipient: OutboundRecipient,
    project_updated_at: DateTime<Utc>,
    environment_updated_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
}

// Only small terminal proofs remain in the lease. A successfully imported tree
// lives exclusively in the existing project revision store.
#[derive(Serialize, Deserialize)]
#[serde(tag = "status", content = "result", rename_all = "snake_case")]
pub(crate) enum AcquisitionOutcome {
    Revision(Uuid),
    Failed(AcquireFailureCode),
    ImageUnavailable,
    AccessDenied,
    InputsChanged,
    RevisionRejected,
    InvalidReceipt,
}

pub(crate) enum AcquisitionClaim {
    Idle,
    InFlight,
    Offer(AcquisitionOffer),
}

#[derive(Clone, Copy)]
pub(crate) enum AcquisitionPhase {
    Offered,
    Redeemed,
}

impl AcquisitionPhase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Offered => "offered",
            Self::Redeemed => "redeemed",
        }
    }
}

pub(crate) struct FencedAcquisition {
    tx: Transaction<'static, Postgres>,
    pub lease: AcquisitionLease,
    phase: AcquisitionPhase,
    authority_until: DateTime<Utc>,
}

pub(crate) struct FencedAcquisitionInputs<'a> {
    tx: Transaction<'a, Postgres>,
    pub lease: &'a AcquisitionLease,
}

impl SqlxPlaybookRepository {
    pub(crate) async fn enqueue_acquisition(
        &self,
        input: NewAcquisition<'_>,
    ) -> Result<(), AppError> {
        let mut tx = self.pool.begin().await.map_err(classify_sqlx_error_owned)?;
        let Some((live, _)) = lock_ready_outbound_runner(
            &mut tx,
            input.recipient.runner_id,
            input.recipient.generation,
            None,
        )
        .await?
        else {
            return Err(stale_lease());
        };
        if live != input.recipient {
            return Err(stale_lease());
        }
        sqlx::query(
            "DELETE FROM playbook_outbound_git_acquisition
              WHERE runner_id = $1 AND (expires_at <= clock_timestamp()
                   OR site_id <> $2 OR generation <> $3)",
        )
        .bind(live.runner_id)
        .bind(live.site_id)
        .bind(live.generation)
        .execute(&mut *tx)
        .await
        .map_err(classify_sqlx_error_owned)?;
        let affected = sqlx::query(
            "INSERT INTO playbook_outbound_git_acquisition
                (runner_id, acquisition_id, site_id, generation, project_id, base_revision_id,
                 project_updated_at, environment_id, environment_updated_at, user_id, api_token_id,
                 request_id, request_ip, image_request, expires_at, phase)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                     clock_timestamp() + $15::double precision * interval '1 second', 'queued')
             ON CONFLICT (runner_id) DO NOTHING",
        )
        .bind(live.runner_id)
        .bind(input.id)
        .bind(live.site_id)
        .bind(live.generation)
        .bind(input.project.id)
        .bind(input.project.current_revision_id)
        .bind(input.project.updated_at)
        .bind(input.environment.id)
        .bind(input.environment.updated_at)
        .bind(input.user_id)
        .bind(input.api_token_id)
        .bind(&input.context.correlation_id)
        .bind(&input.context.request_ip)
        .bind(Json(input.image_request))
        .bind(f64::from(ACQUISITION_LEASE_SECONDS))
        .execute(&mut *tx)
        .await
        .map_err(classify_sqlx_error_owned)?
        .rows_affected();
        if affected == 0 {
            return Err(AppError::Conflict(
                "The site runner already has a Git acquisition".into(),
            ));
        }
        tx.commit().await.map_err(classify_sqlx_error_owned)?;
        Ok(())
    }

    pub(crate) async fn take_acquisition_outcome(
        &self,
        id: Uuid,
    ) -> Result<Option<AcquisitionOutcome>, AppError> {
        let row: Option<Json<AcquisitionOutcome>> = sqlx::query_scalar(
            "DELETE FROM playbook_outbound_git_acquisition
             WHERE acquisition_id = $1 AND phase = 'finished' RETURNING outcome",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(classify_sqlx_error_owned)?;
        Ok(row.map(|Json(outcome)| outcome))
    }

    pub(crate) async fn cancel_acquisition(
        &self,
        runner_id: Uuid,
        id: Uuid,
    ) -> Result<(), AppError> {
        let mut tx = self.pool.begin().await.map_err(classify_sqlx_error_owned)?;
        // Enqueue holds a shared lock on this runner through commit. Wait for
        // it before issuing the delete, even while the lease row is invisible.
        sqlx::query("SELECT id FROM playbook_outbound_runner WHERE id = $1 FOR UPDATE")
            .bind(runner_id)
            .execute(&mut *tx)
            .await
            .map_err(classify_sqlx_error_owned)?;
        sqlx::query(
            "DELETE FROM playbook_outbound_git_acquisition
              WHERE acquisition_id = $1 AND runner_id = $2 AND phase <> 'finished'",
        )
        .bind(id)
        .bind(runner_id)
        .execute(&mut *tx)
        .await
        .map_err(classify_sqlx_error_owned)?;
        tx.commit().await.map_err(classify_sqlx_error_owned)
    }

    pub(crate) async fn claim_acquisition(
        &self,
        queue: RunLeaseQueue<'_>,
    ) -> Result<AcquisitionClaim, AppError> {
        let mut tx = self.pool.begin().await.map_err(classify_sqlx_error_owned)?;
        let (recipient, valid_until) = lock_lease_recipient(&mut tx, queue)
            .await?
            .ok_or_else(|| AppError::Auth("TOKEN_INVALID".into()))?;
        let offer: Option<(Uuid, Json<ResolveImageRequest>)> = sqlx::query_as(
            "UPDATE playbook_outbound_git_acquisition SET phase = 'offered'
             WHERE runner_id = $1 AND site_id = $2 AND generation = $3
               AND phase = 'queued' AND LEAST(expires_at, $4) > clock_timestamp()
             RETURNING acquisition_id, image_request",
        )
        .bind(recipient.runner_id)
        .bind(recipient.site_id)
        .bind(recipient.generation)
        .bind(valid_until)
        .fetch_optional(&mut *tx)
        .await
        .map_err(classify_sqlx_error_owned)?;
        let result = if let Some((acquisition_id, Json(image))) = offer {
            AcquisitionClaim::Offer(AcquisitionOffer {
                acquisition_id,
                image,
            })
        } else {
            let busy: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM playbook_outbound_git_acquisition
                 WHERE runner_id = $1 AND site_id = $2 AND generation = $3
                   AND phase IN ('offered', 'redeemed') AND expires_at > clock_timestamp())",
            )
            .bind(recipient.runner_id)
            .bind(recipient.site_id)
            .bind(recipient.generation)
            .fetch_one(&mut *tx)
            .await
            .map_err(classify_sqlx_error_owned)?;
            if busy {
                AcquisitionClaim::InFlight
            } else {
                AcquisitionClaim::Idle
            }
        };
        tx.commit().await.map_err(classify_sqlx_error_owned)?;
        Ok(result)
    }

    pub(crate) async fn lock_acquisition(
        &self,
        queue: RunLeaseQueue<'_>,
        id: Uuid,
        phase: AcquisitionPhase,
    ) -> Result<FencedAcquisition, AppError> {
        let pool = self
            .outbound_fence_pool
            .as_ref()
            .ok_or_else(|| AppError::Config("Outbound runner is not configured".into()))?;
        let mut tx = pool.begin().await.map_err(classify_sqlx_error_owned)?;
        let (recipient, valid_until) = lock_lease_recipient(&mut tx, queue)
            .await?
            .ok_or_else(|| AppError::Auth("TOKEN_INVALID".into()))?;
        let row: Option<AcquisitionLease> = sqlx::query_as(
            "SELECT *, jsonb_build_object('runner_id', runner_id, 'site_id', site_id,
                   'generation', generation) AS recipient
             FROM playbook_outbound_git_acquisition
             WHERE acquisition_id = $1 AND runner_id = $2 AND site_id = $3 AND generation = $4
               AND phase = $5 AND LEAST(expires_at, $6) > clock_timestamp()
             FOR UPDATE",
        )
        .bind(id)
        .bind(recipient.runner_id)
        .bind(recipient.site_id)
        .bind(recipient.generation)
        .bind(phase.as_str())
        .bind(valid_until)
        .fetch_optional(&mut *tx)
        .await
        .map_err(classify_sqlx_error_owned)?;
        let lease = row.ok_or_else(stale_lease)?;
        Ok(FencedAcquisition {
            authority_until: lease.expires_at.min(valid_until),
            tx,
            lease,
            phase,
        })
    }
}

impl FencedAcquisitionInputs<'_> {
    /// Keep the exact project and environment unchanged from authorization
    /// through credential delivery or revision promotion.
    pub(crate) async fn lock_inputs(&mut self) -> Result<(), AppError> {
        let project_ok: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM playbook_project WHERE id = $1 AND updated_at = $2
               AND current_revision_id IS NOT DISTINCT FROM $3 FOR UPDATE NOWAIT",
        )
        .bind(self.lease.project_id)
        .bind(self.lease.project_updated_at)
        .bind(self.lease.base_revision_id)
        .fetch_optional(&mut *self.tx)
        .await
        .map_err(piping_inventory_domain::errors::classify_sqlx_nowait_error)?;
        let environment_ok: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM playbook_execution_environment
              WHERE id = $1 AND enabled AND updated_at = $2 FOR SHARE NOWAIT",
        )
        .bind(self.lease.environment_id)
        .bind(self.lease.environment_updated_at)
        .fetch_optional(&mut *self.tx)
        .await
        .map_err(piping_inventory_domain::errors::classify_sqlx_nowait_error)?;
        if project_ok.is_none() || environment_ok.is_none() {
            return Err(AppError::Conflict("Git acquisition inputs changed".into()));
        }
        Ok(())
    }

    pub(crate) fn connection(&mut self) -> &mut sqlx::PgConnection {
        &mut self.tx
    }

    pub(crate) async fn finish<T>(self, result: Result<T, AppError>) -> Result<T, AppError> {
        if result.is_ok() {
            self.tx.commit().await.map_err(classify_sqlx_error_owned)?;
        } else {
            self.tx
                .rollback()
                .await
                .map_err(classify_sqlx_error_owned)?;
        }
        result
    }
}

impl FencedAcquisition {
    pub(crate) async fn release(self) -> Result<AcquisitionLease, AppError> {
        self.tx.commit().await.map_err(classify_sqlx_error_owned)?;
        Ok(self.lease)
    }

    /// Retain the checked locks on success. A NOWAIT refusal rolls back only
    /// the input checks so the lease can still record its terminal outcome.
    pub(crate) async fn begin_inputs_check(
        &mut self,
    ) -> Result<FencedAcquisitionInputs<'_>, AppError> {
        Ok(FencedAcquisitionInputs {
            tx: self.tx.begin().await.map_err(classify_sqlx_error_owned)?,
            lease: &self.lease,
        })
    }

    pub(crate) async fn redeem(
        mut self,
        credential_version: Option<String>,
    ) -> Result<u32, AppError> {
        let now: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
            .fetch_one(&mut *self.tx)
            .await
            .map_err(classify_sqlx_error_owned)?;
        // Leave time after local sandbox termination for the fenced result.
        let time = (self.authority_until - now)
            .num_seconds()
            .min(i64::from(ACQUISITION_LEASE_SECONDS))
            - 6;
        if time <= 0 {
            return Err(stale_lease());
        }
        self.transition("redeemed", credential_version, None)
            .await?;
        u32::try_from(time).map_err(|_| stale_lease())
    }

    pub(crate) async fn finish(self, outcome: AcquisitionOutcome) -> Result<(), AppError> {
        self.transition("finished", None, Some(outcome)).await
    }

    pub(crate) async fn import(
        mut self,
        commit: String,
        entries: Vec<ProjectEntry>,
        audit_event: impl FnOnce(Uuid) -> Result<AuditEvent, AppError> + Send,
    ) -> Result<Option<AuditEvent>, AppError> {
        let mut savepoint = self.tx.begin().await.map_err(classify_sqlx_error_owned)?;
        let result = workspace_revision::import_on(
            &mut savepoint,
            self.lease.project_id,
            self.lease.base_revision_id,
            self.lease.project_updated_at,
            commit,
            entries,
            Some(self.lease.user_id),
        )
        .await;
        let (outcome, audit) = match result {
            Ok(revision) => {
                let audit = audit_event(revision.revision_id)?;
                insert_audit_event(&mut *savepoint, &audit).await?;
                savepoint
                    .commit()
                    .await
                    .map_err(classify_sqlx_error_owned)?;
                (
                    AcquisitionOutcome::Revision(revision.revision_id),
                    Some(audit),
                )
            }
            Err(AppError::Validation(_) | AppError::Conflict(_)) => {
                savepoint
                    .rollback()
                    .await
                    .map_err(classify_sqlx_error_owned)?;
                (AcquisitionOutcome::RevisionRejected, None)
            }
            Err(error) => return Err(error),
        };
        self.finish(outcome).await?;
        Ok(audit)
    }

    async fn transition(
        mut self,
        phase: &'static str,
        credential_version: Option<String>,
        outcome: Option<AcquisitionOutcome>,
    ) -> Result<(), AppError> {
        let affected = sqlx::query(
            "UPDATE playbook_outbound_git_acquisition SET phase = $1, credential_version = $2, outcome = $3
             WHERE acquisition_id = $4 AND phase = $5 AND $6 > clock_timestamp()",
        )
        .bind(phase)
        .bind(credential_version)
        .bind(outcome.map(Json))
        .bind(self.lease.acquisition_id)
        .bind(self.phase.as_str())
        .bind(self.authority_until)
        .execute(&mut *self.tx)
        .await
        .map_err(classify_sqlx_error_owned)?
        .rows_affected();
        if affected != 1 {
            return Err(stale_lease());
        }
        self.tx.commit().await.map_err(classify_sqlx_error_owned)?;
        Ok(())
    }
}

fn stale_lease() -> AppError {
    AppError::Conflict(format!(
        "{ACQUISITION_LEASE_STALE_REASON}: The Git acquisition lease is no longer valid"
    ))
}
