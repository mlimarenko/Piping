//! Field-authority checks for one native row reached by several rules.
//!
//! PIP-469 allows one native object to carry independent bindings, but every
//! mapped target field (or atomic relation group) has one external owner. Until
//! a persisted authority policy exists, the prewrite planner holds a plan when
//! two active local-inventory rules on the same native row claim the same
//! target field, or when a second rule's claim on that row cannot be proven
//! disjoint. A provably disjoint pair is reported as disjoint but still does not
//! authorise N:1 writes: the existing single-writer refusal in
//! [`super::ensure_exclusive_binding`] remains the commit gate.
//!
//! Publication of a new active version runs the same typed intersection early:
//! a version that provably overlaps another domain on a native row this source
//! domain already shares is refused before the immutable row is written.
//! Activations that could share a native target entity take one
//! transaction-scoped advisory lock per declared native entity, so two
//! conflicting publications cannot both pass the read; the lock set is bounded
//! by the catalogue, never by rows. That check is bounded to the candidate's own
//! existing bindings and does not promise durable exclusivity; the prewrite/apply
//! check above stays authoritative for every row.
//!
//! Identity is the explicit binding key `(target_entity, local_id)`, never a
//! name, MAC, IP or counter. The native model comes from the verified binding
//! `target_entity`, not from the provider-specific source kind (`pve.qemu-vms`
//! is a selection origin, not a column namespace). The check compares
//! [`InventoryField`] handles from the closed catalogue; an unresolvable target
//! or field is one value-free hold, not a guessed atomic group. Another rule's
//! provider, domain, selector values, unmapped source fields, field names and
//! their hashes are never returned. `custom_fields` is not a catalogue field: a
//! rule that maps it contributes an unaddressable claim (hold) in addition to any
//! known fields it also maps, and the implicit record-level custom-field writer
//! is outside this slice and still covered by the single-writer gate.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use super::{PreparedRow, digest};
use crate::domain::inventory_preflight::{Capability, EdgeContext, Finding, FindingCode};
use crate::domain::inventory_selection::PullSelection;
use crate::domain::inventory_target_schema::{InventoryEntity, InventoryField};
use crate::domain::{
    EntityMapping, FieldMapping, MappingConfiguration, MappingDirection, MappingTarget,
};
use piping_inventory_domain::errors::AppError;

/// Why a second rule's claim on one native row could not be proven disjoint.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum UnknownReason {
    /// A selective rule's current scope on this binding cannot be decided
    /// without its source record; an excluded record would not write.
    Scope,
    /// The rule's persisted selection is not a canonical [`PullSelection`].
    SelectionInvalid,
    /// More than one enabled entity mapping could own this source entity.
    AmbiguousMapping,
    /// The binding/mapping target is not a native catalogue model.
    UnsupportedTarget,
    /// A declared target field is outside the closed catalogue.
    Unaddressable,
}

/// One other active rule's claim on a native row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum OtherClaim {
    /// The rule provably does not address this binding in its current scope.
    Excluded,
    /// The rule addresses the binding and declares exactly these fields.
    Writes(BTreeSet<InventoryField>),
    /// The claim cannot be proven disjoint.
    Unknown(UnknownReason),
}

/// The intersection of one plan's claim with every other rule's claim.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Verdict {
    /// Catalog-owned target fields both sides claim, sorted.
    overlap: Vec<&'static str>,
    /// Reasons a second claim could not be proven disjoint.
    unknown: Vec<UnknownReason>,
}

impl Verdict {
    #[must_use]
    fn is_disjoint(&self) -> bool {
        self.overlap.is_empty() && self.unknown.is_empty()
    }
}

