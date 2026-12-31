//! Desktop application composition root.
//!
//! Extracted from `lib.rs` under #197 slice 1. This module constructs and
//! registers capabilities; it deliberately implements none of them. Command
//! bodies, state types, and domain logic stay where they were, so this is a
//! relocation rather than a redesign.
//!
//! Two orderings here are load-bearing and must survive future edits:
//!
//! - the macOS FPS plugin registers before Tauri creates any webview, and
//! - `setup` tolerates `configure_window` failure rather than aborting launch.
//!
//! Neither is observable in CI. A regression in the first shows up only as a
//! ProMotion display silently falling back to 60 Hz at runtime.

use super::*;

#[cfg(test)]
mod tests {
    use std::path::Path;

    use tauri::utils::config::WindowConfig;
    use tauri_runtime::webview::WebviewAttributes;

    fn manifest_file(name: &str) -> Option<String> {
        match std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(name)) {
            Ok(text) => Some(text.replace("\r\n", "\n")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => panic!("{name}: {error}"),
        }
    }

    /// The windows the app creates on this target. A platform config's
    /// `app.windows` replaces the base list, because Tauri merges the two as a
    /// JSON merge patch.
    fn configured_windows() -> Vec<WindowConfig> {
        let windows = |name: &str| {
            manifest_file(name).and_then(|text| {
                let config: serde_json::Value = serde_json::from_str(&text).expect(name);
                config.pointer("/app/windows").cloned()
            })
        };
        let platform = if cfg!(target_os = "macos") {
            "tauri.macos.conf.json"
        } else if cfg!(target_os = "windows") {
            "tauri.windows.conf.json"
        } else {
            "tauri.linux.conf.json"
        };
        let list = windows(platform)
            .or_else(|| windows("tauri.conf.json"))
            .expect("a configured window list");
        serde_json::from_value(list).expect("window configs parse")
    }

    // In the acceptance profile, each window is built from its config and then
    // given the profile's store with the direct setter (`run` below). On macOS
    // tauri-runtime-wry 2.14.0 hands WebKit `profile_identifier`, falling back
    // to `data_store_identifier`. So the store is the one used only while the
    // converted config brings no identifier of its own.
    #[test]
    #[allow(deprecated)]
    fn acceptance_store_is_the_one_each_configured_window_uses() {
        let store = [42; 16];
        let windows = configured_windows();
        assert!(!windows.is_empty());
        for window in &windows {
            // This is the actual locked runtime conversion, not a source-text proxy.
            let mut attributes = WebviewAttributes::from(window);
            assert_eq!(attributes.profile_identifier, None, "{}", window.label);
            assert_eq!(attributes.data_store_identifier, None, "{}", window.label);
            // What `.data_store_identifier(profile.main_store)` sets.
            attributes.data_store_identifier = Some(store);
            let used = attributes
                .profile_identifier
                .or(attributes.data_store_identifier);
            assert_eq!(used, Some(store), "{}", window.label);
        }
    }

    #[test]
    fn store_precedence_was_read_for_the_locked_tauri_runtime_wry() {
        // The precedence above was read in tauri-runtime-wry 2.14.0, where it
        // creates a macOS webview. tauri 2.13 holds that crate on ~2.14.0. Read
        // the new source again before moving to another line.
        let lock = manifest_file("Cargo.lock").expect("Cargo.lock");
        let entry = lock
            .split("[[package]]")
            .find(|entry| entry.contains("\nname = \"tauri-runtime-wry\"\n"))
            .expect("a locked tauri-runtime-wry");
        assert!(
            entry.contains("\nversion = \"2.14."),
            "tauri-runtime-wry left 2.14:{entry}"
        );
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    match acceptance::initialize(&context.config().identifier) {
        Ok(true) => {
            println!("acceptance profile prepared; GUI not launched");
            return;
        }
        Ok(false) => {}
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(64);
        }
    }
    let mut acceptance_windows = Vec::new();
    if acceptance::active() {
        for window in &mut context.config_mut().app.windows {
            if window.create {
                acceptance_windows.push(window.clone());
                window.create = false;
            }
        }
    }
    env_logger::init();

