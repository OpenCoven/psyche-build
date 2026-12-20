use super::*;
use std::cell::Cell;
use std::time::{Duration, Instant};

fn authorize(
    authorizations: &BrowserShortcutAuthorizations,
    label: &str,
    secret: &str,
    now: Instant,
    next_secret: &str,
    dispatched: &Cell<usize>,
) -> Result<String, String> {
    authorizations.authorize_and_rotate(
        label,
        secret,
        now,
        || Ok(next_secret.to_string()),
        || {
            dispatched.set(dispatched.get() + 1);
            Ok(())
        },
    )
}

#[test]
fn browser_app_shortcut_accepts_supported_mappings() {
    let label = "psyche-browser-project-1";
    assert_eq!(
        resolve_browser_app_shortcut(label, "terminal-pane").unwrap(),
        "browser:shortcut-terminal-pane"
    );
    assert_eq!(
        resolve_browser_app_shortcut(label, "composer").unwrap(),
        "browser:shortcut-composer"
    );
    assert_eq!(
        resolve_browser_app_shortcut(label, "composer-toggle").unwrap(),
        "browser:shortcut-composer-toggle"
    );
}

#[test]
fn browser_app_shortcut_rejects_untrusted_callers_and_unknown_actions() {
    assert!(resolve_browser_app_shortcut("main", "terminal-pane").is_err());
    assert!(resolve_browser_app_shortcut("psyche-browser-project-1", "new-tab").is_err());
    // New sessions are shells only, so a page's ⌘D is its own again.
    assert!(resolve_browser_app_shortcut("psyche-browser-project-1", "agent-pane").is_err());
}

#[test]
fn browser_app_shortcut_rejects_invalid_secrets_without_dispatching() {
    let authorizations = BrowserShortcutAuthorizations::default();
    let label = "psyche-browser-project-1";
    authorizations.install(label, "initial-secret".to_string());
    let dispatched = Cell::new(0);

    assert!(authorize(
        &authorizations,
        label,
        "wrong-secret",
        Instant::now(),
        "next-secret",
        &dispatched,
    )
    .is_err());
    assert_eq!(dispatched.get(), 0);
}

#[test]
fn browser_app_shortcut_rotates_only_after_successful_dispatch() {
    let authorizations = BrowserShortcutAuthorizations::default();
    let label = "psyche-browser-project-1";
    authorizations.install(label, "initial-secret".to_string());
    let now = Instant::now();

    let failed = authorizations.authorize_and_rotate(
        label,
        "initial-secret",
        now,
        || Ok("unused-secret".to_string()),
        || Err("dispatch failed".to_string()),
    );
    assert_eq!(failed.unwrap_err(), "dispatch failed");

    let dispatched = Cell::new(0);
    assert_eq!(
        authorize(
            &authorizations,
            label,
            "initial-secret",
            now,
            "rotated-secret",
            &dispatched,
        )
        .unwrap(),
        "rotated-secret"
    );
    assert_eq!(dispatched.get(), 1);
    assert!(authorize(
        &authorizations,
        label,
        "initial-secret",
        now + MIN_BROWSER_SHORTCUT_INTERVAL,
        "another-secret",
        &dispatched,
    )
    .is_err());
}

#[test]
fn browser_app_shortcut_rate_limits_without_rotating() {
    let authorizations = BrowserShortcutAuthorizations::default();
    let label = "psyche-browser-project-1";
    authorizations.install(label, "initial-secret".to_string());
    let now = Instant::now();
    let dispatched = Cell::new(0);

    authorize(
        &authorizations,
        label,
        "initial-secret",
        now,
        "second-secret",
        &dispatched,
    )
    .unwrap();
    assert!(authorize(
        &authorizations,
        label,
        "second-secret",
        now + MIN_BROWSER_SHORTCUT_INTERVAL - Duration::from_millis(1),
        "too-fast-secret",
        &dispatched,
    )
    .is_err());
    assert_eq!(dispatched.get(), 1);
    assert_eq!(
        authorize(
            &authorizations,
            label,
            "second-secret",
            now + MIN_BROWSER_SHORTCUT_INTERVAL,
            "third-secret",
            &dispatched,
        )
        .unwrap(),
        "third-secret"
    );
    assert_eq!(dispatched.get(), 2);
}

