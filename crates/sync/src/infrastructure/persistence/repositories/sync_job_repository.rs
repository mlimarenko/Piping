use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use super::repository::{
    CensusCandidateBatch, CensusGenerationScope, SyncJobListRow, SyncJobPage, SyncJobRepository,
};
use crate::domain::inventory_sync::PullSelectionStats;
use crate::domain::{SOURCE_RECORD_NOT_OBSERVED, SyncJob, SyncJobStep, SyncStatus, SyncStepStatus};
use piping_inventory_domain::errors::AppError;

#[derive(Clone)]
pub struct SqlxSyncJobRepository {
    pool: PgPool,
}

/// Write one job step inside the caller's transaction.
///
/// The same `(job_id, step_key)` upsert as [`SyncJobRepository::upsert_step`],
/// but bound to a transaction the caller commits. A step that must be durable
/// together with the job row it describes — or that must survive the rollback
/// of an unrelated transaction — cannot be written through the pool.
pub(crate) async fn write_step(
    transaction: &mut Transaction<'_, Postgres>,
    step: &SyncJobStep,
) -> Result<(), AppError> {
    sqlx::query(
        r#"
        INSERT INTO sync_job_step (
            id,
            job_id,
            step_key,
            status,
            progress_current,
            progress_total,
            started_at,
            finished_at,
            metadata
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (job_id, step_key)
        DO UPDATE SET
            status = EXCLUDED.status,
            progress_current = EXCLUDED.progress_current,
            progress_total = EXCLUDED.progress_total,
            started_at = COALESCE(sync_job_step.started_at, EXCLUDED.started_at),
            finished_at = EXCLUDED.finished_at,
            metadata = EXCLUDED.metadata
        "#,
    )
    .bind(step.id)
    .bind(step.job_id)
    .bind(&step.step_key)
    .bind(step_status_to_string(&step.status))
    .bind(step.progress_current)
    .bind(step.progress_total)
    .bind(step.started_at)
    .bind(step.finished_at)
    .bind(&step.metadata)
    .execute(&mut **transaction)
    .await?;
    Ok(())
}

impl SqlxSyncJobRepository {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Observe in-flight jobs for the admitted source and immutable mapping pairs.
    pub async fn in_flight_for_mappings(
        &self,
        pairs: &[(Uuid, String)],
    ) -> Result<std::collections::HashMap<(Uuid, String), (i64, Option<Uuid>)>, AppError> {
        if pairs.is_empty() {
            return Ok(std::collections::HashMap::new());
        }
        let sources: Vec<Uuid> = pairs.iter().map(|(source, _)| *source).collect();
        let versions: Vec<&str> = pairs.iter().map(|(_, version)| version.as_str()).collect();
        let rows = sqlx::query(
            r#"
            SELECT requested.provider_id, requested.mapping_version,
                   COUNT(job.id) AS count,
                   (array_agg(job.id ORDER BY job.id DESC) FILTER (WHERE job.id IS NOT NULL))[1] AS newest
            FROM (SELECT DISTINCT * FROM unnest($1::uuid[], $2::text[])
                  AS pairs(provider_id, mapping_version)) requested
            LEFT JOIN sync_job job ON job.provider_id = requested.provider_id
                AND job.mapping_version = requested.mapping_version
                AND job.status IN ('queued', 'running')
            GROUP BY requested.provider_id, requested.mapping_version
            "#,
        )
        .bind(sources)
        .bind(versions)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok((
                    (row.try_get("provider_id")?, row.try_get("mapping_version")?),
                    (row.try_get("count")?, row.try_get("newest")?),
                ))
            })
            .collect()
    }

    /// Mark an unfinished job failed without overwriting an ambiguous commit.
    pub async fn fail_if_running(&self, job: &SyncJob) -> Result<Option<SyncJob>, AppError> {
        let row = sqlx::query!(
            "UPDATE sync_job SET status = 'failed', finished_at = $2, stats = $3 WHERE id = $1 AND status IN ('queued', 'running') RETURNING id, provider_id, mapping_version, status, started_at, finished_at, stats",
            job.id, job.finished_at, &job.stats,
        ).fetch_optional(&self.pool).await?;
        row.map(|row| {
            Ok(SyncJob {
                id: row.id,
                provider_id: row.provider_id,
                mapping_version: row.mapping_version,
                status: parse_status(&row.status)?,
                started_at: row.started_at,
                finished_at: row.finished_at,
                stats: row.stats,
            })
        })
        .transpose()
    }
}

fn selection_from_metadata(metadata: serde_json::Value) -> Option<PullSelectionStats> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct SelectionMetadata {
        selection: PullSelectionStats,
    }
    serde_json::from_value::<SelectionMetadata>(metadata)
        .ok()
        .map(|value| value.selection)
}

