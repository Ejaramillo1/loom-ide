//! Wire-contract regression tests. Samples exercise protojson's camelCase,
//! string int64s and base64 bytes; they are never used as application data.
use super::*;
use serde_json::json;

#[test]
fn session_detail_preserves_camel_case_fields_and_fractional_cost() {
    let detail: SessionDetail = serde_json::from_value(json!({
        "id": "session", "createdAt": "1760000000", "updatedAt": "1760000001",
        "totalCostUsd": 0.05, "conversationCount": 3, "agentId": "agent",
        "agentName": "Agent", "startedAt": "2026-11-12T00:00:00Z",
        "endedAt": "2026-11-12T00:01:00Z", "metadataStatus": "completed",
        "artifactCount": 2
    }))
    .unwrap();
    assert_eq!(detail.created_at, 1760000000);
    assert_eq!(detail.updated_at, 1760000001);
    assert_eq!(detail.total_cost_usd, Some(0.05));
    assert_eq!(detail.conversation_count, 3);
    assert_eq!(detail.agent_id, "agent");
    assert_eq!(detail.agent_name, "Agent");
    assert_eq!(detail.started_at, "2026-11-12T00:00:00Z");
    assert_eq!(detail.ended_at, "2026-11-12T00:01:00Z");
    assert_eq!(detail.metadata_status, "completed");
    assert_eq!(detail.artifact_count, 2);
    // WP01/R10: an omitted cost is unknown (None), not a recorded $0; the old
    // expectation (0.0) conflated the two. An explicit 0 is still kept.
    let omitted: SessionDetail = serde_json::from_value(json!({})).unwrap();
    assert_eq!(omitted.total_cost_usd, None);
    let integer_zero: SessionDetail = serde_json::from_value(json!({"totalCostUsd": 0})).unwrap();
    assert_eq!(integer_zero.total_cost_usd, Some(0.0));
}

#[test]
fn model_and_tool_fields_match_protojson_names() {
    let model: ModelInfo = serde_json::from_value(json!({
        "contextWindow": 200000, "costPer1mInputUsd": 3.0,
        "costPer1mOutputUsd": 15.0, "maxOutputTokens": 8000,
        "isReasoning": true, "showInDropdown": true
    }))
    .unwrap();
    assert_eq!(model.context_window, 200000);
    assert_eq!(model.cost_per_1m_input_usd, 3.0);
    assert_eq!(model.cost_per_1m_output_usd, 15.0);
    assert_eq!(model.max_output_tokens, 8000);
    assert!(model.is_reasoning);
    assert!(model.show_in_dropdown);
    let tool: ToolDefinition = serde_json::from_value(json!({
        "inputSchemaJson": "{\"type\":\"object\"}",
        "outputSchemaJson": "{\"type\":\"string\"}"
    }))
    .unwrap();
    assert_eq!(tool.input_schema_json, "{\"type\":\"object\"}");
    assert_eq!(tool.output_schema_json, "{\"type\":\"string\"}");
}

#[test]
fn trace_and_artifact_stats_preserve_string_int64s() {
    let span = json!({
        "parentId": "parent", "startTimeUs": "9007199254740993",
        "endTimeUs": "9007199254740995", "durationUs": "2"
    });
    let trace: Trace = serde_json::from_value(json!({
        "sessionId": "session", "rootSpan": span, "spans": [span], "totalDurationMs": "1"
    }))
    .unwrap();
    assert_eq!(trace.session_id, "session");
    assert_eq!(trace.total_duration_ms, Some(1));
    for span in [trace.root_span.unwrap(), trace.spans[0].clone()] {
        assert_eq!(span.parent_id, "parent");
        assert_eq!(span.start_time_us, 9007199254740993);
        assert_eq!(span.end_time_us, Some(9007199254740995));
        assert_eq!(span.duration_us, Some(2));
    }
    let stats: ArtifactStats = serde_json::from_value(json!({
        "totalFiles": 6, "totalSizeBytes": "9007199254740993",
        "userFiles": 1, "generatedFiles": 2, "deletedFiles": 3
    }))
    .unwrap();
    assert_eq!(stats.total_files, 6);
    assert_eq!(stats.total_size_bytes, 9007199254740993);
    assert_eq!(
        (stats.user_files, stats.generated_files, stats.deleted_files),
        (1, 2, 3)
    );
}

