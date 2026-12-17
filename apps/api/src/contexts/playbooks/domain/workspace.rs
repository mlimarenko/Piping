//! Canonical project, revision and launch definitions.
use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use piping_inventory_domain::errors::AppError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProjectSource {
    Editable,
    Git {
        url: String,
        reference: String,
        auth: ProjectAuth,
    },
    /// Built-in catalog project. Read-only through the public project, file and
    /// job-source mutation endpoints; only the startup catalog loader writes it.
    System {
        /// Stable catalog identity, for example `piping.space/playbook-catalog/v1`.
        key: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProjectAuth {
    Anonymous,
    HttpsBasic { username: String, secret_id: Uuid },
    HttpsBearer { secret_id: Uuid },
    SshRecord { ssh_record_id: Uuid },
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct Project {
    pub id: Uuid,
    pub name: String,
    pub description: Option<String>,
    pub source: ProjectSource,
    pub current_revision_id: Option<Uuid>,
    pub created_by: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProjectEntryContent {
    File { bytes: Vec<u8>, executable: bool },
    Symlink { target: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ProjectEntry {
    pub path: String,
    pub content: ProjectEntryContent,
}

/// Reject paths that cannot be safely materialized under a project root.
pub fn validate_project_entry(entry: &ProjectEntry) -> Result<(), AppError> {
    let invalid = || AppError::Validation("invalid project entry path or symlink".into());
    let path = &entry.path;
    if path.is_empty()
        || path.contains(['\\', '\0'])
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(invalid());
    }
    if let ProjectEntryContent::Symlink { target } = &entry.content {
        if target.is_empty() || target.starts_with('/') || target.contains(['\\', '\0']) {
            return Err(invalid());
        }
        let mut depth = path.split('/').count() - 1;
        for part in target.split('/') {
            match part {
                "" | "." => return Err(invalid()),
                ".." => depth = depth.checked_sub(1).ok_or_else(invalid)?,
                _ => depth += 1,
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ProjectRevision {
    pub revision_id: Uuid,
    pub project_id: Uuid,
    pub tree_sha256: String,
    pub source_commit_oid: Option<String>,
    pub created_by: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub entries: Vec<ProjectEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum RevisionChange {
    Put { entry: ProjectEntry },
    Delete { path: String },
    Rename { from: String, to: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RevisionSelection {
    Current,
    Fixed { revision_id: Uuid },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InventorySelection {
    Managed {
        target_set_id: Uuid,
    },
    Native {
        sources: Vec<String>,
        ssh_record_id: Option<Uuid>,
    },
}

/// Inventory captured in an immutable launch spec.
///
/// A template launch records its saved target set; a one-off explicit selection
/// carries the resolved targets without inventing a saved target set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LaunchInventory {
    Managed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_set_id: Option<Uuid>,
    },
    Native {
        sources: Vec<String>,
        ssh_record_id: Option<Uuid>,
    },
}

impl From<InventorySelection> for LaunchInventory {
    fn from(value: InventorySelection) -> Self {
        match value {
            InventorySelection::Managed { target_set_id } => Self::Managed {
                target_set_id: Some(target_set_id),
            },
            InventorySelection::Native {
                sources,
                ssh_record_id,
            } => Self::Native {
                sources,
                ssh_record_id,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct LaunchOptions {
    pub argv: Vec<String>,
    pub extra_vars: Value,
    pub limit: Option<String>,
    pub env: BTreeMap<String, String>,
    pub secret_refs: BTreeMap<String, Uuid>,
    pub timeout_seconds: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct JobTemplate {
    pub id: Uuid,
    pub enabled: bool,
    pub name: String,
    pub project_id: Uuid,
    pub workdir: String,
    pub playbook_paths: Vec<String>,
    pub revision: RevisionSelection,
    pub inventory: InventorySelection,
    /// The single declared provenance of this template's launch parameters.
    #[serde(default)]
    pub vars_schema: super::parameters::VarsSchemaSource,
    pub options: LaunchOptions,
    pub execution_environment_id: Uuid,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ResolvedTarget {
    pub hostname: String,
    pub target_id: Option<Uuid>,
    pub source_id: Option<Uuid>,
}

/// One admin-enrolled outbound runner and the single Inventory site it serves.
///
/// Bound into the immutable launch spec at managed preview/confirm, so the
/// recipient generation and site are covered by the launch digest. Dispatch
/// re-reads the live authority and refuses on any mismatch; it never falls back
/// to the bundled runner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct OutboundRecipient {
    pub runner_id: Uuid,
    pub site_id: Uuid,
    pub generation: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct LaunchSpec {
    /// Issued only by the canonical catalog owner from vetted launch inputs.
    /// Older snapshots without this evidence remain observation-only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_capability: Option<super::catalog::CatalogCapability>,
    /// Template anchor; absent for a one-off explicit project launch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_id: Option<Uuid>,
    pub project_id: Uuid,
    pub revision_id: Uuid,
    pub tree_sha256: String,
    pub execution_environment_id: Uuid,
    /// Canonical OCI repository resolved before launch; never a mutable tag.
    pub image: String,
    /// Resolved `sha256:<64 lowercase hex>` manifest digest dispatched with `image`.
    pub image_digest: String,
    pub workdir: String,
    pub playbook_paths: Vec<String>,
    pub inventory: LaunchInventory,
    /// Effective parameter schema (document and canonical revision) captured
    /// for this launch; absent when the template declares no parameters. Values
    /// live in `options.extra_vars`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vars_schema: Option<super::parameters::ResolvedVarsSchema>,
    pub options: LaunchOptions,
    pub targets: Vec<ResolvedTarget>,
    /// Explicitly selected outbound runner recipient. Absent keeps the bundled
    /// runner path and legacy launch digests unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outbound_recipient: Option<OutboundRecipient>,
}

impl LaunchSpec {
    /// A template launch keeps its saved inventory; the template-less one-off
    /// launch is only the explicit managed selection, never a hidden template
    /// or a saved target set.
    pub fn validate_anchor(&self) -> Result<(), AppError> {
        let explicit_managed = matches!(
            &self.inventory,
            LaunchInventory::Managed {
                target_set_id: None
            }
        );
        let valid = match self.template_id {
            None => explicit_managed,
            Some(_) => !explicit_managed,
        };
        if valid {
            Ok(())
        } else {
            Err(AppError::Validation(
                "A template-less launch requires an explicit managed target selection".into(),
            ))
        }
    }
}

/// Explicit site-runner reference stored on a schedule.
///
/// Only the identity and the generation observed when the operator saved are
/// persisted. The runner's site stays authoritative on the runner row, so a
/// schedule never duplicates target-site state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ScheduleOutboundRunner {
    pub runner_id: Uuid,
    pub generation: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleTargets {
    Fixed {
        targets: Vec<ResolvedTarget>,
        /// Target set this fixed list was copied from, when it came from one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_set_id: Option<Uuid>,
    },
    Dynamic {
        selector: Value,
        /// Target set this selector was copied from, when it came from one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_set_id: Option<Uuid>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_executable_and_contained_links_survive_json() {
        let entries = vec![
            ProjectEntry {
                path: "bin/run".into(),
                content: ProjectEntryContent::File {
                    bytes: vec![0, 255, 42],
                    executable: true,
                },
            },
            ProjectEntry {
                path: "bin/link".into(),
                content: ProjectEntryContent::Symlink {
                    target: "../bin/run".into(),
                },
            },
        ];
        for entry in &entries {
            validate_project_entry(entry).unwrap();
        }
        let encoded = serde_json::to_vec(&entries).unwrap();
        let decoded: Vec<ProjectEntry> = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(decoded, entries);
    }

    #[test]
    fn project_paths_and_escaping_links_are_rejected() {
        for (path, target) in [
            ("../x", "x"),
            ("/x", "x"),
            ("a/link", "../../x"),
            ("link", "/etc/passwd"),
            ("a//b", "x"),
        ] {
            let entry = ProjectEntry {
                path: path.into(),
                content: ProjectEntryContent::Symlink {
                    target: target.into(),
                },
            };
            assert!(validate_project_entry(&entry).is_err());
        }
    }
}
