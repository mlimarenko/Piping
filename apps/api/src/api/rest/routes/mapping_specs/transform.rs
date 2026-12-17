use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use piping_inventory_domain::errors::AppError;
use piping_sync::application::mapping_validator::validate_transform_expression;
use piping_sync::application::{EntityMappingDraft, FieldMappingDraft, MappingConfigurationDraft};
use piping_sync::domain::inventory_selection::PullSelection;
use piping_sync::domain::transform::can_render_calendar_date;
use piping_sync::domain::{AbsencePolicy, FieldMapping, MappingRef, MappingTarget};
use piping_sync::infrastructure::persistence::MappingConfigDocument;

// Shared with the rest of the `mapping_specs` subtree via `super::transform`.
pub(super) use crate::api::rest::routes::validation::parse_uuid;

pub(super) fn format_mapping_configuration_id(logical_id: Uuid, version_id: i32) -> String {
    MappingRef {
        logical_id,
        version_id,
    }
    .to_wire()
}

pub(super) fn parse_mapping_configuration_id(id: &str) -> Result<(Uuid, i32), AppError> {
    let reference = MappingRef::parse(id)?;
    Ok((reference.logical_id, reference.version_id))
}

fn object_field<'a>(map: &'a Map<String, Value>, key: &str) -> Result<&'a Value, AppError> {
    map.get(key)
        .ok_or_else(|| AppError::Validation(format!("{key} is required")))
}

fn string_field(map: &Map<String, Value>, key: &str) -> Result<String, AppError> {
    object_field(map, key)?
        .as_str()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::Validation(format!("{key} must be a non-empty string")))
}

fn optional_string_field(map: &Map<String, Value>, key: &str) -> Option<String> {
    map.get(key)
        .and_then(Value::as_str)
        .map(|value| value.trim().to_string())
}

fn nullable_string_patch(
    map: &Map<String, Value>,
    key: &str,
    current: Option<String>,
) -> Option<String> {
    match map.get(key) {
        Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.trim().to_string()),
        _ => current,
    }
}

fn uuid_field(map: &Map<String, Value>, key: &str) -> Result<Uuid, AppError> {
    let value = string_field(map, key)?;
    parse_uuid(&value, key)
}

fn optional_uuid_field(map: &Map<String, Value>, key: &str) -> Result<Option<Uuid>, AppError> {
    match optional_string_field(map, key) {
        Some(value) if !value.is_empty() => parse_uuid(&value, key).map(Some),
        _ => Ok(None),
    }
}

fn check_source_identity(map: &Map<String, Value>, source: Uuid) -> Result<(), AppError> {
    for key in ["provider_id", "source_provider_id"] {
        if map.contains_key(key) && uuid_field(map, key)? != source {
            return Err(AppError::Validation("sync.mapping_source_mismatch".into()));
        }
    }
    Ok(())
}

fn field_arg(path: Option<&Value>) -> Value {
    json!({ "field": path.and_then(Value::as_str).unwrap_or_default() })
}

pub(super) fn transform_operator_name(expression: &Value) -> Option<&str> {
    expression.as_object().and_then(|map| {
        map.get("op")
            .or_else(|| map.get("operator"))
            .and_then(Value::as_str)
    })
}

fn normalize_sync_transform_to_domain(expression: Value) -> Result<Value, AppError> {
    let Some(map) = expression.as_object() else {
        return Ok(expression);
    };
    if map.contains_key("canonical_json") {
        return decode_opaque_transform(map);
    }
    if map.contains_key("op") {
        return Ok(expression);
    }

    let Some(op) = map.get("operator").and_then(Value::as_str) else {
        return Ok(expression);
    };
    let args = map
        .get("args")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let domain_args = match op {
        "identity" | "trim" | "lower" | "upper" | "mac_normalize" | "ipv4_prefix_canonical" => {
            vec![field_arg(args.get("field"))]
        }
        "literal" => {
            let value = args.get("value").cloned().unwrap_or(Value::Null);
            // The editor's declared type must agree with the JSON value: a
            // number typed as text (or the reverse) is refused here rather than
            // silently stored under the wrong type.
            if let Some(declared) = args.get("value_type").and_then(Value::as_str) {
                let matches = match declared {
                    "string" => value.is_string(),
                    "number" => value.is_number(),
                    "boolean" => value.is_boolean(),
                    "null" => value.is_null(),
                    _ => false,
                };
                if !matches {
                    return Err(AppError::Validation(
                        "literal: value does not match value_type".to_string(),
                    ));
                }
            }
            vec![value]
        }
        "concat" => concat_domain_args(&args)?,
        "coerce" => vec![
            field_arg(args.get("field")),
            Value::String(
                args.get("to")
                    .and_then(Value::as_str)
                    .map(|value| if value == "float" { "number" } else { value })
                    .unwrap_or("string")
                    .to_string(),
            ),
        ],
        "split_index" => vec![
            field_arg(args.get("field")),
            args.get("separator")
                .cloned()
                .unwrap_or_else(|| Value::String("-".to_string())),
            args.get("index").cloned().unwrap_or_else(|| json!(0)),
        ],
        "lookup" => {
            // The typed form cannot represent an empty key path; refuse it here
            // instead of storing a lookup the editor must later read as opaque.
            let key = args.get("key_field").or_else(|| args.get("field"));
            if !key.and_then(Value::as_str).is_some_and(has_field_segment) {
                return Err(AppError::Validation(
                    "lookup: key_field must be a non-empty field path".to_string(),
                ));
            }
            let rows = args
                .get("table")
                .and_then(Value::as_array)
                .ok_or_else(|| AppError::Validation("lookup: table must be an array".into()))?;
            let mut table = Map::new();
            for row in rows {
                let from = row.get("from").and_then(Value::as_str).ok_or_else(|| {
                    AppError::Validation("lookup: table row requires a text key".to_string())
                })?;
                let to = row.get("to").and_then(Value::as_str).ok_or_else(|| {
                    AppError::Validation(
                        "lookup: table values must be text; save a non-text value as a read-only expression"
                            .to_string(),
                    )
                })?;
                table.insert(from.to_string(), Value::String(to.to_string()));
            }
            vec![Value::Object(table), field_arg(key)]
        }
        "template" => {
            let mut out = vec![
                args.get("pattern")
                    .cloned()
                    .unwrap_or_else(|| Value::String(String::new())),
            ];
            if let Some(vars) = args.get("vars").and_then(Value::as_object) {
                for (name, field) in vars {
                    out.push(json!({
                        "name": name,
                        "value": field_arg(Some(field)),
                    }));
                }
            }
            out
        }
        "dereference" => vec![
            field_arg(args.get("fk_field").or_else(|| args.get("field"))),
            args.get("target_attr")
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
        ],
        "date_format" => {
            let field = args
                .get("field")
                .and_then(Value::as_str)
                .filter(|path| has_field_segment(path));
            let format = |key: &str| {
                args.get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
            };
            match (field, format("fmt_in"), format("fmt_out")) {
                (Some(path), Some(input), Some(output)) if args.len() == 3 => {
                    for (slot, mask) in [("fmt_in", input), ("fmt_out", output)] {
                        if !can_render_calendar_date(mask) {
                            return Err(AppError::Validation(format!(
                                "date_format {slot} must be a calendar date format"
                            )));
                        }
                    }
                    vec![json!({"field": path}), json!(input), json!(output)]
                }
                _ => {
                    return Err(AppError::Validation(
                        "date_format requires field, fmt_in and fmt_out".into(),
                    ));
                }
            }
        }
        "tags_merge" => vec![
            field_arg(args.get("field_a")),
            field_arg(args.get("field_b")),
        ],
        _ => map
            .get("args")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    };

    Ok(json!({ "op": op, "args": domain_args }))
}

