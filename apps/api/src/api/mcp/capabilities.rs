//! Tool-list visibility and MCP capabilities descriptors, split out of `mcp.rs`.
//!
use super::*;
use sha2::{Digest, Sha256};

pub(super) const TOOLS_LIST_PAGE_BYTES: usize = 48 * 1024;

pub(super) fn mcp_tools_list_value(
    request_context: &RequestContext,
    params: &Value,
    id: &Option<Value>,
) -> Result<Value, String> {
    paginate_tools(
        visible_tools(request_context),
        params,
        id,
        TOOLS_LIST_PAGE_BYTES,
    )
}

fn paginate_tools(
    tools: Vec<Value>,
    params: &Value,
    id: &Option<Value>,
    budget: usize,
) -> Result<Value, String> {
    let cursor = match params {
        Value::Null => None,
        Value::Object(object) => {
            if object.keys().any(|key| key != "cursor" && key != "_meta") {
                return Err("unsupported tools/list parameter".into());
            }
            match object.get("cursor") {
                None => None,
                Some(Value::String(cursor)) if cursor.len() <= 96 => Some(cursor.as_str()),
                _ => return Err("invalid tools/list cursor".into()),
            }
        }
        _ => return Err("tools/list params must be an object".into()),
    };
    let digest = hex::encode(Sha256::digest(
        serde_json::to_vec(&tools).map_err(|_| "cannot serialize tools")?,
    ));
    let start = if let Some(cursor) = cursor {
        let (version, offset) = cursor.split_once(':').ok_or("invalid tools/list cursor")?;
        if version != digest {
            return Err("stale or invalid tools/list cursor".into());
        }
        let offset: usize = offset.parse().map_err(|_| "invalid tools/list cursor")?;
        if offset == 0 || offset >= tools.len() || offset.to_string() != cursor[65..] {
            return Err("invalid tools/list cursor".into());
        }
        offset
    } else {
        0
    };
    let mut page = Vec::new();
    for (index, tool) in tools.iter().enumerate().skip(start) {
        page.push(tool.clone());
        let next = (index + 1 < tools.len()).then(|| format!("{digest}:{}", index + 1));
        let mut result = json!({ "tools": page });
        if let Some(cursor) = next {
            result["nextCursor"] = json!(cursor);
        }
        let envelope = json!({ "jsonrpc": "2.0", "id": id, "result": result });
        if serde_json::to_vec(&envelope)
            .map_err(|_| "cannot serialize tools page")?
            .len()
            > budget
        {
            page.pop();
            if page.is_empty() {
                // A single descriptor cannot be split across pages. Fail closed
                // with a bounded error instead of returning an oversized page
                // that would break the client byte budget.
                let name = tool
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                return Err(format!(
                    "tool '{name}' descriptor exceeds the {budget} byte tools/list page budget"
                ));
            }
            return Ok(json!({ "tools": page, "nextCursor": format!("{digest}:{index}") }));
        }
    }
    let result = json!({ "tools": page });
    if serde_json::to_vec(&json!({ "jsonrpc": "2.0", "id": id, "result": result }))
        .map_err(|_| "cannot serialize tools page")?
        .len()
        > budget
    {
        return Err("tools/list response exceeds page budget".into());
    }
    Ok(result)
}

#[cfg(test)]
mod pagination_tests {
    use super::*;

