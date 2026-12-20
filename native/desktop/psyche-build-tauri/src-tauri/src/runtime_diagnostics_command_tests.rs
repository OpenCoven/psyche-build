use crate::runtime_diagnostics::{stress_authorized_for, NativeRuntimeReport, ProcessMetrics};

#[test]
fn runtime_diagnostics_omits_unavailable_engine_version_and_metrics() {
    let report =
        NativeRuntimeReport::from_parts("linux", "x86_64", "WebKitGTK", None, None, true, false);
    let json = serde_json::to_value(report).unwrap();
    assert!(json.get("engineVersion").is_none());
    assert!(json.get("process").is_none());
}

#[test]
fn runtime_diagnostics_production_never_authorizes_the_stress_harness() {
    assert!(!stress_authorized_for(false, Some("1")));
    assert!(stress_authorized_for(true, Some("1")));
    assert!(!stress_authorized_for(true, Some("0")));
    assert!(!stress_authorized_for(true, Some("true")));
}

#[test]
fn runtime_diagnostics_uses_stable_camel_case_process_fields() {
    let report = NativeRuntimeReport::from_parts(
        "macos",
        "aarch64",
        "WKWebView",
        Some("17.6".to_string()),
        Some(ProcessMetrics {
            cpu_percent: Some(12.5),
            rss_bytes: Some(4096),
        }),
        true,
        true,
    );

    let json = serde_json::to_value(report).unwrap();

    assert!(json.get("engineVersion").is_some());
    assert!(json.get("debugBuild").is_some());
    assert!(json.get("stressAuthorized").is_some());
    assert!(json.get("engine_version").is_none());
    assert!(json.get("debug_build").is_none());
    assert!(json.get("stress_authorized").is_none());

    let process = json.get("process").unwrap();
    assert!(process.get("cpuPercent").is_some());
    assert!(process.get("rssBytes").is_some());
    assert!(process.get("cpu_percent").is_none());
    assert!(process.get("rss_bytes").is_none());
}
