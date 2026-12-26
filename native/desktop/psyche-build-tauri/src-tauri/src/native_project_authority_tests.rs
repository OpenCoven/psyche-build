use super::*;

fn authorize_project_for_test(authority: &NativeProjectAuthority, root: &Path) {
    authority.reconcile_startup_roots(&[]).unwrap();
    authority.authorize_native_open(root).unwrap();
}

fn revoke_project_for_test(authority: &NativeProjectAuthority, root: &Path) {
    authority.revoke_native_open(root).unwrap();
}

#[test]
fn native_project_authority_starts_fail_closed() {
    let tree = tempfile::TempDir::new().unwrap();
    assert!(NativeProjectAuthority::from_workspace_path(
        &tree.path().join("missing-workspace.json")
    )
    .unwrap()
    .open_project_roots()
    .is_empty());
}

#[test]
fn native_project_authority_is_bounded_and_existing_roots_are_idempotent() {
    let tree = tempfile::TempDir::new().unwrap();
    let authority = NativeProjectAuthority::default();
    let first = tree.path().join("project-0");
    std::fs::create_dir_all(&first).unwrap();

    authorize_project_for_test(&authority, &first);
    authority.authorize_native_open(&first).unwrap();
    for index in 1..10 {
        let root = tree.path().join(format!("project-{index}"));
        std::fs::create_dir_all(&root).unwrap();
        authority.authorize_native_open(&root).unwrap();
    }

    let overflow = tree.path().join("project-10");
    std::fs::create_dir_all(&overflow).unwrap();
    assert_eq!(
        authority.authorize_native_open(&overflow).unwrap_err(),
        "native project authority limit reached (10)"
    );
    assert_eq!(authority.open_project_roots().len(), 10);
}

#[test]
fn revoked_project_authority_rejects_stale_launch_scope() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let authority = NativeProjectAuthority::default();
    authorize_project_for_test(&authority, &root);

    revoke_project_for_test(&authority, &root);

    assert!(authority.open_project_roots().is_empty());
}

#[test]
fn failed_project_revocation_restores_open_authority() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let authority = NativeProjectAuthority::default();
    authorize_project_for_test(&authority, &root);

    let result = authority
        .revoke_native_open_with(&root, |_, _| Err("injected revocation failure".to_string()));

    assert_eq!(result.unwrap_err(), "injected revocation failure");
    assert_eq!(
        authority.open_project_roots(),
        vec![root.canonicalize().unwrap()]
    );
    assert!(authority.claim_submission(&root).is_ok());
}

#[test]
fn non_removing_project_revocation_restores_open_authority() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let authority = NativeProjectAuthority::default();
    authorize_project_for_test(&authority, &root);

    assert!(!authority
        .revoke_native_open_with(&root, |_, _| Ok(false))
        .unwrap());

    assert_eq!(
        authority.open_project_roots(),
        vec![root.canonicalize().unwrap()]
    );
    assert!(authority.claim_submission(&root).is_ok());
}

#[test]
fn project_revocation_waits_for_native_session_submission_leases() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let authority = NativeProjectAuthority::default();
    authorize_project_for_test(&authority, &root);
    let lease = authority.claim_submission(&root).unwrap();
    let revoking_authority = authority.clone();
    let revoking_root = root.clone();
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let revoke = std::thread::spawn(move || {
        started_tx.send(()).unwrap();
        revoking_authority.revoke_native_open(&revoking_root)
    });
    started_rx.recv().unwrap();

    while authority.open_project_roots().len() == 1 {
        std::thread::yield_now();
    }
    assert!(authority.claim_submission(&root).is_err());
    assert!(!revoke.is_finished());

    drop(lease);
    assert!(revoke.join().unwrap().unwrap());
    assert!(authority.open_project_roots().is_empty());
}