    #[test]
    fn tools_list_pages_preserve_catalog_and_validate_cursors() {
        let tools: Vec<Value> = (0..300)
            .map(|n| json!({"name": format!("tool.{n:03}"), "inputSchema": {"description": "x".repeat(1000)}}))
            .collect();
        let id = Some(json!(7));
        let mut params = json!({});
        let mut collected = Vec::new();
        let mut first_cursor = String::new();
        loop {
            let result =
                paginate_tools(tools.clone(), &params, &id, TOOLS_LIST_PAGE_BYTES).unwrap();
            let envelope = json!({"jsonrpc":"2.0", "id":id, "result":result});
            assert!(serde_json::to_vec(&envelope).unwrap().len() <= TOOLS_LIST_PAGE_BYTES);
            collected.extend(result["tools"].as_array().unwrap().iter().cloned());
            match result.get("nextCursor").and_then(Value::as_str) {
                Some(cursor) => {
                    if first_cursor.is_empty() {
                        first_cursor = cursor.to_owned();
                    }
                    params = json!({"cursor": cursor});
                }
                None => break,
            }
        }
        assert_eq!(collected, tools);
        assert!(
            paginate_tools(
                tools.clone(),
                &json!({"cursor":"bad"}),
                &id,
                TOOLS_LIST_PAGE_BYTES
            )
            .is_err()
        );
        assert!(paginate_tools(tools.clone(), &json!([1]), &id, TOOLS_LIST_PAGE_BYTES).is_err());
        assert!(
            paginate_tools(
                tools.clone(),
                &json!({"unknown": true}),
                &id,
                TOOLS_LIST_PAGE_BYTES
            )
            .is_err()
        );
        assert!(
            paginate_tools(
                tools.clone(),
                &json!({"cursor": 7}),
                &id,
                TOOLS_LIST_PAGE_BYTES
            )
            .is_err()
        );
        let digest = &first_cursor[..64];
        for cursor in [
            format!("{digest}:0"),
            format!("{digest}:{}", tools.len()),
            format!("{digest}:0{}", &first_cursor[65..]),
        ] {
            assert!(
                paginate_tools(
                    tools.clone(),
                    &json!({"cursor": cursor}),
                    &id,
                    TOOLS_LIST_PAGE_BYTES
                )
                .is_err(),
                "cursor {cursor} must be rejected"
            );
        }
        assert!(
            paginate_tools(
                tools[..299].to_vec(),
                &json!({"cursor":first_cursor}),
                &id,
                TOOLS_LIST_PAGE_BYTES
            )
            .is_err()
        );
        assert_eq!(
            paginate_tools(vec![], &json!({}), &id, TOOLS_LIST_PAGE_BYTES).unwrap(),
            json!({"tools":[]})
        );
        // Exact page boundary: two descriptors plus the next cursor fill the
        // budget, so the third descriptor starts the following page. One byte
        // less drops the second descriptor with no gap in the result.
        let cursor_at = |index: usize| format!("{}:{index}", "0".repeat(64));
        let two_tool_envelope = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": [tools[0].clone(), tools[1].clone()],
                "nextCursor": cursor_at(2)
            }
        }))
        .unwrap()
        .len();
        let fits = paginate_tools(tools[..3].to_vec(), &json!({}), &id, two_tool_envelope).unwrap();
        assert_eq!(fits["tools"], json!([tools[0].clone(), tools[1].clone()]));
        let over =
            paginate_tools(tools[..3].to_vec(), &json!({}), &id, two_tool_envelope - 1).unwrap();
        assert_eq!(over["tools"], json!([tools[0].clone()]));
        let mut rest = Vec::new();
        let mut params = json!({});
        loop {
            let page =
                paginate_tools(tools[..3].to_vec(), &params, &id, two_tool_envelope - 1).unwrap();
            rest.extend(page["tools"].as_array().unwrap().iter().cloned());
            match page.get("nextCursor").and_then(Value::as_str) {
                Some(cursor) => params = json!({"cursor": cursor}),
                None => break,
            }
        }
        assert_eq!(rest, tools[..3].to_vec());
    }

    #[test]
    fn tools_list_cursor_is_bound_to_the_visible_catalog() {
        let catalog = |prefix: &str| -> Vec<Value> {
            (0..300)
                .map(|n| {
                    json!({
                        "name": format!("{prefix}.{n:03}"),
                        "inputSchema": {"description": "x".repeat(1000)}
                    })
                })
                .collect()
        };
        let id = Some(json!(1));
        let first = catalog("first");
        let second = catalog("second");
        let page = paginate_tools(first.clone(), &json!({}), &id, TOOLS_LIST_PAGE_BYTES).unwrap();
        let cursor = page["nextCursor"]
            .as_str()
            .expect("the catalog spans several pages")
            .to_owned();
        // A cursor never crosses into a different visible set, even when the
        // descriptor count and order are identical.
        assert!(
            paginate_tools(
                second,
                &json!({"cursor": cursor}),
                &id,
                TOOLS_LIST_PAGE_BYTES
            )
            .is_err()
        );
        // Changing one descriptor in place also invalidates the cursor.
        let mut edited = first;
        edited[0]["inputSchema"] = json!({"type": "object"});
        assert!(
            paginate_tools(
                edited,
                &json!({"cursor": cursor}),
                &id,
                TOOLS_LIST_PAGE_BYTES
            )
            .is_err()
        );
    }

    #[test]
    fn tools_list_fails_closed_on_indivisible_oversized_descriptor() {
        let id = Some(json!(1));
        let catalog = vec![
            json!({"name": "first", "inputSchema": {}}),
            json!({"name": "huge", "inputSchema": {"description": "x".repeat(TOOLS_LIST_PAGE_BYTES)}}),
        ];
        // The small predecessor is still returned with a cursor, so nothing is
        // silently omitted before the offending descriptor.
        let first =
            paginate_tools(catalog.clone(), &json!({}), &id, TOOLS_LIST_PAGE_BYTES).unwrap();
        assert_eq!(first["tools"], json!([catalog[0].clone()]));
        let cursor = first["nextCursor"].as_str().unwrap();
        let error = paginate_tools(
            catalog,
            &json!({"cursor": cursor}),
            &id,
            TOOLS_LIST_PAGE_BYTES,
        )
        .unwrap_err();
        assert_eq!(
            error,
            format!(
                "tool 'huge' descriptor exceeds the {TOOLS_LIST_PAGE_BYTES} byte tools/list page budget"
            )
        );
        assert!(error.len() <= 256, "the fail-closed error stays bounded");
    }
}