#[cfg(test)]
mod selection_projection_tests {
    use super::selection_from_metadata;
    use serde_json::json;

    #[test]
    fn only_complete_known_selection_counts_are_projected() {
        let stats = selection_from_metadata(json!({
            "selection": {"included": 2, "excluded": 1, "unknown": 3}
        }))
        .unwrap();
        assert_eq!((stats.included, stats.excluded, stats.unknown), (2, 1, 3));
        for invalid in [
            json!({}),
            json!({"selection": {"included": 2, "excluded": 1}}),
            json!({"selection": {"included": 2, "excluded": 1, "unknown": -1}}),
            json!({"selection": {"included": 2, "excluded": 1, "unknown": 0, "future": 1}}),
        ] {
            assert!(selection_from_metadata(invalid).is_none());
        }
    }
}

impl SyncJobRepository for SqlxSyncJobRepository {
    async fn selection_for_run(
        &self,
        job: &SyncJob,
    ) -> Result<Option<PullSelectionStats>, AppError> {
        let metadata: Option<serde_json::Value> = sqlx::query_scalar(
            r#"SELECT step.metadata FROM sync_job_step step
               JOIN sync_job job ON job.id = step.job_id
               WHERE job.id = $1 AND job.provider_id = $2 AND job.mapping_version = $3
                 AND step.step_key = 'selection' AND step.status = 'completed'"#,
        )
        .bind(job.id)
        .bind(job.provider_id)
        .bind(&job.mapping_version)
        .fetch_optional(&self.pool)
        .await?;
        Ok(metadata.and_then(selection_from_metadata))
    }

    async fn list_for_provider(
        &self,
        provider_id: Uuid,
        limit: i64,
        offset: i64,
    ) -> Result<Option<SyncJobPage>, AppError> {
        if !(1..=100).contains(&limit) || offset < 0 {
            return Err(AppError::Validation("Invalid pagination".into()));
        }
        let rows = sqlx::query(
            r#"
            SELECT counts.total, page.id, page.mapping_version, page.status,
                   page.started_at, page.finished_at
            FROM sync_provider provider
            CROSS JOIN LATERAL (
                SELECT COUNT(*) AS total FROM sync_job WHERE provider_id = provider.id
            ) counts
            LEFT JOIN LATERAL (
                SELECT id, mapping_version, status, started_at, finished_at
                FROM sync_job WHERE provider_id = provider.id
                ORDER BY id DESC LIMIT $2 OFFSET $3
            ) page ON TRUE
            WHERE provider.id = $1
            ORDER BY page.id DESC
            "#,
        )
        .bind(provider_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;
        let Some(first) = rows.first() else {
            return Ok(None);
        };
        let total = first.try_get("total")?;
        let mut items = Vec::new();
        for row in rows {
            let id: Option<Uuid> = row.try_get("id")?;
            if let Some(id) = id {
                items.push(SyncJobListRow {
                    id,
                    mapping_version: row.try_get("mapping_version")?,
                    status: row.try_get("status")?,
                    started_at: row.try_get("started_at")?,
                    finished_at: row.try_get("finished_at")?,
                });
            }
        }
        Ok(Some(SyncJobPage { items, total }))
    }

    async fn create(&self, job: SyncJob) -> Result<SyncJob, AppError> {
        let row = sqlx::query(
            r#"
            INSERT INTO sync_job (
                id, provider_id, mapping_version, status,
                started_at, finished_at, stats
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id, provider_id, mapping_version, status,
                      started_at, finished_at, stats
            "#,
        )
        .bind(job.id)
        .bind(job.provider_id)
        .bind(&job.mapping_version)
        .bind(status_to_string(&job.status))
        .bind(job.started_at)
        .bind(job.finished_at)
        .bind(&job.stats)
        .fetch_one(&self.pool)
        .await?;

        map_row_to_sync_job(&row)
    }

    async fn update(&self, job: SyncJob) -> Result<SyncJob, AppError> {
        let row = sqlx::query(
            r#"
            UPDATE sync_job
            SET status = $2,
                started_at = $3,
                finished_at = $4,
                stats = $5
            WHERE id = $1
            RETURNING id, provider_id, mapping_version, status,
                      started_at, finished_at, stats
            "#,
        )
        .bind(job.id)
        .bind(status_to_string(&job.status))
        .bind(job.started_at)
        .bind(job.finished_at)
        .bind(&job.stats)
        .fetch_one(&self.pool)
        .await?;

        map_row_to_sync_job(&row)
    }

    async fn get_by_id(&self, _job_id: Uuid) -> Result<Option<SyncJob>, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, provider_id, mapping_version, status,
                   started_at, finished_at, stats
            FROM sync_job
            WHERE id = $1
            "#,
        )
        .bind(_job_id)
        .fetch_optional(&self.pool)
        .await?;

        match row {
            Some(row) => map_row_to_sync_job(&row).map(Some),
            None => Ok(None),
        }
    }