#[test]
fn startup_project_authority_rehydrates_preexisting_persisted_roots() {
    let tree = tempfile::TempDir::new().unwrap();
    let workspace_path = tree.path().join("workspace.json");
    let saved_root = tree.path().join("saved");
    std::fs::create_dir_all(&saved_root).unwrap();
    let workspace = serde_json::json!({
        "version": 3,
        "activeProjectId": "saved",
        "activeThreadId": null,
        "projects": [{
            "id": "saved",
            "name": "Saved",
            "root": saved_root.to_string_lossy(),
        }],
        "sessions": [],
        "paneLayouts": [],
    });
    native_workspace::save_workspace_to(&workspace_path, &workspace).unwrap();

    let authority = NativeProjectAuthority::from_workspace_path(&workspace_path).unwrap();

    assert!(authority.claim_submission(&saved_root).is_err());
    authority
        .reconcile_startup_roots(&[saved_root.to_string_lossy().into_owned()])
        .unwrap();
    assert!(authority.claim_submission(&saved_root).is_ok());
}

#[test]
fn startup_project_authority_keeps_valid_roots_when_an_absolute_root_is_missing() {
    let tree = tempfile::TempDir::new().unwrap();
    let workspace_path = tree.path().join("workspace.json");
    let saved_root = tree.path().join("saved");
    let missing_root = tree.path().join("missing");
    std::fs::create_dir_all(&saved_root).unwrap();
    let workspace = serde_json::json!({
        "version": 3,
        "activeProjectId": "saved",
        "activeThreadId": null,
        "projects": [
            {
                "id": "saved",
                "name": "Saved",
                "root": saved_root.to_string_lossy(),
            },
            {
                "id": "missing",
                "name": "Missing",
                "root": missing_root.to_string_lossy(),
            }
        ],
        "sessions": [],
        "paneLayouts": [],
    });
    native_workspace::save_workspace_to(&workspace_path, &workspace).unwrap();

    let authority = NativeProjectAuthority::from_workspace_path(&workspace_path).unwrap();

    authority
        .reconcile_startup_roots(&[saved_root.to_string_lossy().into_owned()])
        .unwrap();
    assert!(authority.claim_submission(&saved_root).is_ok());
    assert!(authority.claim_submission(&missing_root).is_err());
    assert_eq!(
        authority.open_project_roots(),
        vec![saved_root.canonicalize().unwrap()]
    );
}

#[test]
fn startup_project_authority_snapshot_cannot_be_mutated_by_later_workspace_saves() {
    let tree = tempfile::TempDir::new().unwrap();
    let workspace_path = tree.path().join("workspace.json");
    let saved_root = tree.path().join("saved");
    let later_root = tree.path().join("later");
    std::fs::create_dir_all(&saved_root).unwrap();
    std::fs::create_dir_all(&later_root).unwrap();
    let workspace = |root: &Path| {
        serde_json::json!({
            "version": 3,
            "activeProjectId": "project",
            "activeThreadId": null,
            "projects": [{
                "id": "project",
                "name": "Project",
                "root": root.to_string_lossy(),
            }],
            "sessions": [],
            "paneLayouts": [],
        })
    };
    native_workspace::save_workspace_to(&workspace_path, &workspace(&saved_root)).unwrap();
    let authority = NativeProjectAuthority::from_workspace_path(&workspace_path).unwrap();
    authority
        .reconcile_startup_roots(&[saved_root.to_string_lossy().into_owned()])
        .unwrap();

    native_workspace::save_workspace_to(&workspace_path, &workspace(&later_root)).unwrap();

    assert!(authority.claim_submission(&saved_root).is_ok());
    assert!(authority.claim_submission(&later_root).is_err());
    assert!(authority.authorize_native_open(&later_root).is_ok());
    assert!(authority.claim_submission(&later_root).is_ok());
}

#[test]
fn startup_project_authority_reconciliation_only_retains_authorized_roots() {
    let tree = tempfile::TempDir::new().unwrap();
    let retained_root = tree.path().join("retained");
    let omitted_root = tree.path().join("omitted");
    let arbitrary_root = tree.path().join("arbitrary");
    std::fs::create_dir_all(&retained_root).unwrap();
    std::fs::create_dir_all(&omitted_root).unwrap();
    std::fs::create_dir_all(&arbitrary_root).unwrap();
    let authority = NativeProjectAuthority::default();
    authority
        .authorize_canonical_native_open(retained_root.canonicalize().unwrap())
        .unwrap();
    authority
        .authorize_canonical_native_open(omitted_root.canonicalize().unwrap())
        .unwrap();

    authority
        .reconcile_startup_roots(&[retained_root.to_string_lossy().into_owned()])
        .unwrap();

    assert!(authority.claim_submission(&retained_root).is_ok());
    assert!(authority.claim_submission(&omitted_root).is_err());
    assert!(authority
        .reconcile_startup_roots(&[arbitrary_root.to_string_lossy().into_owned()])
        .is_err());
    assert!(authority.claim_submission(&retained_root).is_ok());
}