pub(super) fn visible_tools(request_context: &RequestContext) -> Vec<Value> {
    let mut tools = vec![mcp_capabilities_tool_descriptor()];
    tools.extend(
        mcp_tools()
            .into_iter()
            .filter(|tool| tool_visible(request_context, tool))
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "title": tool.title,
                    "description": tool.description,
                    "inputSchema": (tool.input_schema)()
                })
            }),
    );
    if has_visible_scoped_rest_endpoints(request_context) {
        tools.push(scoped_rest_list_endpoints_tool_descriptor());
        tools.push(scoped_rest_call_endpoint_tool_descriptor(request_context));
    }
    tools.extend(inventory_tool_descriptors(request_context));
    tools.extend(access_control_tool_descriptors(request_context));
    if has_host_session_client_credentials_scope(request_context) {
        tools.push(host_session_client_credentials_tool_descriptor());
    }
    if has_host_ssh_scope(request_context) {
        tools.extend(host_ssh_tool_descriptors());
    }
    tools.extend(host_vnc_tool_descriptors(request_context));
    tools.extend(cctv_media_tool_descriptors(request_context));
    tools.extend(
        visible_domain_tools(request_context)
            .into_iter()
            .map(domain_tool_descriptor),
    );
    tools
}

pub(super) fn mcp_capabilities_tool_descriptor() -> Value {
    json!({
        "name": MCP_CAPABILITIES_TOOL_NAME,
        "title": "Describe Piping MCP capabilities",
        "description": "Return token-scoped MCP server capabilities, limits, tool groups, resource URIs, and safety notes. Call this first when bootstrapping an agent.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "summary": {
                    "type": "boolean",
                    "default": true,
                    "description": "Return compact counts and limits instead of full arrays."
                },
                "include_tools": {
                    "type": "boolean",
                    "default": false
                },
                "include_scopes": {
                    "type": "boolean",
                    "default": false
                },
                "tool_group": {
                    "type": "string",
                    "description": "When tools are included, return only this MCP tool group."
                },
                "max_items": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 1000,
                    "default": 50
                },
                "full": {
                    "type": "boolean",
                    "default": false,
                    "description": "Explicitly include full visible tools, resources, and token scopes."
                }
            },
            "additionalProperties": false
        }
    })
}

pub(super) fn mcp_capabilities_value(request_context: &RequestContext) -> Result<Value, String> {
    // The arguments are the hardcoded full-capabilities object, so this cannot
    // hit the malformed-caller-arguments error paths of `_for_args`.
    mcp_capabilities_value_for_args(request_context, &json!({ "full": true }))
}