#[test]
fn browser_app_shortcut_navigation_reset_restores_initial_secret() {
    let authorizations = BrowserShortcutAuthorizations::default();
    let label = "psyche-browser-project-1";
    authorizations.install(label, "initial-secret".to_string());
    let now = Instant::now();
    let dispatched = Cell::new(0);

    authorize(
        &authorizations,
        label,
        "initial-secret",
        now,
        "rotated-secret",
        &dispatched,
    )
    .unwrap();
    assert!(authorizations.reset(label));
    assert_eq!(
        authorize(
            &authorizations,
            label,
            "initial-secret",
            now,
            "post-navigation-secret",
            &dispatched,
        )
        .unwrap(),
        "post-navigation-secret"
    );
    assert!(authorize(
        &authorizations,
        label,
        "rotated-secret",
        now + MIN_BROWSER_SHORTCUT_INTERVAL,
        "unused-secret",
        &dispatched,
    )
    .is_err());
}

#[test]
fn browser_app_shortcut_cleanup_removes_authorization() {
    let authorizations = BrowserShortcutAuthorizations::default();
    let label = "psyche-browser-project-1";
    authorizations.install(label, "initial-secret".to_string());
    assert!(authorizations.remove(label));

    let dispatched = Cell::new(0);
    assert!(authorize(
        &authorizations,
        label,
        "initial-secret",
        Instant::now(),
        "next-secret",
        &dispatched,
    )
    .is_err());
    assert_eq!(dispatched.get(), 0);
}

#[test]
fn browser_app_shortcut_secret_is_random_hex() {
    let secret = random_browser_shortcut_secret().unwrap();
    assert_eq!(secret.len(), 64);
    assert!(secret.bytes().all(|byte| byte.is_ascii_hexdigit()));
}

#[test]
fn browser_automation_result_accepts_bounded_success_and_failure_payloads() {
    let success: BrowserAutomationResultPayload = serde_json::from_value(serde_json::json!({
        "actionId": "action-1",
        "tabId": "tab-1",
        "generation": 1,
        "value": null
    }))
    .unwrap();
    assert!(success.validate().is_ok());

    let failure: BrowserAutomationResultPayload = serde_json::from_value(serde_json::json!({
        "actionId": "action-1",
        "tabId": "tab-1",
        "generation": 1,
        "error": { "code": "effect_unknown" }
    }))
    .unwrap();
    assert!(failure.validate().is_ok());
}

#[test]
fn browser_automation_result_rejects_unbounded_or_ambiguous_payloads() {
    let unknown_code: BrowserAutomationResultPayload = serde_json::from_value(serde_json::json!({
        "actionId": "action-1",
        "tabId": "tab-1",
        "generation": 1,
        "error": { "code": "forged" }
    }))
    .unwrap();
    assert!(unknown_code.validate().is_err());

    assert!(
        serde_json::from_value::<BrowserAutomationResultPayload>(serde_json::json!({
            "actionId": "action-1",
            "tabId": "tab-1",
            "generation": 1,
            "value": {},
            "error": { "code": "automation_failed" }
        }))
        .is_err()
    );

    let oversized: BrowserAutomationResultPayload = serde_json::from_value(serde_json::json!({
        "actionId": "action-1",
        "tabId": "tab-1",
        "generation": 1,
        "value": "x".repeat(MAX_PROVIDER_RESULT_BYTES)
    }))
    .unwrap();
    assert!(oversized.validate().is_err());
}

#[test]
fn browser_automation_result_consumes_only_the_exact_pending_correlation() {
    let authorizations = BrowserAutomationAuthorizations::default();
    let correlation = BrowserAutomationCorrelation {
        action_id: "action-1".to_string(),
        tab_id: "tab-1".to_string(),
        generation: 7,
    };
    authorizations.install("psyche-browser-project-1", correlation.clone());
    assert!(!authorizations.consume("psyche-browser-project-2", &correlation));
    assert!(!authorizations.consume(
        "psyche-browser-project-1",
        &BrowserAutomationCorrelation {
            generation: 8,
            ..correlation.clone()
        },
    ));
    assert!(authorizations.consume("psyche-browser-project-1", &correlation));
    assert!(!authorizations.consume("psyche-browser-project-1", &correlation));
}