    async fn latest_for_provider(&self, provider_id: Uuid) -> Result<Option<SyncJob>, AppError> {
        // `id` is UUIDv7, so ordering by it is the durable "most recent"
        // ordering even before the job has a started_at.
        let row = sqlx::query(
            r#"
            SELECT id, provider_id, mapping_version, status,
                   started_at, finished_at, stats
            FROM sync_job
            WHERE provider_id = $1
            ORDER BY id DESC
            LIMIT 1
            "#,
        )
        .bind(provider_id)
        .fetch_optional(&self.pool)
        .await?;

        match row {
            Some(row) => map_row_to_sync_job(&row).map(Some),
            None => Ok(None),
        }
    }

    async fn confirmed_census_candidates(
        &self,
        provider_id: Uuid,
        mapping_version: &str,
        generation: Option<&str>,
        scope: CensusGenerationScope,
        limit: i64,
    ) -> Result<CensusCandidateBatch, AppError> {
        let exact = scope == CensusGenerationScope::Exact;
        if exact && generation.is_none() {
            return Ok(CensusCandidateBatch {
                scanned: 0,
                jobs: Vec::new(),
            });
        }
        // One canonical predicate for both scopes: the completed live traversal
        // of this area whose receipt withheld nothing and whose reconciliation
        // observed every previously known record. The generation clause is the
        // only difference: exact-current before the bound, or a genuinely other
        // generation (including legacy rows that recorded none). The array
        // lengths are checked behind a `CASE` type guard, so a wrong shape is
        // skipped instead of raising; a run that left a known record unobserved
        // is excluded before `LIMIT`. Statistics are decoded per row and
        // `scanned` still counts a row the decoder cannot read.
        let rows = sqlx::query(
            r#"
            SELECT id, provider_id, mapping_version, status,
                   started_at, finished_at, stats::text AS stats
            FROM sync_job
            WHERE provider_id = $1
              AND mapping_version = $2
              AND status = 'completed'
              AND finished_at IS NOT NULL
              AND stats #>> '{origin,kind}' = 'live_traversal'
              AND CASE
                    WHEN jsonb_typeof(stats #> '{origin,receipt,traversed}') = 'array'
                     AND jsonb_typeof(stats #> '{origin,receipt,counts}') = 'array'
                     AND jsonb_typeof(stats #> '{origin,receipt,withheld}') = 'array'
                    THEN jsonb_array_length(stats #> '{origin,receipt,withheld}') = 0
                    ELSE false
                  END
              AND COALESCE(
                    (stats #> '{reconciliation,reason_codes}') ? $6,
                    false
                  ) = false
              AND (
                    ($4::boolean AND stats #>> '{source_generation}' = $5::text)
                 OR (
                      NOT $4::boolean
                      AND (
                            $5::text IS NULL
                         OR stats #>> '{source_generation}' IS DISTINCT FROM $5::text
                      )
                    )
                  )
            ORDER BY finished_at DESC, id DESC
            LIMIT $3
            "#,
        )
        .bind(provider_id)
        .bind(mapping_version)
        .bind(limit)
        .bind(exact)
        .bind(generation)
        .bind(SOURCE_RECORD_NOT_OBSERVED)
        .fetch_all(&self.pool)
        .await?;

        let scanned = rows.len();
        let mut jobs = Vec::with_capacity(scanned);
        for row in &rows {
            let raw: String = row.try_get("stats")?;
            // A receipt this shape cannot parse is counted in `scanned` and
            // omitted from `jobs`; the caller must not read that as an absence.
            let Ok(stats) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            jobs.push(map_row_to_sync_job_with_stats(row, stats)?);
        }
        Ok(CensusCandidateBatch { scanned, jobs })
    }

    async fn latest_applied_traversal(
        &self,
        provider_id: Uuid,
        mapping_version: &str,
    ) -> Result<Option<SyncJob>, AppError> {
        // Take exactly the newest relevant completed observation first, then
        // decode it. A newest receipt this build cannot decode makes the current
        // bounds unknown; falling back to an older row would silently reuse a
        // capability the source may already have left.
        let row = sqlx::query(
            r#"
            SELECT id, provider_id, mapping_version, status,
                   started_at, finished_at, stats::text AS stats
            FROM sync_job
            WHERE provider_id = $1
              AND mapping_version = $2
              AND status = 'completed'
              AND finished_at IS NOT NULL
              AND stats #>> '{origin,kind}' = 'live_traversal'
            ORDER BY finished_at DESC, id DESC
            LIMIT 1
            "#,
        )
        .bind(provider_id)
        .bind(mapping_version)
        .fetch_optional(&self.pool)
        .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let raw: String = row.try_get("stats")?;
        let Ok(stats) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return Ok(None);
        };
        map_row_to_sync_job_with_stats(&row, stats).map(Some)
    }

    async fn upsert_step(&self, step: SyncJobStep) -> Result<SyncJobStep, AppError> {
        let row = sqlx::query(
            r#"
            INSERT INTO sync_job_step (
                id,
                job_id,
                step_key,
                status,
                progress_current,
                progress_total,
                started_at,
                finished_at,
                metadata
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (job_id, step_key)
            DO UPDATE SET
                status = EXCLUDED.status,
                progress_current = EXCLUDED.progress_current,
                progress_total = EXCLUDED.progress_total,
                started_at = COALESCE(sync_job_step.started_at, EXCLUDED.started_at),
                finished_at = EXCLUDED.finished_at,
                metadata = EXCLUDED.metadata
            RETURNING id, job_id, step_key, status, progress_current, progress_total, started_at,
                      finished_at, metadata
            "#,
        )
        .bind(step.id)
        .bind(step.job_id)
        .bind(&step.step_key)
        .bind(step_status_to_string(&step.status))
        .bind(step.progress_current)
        .bind(step.progress_total)
        .bind(step.started_at)
        .bind(step.finished_at)
        .bind(&step.metadata)
        .fetch_one(&self.pool)
        .await?;

        map_row_to_sync_job_step(&row)
    }
}

fn map_row_to_sync_job(row: &sqlx::postgres::PgRow) -> Result<SyncJob, AppError> {
    let stats: serde_json::Value = row.try_get("stats")?;
    map_row_to_sync_job_with_stats(row, stats)
}

/// Map one job row whose statistics the caller decoded.
fn map_row_to_sync_job_with_stats(
    row: &sqlx::postgres::PgRow,
    stats: serde_json::Value,
) -> Result<SyncJob, AppError> {
    let status: String = row.try_get("status")?;
    let status = parse_status(&status)?;

    Ok(SyncJob {
        id: row.try_get("id")?,
        provider_id: row.try_get("provider_id")?,
        mapping_version: row.try_get("mapping_version")?,
        status,
        started_at: row.try_get("started_at")?,
        finished_at: row.try_get("finished_at")?,
        stats,
    })
}

fn map_row_to_sync_job_step(row: &sqlx::postgres::PgRow) -> Result<SyncJobStep, AppError> {
    let status: String = row.try_get("status")?;
    let status = parse_step_status(&status)?;

    Ok(SyncJobStep {
        id: row.try_get("id")?,
        job_id: row.try_get("job_id")?,
        step_key: row.try_get("step_key")?,
        status,
        progress_current: row.try_get("progress_current")?,
        progress_total: row.try_get("progress_total")?,
        started_at: row.try_get("started_at")?,
        finished_at: row.try_get("finished_at")?,
        metadata: row.try_get("metadata")?,
    })
}

fn status_to_string(status: &SyncStatus) -> String {
    match status {
        SyncStatus::Queued => "queued",
        SyncStatus::Running => "running",
        SyncStatus::Completed => "completed",
        SyncStatus::Failed => "failed",
    }
    .to_string()
}

fn step_status_to_string(status: &SyncStepStatus) -> String {
    match status {
        SyncStepStatus::Queued => "queued",
        SyncStepStatus::Running => "running",
        SyncStepStatus::Completed => "completed",
        SyncStepStatus::Failed => "failed",
    }
    .to_string()
}

fn parse_status(status: &str) -> Result<SyncStatus, AppError> {
    match status {
        "queued" => Ok(SyncStatus::Queued),
        "running" => Ok(SyncStatus::Running),
        "completed" => Ok(SyncStatus::Completed),
        "failed" => Ok(SyncStatus::Failed),
        _ => Err(AppError::Validation(format!(
            "Unknown sync status '{}'",
            status
        ))),
    }
}

fn parse_step_status(status: &str) -> Result<SyncStepStatus, AppError> {
    match status {
        "queued" => Ok(SyncStepStatus::Queued),
        "running" => Ok(SyncStepStatus::Running),
        "completed" => Ok(SyncStepStatus::Completed),
        "failed" => Ok(SyncStepStatus::Failed),
        _ => Err(AppError::Validation(format!(
            "Unknown sync step status '{}'",
            status
        ))),
    }
}