#[test]
fn startup_project_authority_rejects_submissions_until_reconciled_once() {
    let tree = tempfile::TempDir::new().unwrap();
    let retained_root = tree.path().join("retained");
    let omitted_root = tree.path().join("omitted");
    std::fs::create_dir_all(&retained_root).unwrap();
    std::fs::create_dir_all(&omitted_root).unwrap();
    let authority = NativeProjectAuthority::default();
    authority
        .authorize_canonical_native_open(retained_root.canonicalize().unwrap())
        .unwrap();
    authority
        .authorize_canonical_native_open(omitted_root.canonicalize().unwrap())
        .unwrap();

    assert!(authority.claim_submission(&retained_root).is_err());
    assert!(authority.open_project_roots().is_empty());
    authority
        .reconcile_startup_roots(&[retained_root.to_string_lossy().into_owned()])
        .unwrap();
    assert!(authority.claim_submission(&retained_root).is_ok());
    assert!(authority
        .reconcile_startup_roots(&[retained_root.to_string_lossy().into_owned()])
        .is_err());
    assert!(authority.claim_submission(&omitted_root).is_err());
}

#[test]
fn a_new_main_document_reconciles_again_without_gaining_authority() {
    let tree = tempfile::TempDir::new().unwrap();
    let retained_root = tree.path().join("retained");
    let dropped_root = tree.path().join("dropped");
    let arbitrary_root = tree.path().join("arbitrary");
    for root in [&retained_root, &dropped_root, &arbitrary_root] {
        std::fs::create_dir_all(root).unwrap();
    }
    let authority = NativeProjectAuthority::default();
    for root in [&retained_root, &dropped_root] {
        authority
            .authorize_canonical_native_open(root.canonicalize().unwrap())
            .unwrap();
    }
    let both = [
        retained_root.to_string_lossy().into_owned(),
        dropped_root.to_string_lossy().into_owned(),
    ];
    authority.reconcile_startup_roots(&both).unwrap();
    assert_eq!(
        authority.reconcile_startup_roots(&both).unwrap_err(),
        RECONCILE_ALREADY_DONE
    );

    // Reload: the old document's grants are suspended until the new one
    // reconciles, so nothing can act on a project mid-reload.
    authority.begin_main_document();
    assert!(authority.claim_submission(&retained_root).is_err());
    assert!(authority.authorize_native_open(&arbitrary_root).is_err());
    assert!(authority.open_project_roots().is_empty());

    // The new document cannot widen authority to a root never opened.
    assert_eq!(
        authority
            .reconcile_startup_roots(&[arbitrary_root.to_string_lossy().into_owned()])
            .unwrap_err(),
        RECONCILE_UNKNOWN_ROOT
    );
    assert!(authority.claim_submission(&arbitrary_root).is_err());

    // It can narrow it, and is again one-shot for its own lifetime.
    authority
        .reconcile_startup_roots(&[retained_root.to_string_lossy().into_owned()])
        .unwrap();
    assert!(authority.claim_submission(&retained_root).is_ok());
    assert!(authority.claim_submission(&dropped_root).is_err());
    assert_eq!(
        authority
            .reconcile_startup_roots(&[retained_root.to_string_lossy().into_owned()])
            .unwrap_err(),
        RECONCILE_ALREADY_DONE
    );
}

#[test]
fn a_new_main_document_cannot_reconcile_away_an_in_flight_submission() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let authority = NativeProjectAuthority::default();
    authority
        .authorize_canonical_native_open(root.canonicalize().unwrap())
        .unwrap();
    authority
        .reconcile_startup_roots(&[root.to_string_lossy().into_owned()])
        .unwrap();
    let lease = authority.claim_submission(&root).unwrap();

    let document = authority.begin_main_document();
    assert_eq!(
        authority
            .reconcile_startup_roots_within(&[], document, Duration::ZERO)
            .unwrap_err(),
        RECONCILE_DRAIN_TIMED_OUT
    );
    // Suspended authority admits no new submission while it waits.
    assert!(authority.claim_submission(&root).is_err());

    drop(lease);
    authority.reconcile_startup_roots(&[]).unwrap();
    assert!(authority.claim_submission(&root).is_err());
}