#[test]
fn browser_script_callback_is_stable_only_for_the_same_document() {
    assert_eq!(
        classify_browser_script_callback(
            Err::<String, _>("automation_failed".to_string()),
            "approved-token",
            Ok("approved-token".to_string()),
        ),
        Err("automation_failed".to_string()),
    );
    assert_eq!(
        classify_browser_script_callback(
            Ok("old result"),
            "approved-token",
            Ok("replacement-token".to_string()),
        ),
        Err("effect_unknown".to_string()),
    );
}

#[test]
fn browser_snapshot_completion_requires_unchanged_document_authority() {
    let identity = BrowserFocusIdentity {
        generation: 70,
        navigation_token: "approved-document".to_string(),
        document_url: "https://old.example/account".to_string(),
    };
    let replacement = BrowserFocusIdentity {
        generation: 71,
        navigation_token: "replacement-document".to_string(),
        document_url: "https://new.example/dashboard".to_string(),
    };

    assert!(browser_document_authority_unchanged(
        "https://old.example/account",
        &identity,
        "https://old.example/account",
        Some(&identity),
    ));
    assert!(!browser_document_authority_unchanged(
        "https://old.example/account",
        &identity,
        "https://new.example/dashboard",
        Some(&replacement),
    ));
    assert!(!browser_document_authority_unchanged(
        "https://old.example/account",
        &identity,
        "https://old.example/account",
        None,
    ));
}

#[test]
fn page_initiated_page_load_retires_exact_native_authority() {
    let label = "psyche-browser-page-load-retirement".to_string();
    let identity = BrowserFocusIdentity {
        generation: 71,
        navigation_token: "old-document".to_string(),
        document_url: "https://old.example/account".to_string(),
    };
    install_browser_focus_identity(label.clone(), identity.clone());

    assert!(retire_browser_authority_for_page_load(
        &label,
        "https://new.example/dashboard",
    ));
    assert_eq!(browser_focus_identity(&label), None);

    install_browser_focus_identity(label.clone(), identity.clone());
    assert!(retire_browser_authority_for_page_load(
        &label,
        "https://old.example/settings",
    ));
    assert_eq!(browser_focus_identity(&label), None);

    install_browser_focus_identity(label.clone(), identity);
    assert!(retire_browser_authority_for_page_load(
        &label,
        "https://old.example/account",
    ));
    assert_eq!(browser_focus_identity(&label), None);
    retire_browser_focus_label(&label);
}

#[test]
fn exact_document_authority_rejects_same_origin_replacement_but_accepts_route_updates() {
    let label = "psyche-browser-exact-document-authority".to_string();
    let identity = BrowserFocusIdentity {
        generation: 72,
        navigation_token: "live-document".to_string(),
        document_url: "https://old.example/account".to_string(),
    };
    install_browser_focus_identity(label.clone(), identity.clone());

    assert_eq!(
        ensure_live_browser_document_authority(&label, "https://old.example/settings").unwrap_err(),
        "browser document authority was replaced"
    );
    assert_eq!(browser_focus_identity(&label), None);

    install_browser_focus_identity(label.clone(), identity.clone());
    assert!(refresh_browser_focus_identity_document_url(
        &label,
        identity.generation,
        &identity.navigation_token,
        "https://old.example/settings",
    ));
    assert_eq!(
        ensure_live_browser_document_authority(&label, "https://old.example/settings")
            .unwrap()
            .document_url,
        "https://old.example/settings".to_string()
    );
    retire_browser_focus_label(&label);
}

#[test]
fn browser_script_execution_uses_the_document_context_world() {
    assert_eq!(
        browser_script_execution_world_name(),
        BROWSER_SCRIPT_CONTEXT_WORLD_NAME
    );
}

#[test]
fn browser_title_bridge_does_not_observe_document_mutations() {
    let script = browser_title_initialization_script();

    assert!(!script.contains("MutationObserver"));
    assert!(!script.contains("childList: true"));
    assert!(!script.contains("subtree: true"));
}

#[test]
fn browser_script_worker_runtime_is_embedded_and_bounded() {
    assert!(
        include_str!("../../web/control/browser-script-worker-runtime.js")
            .contains("installBrowserScriptWorkerRuntime")
    );
    assert_eq!(MAX_BROWSER_SCRIPT_ARGS_BYTES, 256 * 1024);
}