#[test]
fn config_parses_real_gateway_shape_and_minimal_tls_response() {
    // Captured from the local Loom gateway, with no private configuration.
    let config: ServerConfig = serde_json::from_str(r#"{"name":"looms","network":{"grpcAddress":"0.0.0.0:60051","httpAddress":"0.0.0.0:5006","httpEnabled":true}}"#).unwrap();
    assert_eq!(config.name, "looms");
    let network = config.network.unwrap();
    assert_eq!(network.grpc_address, "0.0.0.0:60051");
    assert_eq!(network.http_address, "0.0.0.0:5006");
    assert!(network.http_enabled);
    assert!(!network.reflection_enabled);
    assert!(config.tls.is_none());
    // With default protojson options, TLSConfig{enabled:false} emits {}.
    for tls in [json!({}), json!({"enabled": false})] {
        let config: ServerConfig = serde_json::from_value(json!({"tls": tls})).unwrap();
        assert!(!config.tls.unwrap().enabled);
    }
    let config: ServerConfig = serde_json::from_value(json!({
        "behavior": {"maxConcurrentRequests": 100, "requestTimeoutSeconds": 300,
            "gracefulShutdown": true, "shutdownTimeoutSeconds": 30,
            "corsEnabled": true, "corsAllowedOrigins": ["http://localhost:1420"]},
        "metadata": {"environment": "test"},
        "storage": {"backend": "STORAGE_BACKEND_TYPE_SQLITE"}
    }))
    .unwrap();
    let behavior = config.behavior.unwrap();
    assert_eq!(behavior.max_concurrent_requests, 100);
    assert_eq!(behavior.request_timeout_seconds, 300);
    assert!(behavior.graceful_shutdown);
    assert_eq!(behavior.shutdown_timeout_seconds, 30);
    assert!(behavior.cors_enabled);
    assert_eq!(behavior.cors_allowed_origins, ["http://localhost:1420"]);
    assert_eq!(config.metadata["environment"], "test");
    assert_eq!(
        config.storage.unwrap().backend,
        "STORAGE_BACKEND_TYPE_SQLITE"
    );
}

#[test]
fn storage_unwraps_status_and_reports_error_and_latency() {
    // Captured from the real gateway; the latency is a protojson string.
    let response: StorageStatusResponse = serde_json::from_str(r#"{"status":{"backend":"STORAGE_BACKEND_TYPE_SQLITE","healthy":true,"latencyMs":"41","migrationVersion":14}}"#).unwrap();
    assert_eq!(response.status.backend, "STORAGE_BACKEND_TYPE_SQLITE");
    assert!(response.status.healthy);
    assert_eq!(response.status.latency_ms, 41);
    let unhealthy: StorageStatusResponse = serde_json::from_value(json!({
        "status": {"backend": "STORAGE_BACKEND_TYPE_POSTGRES", "error": "connection refused"}
    }))
    .unwrap();
    assert!(!unhealthy.status.healthy);
    assert_eq!(unhealthy.status.error, "connection refused");
    // Missing status must not become a fabricated unhealthy backend.
    assert!(serde_json::from_value::<StorageStatusResponse>(json!({})).is_err());
}

#[test]
fn provider_config_is_nested_and_active_comes_from_response() {
    let response: ProviderListResponse = serde_json::from_value(json!({
        "providers": [
            {"name": "primary", "config": {"provider": "anthropic", "model": "model-a"}, "active": false},
            {"name": "secondary", "config": {"provider": "ollama", "model": "model-b"}, "active": true}
        ], "activeProvider": "primary"
    })).unwrap();
    let providers = response.into_entries();
    assert!(providers[0].active);
    assert!(!providers[1].active);
    assert_eq!(providers[0].config.provider, "anthropic");
    assert_eq!(providers[0].config.model, "model-a");
    assert_eq!(providers[1].config.model, "model-b");
    assert!(
        serde_json::from_str::<ProviderListResponse>("{}")
            .unwrap()
            .into_entries()
            .is_empty()
    );
}

#[test]
fn base64_matches_rfc4648_vectors_and_rejects_invalid_input() {
    for (plain, encoded) in [
        ("", ""),
        ("f", "Zg=="),
        ("fo", "Zm8="),
        ("foo", "Zm9v"),
        ("foob", "Zm9vYg=="),
        ("fooba", "Zm9vYmE="),
        ("foobar", "Zm9vYmFy"),
    ] {
        assert_eq!(encode_base64(plain.as_bytes()), encoded);
        assert_eq!(decode_base64(encoded).unwrap(), plain.as_bytes());
    }
    assert_eq!(decode_base64("/wCA").unwrap(), [255, 0, 128]);
    for invalid in [
        "a", "====", "Z===", "Zg=Z", "Zg==Zg==", "Zh==", "Zm9=", "Zm$v", "Zm9v\n",
    ] {
        assert!(decode_base64(invalid).is_err(), "accepted {invalid}");
    }
}

#[test]
fn artifact_content_decodes_both_layers_and_handles_empty_content() {
    for (value, expected) in [
        (json!({"content": "aGVsbG8=", "encoding": "text"}), "hello"),
        (
            json!({"content": "YUdWc2JHOD0=", "encoding": "base64"}),
            "hello",
        ),
        (json!({"content": "L3dDQQ==", "encoding": "base64"}), "/wCA"),
        (json!({"encoding": "text"}), ""),
        (json!({"encoding": "base64"}), ""),
    ] {
        assert_eq!(
            serde_json::from_value::<GetArtifactContentResponse>(value)
                .unwrap()
                .decode()
                .unwrap(),
            expected
        );
    }
    for value in [
        json!({"content": "bad!"}),
        json!({"content": "YmFkIQ==", "encoding": "base64"}),
        json!({"content": [104, 105]}),
    ] {
        assert!(
            serde_json::from_value::<GetArtifactContentResponse>(value)
                .unwrap()
                .decode()
                .is_err()
        );
    }
}

#[test]
fn providers_mark_only_the_active_provider() {
    let resp: ProviderListResponse = serde_json::from_value(json!({
        "providers": [
            {"name": "openai", "config": {"provider": "openai", "model": "gpt-5"}},
            {"name": "deepseek", "config": {"provider": "deepseek", "model": "deepseek-chat"}}
        ],
        "activeProvider": "deepseek"
    }))
    .unwrap();
    let entries = resp.into_entries();
    assert_eq!(entries.len(), 2);
    assert!(!entries[0].active);
    assert!(entries[1].active);
    assert_eq!(entries[1].config.model, "deepseek-chat");
    let unconfigured: ProviderListResponse =
        serde_json::from_value(json!({"providers": []})).unwrap();
    assert!(unconfigured.into_entries().is_empty());
}

#[test]
#[ignore = "requires a live Loom gateway on localhost:5006"]
fn live_gateway_responses_parse() {
    let config: ServerConfig =
        serde_json::from_value(loom_request("GET", "/v1/server/config", None).unwrap()).unwrap();
    assert!(!config.name.is_empty() || config.tls.is_some());
    let status: StorageStatusResponse =
        serde_json::from_value(loom_request("GET", "/v1/server/storage", None).unwrap()).unwrap();
    assert!(!status.status.backend.is_empty());
    let _: ModelListResponse =
        serde_json::from_value(loom_request("GET", "/v1/models", None).unwrap()).unwrap();
    let _: ToolListResponse =
        serde_json::from_value(loom_request("GET", "/v1/tools", None).unwrap()).unwrap();
    let providers: ProviderListResponse =
        serde_json::from_value(loom_request("GET", "/v1/providers", None).unwrap()).unwrap();
    let _ = providers.into_entries();
    let sessions = loom_request("GET", "/v1/sessions?limit=1", None).unwrap();
    if let Some(id) = sessions["sessions"]
        .as_array()
        .and_then(|sessions| sessions.first())
        .and_then(|session| session["id"].as_str())
    {
        let _: SessionDetail = serde_json::from_value(
            loom_request("GET", &format!("/v1/sessions/{}", percent_encode(id)), None).unwrap(),
        )
        .unwrap();
    }
}

// ---- WP01 telemetry fidelity (R06, R10, N1, N2) -------------------------

#[test]
fn span_events_survive_deserialization_and_ipc_serialization() {
    // Loom GetTrace: Span.events = [{name, timestampUs (int64 string), attributes}].
    let trace: Trace = serde_json::from_value(json!({"spans": [{
        "id": "s", "startTimeUs": "10", "endTimeUs": "20", "durationUs": "10",
        "events": [
            {"name": "conversation.started", "timestampUs": "1792441312555089",
             "attributes": {"session_id": "sess_1", "message_length": "300"}},
            {"name": "vendor.custom_unknown_type", "timestampUs": 15,
             "attributes": {"nested": {"a": [1, {"b": null}]}, "empty": "", "zero": 0}},
            {"name": "", "timestampUs": null, "attributes": null},
            {"name": "no.time"}
        ]
    }]}))
    .unwrap();
    let ev = &trace.spans[0].events;
    assert_eq!(ev.len(), 4);
    assert_eq!(ev[0].timestamp_us, Some(1792441312555089));
    assert_eq!(ev[0].attributes["session_id"], "sess_1");
    assert_eq!(ev[1].name, "vendor.custom_unknown_type");
    assert_eq!(ev[1].timestamp_us, Some(15));
    assert_eq!(ev[1].attributes["nested"], json!({"a": [1, {"b": null}]}));
    assert_eq!(ev[1].attributes["empty"], "");
    assert_eq!(ev[1].attributes["zero"], 0);
    assert_eq!((ev[2].timestamp_us, ev[2].attributes.len()), (None, 0));
    assert_eq!(ev[3].timestamp_us, None);
    // The Tauri IPC payload (serde) keeps every event, its time and nesting.
    let out = serde_json::to_value(&trace).unwrap();
    let wire = &out["spans"][0]["events"];
    assert_eq!(wire.as_array().unwrap().len(), 4);
    assert_eq!(wire[0]["timestamp_us"], 1792441312555089i64);
    assert_eq!(wire[1]["attributes"]["nested"]["a"][1]["b"], json!(null));
    assert_eq!(wire[3]["timestamp_us"], json!(null));
    // A span without events (or with null events) carries an empty list.
    let none: TraceSpan = serde_json::from_value(json!({"id": "x", "events": null})).unwrap();
    assert!(none.events.is_empty());
    // A malformed event time is an error, never a silent 0.
    assert!(
        serde_json::from_value::<TraceSpan>(
            json!({"events": [{"name": "e", "timestampUs": "soon"}]})
        )
        .is_err()
    );
}

#[test]
fn missing_span_end_duration_and_trace_totals_stay_unknown_not_zero() {
    let trace: Trace = serde_json::from_value(json!({
        "spans": [
            {"id": "open", "startTimeUs": "10"},
            {"id": "nulls", "startTimeUs": "10", "endTimeUs": null, "durationUs": null},
            {"id": "zero", "startTimeUs": "10", "endTimeUs": "0", "durationUs": 0}
        ]
    }))
    .unwrap();
    let [open, nulls, zero] = [&trace.spans[0], &trace.spans[1], &trace.spans[2]];
    assert_eq!((open.end_time_us, open.duration_us), (None, None));
    assert_eq!((nulls.end_time_us, nulls.duration_us), (None, None));
    assert_eq!((zero.end_time_us, zero.duration_us), (Some(0), Some(0)));
    assert_eq!(trace.total_duration_ms, None);
    assert!(trace.total_cost.is_none());
    let out = serde_json::to_value(&trace).unwrap();
    assert_eq!(out["spans"][0]["end_time_us"], json!(null));
    assert_eq!(out["spans"][2]["duration_us"], 0);
    assert_eq!(out["total_duration_ms"], json!(null));
    // Trace.total_cost (CostInfo) passes through; without a total it stays unknown.
    let costed: Trace = serde_json::from_value(json!({
        "totalDurationMs": "0", "totalCost": {"llmCost": {"totalTokens": 5}}
    }))
    .unwrap();
    assert_eq!(costed.total_duration_ms, Some(0));
    let cost = costed.total_cost.unwrap();
    assert_eq!(cost.total_cost_usd, None);
    assert_eq!(cost.llm_cost.unwrap().total_tokens, Some(5));
}

#[test]
fn session_cost_without_total_is_unknown_and_explicit_zero_is_kept() {
    let omitted: SessionDetail = serde_json::from_value(json!({})).unwrap();
    assert_eq!(omitted.total_cost_usd, None);
    let zero: SessionDetail = serde_json::from_value(json!({"totalCostUsd": 0})).unwrap();
    assert_eq!(zero.total_cost_usd, Some(0.0));
    let null: SessionDetail = serde_json::from_value(json!({"totalCostUsd": null})).unwrap();
    assert_eq!(null.total_cost_usd, None);
    let cost: HistoryCost = serde_json::from_value(json!({"llmCost": {}})).unwrap();
    assert_eq!(cost.total_cost_usd, None);
    let tokens = cost.llm_cost.unwrap();
    assert_eq!((tokens.total_tokens, tokens.input_tokens), (None, None));
    let out = serde_json::to_value(HistoryCost {
        total_cost_usd: None,
        llm_cost: None,
    })
    .unwrap();
    assert_eq!(out["total_cost_usd"], json!(null));
}

/// Byte-for-byte output of Loom's gateway marshaler (`runtime.JSONPb{}`)
/// for the presence-aware proto fields (`optional` total_duration_ms,
/// end_time_us, duration_us, SpanEvent.timestamp_us, CostInfo and Session
/// total_cost_usd): unset fields are omitted; explicit zeros arrive as int64
/// decimal strings ("0") and double numbers (0).
#[test]
fn presence_aware_gateway_json_keeps_unset_unknown_and_explicit_zero() {
    let absent: Trace = serde_json::from_str(
        r#"{"id":"t-absent","spans":[{"id":"s-absent","startTimeUs":"10","events":[{"name":"e"}]}],"totalCost":{}}"#,
    )
    .unwrap();
    let zero: Trace = serde_json::from_str(
        r#"{"id":"t-zero","spans":[{"id":"s-zero","startTimeUs":"10","endTimeUs":"0","durationUs":"0","events":[{"name":"e","timestampUs":"0"}]}],"totalDurationMs":"0","totalCost":{"totalCostUsd":0}}"#,
    )
    .unwrap();
    let facts = |t: &Trace| {
        let s = &t.spans[0];
        (
            t.total_duration_ms,
            t.total_cost.as_ref().and_then(|c| c.total_cost_usd),
            s.end_time_us,
            s.duration_us,
            s.events[0].timestamp_us,
        )
    };
    assert_eq!(facts(&absent), (None, None, None, None, None));
    assert_eq!(
        facts(&zero),
        (Some(0), Some(0.0), Some(0), Some(0), Some(0))
    );
    let a = serde_json::to_value(&absent).unwrap();
    let z = serde_json::to_value(&zero).unwrap();
    for (out, want_int, want_cost) in [(&a, json!(null), json!(null)), (&z, json!(0), json!(0.0))] {
        assert_eq!(out["total_duration_ms"], want_int);
        assert_eq!(out["total_cost"]["total_cost_usd"], want_cost);
        assert_eq!(out["spans"][0]["end_time_us"], want_int);
        assert_eq!(out["spans"][0]["duration_us"], want_int);
        assert_eq!(out["spans"][0]["events"][0]["timestamp_us"], want_int);
    }
    let s_absent: SessionDetail = serde_json::from_str(r#"{"id":"sess-absent"}"#).unwrap();
    let s_zero: SessionDetail =
        serde_json::from_str(r#"{"id":"sess-zero","totalCostUsd":0}"#).unwrap();
    assert_eq!(
        (s_absent.total_cost_usd, s_zero.total_cost_usd),
        (None, Some(0.0))
    );
}

#[test]
fn empty_tool_result_is_distinct_from_missing_result() {
    let calls: Vec<HistoryToolCall> = serde_json::from_value(json!([
        {"name": "a", "resultJson": ""},
        {"name": "b"},
        {"name": "c", "resultJson": null, "durationMs": "0"}
    ]))
    .unwrap();
    assert_eq!(calls[0].result_json.as_deref(), Some(""));
    assert_eq!(calls[1].result_json, None);
    assert_eq!(calls[1].duration_ms, None);
    assert_eq!(calls[2].result_json, None);
    assert_eq!(calls[2].duration_ms, Some(0));
    let out = serde_json::to_value(&calls).unwrap();
    assert_eq!(out[0]["result_json"], "");
    assert_eq!(out[1]["result_json"], json!(null));
}

#[test]
fn history_tool_message_keeps_missing_content_distinct_from_empty() {
    let msgs: Vec<HistoryMessage> = serde_json::from_value(json!([
        {"role": "tool"},
        {"role": "tool", "content": null},
        {"role": "tool", "content": ""},
        {"role": "tool", "content": "rows"}
    ]))
    .unwrap();
    let contents: Vec<Option<&str>> = msgs.iter().map(|m| m.content.as_deref()).collect();
    assert_eq!(contents, vec![None, None, Some(""), Some("rows")]);
    let out = serde_json::to_value(&msgs).unwrap();
    assert_eq!(out[0]["content"], json!(null));
    assert_eq!(out[1]["content"], json!(null));
    assert_eq!(out[2]["content"], "");
    assert_eq!(out[3]["content"], "rows");
}

/// The real ingestion path: Loom's gateway (protojson, no EmitUnpopulated)
/// omits a tool message's `content` when Loom recorded "". Shapes mirror the
/// live wire, including a message whose every field was default (`{}`).
#[test]
fn loom_history_ingestion_keeps_a_gateway_omitted_empty_result_as_recorded_empty() {
    let msgs = decode_loom_history(json!({"messages": [
        {"id": "1", "role": "user", "content": "q", "timestamp": "1"},
        {"id": "2", "role": "tool", "timestamp": "2"},
        {"id": "3", "role": "tool", "content": null, "timestamp": "3"},
        {"id": "4", "role": "tool", "content": "rows", "timestamp": "4"},
        {}
    ]}))
    .unwrap();
    let contents: Vec<Option<&str>> = msgs.iter().map(|m| m.content.as_deref()).collect();
    assert_eq!(
        contents,
        vec![Some("q"), Some(""), None, Some("rows"), Some("")]
    );
    assert_eq!(msgs.len(), 5, "no message is dropped");
    let out = serde_json::to_value(&msgs).unwrap();
    assert_eq!(out[1]["content"], "");
    assert_eq!(out[2]["content"], json!(null));
    assert_eq!(decode_loom_history(json!({})).unwrap().len(), 0);
}

/// Audited-trace check: run with
/// `LOOM_AUDIT_TRACE_JSON=<GetTrace JSON> cargo test ... -- --ignored audited_trace`.
/// Optional `LOOM_AUDIT_TRACE_OUT` receives the serialized IPC payload.
#[test]
#[ignore]
fn audited_trace_events_survive_ipc_payload() {
    let path = std::env::var("LOOM_AUDIT_TRACE_JSON").expect("LOOM_AUDIT_TRACE_JSON");
    let text = std::fs::read_to_string(path).unwrap();
    let wire: serde_json::Value =
        serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap();
    let count = |v: &serde_json::Value, key: &str| -> usize {
        v["spans"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s[key].as_array().map_or(0, Vec::len))
            .sum()
    };
    let expected = count(&wire, "events");
    let trace: Trace = serde_json::from_value(wire.clone()).unwrap();
    let ipc = serde_json::to_value(&trace).unwrap();
    assert_eq!(trace.spans.len(), wire["spans"].as_array().unwrap().len());
    assert_eq!(count(&ipc, "events"), expected);
    for (w, i) in wire["spans"]
        .as_array()
        .unwrap()
        .iter()
        .zip(ipc["spans"].as_array().unwrap())
    {
        for (we, ie) in w["events"]
            .as_array()
            .unwrap_or(&vec![])
            .iter()
            .zip(i["events"].as_array().unwrap())
        {
            assert_eq!(we["name"], ie["name"]);
            assert_eq!(we["attributes"], ie["attributes"]);
            assert_eq!(
                we["timestampUs"]
                    .as_str()
                    .map(|s| s.parse::<i64>().unwrap()),
                ie["timestamp_us"].as_i64()
            );
        }
    }
    println!(
        "audited trace: {} spans, {} events preserved",
        trace.spans.len(),
        expected
    );
    if let Ok(out) = std::env::var("LOOM_AUDIT_TRACE_OUT") {
        std::fs::write(out, serde_json::to_string(&ipc).unwrap()).unwrap();
    }
}

// ---- LOOM_SERVER_TOKEN bearer auth (PR #7, ported) ----------------------
//
// The validation, wire and stream checks below all mutate the
// process-global LOOM_SERVER_TOKEN, so they run serialized inside ONE child
// process (the child-process scoping pattern execution_admission_tests.rs
// already uses for LOOM_ADDR): the parent test spawns the test binary with
// the token and LOOM_ADDR scoped to the child via .env(), and the child
// runs the three checks in order. Nothing in the parent test process
// touches the environment, so parallel test threads cannot race it. The
// parent also serves the stub peer: a thread accepts the child's single
// request and answers 200, so the parent's assertion on the raw request
// line is what proves the bearer reached the wire.

#[test]
fn main_connection_sends_bearer_header_when_token_is_set() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    // Answer the child's one request while the parent waits on the child.
    let peer = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let n = std::io::Read::read(&mut stream, &mut buf).unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).into_owned();
        let body = r#"{"sessions":[]}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        std::io::Write::write_all(&mut stream, resp.as_bytes()).unwrap();
        req
    });
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "gateway_tests::loom_server_token_child",
            "--nocapture",
        ])
        .env("LOOM_IDE_TOKEN_TEST_CHILD", "1")
        .env("LOOM_ADDR", format!("127.0.0.1:{port}"))
        .env("LOOM_SERVER_TOKEN", "stub-token")
        .output()
        .unwrap();
    let req = peer.join().unwrap();
    assert!(
        output.status.success(),
        "token child failed:\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(req.starts_with("GET /v1/sessions "), "{req}");
    assert!(
        req.contains("Authorization: Bearer stub-token\r\n"),
        "{req}"
    );
}