#[test]
fn a_new_main_document_waits_for_the_previous_documents_submission_to_finish() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let retained = [root.to_string_lossy().into_owned()];
    let authority = NativeProjectAuthority::default();
    authority
        .authorize_canonical_native_open(root.canonicalize().unwrap())
        .unwrap();
    authority.reconcile_startup_roots(&retained).unwrap();
    let lease = authority.claim_submission(&root).unwrap();

    let document = authority.begin_main_document();
    let finishing = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        drop(lease);
    });
    authority
        .reconcile_startup_roots_within(&retained, document, Duration::from_secs(5))
        .unwrap();
    finishing.join().unwrap();
    assert!(authority.claim_submission(&root).is_ok());
}

#[test]
fn a_project_picked_for_a_replaced_document_is_refused() {
    let tree = tempfile::TempDir::new().unwrap();
    let open_root = tree.path().join("open");
    let picked_root = tree.path().join("picked");
    for root in [&open_root, &picked_root] {
        std::fs::create_dir_all(root).unwrap();
    }
    let retained = [open_root.to_string_lossy().into_owned()];
    let authority = NativeProjectAuthority::default();
    authority
        .authorize_canonical_native_open(open_root.canonicalize().unwrap())
        .unwrap();
    authority.reconcile_startup_roots(&retained).unwrap();

    // The old page opens a folder picker, then the window reloads and the
    // new page reconciles before the picker returns.
    let asked_by = authority.main_document();
    authority.begin_main_document();
    authority.reconcile_startup_roots(&retained).unwrap();

    assert_eq!(
        authority
            .authorize_native_open_for(&picked_root, asked_by)
            .unwrap_err(),
        OPEN_DOCUMENT_REPLACED
    );
    assert!(authority.claim_submission(&picked_root).is_err());
    assert_eq!(
        authority.open_project_roots(),
        vec![open_root.canonicalize().unwrap()]
    );
    // The live document can still open it.
    assert!(authority
        .authorize_native_open_for(&picked_root, authority.main_document())
        .is_ok());
}

#[test]
fn a_reconcile_for_a_replaced_document_never_settles_the_next_one() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let retained = [root.to_string_lossy().into_owned()];
    let authority = NativeProjectAuthority::default();
    authority
        .authorize_canonical_native_open(root.canonicalize().unwrap())
        .unwrap();
    authority.reconcile_startup_roots(&retained).unwrap();
    let lease = authority.claim_submission(&root).unwrap();

    // Page B parks its reconcile behind the in-flight submission...
    let page_b = authority.begin_main_document();
    let parked = {
        let authority = authority.clone();
        let retained = retained.clone();
        std::thread::spawn(move || {
            authority.reconcile_startup_roots_within(&retained, page_b, Duration::from_secs(30))
        })
    };
    std::thread::sleep(Duration::from_millis(50));
    // ...and is replaced by page C before the submission ends. B's
    // reconcile is woken and refused at once, while the lease is still held.
    let page_c = authority.begin_main_document();
    let started = Instant::now();
    assert_eq!(
        parked.join().unwrap().unwrap_err(),
        RECONCILE_DOCUMENT_REPLACED
    );
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(authority.claim_submission(&root).is_err());

    // A late reconcile naming B is refused too, and settles nothing.
    assert_eq!(
        authority
            .reconcile_startup_roots_for(&retained, page_b)
            .unwrap_err(),
        RECONCILE_DOCUMENT_REPLACED
    );

    // C still owns its one reconcile.
    drop(lease);
    authority
        .reconcile_startup_roots_for(&retained, page_c)
        .unwrap();
    assert!(authority.claim_submission(&root).is_ok());
    assert_eq!(
        authority
            .reconcile_startup_roots_for(&retained, page_c)
            .unwrap_err(),
        RECONCILE_ALREADY_DONE
    );
}