/// The exact mapped target fields one prepared row will write.
///
/// Every entry is a catalogue handle; internal cache columns, insert-only empty
/// text defaults and the record-level custom-field writer are not independent
/// target fields. Selector rows and junctions are keyed by their owning field.
fn planned_fields(row: &PreparedRow) -> BTreeSet<InventoryField> {
    let mut fields = BTreeSet::new();
    fields.extend(row.scalars.keys().copied());
    fields.extend(row.references.iter().map(|(field, _)| *field));
    fields.extend(row.cleared.iter().copied());
    fields.extend(row.junctions.iter().map(|(field, _)| *field));
    fields.extend(row.selectors.iter().map(|(field, _)| *field));
    if row.tags.is_some() {
        if let Some(tags) = row.entity.field("tags") {
            fields.insert(tags);
        }
    }
    fields
}

/// Decide whether one selective rule provably excludes this binding.
///
/// Only an explicit `exclude_ids` hit and an `include_ids` allow-list that omits
/// the id are decidable without the source record. A predicate or undecided
/// exclude stays unknown; the contract forbids declaring disjoint from an
/// unknown scope.
fn selection_scope(
    selection: &PullSelection,
    source_entity: &str,
    external_id: &str,
) -> Option<bool> {
    let Some((_, object)) = selection
        .filters
        .iter()
        .find(|(entity, _)| entity.as_str() == source_entity)
    else {
        return Some(true);
    };
    if object.exclude_ids.contains(external_id) {
        return Some(false);
    }
    if !object.include_ids.is_empty() && !object.include_ids.contains(external_id) {
        return Some(false);
    }
    if object.include.is_empty() && object.exclude.is_empty() {
        return Some(true);
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct RuleKey {
    logical_id: Uuid,
    version_id: i32,
}

enum SelectionState {
    Full,
    Selected(PullSelection),
    Invalid,
}

struct RuleClaim {
    selection: SelectionState,
    entity_mappings: BTreeSet<Uuid>,
    /// Native models this rule's enabled entity mappings declare. A rule that
    /// maps the binding's source kind to a different target is not a claim on
    /// this native row and is not silently treated as one.
    target_entities: BTreeSet<String>,
}

/// The typed fields one declared mapping set writes forward to the native target,
/// plus whether any declared field could not be resolved.
///
/// Known fields stay usable when a sibling field is unaddressable: a rule that
/// writes `name` and also declares `custom_fields` still provably owns `name`.
/// The unknown part is a separate claim, never a reason to discard the known
/// fields.
#[derive(Default)]
struct DeclaredFields {
    fields: BTreeSet<InventoryField>,
    unaddressable: bool,
}

/// One keyset page of candidate bindings. The walk resumes until the set is
/// exhausted, so this is a page size, not a total cap.
const ACTIVATION_PAGE: i64 = 256;

/// Resolve declared target-field names against the closed catalogue.
///
/// A persisted field mapping always carries a forward transform, so a declared
/// target field is a forward write. A rule whose only direction is `push` is not
/// a local forward writer and is excluded before this call; there is no
/// reverse-only field in this schema.
fn forward_written_fields<'a>(
    entity: InventoryEntity,
    target_fields: impl IntoIterator<Item = &'a str>,
) -> DeclaredFields {
    let mut declared = DeclaredFields::default();
    for target_field in target_fields {
        if target_field == "custom_fields" {
            declared.unaddressable = true;
            continue;
        }
        match entity.field(target_field) {
            Some(field) => {
                declared.fields.insert(field);
            }
            None => declared.unaddressable = true,
        }
    }
    declared
}

fn rule_claims(
    binding_target: &str,
    source_entity: &str,
    external_id: &str,
    rules: &BTreeMap<RuleKey, RuleClaim>,
    fields_by_mapping: &BTreeMap<Uuid, BTreeSet<String>>,
) -> Vec<OtherClaim> {
    let mut claims = Vec::new();
    for rule in rules.values() {
        let included = match &rule.selection {
            SelectionState::Invalid => {
                claims.push(OtherClaim::Unknown(UnknownReason::SelectionInvalid));
                continue;
            }
            SelectionState::Full => true,
            SelectionState::Selected(selection) => {
                match selection_scope(selection, source_entity, external_id) {
                    Some(included) => included,
                    None => {
                        claims.push(OtherClaim::Unknown(UnknownReason::Scope));
                        continue;
                    }
                }
            }
        };
        if !included {
            claims.push(OtherClaim::Excluded);
            continue;
        }
        if rule.target_entities.len() != 1 {
            claims.push(OtherClaim::Unknown(UnknownReason::AmbiguousMapping));
            continue;
        }
        let Some(mapping_target) = rule.target_entities.iter().next() else {
            claims.push(OtherClaim::Excluded);
            continue;
        };
        if mapping_target != binding_target {
            // A valid but different native model belongs to another row. A
            // target string the catalogue cannot resolve is fail-closed: we
            // cannot prove the rule does not write this binding.
            if InventoryEntity::from_target_key(mapping_target).is_some() {
                claims.push(OtherClaim::Excluded);
            } else {
                claims.push(OtherClaim::Unknown(UnknownReason::UnsupportedTarget));
            }
            continue;
        }
        let Some(entity) = InventoryEntity::from_target_key(binding_target) else {
            claims.push(OtherClaim::Unknown(UnknownReason::UnsupportedTarget));
            continue;
        };
        if rule.entity_mappings.len() != 1 {
            claims.push(OtherClaim::Unknown(UnknownReason::AmbiguousMapping));
            continue;
        }
        let Some(entity_mapping_id) = rule.entity_mappings.iter().next() else {
            claims.push(OtherClaim::Excluded);
            continue;
        };
        let declared = forward_written_fields(
            entity,
            fields_by_mapping
                .get(entity_mapping_id)
                .into_iter()
                .flatten()
                .map(String::as_str),
        );
        if !declared.fields.is_empty() {
            claims.push(OtherClaim::Writes(declared.fields));
        }
        if declared.unaddressable {
            claims.push(OtherClaim::Unknown(UnknownReason::Unaddressable));
        }
    }
    claims
}

/// Intersect the plan's exact fields with every other rule's claim.
fn assess_claims(planned: &BTreeSet<InventoryField>, others: &[OtherClaim]) -> Verdict {
    let mut overlap = BTreeSet::new();
    let mut unknown = Vec::new();
    for claim in others {
        match claim {
            OtherClaim::Excluded => {}
            OtherClaim::Writes(fields) => {
                overlap.extend(planned.intersection(fields).map(|field| field.name()));
            }
            OtherClaim::Unknown(reason) => unknown.push(reason.clone()),
        }
    }
    unknown.sort();
    unknown.dedup();
    Verdict {
        overlap: overlap.into_iter().collect(),
        unknown,
    }
}

fn field_finding(row: &PreparedRow, local_id: Uuid, code: FindingCode) -> Finding {
    let mut finding = Finding::blocker(code, Capability::TargetGraph);
    finding.entity = Some(row.entity.source_key().into());
    finding.record_identity_sha256 = Some(digest(row.external_id.as_bytes()));
    finding.edge = Some(EdgeContext {
        target_entity: Some(row.entity.target_key()),
        target_identity_sha256: None,
        target_local_id: Some(local_id),
    });
    finding
}

/// Load every other active local-inventory rule that addresses the given native
/// rows, keyed by `(target_entity, local_id)`.
///
/// The native-row set is the caller's bound set (a pull batch or the candidate
/// rule's existing bindings), never every shared row in the database. An
/// indexed existence query skips a row bound only by the caller's domain, so the
/// rule/field query runs only after that found a second domain. Reads are
/// set-based, never per row.
async fn cross_domain_claims(
    transaction: &mut Transaction<'_, Postgres>,
    current_domain_id: Uuid,
    target_entities: &[String],
    local_ids: &[Uuid],
) -> Result<BTreeMap<(String, Uuid), Vec<OtherClaim>>, AppError> {
    let mut claims_by_native: BTreeMap<(String, Uuid), Vec<OtherClaim>> = BTreeMap::new();

    let cross_bindings = sqlx::query(
        r#"
        SELECT b.target_entity, b.local_id
        FROM sync_inventory_binding b
        WHERE b.domain_id <> $1
          AND EXISTS (
              SELECT 1
              FROM unnest($2::text[], $3::uuid[]) AS pair(target_entity, local_id)
              WHERE pair.target_entity = b.target_entity AND pair.local_id = b.local_id
          )
        ORDER BY b.target_entity, b.local_id
        "#,
    )
    .bind(current_domain_id)
    .bind(target_entities)
    .bind(local_ids)
    .fetch_all(&mut **transaction)
    .await?;
    if cross_bindings.is_empty() {
        return Ok(claims_by_native);
    }

    let binding_rows = sqlx::query(
        r#"
        SELECT b.target_entity, b.local_id, b.domain_id, b.source_entity, b.external_id,
               mc.logical_id, mc.version_id, mc.selection,
               em.id AS entity_mapping_id, em.target_entity AS mapping_target_entity
        FROM sync_inventory_binding b
        INNER JOIN sync_provider sp
                ON sp.domain_id = b.domain_id AND sp.is_enabled
        INNER JOIN mapping_configurations mc
                ON mc.source_provider_id = sp.id
               AND mc.status = 'active'
               AND mc.target_provider_id IS NULL
               AND mc.direction <> 'push'
        INNER JOIN entity_mappings em
                ON em.mapping_config_logical_id = mc.logical_id
               AND em.mapping_config_version_id = mc.version_id
               AND em.enabled
               AND em.source_entity = b.source_entity
        WHERE b.domain_id <> $1
          AND EXISTS (
              SELECT 1
              FROM unnest($2::text[], $3::uuid[]) AS pair(target_entity, local_id)
              WHERE pair.target_entity = b.target_entity AND pair.local_id = b.local_id
          )
        ORDER BY b.target_entity, b.local_id, b.domain_id, b.source_entity, b.external_id,
                 mc.logical_id, mc.version_id, em.id
        "#,
    )
    .bind(current_domain_id)
    .bind(target_entities)
    .bind(local_ids)
    .fetch_all(&mut **transaction)
    .await?;

    // (target_entity, local_id, domain_id, source_entity, external_id) -> rules
    let mut bindings: BTreeMap<(String, Uuid, Uuid, String, String), BTreeMap<RuleKey, RuleClaim>> =
        BTreeMap::new();
    let mut entity_mapping_ids = BTreeSet::new();
    for row in &binding_rows {
        let key = (
            row.try_get::<String, _>("target_entity")?,
            row.try_get::<Uuid, _>("local_id")?,
            row.try_get::<Uuid, _>("domain_id")?,
            row.try_get::<String, _>("source_entity")?,
            row.try_get::<String, _>("external_id")?,
        );
        let rule_key = RuleKey {
            logical_id: row.try_get("logical_id")?,
            version_id: row.try_get("version_id")?,
        };
        let entity_mapping_id: Uuid = row.try_get("entity_mapping_id")?;
        let mapping_target_entity: String = row.try_get("mapping_target_entity")?;
        let selection: Option<Value> = row.try_get("selection")?;
        let selection = match selection {
            None => SelectionState::Full,
            Some(value) => match serde_json::from_value::<PullSelection>(value) {
                Ok(selection) => SelectionState::Selected(selection),
                Err(_) => SelectionState::Invalid,
            },
        };
        let rule = bindings
            .entry(key)
            .or_default()
            .entry(rule_key)
            .or_insert(RuleClaim {
                selection,
                entity_mappings: BTreeSet::new(),
                target_entities: BTreeSet::new(),
            });
        rule.entity_mappings.insert(entity_mapping_id);
        rule.target_entities.insert(mapping_target_entity);
        entity_mapping_ids.insert(entity_mapping_id);
    }

    let entity_mapping_ids: Vec<Uuid> = entity_mapping_ids.into_iter().collect();
    let field_rows = sqlx::query(
        "SELECT entity_mapping_id, target_field FROM field_mappings \
         WHERE entity_mapping_id = ANY($1::uuid[]) ORDER BY entity_mapping_id, target_field",
    )
    .bind(&entity_mapping_ids)
    .fetch_all(&mut **transaction)
    .await?;
    let mut fields_by_mapping: BTreeMap<Uuid, BTreeSet<String>> = BTreeMap::new();
    for row in field_rows {
        let entity_mapping_id: Uuid = row.try_get("entity_mapping_id")?;
        let target_field: String = row.try_get("target_field")?;
        fields_by_mapping
            .entry(entity_mapping_id)
            .or_default()
            .insert(target_field);
    }

    for ((target_entity, local_id, _, source_entity, external_id), rules) in &bindings {
        claims_by_native
            .entry((target_entity.clone(), *local_id))
            .or_default()
            .extend(rule_claims(
                target_entity,
                source_entity,
                external_id,
                rules,
                &fields_by_mapping,
            ));
    }

    Ok(claims_by_native)
}

/// Observe every other active local-inventory rule bound to a planned native
/// row and hold the plan on a proven overlap or an unknown claim.
///
/// The common case with no second binding is one indexed existence query; the
/// rule/field query runs only after that found a binding. Reads are set-based,
/// never per row. No cross-domain lock is taken, so this cannot form a lock
/// cycle; a concurrent mapping edit is caught by the next plan. The commit-time
/// single-writer gate is unchanged.
pub(super) async fn assess(
    transaction: &mut Transaction<'_, Postgres>,
    current_domain_id: Uuid,
    batch_rows: &[PreparedRow],
    planned: &[super::PlannedRow],
    findings: &mut Vec<Finding>,
    complete: &mut bool,
) -> Result<(), AppError> {
    if planned.is_empty() {
        return Ok(());
    }
    let local_ids: Vec<Uuid> = planned.iter().map(|row| row.local_id).collect();
    let target_entities: Vec<String> = planned.iter().map(|row| row.entity.target_key()).collect();
    let claims_by_native =
        cross_domain_claims(transaction, current_domain_id, &target_entities, &local_ids).await?;
    if claims_by_native.is_empty() {
        return Ok(());
    }

    let prepared: BTreeMap<(&str, &str), &PreparedRow> = batch_rows
        .iter()
        .map(|row| ((row.source_entity.as_str(), row.external_id.as_str()), row))
        .collect();
    for row in planned {
        let Some(prepared) = prepared
            .get(&(row.source_entity.as_str(), row.external_id.as_str()))
            .copied()
        else {
            continue;
        };
        let fields = planned_fields(prepared);
        let claims = claims_by_native
            .get(&(row.entity.target_key(), row.local_id))
            .cloned()
            .unwrap_or_default();
        let verdict = assess_claims(&fields, &claims);
        if verdict.is_disjoint() {
            continue;
        }
        for field in verdict.overlap {
            let mut finding =
                field_finding(prepared, row.local_id, FindingCode::FieldAuthorityOverlap);
            finding.field_path = Some(field.into());
            findings.push(finding);
        }
        if !verdict.unknown.is_empty() {
            *complete = false;
            // One value-free hold on the current visible row. A foreign rule's
            // field names or their hashes are not disclosed; the overlap names
            // above come only from this plan's own authorized fields.
            findings.push(field_finding(
                prepared,
                row.local_id,
                FindingCode::FieldAuthorityHold,
            ));
        }
    }
    Ok(())
}

/// Refuse a new active mapping version that provably overlaps another domain on
/// a native row this source domain already shares.
///
/// This is the early complement to [`assess`], not a second authority: it uses
/// the same closed [`InventoryField`] catalogue and the same
/// [`rule_claims`]/[`assess_claims`] intersection. It evaluates only native rows
/// already bound by this version's source domain for its own
/// `(source_entity, target_entity)` pairs; a row with no such binding is left to
/// the authoritative prewrite/apply gate. Other domains are the only claimants,
/// so a new version of the same rule replaces its own claim without conflicting
/// with itself.
///
/// The row walk is a stable keyset page on the `(target_entity, local_id)`
/// unique index, resuming after the last emitted key until the set is exhausted;
/// there is no total cap and no silent tail skip. A proven overlap stops the walk
/// immediately. Each page is intersected in Rust with the same typed assessment,
/// so a page of bindings and its bounded key arrays are the only DB work per
/// round.
///
/// Only a proven shared field refuses publication. A missing binding, an
/// undecidable selection, an unknown target or an unaddressable field is not an
/// overlap: activation does not promise durable exclusivity, and the strict
/// prewrite check still holds the plan. Known fields stay authoritative when a
/// sibling field is unaddressable. The refusal carries no field, domain,
/// provider, value or source identity.
pub(super) async fn ensure_activation_authority(
    transaction: &mut Transaction<'_, Postgres>,
    source_domain_id: Uuid,
    configuration: &MappingConfiguration,
    entity_mappings: &[EntityMapping],
    field_mappings: &[FieldMapping],
) -> Result<(), AppError> {
    // A push rule writes the remote target through the reverse transform; it
    // owns no local forward-written field.
    if !matches!(&configuration.target, MappingTarget::LocalInventory)
        || configuration.direction == MappingDirection::Push
    {
        return Ok(());
    }

    let mut fields_by_entity: BTreeMap<Uuid, BTreeSet<&str>> = BTreeMap::new();
    for field in field_mappings {
        fields_by_entity
            .entry(field.entity_mapping_id)
            .or_default()
            .insert(field.target_field.as_str());
    }

    // (source_entity, target_entity) -> this version's typed forward claim.
    let mut claims: BTreeMap<(String, String), DeclaredFields> = BTreeMap::new();
    for mapping in entity_mappings.iter().filter(|mapping| mapping.enabled) {
        // A target that is not a native catalogue model cannot be attributed to
        // a native row here; the prewrite check is fail-closed for it.
        let Some(entity) = InventoryEntity::from_target_key(&mapping.target_entity) else {
            continue;
        };
        let declared = forward_written_fields(
            entity,
            fields_by_entity
                .get(&mapping.id)
                .into_iter()
                .flatten()
                .copied(),
        );
        let claim = claims
            .entry((mapping.source_entity.clone(), mapping.target_entity.clone()))
            .or_default();
        claim.fields.extend(declared.fields);
        claim.unaddressable |= declared.unaddressable;
    }
    if claims.is_empty() {
        return Ok(());
    }

    let (source_entities, target_entities): (Vec<String>, Vec<String>) =
        claims.keys().cloned().unzip();

    let mut cursor: Option<(String, Uuid)> = None;
    loop {
        // Bounded to this source domain's own bindings for the candidate's
        // declared pairs, restricted to rows another domain also binds. The
        // caller already holds this domain's advisory lock, so the candidate
        // binding set is stable across pages; another domain's binding may still
        // change mid-walk and is left to the authoritative write gate. The
        // keyset resume makes the whole walk complete without loading the
        // domain's binding table into memory.
        let bound_rows = sqlx::query(
            r#"
            SELECT b.source_entity, b.target_entity, b.local_id, b.external_id
            FROM sync_inventory_binding b
            WHERE b.domain_id = $1
              AND ($4::text IS NULL OR (b.target_entity, b.local_id) > ($4::text, $5::uuid))
              AND EXISTS (
                  SELECT 1
                  FROM unnest($2::text[], $3::text[]) AS pair(source_entity, target_entity)
                  WHERE pair.source_entity = b.source_entity
                    AND pair.target_entity = b.target_entity
              )
              AND EXISTS (
                  SELECT 1
                  FROM sync_inventory_binding other
                  WHERE other.target_entity = b.target_entity
                    AND other.local_id = b.local_id
                    AND other.domain_id <> $1
              )
            ORDER BY b.target_entity, b.local_id
            LIMIT $6
            "#,
        )
        .bind(source_domain_id)
        .bind(&source_entities)
        .bind(&target_entities)
        .bind(cursor.as_ref().map(|(target, _)| target.as_str()))
        .bind(cursor.as_ref().map(|(_, local)| *local))
        .bind(ACTIVATION_PAGE)
        .fetch_all(&mut **transaction)
        .await?;
        let Some(last) = bound_rows.last() else {
            break;
        };
        let last_key = (
            last.try_get::<String, _>("target_entity")?,
            last.try_get::<Uuid, _>("local_id")?,
        );
        let full_page = bound_rows.len() as i64 == ACTIVATION_PAGE;

        let mut native_keys: BTreeSet<(String, Uuid)> = BTreeSet::new();
        for row in &bound_rows {
            native_keys.insert((row.try_get("target_entity")?, row.try_get("local_id")?));
        }
        let foreign_targets: Vec<String> = native_keys
            .iter()
            .map(|(target, _)| target.clone())
            .collect();
        let foreign_locals: Vec<Uuid> = native_keys.iter().map(|(_, local)| *local).collect();
        let foreign_claims = cross_domain_claims(
            transaction,
            source_domain_id,
            &foreign_targets,
            &foreign_locals,
        )
        .await?;

        for row in &bound_rows {
            let source_entity: String = row.try_get("source_entity")?;
            let target_entity: String = row.try_get("target_entity")?;
            let local_id: Uuid = row.try_get("local_id")?;
            let external_id: String = row.try_get("external_id")?;
            if let Some(selection) = &configuration.selection {
                // A row this version excludes cannot write. An undecidable
                // predicate is not proven, so it is left to the prewrite check.
                if selection_scope(selection, &source_entity, &external_id) != Some(true) {
                    continue;
                }
            }
            let Some(claim) = claims.get(&(source_entity, target_entity.clone())) else {
                continue;
            };
            let others = foreign_claims
                .get(&(target_entity, local_id))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            // Known fields are assessed even when a sibling declaration is
            // unaddressable; the unknown part never erases a proven overlap.
            if !assess_claims(&claim.fields, others).overlap.is_empty() {
                return Err(AppError::Conflict(
                    "sync.mapping_field_authority_conflict".into(),
                ));
            }
        }

        cursor = Some(last_key);
        if !full_page {
            break;
        }
    }
    Ok(())
}

/// Serialize activations that could share a native row.
///
/// Field-authority conflicts are keyed by `(target_entity, local_id)`, so two
/// versions can only conflict when they declare the same native target entity.
/// A transaction-scoped advisory lock per declared native target entity is the
/// narrowest bounded serialization key: the catalogue has only entities, never
/// one lock per native row. Locks are taken in sorted order after the caller's
/// domain advisory lock, so activations cannot form a lock cycle.
///
/// The caller keeps READ COMMITTED. The lock wait must not freeze a snapshot
/// before a competing version commits: the guard statements after the wait take
/// a fresh snapshot and see it. A serializable snapshot here would be created by
/// the blocking lock statement itself and would miss that commit.
pub(super) async fn lock_activation_targets(
    transaction: &mut Transaction<'_, Postgres>,
    configuration: &MappingConfiguration,
    entity_mappings: &[EntityMapping],
) -> Result<(), AppError> {
    if !matches!(&configuration.target, MappingTarget::LocalInventory)
        || configuration.direction == MappingDirection::Push
    {
        return Ok(());
    }
    let mut targets: BTreeSet<&str> = BTreeSet::new();
    for mapping in entity_mappings.iter().filter(|mapping| mapping.enabled) {
        if InventoryEntity::from_target_key(&mapping.target_entity).is_some() {
            targets.insert(mapping.target_entity.as_str());
        }
    }
    for target in targets {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("sync.mapping_activation\u{1f}{target}"))
            .execute(&mut **transaction)
            .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::inventory_target_schema::FieldKind;

    fn site_fields(names: &[&str]) -> BTreeSet<InventoryField> {
        names
            .iter()
            .map(|name| InventoryEntity::Site.field(name).expect("catalog field"))
            .collect()
    }

    fn write(names: &[&str]) -> OtherClaim {
        OtherClaim::Writes(site_fields(names))
    }

    #[test]
    fn disjoint_claims_are_controlled() {
        let verdict = assess_claims(
            &site_fields(&["name", "slug"]),
            &[write(&["comments", "status"])],
        );
        assert!(verdict.is_disjoint());
    }

    #[test]
    fn overlapping_claims_name_each_shared_field_once() {
        let verdict = assess_claims(
            &site_fields(&["name", "slug"]),
            &[write(&["name", "status"]), write(&["name"])],
        );
        assert_eq!(verdict.overlap, vec!["name"]);
        assert!(verdict.unknown.is_empty());
    }

    #[test]
    fn unknown_scope_holds_even_without_a_shared_field() {
        let verdict = assess_claims(
            &site_fields(&["name"]),
            &[
                write(&["comments"]),
                OtherClaim::Unknown(UnknownReason::Scope),
            ],
        );
        assert!(verdict.overlap.is_empty());
        assert_eq!(verdict.unknown, vec![UnknownReason::Scope]);
        assert!(!verdict.is_disjoint());
    }

    #[test]
    fn a_proven_exclusion_writes_nothing() {
        let verdict = assess_claims(&site_fields(&["name"]), &[OtherClaim::Excluded]);
        assert!(verdict.is_disjoint());
    }

    #[test]
    fn unsupported_target_and_private_field_are_one_unknown_each() {
        let target = assess_claims(
            &site_fields(&["name"]),
            &[
                OtherClaim::Unknown(UnknownReason::UnsupportedTarget),
                OtherClaim::Unknown(UnknownReason::UnsupportedTarget),
            ],
        );
        assert!(target.overlap.is_empty());
        assert_eq!(target.unknown, vec![UnknownReason::UnsupportedTarget]);

        let private = assess_claims(
            &site_fields(&["name"]),
            &[OtherClaim::Unknown(UnknownReason::Unaddressable)],
        );
        assert!(private.overlap.is_empty());
        assert_eq!(private.unknown, vec![UnknownReason::Unaddressable]);
    }

    #[test]
    fn known_field_and_unaddressable_sibling_are_separate_claims() {
        let entity = InventoryEntity::Site;
        let mapping_id = Uuid::now_v7();
        let rules = BTreeMap::from([(
            RuleKey {
                logical_id: Uuid::now_v7(),
                version_id: 1,
            },
            RuleClaim {
                selection: SelectionState::Full,
                entity_mappings: BTreeSet::from([mapping_id]),
                target_entities: BTreeSet::from([entity.target_key()]),
            },
        )]);
        let fields = BTreeMap::from([(
            mapping_id,
            BTreeSet::from(["name".to_string(), "custom_fields".to_string()]),
        )]);

        let claims = rule_claims(&entity.target_key(), "dcim.sites", "1", &rules, &fields);
        assert!(
            claims
                .iter()
                .any(|claim| matches!(claim, OtherClaim::Writes(fields) if fields.contains(&entity.field("name").unwrap()))),
            "known name must survive the custom_fields sibling: {claims:?}"
        );
        assert!(
            claims.contains(&OtherClaim::Unknown(UnknownReason::Unaddressable)),
            "the unknown part stays a separate claim"
        );
    }

    #[test]
    fn source_kind_does_not_name_the_native_model() {
        assert!(
            InventoryEntity::from_source_key("pve.qemu-vms").is_none(),
            "a PVE source kind is not a NetBox catalogue key"
        );
        assert_eq!(
            InventoryEntity::from_target_key("piping.inventory.virtualmachine"),
            Some(InventoryEntity::VirtualMachine)
        );
        assert!(
            InventoryEntity::from_target_key("piping.inventory.cable_termination").is_none(),
            "a membership target has no native row and stays unsupported"
        );
        assert!(
            InventoryEntity::from_target_key("piping.inventory.tagged_object").is_none(),
            "a membership target has no native row and stays unsupported"
        );
    }

    #[test]
    fn generic_reference_parts_resolve_to_one_catalogue_field() {
        let id = InventoryEntity::MacAddress
            .field("assigned_object")
            .expect("generic reference");
        assert_eq!(id.column(), "assigned_object_id");
        match id.kind() {
            FieldKind::GenericReference { type_column, .. } => {
                assert_eq!(type_column, "assigned_object_type_id");
            }
            _ => panic!("assigned_object must stay one atomic generic reference"),
        }
    }
}