pub(super) fn mcp_capabilities_value_for_args(
    request_context: &RequestContext,
    arguments: &Value,
) -> Result<Value, String> {
    let full = arguments
        .get("full")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let summary = arguments
        .get("summary")
        .and_then(Value::as_bool)
        .unwrap_or(!full);
    let include_tools = full
        || arguments
            .get("include_tools")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let include_scopes = full
        || arguments
            .get("include_scopes")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let max_items = optional_mcp_usize_param(
        arguments,
        "max_items",
        if full { 1000 } else { 50 },
        1,
        1000,
    )?;
    let tool_group = arguments
        .get("tool_group")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let tools = visible_tools(request_context);
    let filtered_tools = tools
        .iter()
        .filter(|tool| {
            tool_group.is_none_or(|group| {
                tool.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| mcp_tool_group(name) == group)
            })
        })
        .take(max_items)
        .cloned()
        .collect::<Vec<_>>();
    let resources = visible_mcp_resources_full(request_context);
    let tool_groups = [
        "mcp",
        "rest",
        "inventory",
        "access_control",
        "ssh",
        "target_diagnostics",
        "vnc_observe",
        "vnc_control",
        "visual_credentials",
    ]
    .into_iter()
    .chain(DOMAIN_SPECS.iter().map(|spec| spec.name))
    .map(|group| {
        let count = tools
            .iter()
            .filter(|tool| {
                tool.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| mcp_tool_group(name) == group)
            })
            .count();
        json!({
            "group": group,
            "visible": count > 0,
            "tool_count": count
        })
    })
    .collect::<Vec<_>>();
    let scopes = request_context
        .api_token_scopes
        .iter()
        .take(max_items)
        .map(|scope| {
            json!({
                "action": scope.action,
                "resource_type": scope.resource_type,
                "resource_pattern": scope.resource_pattern
            })
        })
        .collect::<Vec<_>>();

    let mut value = json!({
        "protocol": {
            "version": MCP_PROTOCOL_VERSION,
            "legacy_version": MCP_PRIOR_PROTOCOL_VERSION // allow: canonical-vocab
        },
        "server": {
            "name": "piping",
            "version": piping_inventory_domain::PRODUCT_VERSION
        },
        "limits": {
            "mcp_response_body_bytes": MCP_RESPONSE_BODY_LIMIT_BYTES,
            "ssh_read_default_bytes": DEFAULT_SSH_READ_MAX_BYTES,
            "ssh_read_max_bytes": MAX_SSH_READ_MAX_BYTES,
            "ssh_exec_default_timeout_ms": DEFAULT_SSH_EXEC_TIMEOUT_MS,
            "ssh_exec_max_timeout_ms": MAX_SSH_EXEC_TIMEOUT_MS,
            "vnc_text_max_bytes": MAX_VNC_TEXT_BYTES,
            "rate_limit_window_seconds": MCP_RATE_LIMIT_WINDOW_SECS
        },
        "safety": {
            "interactive_session_creation": "requires connect:connection_target and secret:connection_target for the concrete connection target",
            "ssh_diagnostics": "fixed command templates only; arbitrary shell stays in piping.connection_target.ssh_exec",
            "rdp_observe_act": {
                "supported": false,
                "reason": "RDP uses the browser Guacamole path today; MCP observe-act tools expose VNC only until a backend guacd bridge is added."
            }
        },
        "tool_groups": tool_groups,
        "summary": {
            "compact": summary,
            "tool_count": tools.len(),
            "resource_count": resources.len(),
            "api_token_scope_count": request_context.api_token_scopes.len(),
            "returned_tool_count": if include_tools { filtered_tools.len() } else { 0 },
            "returned_scope_count": if include_scopes { scopes.len() } else { 0 },
            "max_items": max_items,
            "tool_group": tool_group
        }
    });
    if include_tools {
        value["tools"] = Value::Array(filtered_tools);
    }
    if full {
        value["resources"] = Value::Array(resources);
    }
    if include_scopes {
        value["api_token_scopes"] = Value::Array(scopes);
    }
    Ok(value)
}

pub(super) fn optional_mcp_usize_param(
    arguments: &Value,
    key: &str,
    default: usize,
    min: usize,
    max: usize,
) -> Result<usize, String> {
    let Some(value) = arguments.get(key) else {
        return Ok(default);
    };
    if value.is_null() {
        return Ok(default);
    }
    let value = value
        .as_u64()
        .and_then(|value| usize::try_from(value).ok())
        .ok_or_else(|| format!("'{key}' must be an unsigned integer"))?;
    if value < min || value > max {
        return Err(format!("'{key}' must be between {min} and {max}"));
    }
    Ok(value)
}