    let runtime_diagnostics_state = RuntimeDiagnosticsState::from_startup();
    let native_project_authority = NativeProjectAuthority::from_startup();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder
        // Registers before Tauri creates any webview, including child browser
        // webviews, so WKWebView does not silently constrain visual updates to
        // 60 Hz on macOS 13–15 and before setup/run lifecycle hooks execute.
        .plugin(tauri_plugin_macos_fps::init());
    let builder = if acceptance::active() {
        builder.plugin(tauri_plugin_dialog::init())
    } else {
        builder
            // Its page script takes over clicks on target="_blank" links in every
            // view. In a browser pane that swallows the click: those links are
            // opened as tabs instead.
            .plugin(
                tauri_plugin_opener::Builder::new()
                    .open_js_links_on_click(false)
                    .build(),
            )
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_clipboard_manager::init())
            .plugin(session_title::plugin())
    };
    builder
        .manage(runtime_diagnostics_state)
        .manage(support_bundle::SupportBundleJobs::default())
        .manage(native_project_authority)
        .manage(ProjectSources::default())
        .manage(UpdateCheck::from_startup())
        .manage(MetricsState::default())
        .manage(ControlProviderState::default())
        .manage(BrowserShortcutAuthorizations::default())
        .manage(BrowserAutomationAuthorizations::default())
        // Project authority is reconciled once per main-window *document*.
        // When the trusted main webview starts loading a page (first launch
        // or a reload), suspend authority until that page reconciles its
        // restored workspace. Child browser webviews never reach this.
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && matches!(payload.event(), PageLoadEvent::Started) {
                // Every document starts with the sidebar open, and the window
                // controls show whenever it is. Undo a collapse left by the
                // previous document, even if this page never finishes loading.
                if let Err(error) = platform::set_window_controls_visible(&webview.window(), true) {
                    log::warn!("window controls unavailable: {error}");
                }
                let document = webview
                    .app_handle()
                    .state::<NativeProjectAuthority>()
                    .begin_main_document();
                // Terminal attach clients belong to the document that started
                // them. Take them now, in the same step that retires that
                // document, so no attach can slip between; end them off the
                // event loop so the reloaded page can re-attach its tmux
                // sessions.
                let previous = pty_launch::ATTACH_CLIENTS.lock().begin_document(document);
                if !previous.is_empty() {
                    tauri::async_runtime::spawn_blocking(move || {
                        pty_launch::release_attach_clients(previous)
                    });
                }
            }
        })
        .invoke_handler(|invoke| {
            if !acceptance::command_allowed(invoke.message.command()) {
                invoke
                    .resolver
                    .reject("optional integration is disabled in the acceptance profile");
                return true;
            }
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                pty_start,
                pty_attach,
                pane_session_metrics,
                canonical_project_path,
                native_project_open,
                native_project_init,
                native_project_location,
                native_project_clone,
                native_project_clone_cancel,
                native_project_reconcile,
                native_project_close,
                pty_write,
                pty_resize,
                pty_ack,
                pty_set_visibility,
                pty_stop,
                pty_current_generation,
                pty_list,
                pty_transport_metrics,
                browser_app_shortcut,
                browser_report_title,
                browser_automation_result,
                browser_navigate,
                browser_set_bounds,
                browser_hide,
                browser_hide_all_except,
                browser_destroy,
                browser_destroy_many,
                browser_current_url,
                browser_adopt_document,
                browser_reload,
                browser_eval,
                browser_script,
                browser_snapshot,
                app_environment,
                coven_sessions,
                coven_launch_session,
                coven_launch_capabilities,
                coven_session_kill,
                workspace_load,
                workspace_save,
                native_session_create,
                native_session_list,
                native_session_stop,
                native_session_activity,
                session_title_generate,
                native_session_capture,
                agent_skills,
                fs_list_dir,
                fs_read_text,
                fs_write_text,
                git_status,
                git_worktrees,
                git_diff,
                git_log,
                workspace_metrics,
                control_provider_start,
                control_provider_stop,
                control_provider_upsert,
                control_provider_remove,
                control_provider_complete,
                control_provider_shutdown,
                control_operator_submit,
                control_state,
                runtime_diagnostics,
                runtime_process_metrics,
                window_controls_set_visible,
                support_bundle_start,
                support_bundle_status,
                support_bundle_cancel,
                support_bundle_reveal,
                update_status,
                update_skip_version,
                update_dismiss,
                update_set_checks_enabled,
                #[cfg(debug_assertions)]
                diagnostics_spawn_fixture,
                #[cfg(debug_assertions)]
                diagnostics_cycle_window,
            ];
            handler(invoke)
        })
        .setup(move |app| {
            if let Some(profile) = acceptance::profile() {
                for window in &acceptance_windows {
                    // Set the store after the config is converted; on macOS a
                    // profile identifier would win over it (see the tests
                    // above). tauri 2.13 deprecates this setter for
                    // `profile_identifier`, which selects the same
                    // WKWebsiteDataStore on macOS.
                    #[allow(deprecated)]
                    tauri::WebviewWindowBuilder::from_config(app, window)?
                        .data_store_identifier(profile.main_store)
                        .incognito(false)
                        .build()?;
                }
            }
            // App-scoped update state lives under the app data directory
            // (`~/Library/Application Support/dev.opencoven.psyche` on macOS),
            // never in a project config. The acceptance profile keeps none.
            if !acceptance::active() {
                match app.path().app_data_dir() {
                    Ok(directory) => {
                        app.state::<UpdateCheck>().initialize(directory);
                        update_check::spawn_scheduler(app.handle().clone());
                    }
                    Err(_) => {
                        // Bounded: the error text could carry a path.
                        log::error!("update check unavailable: no app data directory");
                        app.state::<UpdateCheck>().mark_unavailable();
                    }
                }
            }
            if let Err(error) = platform::configure_window(app) {
                log::warn!("optional window configuration unavailable: {error}");
            }
            Ok(())
        })
        .run(context)
        .expect("error while running tauri application");
}