/// Parse named slots once so duplicate `op` or `args` are rejected while
/// validator-accepted expression metadata survives a sibling edit.
#[derive(Deserialize)]
struct CanonicalExpression {
    op: String,
    args: Vec<Value>,
    #[serde(flatten)]
    metadata: Map<String, Value>,
}

fn decode_opaque_transform(map: &Map<String, Value>) -> Result<Value, AppError> {
    let invalid = || AppError::Validation("invalid opaque expression".into());
    if map.len() != 2 {
        return Err(invalid());
    }
    let text = map
        .get("canonical_json")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let canonical: CanonicalExpression = serde_json::from_str(text).map_err(|_| invalid())?;
    if map.get("operator").and_then(Value::as_str) != Some(canonical.op.as_str())
        || (canonical.op == "lookup" && !canonical.args.first().is_some_and(Value::is_object))
    {
        return Err(invalid());
    }
    let mut domain = canonical.metadata;
    domain.insert("op".into(), Value::String(canonical.op));
    domain.insert("args".into(), Value::Array(canonical.args));
    let expression = Value::Object(domain);
    let mut errors = Vec::new();
    validate_transform_expression("expression", &expression, &mut errors, true);
    if !errors.is_empty() || editable_transform(&expression).is_some() {
        return Err(invalid());
    }
    Ok(expression)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConcatOperand {
    kind: ConcatOperandKind,
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ConcatOperandKind {
    Field,
    Literal,
}

/// `resolve_field_path` skips empty segments, so a path like `"."` selects the
/// whole record instead of a field.
fn has_field_segment(path: &str) -> bool {
    path.split('.').any(|segment| !segment.trim().is_empty())
}

fn concat_domain_args(args: &Map<String, Value>) -> Result<Vec<Value>, AppError> {
    if args
        .keys()
        .any(|key| !matches!(key.as_str(), "operands" | "sep"))
    {
        return Err(AppError::Validation("concat: unknown argument".into()));
    }
    let operands = args
        .get("operands")
        .ok_or_else(|| AppError::Validation("concat: missing operands".into()))?;
    let operands = Vec::<ConcatOperand>::deserialize(operands)
        .map_err(|error| AppError::Validation(format!("concat: {error}")))?;
    if operands.len() < 2 {
        return Err(AppError::Validation(
            "concat: expected at least 2 operands".into(),
        ));
    }
    let mut domain_args = Vec::with_capacity(operands.len() + 1);
    for operand in operands {
        domain_args.push(match operand.kind {
            ConcatOperandKind::Field if has_field_segment(&operand.value) => {
                json!({ "field": operand.value })
            }
            ConcatOperandKind::Field => {
                return Err(AppError::Validation("concat: empty field path".into()));
            }
            ConcatOperandKind::Literal => json!({ "literal": operand.value }),
        });
    }
    if let Some(separator) = args.get("sep") {
        let text = separator
            .as_str()
            .ok_or_else(|| AppError::Validation("concat: separator must be a string".into()))?;
        domain_args.push(json!({ "sep": text }));
    }
    Ok(domain_args)
}

fn normalize_entity_mappings_transforms(mut value: Value) -> Result<Value, AppError> {
    let Value::Array(entities) = &mut value else {
        return Ok(value);
    };

    for entity in entities {
        let Some(entity_map) = entity.as_object_mut() else {
            continue;
        };
        let Some(fields) = entity_map
            .get_mut("field_mappings")
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for field in fields {
            let Some(field_map) = field.as_object_mut() else {
                continue;
            };
            if let Some(forward) = field_map.remove("forward_transform") {
                field_map.insert(
                    "forward_transform".to_string(),
                    normalize_sync_transform_to_domain(forward)?,
                );
            }
            if let Some(reverse) = field_map.remove("reverse_transform") {
                let reverse = if reverse.is_null() {
                    reverse
                } else {
                    normalize_sync_transform_to_domain(reverse)?
                };
                field_map.insert("reverse_transform".to_string(), reverse);
            }
        }
    }

    Ok(value)
}

pub(super) fn entity_drafts_from_value(value: Value) -> Result<Vec<EntityMappingDraft>, AppError> {
    serde_json::from_value(normalize_entity_mappings_transforms(value)?)
        .map_err(|error| AppError::Validation(format!("invalid entity_mappings: {error}")))
}

/// Preview and persistence evaluate the same normalized editor expressions.
pub(super) fn draft_from_mapping_config_value(
    value: Value,
) -> Result<MappingConfigurationDraft, AppError> {
    let Value::Object(mut map) = value else {
        return Err(AppError::Validation(
            "mapping_config must be a JSON object".to_string(),
        ));
    };
    if let Some(entity_mappings) = map.remove("entity_mappings") {
        map.insert(
            "entity_mappings".to_string(),
            normalize_entity_mappings_transforms(entity_mappings)?,
        );
    }
    serde_json::from_value(Value::Object(map))
        .map_err(|error| AppError::Validation(format!("invalid mapping_config: {error}")))
}

pub(super) fn create_draft_from_sync_payload(
    payload: Value,
) -> Result<(Uuid, MappingConfigurationDraft), AppError> {
    let Value::Object(map) = payload else {
        return Err(AppError::Validation(
            "mapping configuration create body must be a JSON object".to_string(),
        ));
    };

    let provider_id = uuid_field(&map, "provider_id")?;
    let logical_id = optional_uuid_field(&map, "logical_id")?.unwrap_or_else(Uuid::now_v7);
    check_source_identity(&map, provider_id)?;
    let target = mapping_target_from_payload(&map)?;
    let entity_mappings = entity_drafts_from_value(
        map.get("entity_mappings")
            .cloned()
            .unwrap_or_else(|| json!([])),
    )?;

    Ok((
        logical_id,
        MappingConfigurationDraft {
            name: string_field(&map, "name")?,
            description: optional_string_field(&map, "description"),
            source_provider_id: provider_id,
            target,
            direction: string_field(&map, "direction")?,
            conflict_mode: string_field(&map, "conflict_mode")?,
            absence_policy: absence_policy_from_payload(&map)?.unwrap_or_default(),
            selection: selection_from_payload(&map, None)?,
            entity_mappings,
        },
    ))
}

/// Resolve the wire `selection` against the current value.
///
/// A missing key keeps `current`, so a patch that edits unrelated fields never
/// changes the stored selection; an explicit `null` means the full rule.
fn selection_from_payload(
    map: &Map<String, Value>,
    current: Option<PullSelection>,
) -> Result<Option<PullSelection>, AppError> {
    match map.get("selection") {
        None => Ok(current),
        Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone())
            .map(Some)
            .map_err(|error| AppError::Validation(format!("invalid selection: {error}"))),
    }
}

fn absence_policy_from_payload(
    map: &Map<String, Value>,
) -> Result<Option<AbsencePolicy>, AppError> {
    map.get("absence_policy")
        .map(|value| {
            serde_json::from_value(value.clone())
                .map_err(|error| AppError::Validation(format!("invalid absence_policy: {error}")))
        })
        .transpose()
}

/// Parse the required `target` object from a sync mapping-configuration
/// payload. A missing target is rejected: there is no implicit default.
fn mapping_target_from_payload(map: &Map<String, Value>) -> Result<MappingTarget, AppError> {
    let value = map.get("target").ok_or_else(|| {
        AppError::Validation("mapping configuration requires an explicit target".to_string())
    })?;
    serde_json::from_value(value.clone())
        .map_err(|error| AppError::Validation(format!("invalid target: {error}")))
}

fn document_to_draft(document: &MappingConfigDocument) -> MappingConfigurationDraft {
    let mut fields_by_entity: HashMap<Uuid, Vec<&FieldMapping>> = HashMap::new();
    for field in &document.field_mappings {
        fields_by_entity
            .entry(field.entity_mapping_id)
            .or_default()
            .push(field);
    }

    let entity_mappings = document
        .entity_mappings
        .iter()
        .map(|entity| EntityMappingDraft {
            source_entity: entity.source_entity.clone(),
            target_entity: entity.target_entity.clone(),
            enabled: entity.enabled,
            field_mappings: fields_by_entity
                .get(&entity.id)
                .into_iter()
                .flat_map(|fields| fields.iter().copied())
                .map(|field| FieldMappingDraft {
                    source_field: field.source_field.clone(),
                    target_field: field.target_field.clone(),
                    forward_transform: field.forward_transform_json.clone(),
                    reverse_transform: field.reverse_transform_json.clone(),
                    round_trip_critical: field.round_trip_critical,
                })
                .collect(),
        })
        .collect();

    MappingConfigurationDraft {
        name: document.name.clone(),
        description: document.description.clone(),
        source_provider_id: document.source_provider_id,
        target: document.target.clone(),
        direction: document.direction.as_str().to_string(),
        conflict_mode: document.conflict_mode.as_str().to_string(),
        absence_policy: document.absence_policy,
        selection: document.selection.clone(),
        entity_mappings,
    }
}

pub(super) fn patch_draft_from_sync_payload(
    payload: Value,
    document: &MappingConfigDocument,
) -> Result<MappingConfigurationDraft, AppError> {
    let Value::Object(map) = payload else {
        return Err(AppError::Validation(
            "mapping configuration patch body must be a JSON object".to_string(),
        ));
    };

    check_source_identity(&map, document.source_provider_id)?;
    let current = document_to_draft(document);
    let entity_mappings = match map.get("entity_mappings") {
        Some(value) => entity_drafts_from_value(value.clone())?,
        None => current.entity_mappings,
    };

    Ok(MappingConfigurationDraft {
        name: optional_string_field(&map, "name").unwrap_or(current.name),
        description: nullable_string_patch(&map, "description", current.description),
        source_provider_id: document.source_provider_id,
        target: document.target.clone(),
        direction: optional_string_field(&map, "direction").unwrap_or(current.direction),
        conflict_mode: map
            .get("conflict_mode")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or(current.conflict_mode),
        absence_policy: absence_policy_from_payload(&map)?.unwrap_or(current.absence_policy),
        selection: selection_from_payload(&map, current.selection)?,
        entity_mappings,
    })
}

/// The literal form can show a number exactly only when its JSON token survives
/// the form's JS number. Integers beyond the safe range and fractional tokens
/// that round are saved as opaque expressions instead of a wrong display.
fn editor_number_exact(number: &serde_json::Number) -> bool {
    if let Some(integer) = number.as_i64() {
        return integer.unsigned_abs() <= 9_007_199_254_740_991;
    }
    if let Some(integer) = number.as_u64() {
        return integer <= 9_007_199_254_740_991;
    }
    let Some(float) = number.as_f64() else {
        return false;
    };
    serde_json::Number::from_f64(float)
        .map(|round| round.to_string() == number.to_string())
        .unwrap_or(false)
}

/// The lookup form is text→text: any other table value, an extra key-arg field
/// or a malformed argument list is saved as an opaque expression.
fn lookup_editor_args(args: &[Value]) -> Option<Value> {
    if args.len() != 2 {
        return None;
    }
    let table = args[0].as_object()?;
    if table.values().any(|value| !value.is_string()) {
        return None;
    }
    let key = args[1].as_object()?;
    if key.len() != 1 {
        return None;
    }
    let path = key.get("field")?.as_str()?;
    if !has_field_segment(path) {
        return None;
    }
    Some(json!({
        "key_field": path,
        "table": table.iter().map(|(from, to)| json!({ "from": from, "to": to })).collect::<Vec<_>>(),
    }))
}

fn editor_field_path(arg: Option<&Value>) -> Option<&str> {
    arg?.get("field")?.as_str().filter(|s| has_field_segment(s))
}

fn sync_transform_from_domain(expression: &Value) -> Value {
    let Some(op) = expression.get("op").and_then(Value::as_str) else {
        return expression.clone();
    };
    editable_transform(expression)
        .unwrap_or_else(|| json!({ "operator": op, "canonical_json": expression.to_string() }))
}

/// An unrelated field edit sends the form back through the same decoder.
/// A projection that cannot reconstruct the stored expression is read-only.
fn editable_transform(expression: &Value) -> Option<Value> {
    let map = expression.as_object()?;
    if map.len() != 2 {
        return None;
    }
    let op = map.get("op")?.as_str()?;
    let args = map.get("args")?.as_array()?;
    let args_value = match op {
        "identity" | "trim" | "lower" | "upper" | "mac_normalize" | "ipv4_prefix_canonical" => {
            json!({ "field": editor_field_path(args.first())? })
        }
        "literal" => {
            let value = args.first()?;
            let value_type = match value {
                Value::String(_) => "string",
                Value::Number(n) if editor_number_exact(n) => "number",
                Value::Bool(_) => "boolean",
                Value::Null => "null",
                _ => return None,
            };
            json!({ "value": value, "value_type": value_type })
        }
        "concat" => concat_editor_args(args)?,
        "coerce" => json!({
            "field": editor_field_path(args.first())?,
            "to": args.get(1)?.as_str()?,
        }),
        "split_index" => json!({
            "field": editor_field_path(args.first())?,
            "separator": args.get(1)?.as_str()?,
            "index": args.get(2)?.as_number().filter(|n| n.is_u64() && editor_number_exact(n))?,
        }),
        "lookup" => lookup_editor_args(args)?,
        "template" => {
            let mut vars = Map::new();
            for arg in args.iter().skip(1) {
                let name = arg.get("name")?.as_str()?;
                let path = editor_field_path(arg.get("value"))?;
                vars.insert(name.into(), Value::String(path.into()));
            }
            json!({
                "pattern": args.first()?.as_str()?,
                "vars": Value::Object(vars),
            })
        }
        "dereference" => json!({
            "fk_field": editor_field_path(args.first())?,
            "target_attr": args.get(1)?.as_str()?,
        }),
        "date_format" => json!({
            "field": editor_field_path(args.first())?,
            "fmt_in": args.get(1)?.as_str()?,
            "fmt_out": args.get(2)?.as_str()?,
        }),
        "tags_merge" => json!({
            "field_a": editor_field_path(args.first())?,
            "field_b": editor_field_path(args.get(1))?,
        }),
        _ => return None,
    };

    let editor = json!({ "operator": op, "args": args_value });
    (normalize_sync_transform_to_domain(editor.clone())
        .ok()
        .as_ref()
        == Some(expression))
    .then_some(editor)
}

/// A saved part without an exact editor representation remains in domain form.
fn concat_editor_args(args: &[Value]) -> Option<Value> {
    let mut operands = Vec::with_capacity(args.len());
    let mut result = Map::new();
    for (index, part) in args.iter().enumerate() {
        let node = part.as_object()?;
        if node.len() != 1 {
            return None;
        }
        let (key, value) = node.iter().next()?;
        let text = value.as_str()?;
        match key.as_str() {
            "sep" if index + 1 == args.len() => {
                result.insert(key.clone(), value.clone());
            }
            "literal" => operands.push(json!({ "kind": "literal", "value": text })),
            "field" if has_field_segment(text) => {
                operands.push(json!({ "kind": "field", "value": text }))
            }
            _ => return None,
        }
    }
    if operands.len() < 2 {
        return None;
    }
    result.insert("operands".into(), Value::Array(operands));
    Some(Value::Object(result))
}

pub(super) fn sync_entity_mappings(document: &MappingConfigDocument) -> Vec<Value> {
    let mut fields_by_entity: HashMap<Uuid, Vec<&FieldMapping>> = HashMap::new();
    for field in &document.field_mappings {
        fields_by_entity
            .entry(field.entity_mapping_id)
            .or_default()
            .push(field);
    }

    document
        .entity_mappings
        .iter()
        .map(|entity| {
            let field_mappings = fields_by_entity
                .get(&entity.id)
                .into_iter()
                .flat_map(|fields| fields.iter().copied())
                .map(|field| {
                    json!({
                        "id": field.id.to_string(),
                        "source_field": field.source_field,
                        "target_field": field.target_field,
                        "enabled": true,
                        "forward_transform": sync_transform_from_domain(&field.forward_transform_json),
                        "reverse_transform": field.reverse_transform_json.as_ref().map(sync_transform_from_domain),
                        "round_trip_critical": field.round_trip_critical,
                    })
                })
                .collect::<Vec<_>>();
            json!({
                "id": entity.id.to_string(),
                "source_entity": entity.source_entity,
                "target_entity": entity.target_entity,
                "enabled": entity.enabled,
                "field_mappings": field_mappings,
            })
        })
        .collect()
}

pub(super) fn sync_mapping_configuration_response(
    document: &MappingConfigDocument,
    is_latest: bool,
) -> super::SyncMappingConfigurationResponse {
    let reference = document.reference;
    super::SyncMappingConfigurationResponse {
        id: format_mapping_configuration_id(reference.logical_id, reference.version_id),
        logical_id: reference.logical_id.to_string(),
        name: document.name.clone(),
        version: reference.version_id,
        version_id: reference.version_id,
        is_latest,
        provider_id: document.source_provider_id.to_string(),
        source_provider_id: document.source_provider_id.to_string(),
        target: document.target.clone(),
        status: document.status.as_str().to_string(),
        direction: document.direction.as_str().to_string(),
        conflict_mode: document.conflict_mode.as_str().to_string(),
        absence_policy: document.absence_policy,
        selection: document.selection.clone(),
        entity_mappings: sync_entity_mappings(document),
        created_at: document.created_at.to_rfc3339(),
        created_by: document.created_by.map(|id| id.to_string()),
        retired_at: document.retired_at.map(|ts| ts.to_rfc3339()),
        in_flight_job_count: 0,
        in_flight_job_id: None,
    }
}

#[cfg(test)]
mod mapping_payload_tests {
    use super::*;
    use piping_sync::application::validate_mapping_configuration;
    use piping_sync::domain::{
        ConflictMode, EntityMapping, MappingConfigurationStatus, MappingDirection,
        TransformDirection, evaluate_expression,
    };

    #[test]
    fn pve_guest_mapping_uses_configured_values_and_holds_missing_vcpus() {
        let template: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/pve_guest_mapping.json"
        ))
        .unwrap();
        for (kind, name, vcpus, memory) in [
            ("pve.qemu-vms", "pve-qemu-fixture", 2, 1536),
            ("pve.lxc-containers", "pve-lxc-fixture", 1, 512),
        ] {
            let mut config = template.clone();
            config["entity_mappings"][0]["source_entity"] = json!(kind);
            let draft = draft_from_mapping_config_value(config).unwrap();
            assert!(
                validate_mapping_configuration(&draft)
                    .iter()
                    .all(|finding| !finding.is_error())
            );
            let fields = &draft.entity_mappings[0].field_mappings;
            let project = |sample: &Value| -> Map<String, Value> {
                fields
                    .iter()
                    .filter_map(|field| {
                        evaluate_expression(
                            &field.forward_transform,
                            sample,
                            TransformDirection::Forward,
                        )
                        .ok()
                        .map(|value| (field.target_field.clone(), value))
                    })
                    .collect()
            };
            let mut sample = json!({
                "name": name,
                "configured_vcpus": vcpus,
                "configured_memory_mib": memory,
                "observed_cpu_ratio": 0,
                "observed_mem_bytes": 0
            });
            let expected = json!({"name": name, "vcpus": vcpus, "memory": memory});
            assert_eq!(Value::Object(project(&sample)), expected);
            sample["observed_cpu_ratio"] = json!(0.95);
            sample["observed_mem_bytes"] = json!(987654321);
            assert_eq!(Value::Object(project(&sample)), expected);
            sample.as_object_mut().unwrap().remove("configured_vcpus");
            let vcpu = fields
                .iter()
                .find(|field| field.target_field == "vcpus")
                .unwrap();
            assert!(
                evaluate_expression(
                    &vcpu.forward_transform,
                    &sample,
                    TransformDirection::Forward
                )
                .is_err()
            );
            assert_eq!(
                Value::Object(project(&sample)),
                json!({"name": name, "memory": memory})
            );
        }
    }

    fn mapping_document() -> MappingConfigDocument {
        let provider = Uuid::now_v7();
        MappingConfigDocument {
            reference: MappingRef::new(Uuid::now_v7(), 1),
            name: "test".into(),
            description: None,
            source_provider_id: provider,
            source_domain_id: provider,
            target: MappingTarget::LocalInventory,
            status: MappingConfigurationStatus::Active,
            direction: MappingDirection::Pull,
            conflict_mode: ConflictMode::SourceWins,
            absence_policy: AbsencePolicy::RetainAndReport,
            selection: None,
            created_by: None,
            created_at: chrono::Utc::now(),
            retired_at: None,
            entity_mappings: vec![],
            field_mappings: vec![],
        }
    }

    #[test]
    fn editor_date_format_preserves_both_formats_and_both_directions() {
        let saved = json!({"op":"date_format","args":[{"field":"d"},"%Y-%m-%d","%d.%m.%Y"]});
        let wire = sync_transform_from_domain(&saved);
        assert_eq!(
            wire,
            json!({"operator":"date_format","args":{
                "field":"d","fmt_in":"%Y-%m-%d","fmt_out":"%d.%m.%Y"
            }})
        );
        let decoded = normalize_sync_transform_to_domain(wire).unwrap();
        assert_eq!(decoded, saved);
        for (direction, input, output) in [
            (TransformDirection::Forward, "2026-12-03", "03.12.2026"),
            (TransformDirection::Reverse, "03.12.2026", "2026-12-03"),
        ] {
            assert_eq!(
                evaluate_expression(&decoded, &json!({"d":input}), direction).unwrap(),
                json!(output)
            );
        }
        for args in [
            json!({"field":"d","format":"%d.%m.%Y"}),
            json!({"field":"d","fmt_in":"%Y-%m-%d"}),
            json!({"field":"d","fmt_in":"%Y-%m-%d","fmt_out":""}),
            json!({"fmt_in":"%Y-%m-%d","fmt_out":"%d.%m.%Y"}),
        ] {
            assert!(
                normalize_sync_transform_to_domain(json!({"operator":"date_format","args":args}))
                    .is_err()
            );
        }
    }

    #[test]
    fn editor_date_format_refuses_non_calendar_masks_but_preserves_stored_expressions() {
        for (input, output, slot, direction) in [
            ("%F", "%T", "fmt_out", TransformDirection::Forward),
            ("%T", "%F", "fmt_in", TransformDirection::Reverse),
        ] {
            let typed = json!({"operator":"date_format","args":{"field":"d","fmt_in":input,"fmt_out":output}});
            assert!(
                matches!(normalize_sync_transform_to_domain(typed), Err(AppError::Validation(e)) if e.contains(slot))
            );

            let stored = json!({"op":"date_format","args":[{"field":"d"},input,output]});
            let wire = sync_transform_from_domain(&stored);
            assert_eq!(wire["canonical_json"], stored.to_string());
            let decoded = normalize_sync_transform_to_domain(wire).unwrap();
            assert_eq!(decoded, stored);
            assert!(matches!(
                evaluate_expression(&decoded, &json!({"d":"2026-12-03"}), direction),
                Err(AppError::Validation(e)) if e.contains("calendar date")
            ));
        }
    }

    #[test]
    fn editor_preserves_nested_operands_and_literal_template_bindings() {
        let sample = json!({"d":" 2026-12-03 ", "name":"rack"});
        for (saved, expected) in [
            (
                json!({"op":"date_format","args":[{"op":"trim","args":[{"field":"d"}]},"%Y-%m-%d","%d.%m.%Y"]}),
                "03.12.2026",
            ),
            (
                json!({"op":"template","args":["{tag}-{v}",{"name":"tag","value":{"literal":"eu"}},{"name":"v","value":{"field":"name"}}]}),
                "eu-rack",
            ),
            (
                json!({"op":"split_index","args":[{"field":"name"},"-",9007199254740993_u64]}),
                "",
            ),
        ] {
            let wire = sync_transform_from_domain(&saved);
            assert_eq!(wire["canonical_json"], saved.to_string());
            let decoded = normalize_sync_transform_to_domain(wire).unwrap();
            assert_eq!(decoded, saved);
            assert_eq!(
                evaluate_expression(&decoded, &sample, TransformDirection::Forward).unwrap(),
                json!(expected)
            );
        }
    }

    #[test]
    fn sync_entity_mappings_and_patch_keep_authored_round_trip_critical() {
        let mut document = mapping_document();
        let entity_id = Uuid::now_v7();
        document.entity_mappings = vec![EntityMapping {
            id: entity_id,
            mapping_config_logical_id: document.reference.logical_id,
            mapping_config_version_id: document.reference.version_id,
            source_entity: "dcim.device".into(),
            target_entity: "device".into(),
            enabled: true,
            created_at: chrono::Utc::now(),
        }];
        let field = |source: &str, critical: bool| FieldMapping {
            id: Uuid::now_v7(),
            entity_mapping_id: entity_id,
            source_field: source.into(),
            target_field: source.into(),
            forward_transform_json: json!({
                "op": "identity",
                "args": [{ "field": source }],
            }),
            reverse_transform_json: None,
            round_trip_critical: critical,
            created_at: chrono::Utc::now(),
        };
        document.field_mappings = vec![field("name", true), field("status", false)];

        let mut wire = sync_entity_mappings(&document);
        let fields = wire[0]["field_mappings"].as_array().unwrap();
        assert_eq!(fields[0]["round_trip_critical"], json!(true));
        assert_eq!(fields[1]["round_trip_critical"], json!(false));

        // The editor changes only the sibling transform; the authored flag must
        // come back through the same patch decoder instead of defaulting false.
        wire[0]["field_mappings"][0]["forward_transform"] =
            json!({ "operator": "trim", "args": { "field": "name" } });
        let patched =
            patch_draft_from_sync_payload(json!({ "entity_mappings": wire }), &document).unwrap();
        let patched_fields = &patched.entity_mappings[0].field_mappings;
        assert!(patched_fields[0].round_trip_critical);
        assert!(!patched_fields[1].round_trip_critical);
        assert_eq!(
            patched_fields[0].forward_transform,
            json!({ "op": "trim", "args": [{ "field": "name" }] })
        );
    }

    #[test]
    fn sync_create_and_patch_reject_a_different_source() {
        let document = mapping_document();
        let other = Uuid::now_v7();
        let create = json!({
            "provider_id": document.source_provider_id, "source_provider_id": other,
            "name": "Rule", "target": document.target, "direction": "pull", "conflict_mode": "source_wins",
        });
        assert!(
            matches!(create_draft_from_sync_payload(create), Err(AppError::Validation(ref reason)) if reason == "sync.mapping_source_mismatch")
        );
        for key in ["provider_id", "source_provider_id"] {
            assert!(
                matches!(patch_draft_from_sync_payload(json!({(key): other, "name": "Changed"}), &document), Err(AppError::Validation(ref reason)) if reason == "sync.mapping_source_mismatch")
            );
        }
    }

    #[test]
    fn policy_defaults_rejects_unknown_and_survives_patch_and_digest() {
        let document = mapping_document();
        let payload = json!({"provider_id": document.source_provider_id, "name":"test", "target": document.target,
            "direction":"pull", "conflict_mode":"source_wins"});
        let (_, draft) = create_draft_from_sync_payload(payload.clone()).unwrap();
        assert_eq!(draft.absence_policy, AbsencePolicy::RetainAndReport);
        let mut invalid = payload;
        invalid["absence_policy"] = json!("unknown");
        assert!(create_draft_from_sync_payload(invalid).is_err());
        assert!(patch_draft_from_sync_payload(json!({"absence_policy": null}), &document).is_err());
        let mut destructive = document.clone();
        destructive.absence_policy = AbsencePolicy::DeleteSourceOwned;
        assert_eq!(
            patch_draft_from_sync_payload(json!({"name":"edit"}), &destructive)
                .unwrap()
                .absence_policy,
            AbsencePolicy::DeleteSourceOwned
        );
        assert_ne!(document.content_digest(), destructive.content_digest());
        assert_eq!(
            sync_mapping_configuration_response(&destructive, true).absence_policy,
            AbsencePolicy::DeleteSourceOwned
        );
        let decoded: MappingConfigDocument =
            serde_json::from_value(serde_json::to_value(&destructive).unwrap()).unwrap();
        assert_eq!(decoded.absence_policy, AbsencePolicy::DeleteSourceOwned);
    }

    #[test]
    fn patch_keeps_saved_selection_unless_wire_null_is_explicit() {
        let mut document = mapping_document();
        document.selection = Some(
            serde_json::from_value(json!({
                "filters": { "virtualization.virtual-machines": { "include_ids": ["vm-1"] } }
            }))
            .unwrap(),
        );
        let renamed = patch_draft_from_sync_payload(json!({"name": "renamed"}), &document).unwrap();
        assert_eq!(renamed.name, "renamed");
        assert_eq!(renamed.selection, document.selection);
        let cleared = patch_draft_from_sync_payload(json!({"selection": null}), &document).unwrap();
        assert!(cleared.selection.is_none());
    }

    #[test]
    fn preview_decodes_editor_transforms_into_domain_expressions() {
        let provider = Uuid::now_v7();
        let mapping_config = json!({
            "name": "Device name mapping",
            "source_provider_id": provider,
            "target": { "kind": "local_inventory" },
            "direction": "pull",
            "conflict_mode": "source_wins",
            "entity_mappings": [{
                "source_entity": "dcim.device",
                "target_entity": "device",
                "field_mappings": [
                    {
                        "source_field": "name",
                        "target_field": "name",
                        "forward_transform": { "operator": "trim", "args": { "field": "name" } },
                        "reverse_transform": null
                    },
                    {
                        "source_field": "serial",
                        "target_field": "serial",
                        "forward_transform": { "operator": "upper", "args": { "field": "serial" } },
                        "reverse_transform": null
                    }
                ]
            }]
        });

        let draft = draft_from_mapping_config_value(mapping_config).unwrap();
        let fields = &draft.entity_mappings[0].field_mappings;
        assert_eq!(
            fields[0].forward_transform,
            json!({ "op": "trim", "args": [{ "field": "name" }] })
        );
        assert_eq!(
            fields[1].forward_transform,
            json!({ "op": "upper", "args": [{ "field": "serial" }] })
        );
        assert!(fields[0].reverse_transform.is_none());
        assert!(fields[1].reverse_transform.is_none());
        assert!(
            validate_mapping_configuration(&draft)
                .iter()
                .all(|diagnostic| !diagnostic.is_error())
        );

        let sample = json!({ "name": "  core-sw-01  ", "serial": "ab12cd" });
        assert_eq!(
            evaluate_expression(
                &fields[0].forward_transform,
                &sample,
                TransformDirection::Forward,
            )
            .unwrap(),
            json!("core-sw-01")
        );
        assert_eq!(
            evaluate_expression(
                &fields[1].forward_transform,
                &sample,
                TransformDirection::Forward,
            )
            .unwrap(),
            json!("AB12CD")
        );
    }

    /// Preview request body in the shape the editor sends (mapping-config body
    /// also carries `provider_id` so the persistence entry accepts it).
    fn concat_mapping_config(forward_transform: Value) -> Value {
        let provider = Uuid::now_v7();
        json!({
            "provider_id": provider,
            "source_provider_id": provider,
            "name": "Device name mapping",
            "target": { "kind": "local_inventory" },
            "direction": "pull",
            "conflict_mode": "source_wins",
            "entity_mappings": [{
                "source_entity": "dcim.device",
                "target_entity": "device",
                "field_mappings": [{
                    "source_field": "name",
                    "target_field": "name",
                    "forward_transform": forward_transform,
                    "reverse_transform": null
                }]
            }]
        })
    }

    fn concat_forward(draft: &MappingConfigurationDraft) -> Value {
        draft.entity_mappings[0].field_mappings[0]
            .forward_transform
            .clone()
    }

    #[test]
    fn concat_editor_operands_preview_and_persist_in_canonical_form() {
        let mapping_config = concat_mapping_config(json!({
            "operator": "concat",
            "args": {
                "operands": [
                    { "kind": "field", "value": "site.slug" },
                    { "kind": "literal", "value": "-" },
                    { "kind": "field", "value": "name" }
                ]
            }
        }));
        let canonical = json!({
            "op": "concat",
            "args": [
                { "field": "site.slug" },
                { "literal": "-" },
                { "field": "name" }
            ]
        });

        // Preview entry point.
        let draft = draft_from_mapping_config_value(mapping_config.clone()).unwrap();
        assert_eq!(concat_forward(&draft), canonical);
        assert!(
            validate_mapping_configuration(&draft)
                .iter()
                .all(|diagnostic| !diagnostic.is_error())
        );
        let sample = json!({ "site": { "slug": "dc1" }, "name": "core-sw-01" });
        assert_eq!(
            evaluate_expression(
                &concat_forward(&draft),
                &sample,
                TransformDirection::Forward,
            )
            .unwrap(),
            json!("dc1-core-sw-01")
        );

        // Persistence entry point stores the same canonical expression.
        let (_, created) = create_draft_from_sync_payload(mapping_config).unwrap();
        assert_eq!(concat_forward(&created), canonical);
        assert_eq!(
            evaluate_expression(
                &concat_forward(&created),
                &sample,
                TransformDirection::Forward,
            )
            .unwrap(),
            json!("dc1-core-sw-01")
        );
    }

    #[test]
    fn concat_saved_expression_reads_back_as_editor_operands() {
        let saved = json!({
            "op": "concat",
            "args": [
                { "field": "site.slug" },
                { "literal": "-" },
                { "field": "name" },
                { "sep": "/" }
            ]
        });
        let editor = sync_transform_from_domain(&saved);
        assert_eq!(
            editor,
            json!({
                "operator": "concat",
                "args": {
                    "operands": [
                        { "kind": "field", "value": "site.slug" },
                        { "kind": "literal", "value": "-" },
                        { "kind": "field", "value": "name" }
                    ],
                    "sep": "/"
                }
            })
        );

        // Editing and saving the read-back form keeps the saved expression,
        // including the separator the args form does not render.
        let resaved = draft_from_mapping_config_value(concat_mapping_config(editor)).unwrap();
        assert_eq!(concat_forward(&resaved), saved);
        let sample = json!({ "site": { "slug": "dc1" }, "name": "core-sw-01" });
        assert_eq!(
            evaluate_expression(
                &concat_forward(&resaved),
                &sample,
                TransformDirection::Forward
            )
            .unwrap(),
            json!("dc1/-/core-sw-01")
        );

        // Every other saved shape stays lossless: a part mixing keys, a nested
        // operator (which the evaluator resolves before `literal`), and plain
        // scalars keep their own type instead of being retyped as text.
        for opaque in [
            json!(null),
            json!(7),
            json!("plain"),
            json!(["a"]),
            json!({ "literal": null }),
            json!({ "operator": "concat", "canonical_json": "data" }),
            json!({ "literal": { "operator": "concat", "canonical_json": "data" } }),
            json!({ "op": "literal", "args": [{ "operator": "concat", "canonical_json": "data" }] }),
            json!({ "op": "lookup", "args": [{ "operator": "concat", "canonical_json": "data", "core-sw-01": "found" }, { "field": "name" }] }),
            json!({ "field": "name", "literal": "-" }),
            json!({ "op": "upper", "args": [{ "field": "name" }], "literal": "-" }),
            json!({ "op": "upper", "args": [{ "field": "name" }] }),
            json!({ "field": "name", "extra": true }),
        ] {
            let saved = json!({
                "op": "concat",
                "args": [{ "field": "site.slug" }, opaque, { "field": "name" }]
            });
            let editor = sync_transform_from_domain(&saved);
            assert_eq!(editor["operator"], "concat");
            let wire = serde_json::to_string(&editor).unwrap();
            let received: Value = serde_json::from_str(&wire).unwrap();
            let payload = concat_mapping_config(received);
            let preview = draft_from_mapping_config_value(payload.clone()).unwrap();
            let created = create_draft_from_sync_payload(payload).unwrap().1;
            for draft in [preview, created] {
                let restored = concat_forward(&draft);
                assert_eq!(restored, saved);
                assert!(
                    validate_mapping_configuration(&draft)
                        .iter()
                        .all(|diagnostic| !diagnostic.is_error())
                );
                assert_eq!(
                    evaluate_expression(&restored, &sample, TransformDirection::Forward).unwrap(),
                    evaluate_expression(&saved, &sample, TransformDirection::Forward).unwrap()
                );
            }
        }

        let saved = json!({
            "op": "concat",
            "args": [{ "field": "name" }, { "literal": "!" }],
            "operator": "metadata",
            "canonical_json": { "nested": 9007199254740993_u64 },
            "extra": true
        });
        let editor = sync_transform_from_domain(&saved);
        assert!(
            editor
                .get("canonical_json")
                .and_then(Value::as_str)
                .is_some()
        );
        let wire = serde_json::to_string(&editor).unwrap();
        let received: Value = serde_json::from_str(&wire).unwrap();
        let payload = concat_mapping_config(received);
        let preview = draft_from_mapping_config_value(payload.clone()).unwrap();
        let created = create_draft_from_sync_payload(payload).unwrap().1;
        for draft in [preview, created] {
            assert_eq!(concat_forward(&draft), saved);
            assert_eq!(
                evaluate_expression(
                    &concat_forward(&draft),
                    &sample,
                    TransformDirection::Forward
                )
                .unwrap(),
                json!("core-sw-01!")
            );
        }
    }

    #[test]
    fn opaque_concat_roundtrips_uint_through_wire_and_evaluator() {
        let saved = json!({
            "op": "concat",
            "args": [{ "literal": 9007199254740993_u64 }, { "literal": "-" }, { "field": "name" }]
        });
        let editor = sync_transform_from_domain(&saved);
        let wire = serde_json::to_string(&editor).unwrap();
        let received: Value = serde_json::from_str(&wire).unwrap();
        let payload = concat_mapping_config(received);
        let preview = draft_from_mapping_config_value(payload.clone()).unwrap();
        let (_, created) = create_draft_from_sync_payload(payload).unwrap();
        for draft in [preview, created] {
            assert_eq!(concat_forward(&draft), saved);
            assert!(
                validate_mapping_configuration(&draft)
                    .iter()
                    .all(|diagnostic| !diagnostic.is_error())
            );
            assert_eq!(
                evaluate_expression(
                    &concat_forward(&draft),
                    &json!({ "name": "router" }),
                    TransformDirection::Forward
                )
                .unwrap(),
                json!("9007199254740993-router")
            );
        }
    }

    #[test]
    fn opaque_lookup_roundtrips_numeric_value_through_wire_and_patch_draft() {
        let exact: Value = serde_json::from_str("9007199254740991.1").unwrap();
        let saved = json!({
            "op": "lookup",
            "args": [{ "k": exact.clone() }, { "field": "status" }]
        });
        let editor = sync_transform_from_domain(&saved);
        assert!(
            editor
                .get("canonical_json")
                .and_then(Value::as_str)
                .is_some(),
            "a numeric lookup value must use the read-only expression slot"
        );
        let wire = serde_json::to_string(&editor).unwrap();
        assert!(
            wire.contains("9007199254740991.1"),
            "wire lost the exact lookup value: {wire}"
        );
        let received: Value = serde_json::from_str(&wire).unwrap();
        let payload = concat_mapping_config(received);
        let preview = draft_from_mapping_config_value(payload.clone()).unwrap();
        let (_, created) = create_draft_from_sync_payload(payload).unwrap();
        for draft in [preview, created] {
            assert_eq!(concat_forward(&draft), saved);
            assert!(
                validate_mapping_configuration(&draft)
                    .iter()
                    .all(|diagnostic| !diagnostic.is_error())
            );
            assert_eq!(
                evaluate_expression(
                    &concat_forward(&draft),
                    &json!({ "status": "k" }),
                    TransformDirection::Forward
                )
                .unwrap(),
                exact
            );
        }
    }

    #[test]
    fn typed_lookup_requires_a_non_empty_key_field() {
        for key in [json!(""), json!(" "), json!(" . "), Value::Null] {
            let payload = concat_mapping_config(json!({
                "operator": "lookup",
                "args": { "key_field": key, "table": [{ "from": "a", "to": "b" }] }
            }));
            assert!(
                matches!(
                    draft_from_mapping_config_value(payload),
                    Err(AppError::Validation(_))
                ),
                "typed lookup accepted an empty key_field"
            );
        }
        let missing = concat_mapping_config(json!({
            "operator": "lookup",
            "args": { "table": [{ "from": "a", "to": "b" }] }
        }));
        assert!(matches!(
            draft_from_mapping_config_value(missing),
            Err(AppError::Validation(_))
        ));

        let ok = concat_mapping_config(json!({
            "operator": "lookup",
            "args": { "key_field": "state", "table": [{ "from": "a", "to": "b" }] }
        }));
        let draft = draft_from_mapping_config_value(ok).unwrap();
        assert_eq!(
            concat_forward(&draft),
            json!({
                "op": "lookup",
                "args": [{ "a": "b" }, { "field": "state" }]
            })
        );
    }

    #[test]
    fn opaque_lookup_with_empty_key_field_survives_a_sibling_edit() {
        // The domain validator accepts an empty field selector, and the form
        // cannot render it. It must stay an opaque expression across GET and a
        // PATCH that only changes another field.
        let saved = json!({
            "op": "lookup",
            "args": [{ "a": "x" }, { "field": "" }]
        });
        let editor = sync_transform_from_domain(&saved);
        assert!(
            editor
                .get("canonical_json")
                .and_then(Value::as_str)
                .is_some(),
            "an empty key field is not representable in the form"
        );
        let canonical = editor
            .get("canonical_json")
            .and_then(Value::as_str)
            .expect("an empty key field is not representable in the form");
        assert!(
            canonical.contains("\"field\":\"\""),
            "wire lost the empty key field: {canonical}"
        );
        let wire = serde_json::to_string(&editor).unwrap();
        let received: Value = serde_json::from_str(&wire).unwrap();
        let draft = draft_from_mapping_config_value(concat_mapping_config(received)).unwrap();
        assert_eq!(
            concat_forward(&draft),
            saved,
            "patch draft normalized or dropped the saved expression"
        );
        assert!(
            validate_mapping_configuration(&draft)
                .iter()
                .all(|diagnostic| !diagnostic.is_error())
        );
    }

    #[test]
    fn text_lookup_stays_in_the_editor_form_and_roundtrips() {
        let saved = json!({
            "op": "lookup",
            "args": [{ "a": "x", "b": "y" }, { "field": "status" }]
        });
        let editor = sync_transform_from_domain(&saved);
        assert!(
            editor
                .get("args")
                .and_then(|args| args.get("table"))
                .and_then(Value::as_array)
                .is_some()
        );
        assert_eq!(normalize_sync_transform_to_domain(editor).unwrap(), saved);
    }

    #[test]
    fn lookup_editor_table_rejects_non_text_value_instead_of_dropping_it() {
        let editor = json!({
            "operator": "lookup",
            "args": {
                "key_field": "status",
                "table": [{ "from": "k", "to": 9007199254740991.1_f64 }]
            }
        });
        assert!(matches!(
            draft_from_mapping_config_value(concat_mapping_config(editor)),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn opaque_lookup_rejects_ambiguous_or_representable_wrappers() {
        for wrapper in [
            json!({ "operator": "trim", "canonical_json": "{\"op\":\"lookup\",\"args\":[{}, {\"field\":\"a\"}]}" }),
            json!({ "operator": "lookup", "canonical_json": "{\"op\":\"concat\",\"args\":[1,2]}" }),
            json!({ "operator": "lookup", "canonical_json": "{\"op\":\"lookup\",\"args\":[{}, {\"field\":\"a\"}]}" }),
            json!({ "operator": "lookup", "canonical_json": "{\"op\":\"lookup\",\"args\":[{\"a\":\"x\"}, {\"field\":\"a\"}]}" }),
            json!({ "operator": "lookup", "canonical_json": "{\"op\":\"lookup\",\"args\":[{}, {\"field\":\"a\"}]}", "args": {} }),
        ] {
            assert!(matches!(
                draft_from_mapping_config_value(concat_mapping_config(wrapper)),
                Err(AppError::Validation(_))
            ));
        }
    }

    #[test]
    fn opaque_literal_roundtrips_unsafe_number_and_survives_wire() {
        let exact: Value = serde_json::from_str("9007199254740991.1").unwrap();
        let saved = json!({ "op": "literal", "args": [exact.clone()] });
        let editor = sync_transform_from_domain(&saved);
        assert!(
            editor
                .get("canonical_json")
                .and_then(Value::as_str)
                .is_some()
        );
        let wire = serde_json::to_string(&editor).unwrap();
        assert!(wire.contains("9007199254740991.1"));
        let received: Value = serde_json::from_str(&wire).unwrap();
        let payload = concat_mapping_config(received);
        let preview = draft_from_mapping_config_value(payload.clone()).unwrap();
        let (_, created) = create_draft_from_sync_payload(payload).unwrap();
        for draft in [preview, created] {
            assert_eq!(concat_forward(&draft), saved);
            assert_eq!(
                evaluate_expression(
                    &concat_forward(&draft),
                    &json!({}),
                    TransformDirection::Forward
                )
                .unwrap(),
                exact
            );
        }

        let representable = json!({ "op": "literal", "args": [42] });
        let editor = sync_transform_from_domain(&representable);
        assert!(
            editor
                .get("args")
                .and_then(|args| args.get("value"))
                .is_some()
        );
        assert_eq!(
            normalize_sync_transform_to_domain(editor).unwrap(),
            representable
        );

        assert!(matches!(
            draft_from_mapping_config_value(concat_mapping_config(json!({
                "operator": "literal",
                "canonical_json": "{\"op\":\"literal\",\"args\":[42]}"
            }))),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn opaque_literal_preserves_validator_accepted_metadata_and_nested_lookup_key() {
        // The canonical domain validator accepts extra expression metadata and a
        // nested key expression; the opaque wire must round-trip both.
        let literal = json!({ "op": "literal", "args": [42], "note": "legacy" });
        let editor = sync_transform_from_domain(&literal);
        assert!(
            editor
                .get("canonical_json")
                .and_then(Value::as_str)
                .is_some(),
            "metadata cannot be shown in the form, so it must use the opaque slot"
        );
        let draft = draft_from_mapping_config_value(concat_mapping_config(editor)).unwrap();
        assert!(
            validate_mapping_configuration(&draft)
                .iter()
                .all(|diagnostic| !diagnostic.is_error())
        );
        assert_eq!(concat_forward(&draft), literal);

        let lookup = json!({
            "op": "lookup",
            "args": [
                { "a": "x", "b": 9007199254740991.1 },
                { "op": "lower", "args": [{ "field": "status" }] }
            ],
            "note": "legacy"
        });
        let editor = sync_transform_from_domain(&lookup);
        assert!(
            editor
                .get("canonical_json")
                .and_then(Value::as_str)
                .is_some()
        );
        let draft = draft_from_mapping_config_value(concat_mapping_config(editor)).unwrap();
        assert_eq!(concat_forward(&draft), lookup);
        assert!(
            validate_mapping_configuration(&draft)
                .iter()
                .all(|diagnostic| !diagnostic.is_error())
        );
    }

    #[test]
    fn literal_wire_value_type_matches_the_json_value() {
        for (value, expected) in [
            (json!("x"), "string"),
            (json!(42), "number"),
            (json!(true), "boolean"),
            (Value::Null, "null"),
        ] {
            let editor = sync_transform_from_domain(&json!({ "op": "literal", "args": [value] }));
            assert_eq!(
                editor
                    .get("args")
                    .and_then(|args| args.get("value_type"))
                    .and_then(Value::as_str),
                Some(expected),
                "literal wire type must match the JSON value: {editor}"
            );
        }
    }

    #[test]
    fn literal_editor_value_type_must_match_the_json_value() {
        for value in [
            json!({ "operator": "literal", "args": { "value": 42, "value_type": "string" } }),
            json!({ "operator": "literal", "args": { "value": "42", "value_type": "number" } }),
            json!({ "operator": "literal", "args": { "value": true, "value_type": "null" } }),
            json!({ "operator": "literal", "args": { "value": null, "value_type": "boolean" } }),
            json!({ "operator": "literal", "args": { "value": 42, "value_type": "decimal" } }),
        ] {
            assert!(matches!(
                draft_from_mapping_config_value(concat_mapping_config(value)),
                Err(AppError::Validation(_))
            ));
        }
        let ok = json!({ "operator": "literal", "args": { "value": 42, "value_type": "number" } });
        let draft = draft_from_mapping_config_value(concat_mapping_config(ok)).unwrap();
        assert_eq!(
            concat_forward(&draft),
            json!({ "op": "literal", "args": [42] })
        );
    }

    #[test]
    fn opaque_concat_rejects_ambiguous_or_invalid_wrappers() {
        for wrapper in [
            json!({ "operator": "trim", "canonical_json": "{\"op\":\"concat\",\"args\":[1,2]}" }),
            json!({ "operator": "concat", "canonical_json": "{\"op\":\"trim\",\"args\":[1,2]}" }),
            json!({ "operator": "concat", "canonical_json": "{\"op\":\"concat\",\"args\":{}}" }),
            json!({ "operator": "concat", "canonical_json": "{" }),
            json!({ "operator": "concat", "canonical_json": "{\"op\":\"concat\",\"op\":\"concat\",\"args\":[1,2]}" }),
            json!({ "operator": "concat", "canonical_json": "{\"op\":\"concat\",\"args\":[1,2]}", "args": {} }),
            json!({ "operator": "concat", "canonical_json": "{\"op\":\"concat\",\"args\":[1,2]}", "op": "concat" }),
            json!({ "operator": "concat", "canonical_json": "{\"operator\":\"concat\",\"canonical_json\":\"{}\"}" }),
            json!({ "operator": "concat", "canonical_json": "{\"op\":\"concat\",\"args\":[1],\"args\":[2]}" }),
            json!({ "operator": "concat", "canonical_json": "{\"op\":\"concat\",\"args\":[{\"field\":\"name\"},{\"literal\":\"x\"}]}" }),
        ] {
            assert!(matches!(
                draft_from_mapping_config_value(concat_mapping_config(wrapper)),
                Err(AppError::Validation(_))
            ));
        }
    }

    #[test]
    fn concat_invalid_operands_are_rejected_not_dropped() {
        let field = json!({ "kind": "field", "value": "name" });
        let valid = json!([field, {"kind":"literal", "value":"!"}]);
        let mut invalid = vec![
            json!({}),
            json!({"operands":[field]}),
            json!({"operands":[field,{"kind":"expression","value":"name"}]}),
            json!({"operands":[field,{"kind":"literal","value":"x","extra":true}]}),
            json!({"operands":valid,"sep":null}),
            json!({"operands":valid,"sep":1}),
        ];
        for path in ["", ".", "..", " . "] {
            invalid.push(json!({"operands":[field, {"kind":"field","value":path}]}));
        }
        for args in invalid {
            let draft = concat_mapping_config(json!({"operator":"concat", "args":args}));
            assert!(matches!(
                draft_from_mapping_config_value(draft),
                Err(AppError::Validation(_))
            ));
        }
    }
}