#[test]
fn only_the_current_document_number_is_accepted() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let retained = [root.to_string_lossy().into_owned()];
    let authority = NativeProjectAuthority::default();
    authority
        .authorize_canonical_native_open(root.canonicalize().unwrap())
        .unwrap();
    let current = authority.main_document();
    // A number from the past, or one not issued yet, is refused, and
    // ahead of any other reason (here, an unknown root would also fail).
    for wrong in [current.wrapping_sub(1), current + 1] {
        assert_eq!(
            authority
                .reconcile_startup_roots_for(&retained, wrong)
                .unwrap_err(),
            RECONCILE_DOCUMENT_REPLACED
        );
        assert_eq!(
            authority
                .reconcile_startup_roots_for(&["/nonexistent-psyche-root".to_string()], wrong)
                .unwrap_err(),
            RECONCILE_DOCUMENT_REPLACED
        );
    }
    authority
        .reconcile_startup_roots_for(&retained, current)
        .unwrap();
    for wrong in [current.wrapping_sub(1), current + 1] {
        assert_eq!(
            authority
                .authorize_native_open_for(&root, wrong)
                .unwrap_err(),
            OPEN_DOCUMENT_REPLACED
        );
    }
    assert!(authority.authorize_native_open_for(&root, current).is_ok());
}

#[test]
fn a_reconcile_that_could_never_succeed_is_refused_without_waiting() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    let unknown = tree.path().join("unknown");
    for path in [&root, &unknown] {
        std::fs::create_dir_all(path).unwrap();
    }
    let authority = NativeProjectAuthority::default();
    authority
        .authorize_canonical_native_open(root.canonicalize().unwrap())
        .unwrap();
    authority
        .reconcile_startup_roots(&[root.to_string_lossy().into_owned()])
        .unwrap();
    let _lease = authority.claim_submission(&root).unwrap();
    let document = authority.begin_main_document();
    let started = Instant::now();
    assert_eq!(
        authority
            .reconcile_startup_roots_within(
                &[unknown.to_string_lossy().into_owned()],
                document,
                Duration::from_secs(30),
            )
            .unwrap_err(),
        RECONCILE_UNKNOWN_ROOT
    );
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn the_environment_tells_the_page_which_document_it_is() {
    let _serial = workspace_panel_tests::ATTACH_CLIENT_TEST.lock();
    let next = pty_launch::current_main_document() + 1;
    pty_launch::ATTACH_CLIENTS.lock().begin_document(next);
    let environment = serde_json::to_value(app_environment()).unwrap();
    assert_eq!(environment["main_document"], next);
}

#[test]
fn native_project_open_authority_waits_for_startup_reconciliation() {
    let tree = tempfile::TempDir::new().unwrap();
    let root = tree.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let authority = NativeProjectAuthority::default();

    assert!(authority.authorize_native_open(&root).is_err());
    authority.reconcile_startup_roots(&[]).unwrap();
    assert!(authority.authorize_native_open(&root).is_ok());
    assert!(authority.claim_submission(&root).is_ok());
}

#[test]
fn startup_project_authority_rejects_malformed_or_arbitrary_roots() {
    let tree = tempfile::TempDir::new().unwrap();
    let workspace_path = tree.path().join("workspace.json");
    let saved_root = tree.path().join("saved");
    std::fs::create_dir_all(&saved_root).unwrap();
    let workspace = serde_json::json!({
        "version": 3,
        "activeProjectId": "project",
        "activeThreadId": null,
        "projects": [
            {
                "id": "saved",
                "name": "Saved",
                "root": saved_root.to_string_lossy(),
            },
            {
                "id": "project",
                "name": "Project",
                "root": "relative/arbitrary",
            }
        ],
        "sessions": [],
        "paneLayouts": [],
    });
    native_workspace::save_workspace_to(&workspace_path, &workspace).unwrap();

    assert!(NativeProjectAuthority::from_workspace_path(&workspace_path).is_err());
}

#[test]
fn project_privileged_commands_reject_external_callers() {
    assert_eq!(ensure_trusted_project_caller("main"), Ok(()));
    assert_eq!(
            ensure_trusted_project_caller("psyche-browser-untrusted").unwrap_err(),
            "project authority is only available to trusted webview 'main'; rejected caller 'psyche-browser-untrusted'"
        );
}