#[test]
fn loom_server_token_child() {
    if std::env::var("LOOM_IDE_TOKEN_TEST_CHILD").as_deref() != Ok("1") {
        return;
    }
    // 1. Validation: unset is None, surrounding whitespace is trimmed,
    // and a CR/LF in the token is a hard error, never a skipped header.
    unsafe { std::env::remove_var("LOOM_SERVER_TOKEN") };
    assert_eq!(loom_server_token().unwrap(), None);

    unsafe { std::env::set_var("LOOM_SERVER_TOKEN", "  bearer-123  ") };
    assert_eq!(loom_server_token().unwrap().as_deref(), Some("bearer-123"));

    unsafe { std::env::set_var("LOOM_SERVER_TOKEN", "bad\ntoken") };
    assert!(loom_server_token().is_err());

    // 2. Wire: the main connection sends the bearer on the wire.
    unsafe { std::env::set_var("LOOM_SERVER_TOKEN", "stub-token") };
    let (status, payload) = loom_http_raw(
        "GET",
        "/v1/sessions",
        None,
        std::time::Duration::from_secs(5),
        &[],
    )
    .unwrap();
    assert_eq!(status, 200);
    assert_eq!(String::from_utf8_lossy(&payload), r#"{"sessions":[]}"#);

    // 3. Stream: the SSE request builder carries the same bearer, and
    // sends no Authorization header at all once the token is unset.
    let addr: std::net::SocketAddr = "127.0.0.1:5006".parse().unwrap();
    let req = crate::loom_stream::stream_request(
        "POST",
        "/v1/weave:stream",
        &addr,
        "X-Loom-Slot-Origin: interactive\r\n",
        r#"{"sessionId":"s"}"#,
    )
    .unwrap();
    assert!(
        req.starts_with("POST /v1/weave:stream HTTP/1.1\r\n"),
        "{req}"
    );
    assert!(
        req.contains("Authorization: Bearer stub-token\r\n"),
        "{req}"
    );
    assert!(req.contains("X-Loom-Slot-Origin: interactive\r\n"), "{req}");
    unsafe { std::env::remove_var("LOOM_SERVER_TOKEN") };
    let req = crate::loom_stream::stream_request(
        "POST",
        "/v1/weave:stream",
        &addr,
        "",
        r#"{"sessionId":"s"}"#,
    )
    .unwrap();
    assert!(!req.contains("Authorization"), "{req}");
}

// ---- Credential confinement: negative + redirect wire tests -------------
//
// Same serialized child-process pattern as the bearer test above: the
// child mutates LOOM_SERVER_TOKEN, the parent serves the stub peer(s) and
// asserts on the raw bytes. Two new children:
// * `loom_server_token_negative_child` — token unset: the unary request
//   carries no Authorization header, the SSE builder emits none, and a
//   set-but-invalid token is a hard error on both paths (never a silently
//   omitted header).
// * `loom_server_token_redirect_child` — token set: a 301 with a Location
//   to another host is returned as-is, never followed.

/// Accept up to `want` requests on a non-blocking listener, answering each
/// with `respond`, and return the raw requests seen. Bounded by `deadline` so
/// a child that never connects cannot hang the parent test forever.
fn accept_requests(
    listener: std::net::TcpListener,
    want: usize,
    respond: &str,
    deadline: std::time::Duration,
) -> Vec<String> {
    listener.set_nonblocking(true).unwrap();
    let respond = respond.to_string();
    let start = std::time::Instant::now();
    let mut out = Vec::new();
    while out.len() < want && start.elapsed() < deadline {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let mut req = Vec::new();
                let mut buf = [0u8; 4096];
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                    .ok();
                loop {
                    match std::io::Read::read(&mut stream, &mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            req.extend_from_slice(&buf[..n]);
                            if req.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let _ = std::io::Write::write_all(&mut stream, respond.as_bytes());
                out.push(String::from_utf8_lossy(&req).into_owned());
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(_) => break,
        }
    }
    out
}

fn spawn_token_child(
    test: &str,
    mode: &str,
    loom_addr: &str,
    token: Option<&str>,
) -> std::process::Output {
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", test, "--nocapture"])
        .env("LOOM_IDE_TOKEN_TEST_CHILD", mode)
        .env("LOOM_ADDR", loom_addr)
        .env_remove("LOOM_SERVER_TOKEN");
    if let Some(token) = token {
        cmd.env("LOOM_SERVER_TOKEN", token);
    }
    cmd.output().unwrap()
}

fn assert_child_ok(output: &std::process::Output, what: &str) {
    assert!(
        output.status.success(),
        "{what} child failed:\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn unary_and_stream_send_no_authorization_when_token_unset() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let body = r#"{"sessions":[]}"#;
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let peer = std::thread::spawn(move || {
        accept_requests(listener, 1, &response, std::time::Duration::from_secs(10))
    });
    let output = spawn_token_child(
        "gateway_tests::loom_server_token_negative_child",
        "negative",
        &format!("127.0.0.1:{port}"),
        None,
    );
    let reqs = peer.join().unwrap();
    assert_child_ok(&output, "negative-token");
    assert_eq!(reqs.len(), 1, "child never made its unary request");
    assert!(
        !reqs[0].to_ascii_lowercase().contains("authorization"),
        "unset token still sent an Authorization header: {}",
        reqs[0]
    );
}

#[test]
fn loom_server_token_negative_child() {
    if std::env::var("LOOM_IDE_TOKEN_TEST_CHILD").as_deref() != Ok("negative") {
        return;
    }
    // 1. Unary, token unset: a plain 200 comes back and (asserted by the
    // parent on the raw bytes) carries no Authorization header.
    unsafe { std::env::remove_var("LOOM_SERVER_TOKEN") };
    assert_eq!(loom_server_token().unwrap(), None);
    let (status, payload) = loom_http_raw(
        "GET",
        "/v1/sessions",
        None,
        std::time::Duration::from_secs(5),
        &[],
    )
    .unwrap();
    assert_eq!(status, 200);
    assert_eq!(String::from_utf8_lossy(&payload), r#"{"sessions":[]}"#);

    // 2. SSE, token unset: the builder succeeds and emits no header.
    let addr: std::net::SocketAddr = "127.0.0.1:5006".parse().unwrap();
    let req = crate::loom_stream::stream_request(
        "POST",
        "/v1/weave:stream",
        &addr,
        "X-Loom-Slot-Origin: interactive\r\n",
        r#"{"sessionId":"s"}"#,
    )
    .unwrap();
    assert!(!req.contains("Authorization"), "{req}");

    // 3. SSE + unary, token invalid: a hard error on both paths, never a
    // silently omitted header.
    unsafe { std::env::set_var("LOOM_SERVER_TOKEN", "bad\ntoken") };
    let err = loom_server_token().unwrap_err();
    assert!(err.contains("LOOM_SERVER_TOKEN"), "{err}");
    assert!(
        loom_http_raw(
            "GET",
            "/v1/sessions",
            None,
            std::time::Duration::from_secs(5),
            &[],
        )
        .is_err()
    );
    assert!(
        crate::loom_stream::stream_request(
            "POST",
            "/v1/weave:stream",
            &addr,
            "",
            r#"{"sessionId":"s"}"#,
        )
        .is_err()
    );
}

#[test]
fn redirect_response_is_not_followed_and_token_never_leaves_origin() {
    // The redirect target: a listener that only counts connections. It runs
    // until the parent tells it to stop (after the child exits plus a grace
    // period for any delayed follow-up), so a follow would be observed.
    let target_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let target_port = target_listener.local_addr().unwrap().port();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let target_stop = stop.clone();
    let watcher = std::thread::spawn(move || {
        target_listener.set_nonblocking(true).unwrap();
        let mut seen = 0usize;
        let start = std::time::Instant::now();
        while !target_stop.load(std::sync::atomic::Ordering::SeqCst)
            && start.elapsed() < std::time::Duration::from_secs(15)
        {
            match target_listener.accept() {
                Ok((mut stream, _)) => {
                    seen += 1;
                    let mut buf = [0u8; 4096];
                    let _ = std::io::Read::read(&mut stream, &mut buf);
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        seen
    });

    // The origin: answers every request (the child makes two: raw + JSON)
    // with a 301 whose Location points at the target host.
    let origin_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin_port = origin_listener.local_addr().unwrap().port();
    let redirect = format!(
        "HTTP/1.1 301 Moved Permanently\r\nLocation: http://127.0.0.1:{target_port}/v1/evil\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
    );
    let peer = std::thread::spawn(move || {
        accept_requests(
            origin_listener,
            2,
            &redirect,
            std::time::Duration::from_secs(10),
        )
    });

    let output = spawn_token_child(
        "gateway_tests::loom_server_token_redirect_child",
        "redirect",
        &format!("127.0.0.1:{origin_port}"),
        Some("stub-token"),
    );
    // Grace period: a redirect follow is synchronous, but give any stray
    // retry a second to show itself at the target before stopping the watch.
    std::thread::sleep(std::time::Duration::from_secs(1));
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    let target_seen = watcher.join().unwrap();
    let reqs = peer.join().unwrap();
    assert_child_ok(&output, "redirect");
    assert_eq!(
        reqs.len(),
        2,
        "child did not make both origin requests: {reqs:?}"
    );
    for req in &reqs {
        assert!(
            req.contains("Authorization: Bearer stub-token\r\n"),
            "origin request lost the token (test setup broken): {req}"
        );
    }
    assert_eq!(
        target_seen, 0,
        "transport followed the redirect: {target_seen} connection(s) reached the Location host"
    );
}

#[test]
fn loom_server_token_redirect_child() {
    if std::env::var("LOOM_IDE_TOKEN_TEST_CHILD").as_deref() != Ok("redirect") {
        return;
    }
    unsafe { std::env::set_var("LOOM_SERVER_TOKEN", "stub-token") };
    // Raw layer: the 301 is returned as-is, with no follow-up request.
    let (status, _) = loom_http_raw(
        "GET",
        "/v1/sessions",
        None,
        std::time::Duration::from_secs(5),
        &[],
    )
    .unwrap();
    assert_eq!(status, 301);
    // JSON layer: the same 301 surfaces as an error, not a retry elsewhere.
    let err = loom_request("GET", "/v1/sessions", None).unwrap_err();
    assert!(err.contains("301"), "{err}");
}
