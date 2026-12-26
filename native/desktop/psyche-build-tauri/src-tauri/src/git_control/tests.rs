// Shared test fixtures stay with `workspace_panel_tests`: the remaining
// tests there still use them — `TempTree` seventeen times, `path_text`
// thirty-four — so moving them would strand those rather than tidy this.
use super::*;
use crate::workspace_panel_tests::{
    create_test_symlink, marker_command, path_text, shell_path, shell_single_quote,
    trusted_normalizing_clean_command, write_marker_executable, TempTree, TestSymlinkKind,
};
use std::ffi::{OsStr, OsString};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(windows)]
use std::os::windows::fs::{symlink_dir, symlink_file};

#[cfg(unix)]
struct ReftableSourceSwapGuard {
    source: PathBuf,
    parked: PathBuf,
    replacement: PathBuf,
}

#[cfg(unix)]
impl Drop for ReftableSourceSwapGuard {
    fn drop(&mut self) {
        std::fs::rename(&self.source, &self.replacement).unwrap();
        std::fs::rename(&self.parked, &self.source).unwrap();
    }
}

struct TestGitEnvOverrideGuard {
    previous: Vec<(OsString, Option<OsString>)>,
}

impl TestGitEnvOverrideGuard {
    fn set(overrides: &[(&str, Option<&OsStr>)]) -> Self {
        let overrides = overrides
            .iter()
            .map(|(key, value)| {
                (
                    OsString::from(key),
                    value.map(std::borrow::ToOwned::to_owned),
                )
            })
            .collect();
        let previous = TEST_GIT_ENV_OVERRIDES
            .with(|slot| std::mem::replace(&mut *slot.borrow_mut(), overrides));
        Self { previous }
    }
}

impl Drop for TestGitEnvOverrideGuard {
    fn drop(&mut self) {
        TEST_GIT_ENV_OVERRIDES.with(|slot| {
            *slot.borrow_mut() = std::mem::take(&mut self.previous);
        });
    }
}

struct DirectoryReplacementGuard {
    path: PathBuf,
    parked: PathBuf,
}

impl Drop for DirectoryReplacementGuard {
    fn drop(&mut self) {
        if std::fs::remove_file(&self.path).is_err() {
            let _ = std::fs::remove_dir(&self.path);
        }
        let _ = std::fs::rename(&self.parked, &self.path);
    }
}

fn snapshot_test_git_refs(
    common_dir: &Path,
    object_format: Option<&str>,
) -> Result<HashMap<String, GitRefValue>, String> {
    let handle = GitMetadataDirectory::open(common_dir, "Git common directory")?;
    snapshot_git_refs(&handle, object_format)
}

#[test]
fn git_subprocess_root_requires_ascii_drive_letters() {
    let prefix = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    let mut ascii_drive = prefix.to_vec();
    ascii_drive.extend([b'C' as u16, b':' as u16, b'\\' as u16]);
    let mut non_ascii_drive = prefix.to_vec();
    non_ascii_drive.extend([0x0141, b':' as u16, b'\\' as u16]);

    assert!(has_windows_verbatim_disk_prefix(&ascii_drive));
    assert!(!has_windows_verbatim_disk_prefix(&non_ascii_drive));
}

#[cfg(windows)]
#[test]
fn git_subprocess_root_removes_only_verbatim_disk_prefixes() {
    assert_eq!(
        git_subprocess_root(Path::new(r"\\?\C:\workspace\project")).as_ref(),
        Path::new(r"C:\workspace\project")
    );
    assert_eq!(
        git_subprocess_root(Path::new(r"\\?\UNC\server\share\project")).as_ref(),
        Path::new(r"\\?\UNC\server\share\project")
    );
    assert_eq!(
        git_subprocess_root(Path::new(r"C:\workspace\project")).as_ref(),
        Path::new(r"C:\workspace\project")
    );
}

#[test]
fn git_filter_driver_overrides_respect_includes_and_prefer_global_over_system_per_key() {
    let tree = TempTree::new("git-filter-scope-precedence");
    let project = tree.root.join("project");
    let home = tree.root.join("home");
    let system_config = tree.root.join("system.gitconfig");
    let system_include = tree.root.join("system-filter.cfg");
    let global_config = home.join(".gitconfig");
    let global_include = tree.root.join("global-filter.cfg");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    run_test_git(&project, &["init", "-q"]);
    std::fs::write(
            &system_include,
            "[filter \"trusted-mixed\"]\n\tclean = system-clean --mode normalize\n\tprocess = system-process --mode normalize\n\trequired = true\n",
        )
        .unwrap();
    run_test_git(
        &project,
        &[
            "config",
            "--file",
            path_text(&system_config),
            "include.path",
            path_text(&system_include),
        ],
    );
    std::fs::write(
            &global_include,
            "[filter \"trusted-mixed\"]\n\tprocess = global-process --mode normalize\n\trequired = false\n",
        )
        .unwrap();
    run_test_git(
        &project,
        &[
            "config",
            "--file",
            path_text(&global_config),
            "include.path",
            path_text(&global_include),
        ],
    );

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_SYSTEM", Some(system_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", None),
    ]);

    let config =
        git_filter_driver_override(path_text(&project), "trusted-mixed".to_string(), true, true)
            .unwrap();

    assert_eq!(config.driver, "trusted-mixed");
    assert!(config.repository_clean);
    assert!(config.repository_process);
    assert_eq!(
        config.clean.as_deref(),
        Some("system-clean --mode normalize")
    );
    assert_eq!(
        config.process.as_deref(),
        Some("global-process --mode normalize")
    );
    assert_eq!(config.required, Some(false));
}

#[test]
fn git_status_reads_each_filter_config_scope_once() {
    let tree = TempTree::new("git-filter-query-count");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "filter.first.clean", "first-clean"]);
    run_test_git(
        &tree.root,
        &["config", "filter.second.process", "second-process"],
    );
    TEST_GIT_FILTER_SCOPE_QUERIES.with(|queries| queries.borrow_mut().clear());

    git_status(path_text(&tree.root).to_string()).unwrap();

    let queries = TEST_GIT_FILTER_SCOPE_QUERIES.with(|queries| queries.borrow().clone());
    assert!(
        !queries.iter().any(|query| query == "--local"),
        "repository filter config must not be loaded into the inspection policy: {queries:?}"
    );
    for scope in ["--system", "--global"] {
        assert_eq!(
            queries
                .iter()
                .filter(|query| query.as_str() == scope)
                .count(),
            1,
            "{scope} filter config must be read once per git_status operation: {queries:?}"
        );
    }
}

#[test]
fn git_worktrees_reuses_one_filter_policy_for_all_worktrees() {
    let tree = TempTree::new("git-worktree-filter-query-count");
    let linked_one = tree.root.join("linked-one");
    let linked_two = tree.root.join("linked-two");
    let repository = tree.root.join("repository");
    std::fs::create_dir_all(&repository).unwrap();
    run_test_git(&repository, &["init", "-q"]);
    run_test_git(&repository, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &repository,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(repository.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&repository, &["add", "tracked.txt"]);
    run_test_git(&repository, &["commit", "-qm", "baseline"]);
    run_test_git(
        &repository,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "linked-one",
            path_text(&linked_one),
        ],
    );
    run_test_git(
        &repository,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "linked-two",
            path_text(&linked_two),
        ],
    );
    TEST_GIT_FILTER_SCOPE_QUERIES.with(|queries| queries.borrow_mut().clear());
    TEST_GIT_COMMAND_COUNT.with(|count| *count.borrow_mut() = 0);

    let worktrees = git_worktrees(path_text(&repository).to_string()).unwrap();

    assert_eq!(worktrees.len(), 3);
    let command_count = TEST_GIT_COMMAND_COUNT.with(|count| *count.borrow());
    assert_eq!(
            command_count,
            15,
            "worktree inspection should reuse three shared policy/list queries while snapshotting two repository config scopes, effective line endings, and one status process per worktree"
        );
    let queries = TEST_GIT_FILTER_SCOPE_QUERIES.with(|queries| queries.borrow().clone());
    for scope in ["--system", "--global"] {
        assert_eq!(
                queries
                    .iter()
                    .filter(|query| query.as_str() == scope)
                    .count(),
                1,
                "{scope} filter config must be snapshotted once for the complete worktree operation: {queries:?}"
            );
    }
}

#[test]
fn git_worktree_list_runs_one_git_command_and_leaves_dirty_flags_to_the_full_list() {
    let tree = TempTree::new("git-worktree-list-only");
    let repository = tree.root.join("repository");
    std::fs::create_dir_all(&repository).unwrap();
    run_test_git(&repository, &["init", "-q"]);
    run_test_git(&repository, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &repository,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(repository.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&repository, &["add", "tracked.txt"]);
    run_test_git(&repository, &["commit", "-qm", "baseline"]);
    let dirty = tree.root.join("dirty");
    let gone = tree.root.join("gone");
    for (path, branch) in [(&dirty, "dirty"), (&gone, "gone")] {
        run_test_git(
            &repository,
            &["worktree", "add", "-q", "-b", branch, path_text(path)],
        );
    }
    std::fs::write(dirty.join("tracked.txt"), "changed\n").unwrap();
    std::fs::remove_dir_all(&gone).unwrap();
    TEST_GIT_COMMAND_COUNT.with(|count| *count.borrow_mut() = 0);

    let listed = git_worktree_list(path_text(&repository).to_string()).unwrap();

    assert_eq!(
        TEST_GIT_COMMAND_COUNT.with(|count| *count.borrow()),
        1,
        "the list alone must not run a status check per worktree"
    );
    let full = git_worktrees(path_text(&repository).to_string()).unwrap();
    let paths = |worktrees: &[GitWorktree]| {
        worktrees
            .iter()
            .map(|worktree| worktree.path.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        paths(&listed),
        paths(&full),
        "both calls list the same worktrees"
    );
    assert!(listed.iter().all(|worktree| !worktree.dirty));
    assert!(full[1].path.ends_with("dirty") && full[1].dirty);
    // Some versions of git already mark a deleted worktree prunable; either
    // way, both calls must report it missing and the present ones not.
    for worktrees in [&listed, &full] {
        assert!(!worktrees[0].missing && !worktrees[1].missing);
        assert!(worktrees[2].path.ends_with("gone") && worktrees[2].missing);
    }
}

#[test]
fn git_worktrees_checks_more_worktrees_than_workers_and_keeps_their_order() {
    let tree = TempTree::new("git-worktree-parallel-status");
    let repository = tree.root.join("repository");
    std::fs::create_dir_all(&repository).unwrap();
    run_test_git(&repository, &["init", "-q"]);
    run_test_git(&repository, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &repository,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(repository.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&repository, &["add", "tracked.txt"]);
    run_test_git(&repository, &["commit", "-qm", "baseline"]);
    let linked_count = WORKTREE_STATUS_WORKERS * 2 + 1;
    for index in 0..linked_count {
        let path = tree.root.join(format!("linked-{index:02}"));
        let branch = format!("linked-{index:02}");
        run_test_git(
            &repository,
            &["worktree", "add", "-q", "-b", &branch, path_text(&path)],
        );
        if index % 3 == 0 {
            std::fs::write(path.join("tracked.txt"), "changed\n").unwrap();
        }
    }
    TEST_GIT_COMMAND_COUNT.with(|count| *count.borrow_mut() = 0);

    let worktrees = git_worktrees(path_text(&repository).to_string()).unwrap();

    assert_eq!(worktrees.len(), linked_count + 1);
    assert!(worktrees[0].is_main && !worktrees[0].dirty && !worktrees[0].missing);
    for (index, worktree) in worktrees[1..].iter().enumerate() {
        assert!(
            worktree.path.ends_with(&format!("linked-{index:02}")),
            "worktree {index} out of order: {}",
            worktree.path
        );
        assert_eq!(
            worktree.dirty,
            index % 3 == 0,
            "dirty flag of {}",
            worktree.path
        );
        assert!(!worktree.missing, "{} reported missing", worktree.path);
    }
    // Every status process ran on a worker and was still counted here.
    let commands = TEST_GIT_COMMAND_COUNT.with(|count| *count.borrow());
    assert!(
        commands > linked_count,
        "only {commands} git commands counted"
    );
}

#[test]
fn map_bounded_keeps_input_order_and_reports_a_panicked_item_as_none() {
    let items: Vec<usize> = (0..20).collect();
    for workers in [0, 1, 3, 64] {
        assert_eq!(
            map_bounded(&items, workers, |item| item * 2),
            items.iter().map(|item| Some(item * 2)).collect::<Vec<_>>(),
            "{workers} workers"
        );
    }
    assert!(map_bounded(&[] as &[usize], 3, |item| *item).is_empty());

    // Only the item that panicked is lost, whichever thread ran it.
    for workers in [1, 4] {
        let results = map_bounded(&items, workers, |item| {
            assert_ne!(*item, 5, "deliberate test panic");
            *item
        });
        for (index, result) in results.into_iter().enumerate() {
            assert_eq!(result, (index != 5).then_some(index), "{workers} workers");
        }
    }
}

#[test]
fn slots_never_admit_more_than_their_limit() {
    let slots = Slots::new(2);
    let held = std::sync::atomic::AtomicUsize::new(0);
    let peak = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                let _slot = slots.acquire();
                let now = held.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(10));
                held.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    // Under load the threads may not overlap at all, so only the ceiling is exact.
    assert!((1..=2).contains(&peak.load(Ordering::SeqCst)));
    assert_eq!(*slots.used.lock(), 0);
}

#[test]
fn git_worktrees_preserves_linked_worktree_sha256_and_filemode_config() {
    let tree = TempTree::new("git-worktree-sha256-filemode");
    let repository = tree.root.join("repository");
    let linked = tree.root.join("linked");
    std::fs::create_dir_all(&repository).unwrap();
    run_test_git(&repository, &["init", "-q", "--object-format=sha256"]);
    run_test_git(&repository, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &repository,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&repository, &["config", "core.filemode", "false"]);
    std::fs::write(repository.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&repository, &["add", "tracked.txt"]);
    run_test_git(&repository, &["commit", "-qm", "baseline"]);
    run_test_git(
        &repository,
        &["worktree", "add", "-q", "-b", "linked", path_text(&linked)],
    );
    #[cfg(unix)]
    std::fs::set_permissions(
        linked.join("tracked.txt"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let worktrees = git_worktrees(path_text(&repository).to_string()).unwrap();
    let linked_status = worktrees
        .iter()
        .find(|worktree| worktree.branch.as_deref() == Some("linked"))
        .expect("linked worktree must be reported");

    assert!(
        !linked_status.missing,
        "SHA-256 linked worktree inspection must succeed"
    );
    assert!(
        !linked_status.dirty,
        "linked worktree inspection must preserve core.filemode=false"
    );
}

#[test]
fn git_status_and_diff_preserve_effective_global_crlf_normalization() {
    let tree = TempTree::new("git-global-crlf-normalization");
    let project = tree.root.join("project");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        &global_config,
        "[core]\n\tautocrlf = true\n\teol = crlf\n\tsafecrlf = true\n",
    )
    .unwrap();
    run_test_git(&project, &["init", "-q"]);
    std::fs::write(
        project.join(".gitattributes"),
        b"/.gitattributes -text\r\ntracked.txt text\r\n",
    )
    .unwrap();
    std::fs::write(project.join("tracked.txt"), b"first\r\nsecond\r\n").unwrap();

    let env = [
        ("HOME", path_text(&home)),
        ("GIT_CONFIG_GLOBAL", path_text(&global_config)),
        ("GIT_CONFIG_NOSYSTEM", "1"),
    ];
    run_test_git_with_env(&project, &["add", ".gitattributes", "tracked.txt"], &env);
    run_test_git_with_env(
        &project,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
        &env,
    );
    std::fs::write(project.join("tracked.txt"), b"first\r\nsecond\r\n").unwrap();
    let raw_status =
        run_test_git_stdout_with_env(&project, &["status", "--porcelain", "--", "."], &env);
    assert!(
        raw_status.trim().is_empty(),
        "effective global CRLF normalization must keep raw status clean: {raw_status:?}"
    );

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);
    let status = git_status(path_text(&project).to_string()).unwrap();
    let diff = git_diff(path_text(&project).to_string(), None, Some(false), None).unwrap();

    assert!(
        status.files.is_empty(),
        "isolated CRLF status files: {:?}",
        status.files
    );
    assert!(diff.text.is_empty(), "isolated CRLF diff: {:?}", diff.text);
    assert_eq!(diff.bytes, 0);
}

#[test]
fn git_status_and_diff_preserve_local_line_endings_after_root_canonicalization() {
    let tree = TempTree::new("git-canonical-root-line-endings");
    let project = tree.root.join("project");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        &global_config,
        "[core]\n\tautocrlf = true\n\teol = crlf\n\tsafecrlf = true\n",
    )
    .unwrap();
    run_test_git(&project, &["init", "-q"]);
    run_test_git(&project, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &project,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&project, &["config", "core.autocrlf", "false"]);
    std::fs::write(project.join("tracked.txt"), b"first\nsecond\nthird\n").unwrap();
    run_test_git(&project, &["add", "tracked.txt"]);
    run_test_git(&project, &["commit", "-qm", "baseline"]);

    std::fs::write(project.join("tracked.txt"), b"first\nsecond\nthird\n").unwrap();
    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);
    let status = git_status(path_text(&project).to_string()).unwrap();
    assert!(
        status.files.is_empty(),
        "canonicalized inspection must preserve local core.autocrlf=false: {:?}",
        status.files
    );

    std::fs::write(project.join("tracked.txt"), b"first\nchanged\nthird\n").unwrap();
    let diff = git_diff(
        path_text(&project).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        Some(0),
    )
    .unwrap();
    assert!(diff.text.contains("-second"));
    assert!(diff.text.contains("+changed"));
    assert!(!diff.text.contains("-first"));
    assert!(!diff.text.contains("+first"));
    assert!(!diff.text.contains("-third"));
    assert!(!diff.text.contains("+third"));
}

#[test]
fn git_inspection_snapshots_only_effective_line_ending_config() {
    let tree = TempTree::new("git-effective-line-ending-config");
    let project = tree.root.join("project");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
            &global_config,
            "[core]\n\tautocrlf = true\n\teol = crlf\n\tsafecrlf = warn\n\tcheckRoundtripEncoding = SHIFT-JIS\n",
        )
        .unwrap();
    run_test_git(&project, &["init", "-q"]);
    run_test_git(&project, &["config", "core.autocrlf", "input"]);
    run_test_git(&project, &["config", "core.eol", "lf"]);

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);
    let config = git_inspection_repository_config(path_text(&project)).unwrap();
    let values = config.into_iter().collect::<HashMap<_, _>>();

    assert_eq!(
        values.get("core.autocrlf").map(String::as_str),
        Some("input")
    );
    assert_eq!(values.get("core.eol").map(String::as_str), Some("lf"));
    assert_eq!(
        values.get("core.safecrlf").map(String::as_str),
        Some("warn")
    );
    assert!(
        !values.contains_key("core.checkroundtripencoding"),
        "encoding conversion policy is outside the line-ending snapshot contract"
    );
}

#[test]
fn git_worktrees_preserve_worktree_specific_crlf_normalization() {
    let tree = TempTree::new("git-worktree-crlf-normalization");
    let repository = tree.root.join("repository");
    let linked = tree.root.join("linked");
    std::fs::create_dir_all(&repository).unwrap();
    run_test_git(&repository, &["init", "-q"]);
    run_test_git(&repository, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &repository,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&repository, &["config", "core.autocrlf", "false"]);
    run_test_git(&repository, &["config", "core.eol", "lf"]);
    std::fs::write(repository.join(".gitattributes"), "tracked.txt text\n").unwrap();
    std::fs::write(repository.join("tracked.txt"), "first\nsecond\n").unwrap();
    run_test_git(&repository, &["add", ".gitattributes", "tracked.txt"]);
    run_test_git(&repository, &["commit", "-qm", "baseline"]);
    run_test_git(
        &repository,
        &["config", "extensions.worktreeConfig", "true"],
    );
    run_test_git(
        &repository,
        &["worktree", "add", "-q", "-b", "linked", path_text(&linked)],
    );
    run_test_git(&linked, &["config", "--worktree", "core.autocrlf", "true"]);
    run_test_git(&linked, &["config", "--worktree", "core.eol", "crlf"]);
    std::fs::remove_file(linked.join("tracked.txt")).unwrap();
    run_test_git(&linked, &["checkout", "HEAD", "--", "tracked.txt"]);
    assert_eq!(
        std::fs::read(linked.join("tracked.txt")).unwrap(),
        b"first\r\nsecond\r\n"
    );
    let raw_status =
        run_test_git_stdout_with_env(&linked, &["status", "--porcelain", "--", "."], &[]);
    assert!(
        raw_status.trim().is_empty(),
        "linked worktree CRLF normalization must keep raw status clean: {raw_status:?}"
    );

    let worktrees = git_worktrees(path_text(&repository).to_string()).unwrap();
    let linked_status = worktrees
        .iter()
        .find(|worktree| worktree.branch.as_deref() == Some("linked"))
        .expect("linked worktree must be reported");

    assert!(!linked_status.missing);
    assert!(
        !linked_status.dirty,
        "linked worktree inspection must preserve worktree-specific line endings"
    );
}

#[test]
fn git_worktrees_handles_an_unborn_sha256_head() {
    let tree = TempTree::new("git-worktree-unborn-sha256");
    run_test_git(&tree.root, &["init", "-q", "--object-format=sha256"]);
    let policy = Arc::new(GitInspectionPolicy::new(path_text(&tree.root)).unwrap());
    let zero_oid = "0".repeat(64);

    let inspection =
        GitInspection::with_policy(path_text(&tree.root), policy, Some(&zero_oid)).unwrap();
    let attribute_source = inspection
        .repository
        .attribute_source
        .as_deref()
        .expect("unborn repositories must use an isolated empty attribute tree");

    assert!(
        attribute_source.chars().any(|character| character != '0'),
        "all-zero SHA-256 HEAD must not be used as an attribute source"
    );
    assert_eq!(attribute_source.len(), 64);
}

#[test]
fn stale_worktree_head_override_cannot_change_dirty_semantics() {
    let tree = TempTree::new("git-stale-worktree-head-override");
    let project = tree.root.join("project");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        &global_config,
        format!(
            "[filter \"trusted-normalize\"]\n\tclean = {}\n\trequired = true\n",
            trusted_normalizing_clean_command()
        ),
    )
    .unwrap();
    run_test_git(&project, &["init", "-q"]);
    run_test_git(&project, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &project,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(project.join("tracked.txt"), "same content\n").unwrap();

    let env = [
        ("HOME", path_text(&home)),
        ("GIT_CONFIG_GLOBAL", path_text(&global_config)),
        ("GIT_CONFIG_NOSYSTEM", "1"),
    ];
    run_test_git_with_env(&project, &["add", "tracked.txt"], &env);
    run_test_git_with_env(&project, &["commit", "-qm", "baseline"], &env);
    let stale_head = run_test_git_stdout_with_env(&project, &["rev-parse", "HEAD"], &env)
        .trim()
        .to_string();

    std::fs::write(
        project.join(".gitattributes"),
        "tracked.txt filter=trusted-normalize\n",
    )
    .unwrap();
    std::fs::write(project.join("tracked.txt"), "same content   \n").unwrap();
    run_test_git_with_env(&project, &["add", ".gitattributes", "tracked.txt"], &env);
    run_test_git_with_env(&project, &["commit", "-qm", "attributes"], &env);
    let current_head = run_test_git_stdout_with_env(&project, &["rev-parse", "HEAD"], &env)
        .trim()
        .to_string();
    let raw_status =
        run_test_git_stdout_with_env(&project, &["status", "--porcelain", "--", "."], &env);
    assert!(
        raw_status.trim().is_empty(),
        "current attributes should keep the repository clean: {raw_status:?}"
    );

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);
    let policy = Arc::new(GitInspectionPolicy::new(path_text(&project)).unwrap());
    let inspection =
        GitInspection::with_policy(path_text(&project), policy, Some(&stale_head)).unwrap();
    let status = inspection
        .execute(&["status", "--porcelain=v1", "--untracked-files=normal"])
        .unwrap();

    assert_eq!(
        inspection.repository.attribute_source.as_deref(),
        Some(current_head.as_str()),
        "stale worktree-list HEAD metadata must not override the snapshotted attribute source"
    );
    assert!(
        status.trim().is_empty(),
        "stale worktree-list HEAD metadata must not change dirty semantics"
    );
}

#[test]
fn resolves_pty_cwd_inside_project_or_verified_linked_worktree() {
    let tree = TempTree::new("pty-cwd-contained");
    let project = tree.root.join("project");
    let nested = project.join("packages").join("app");
    let linked = tree.root.join("linked-review");
    let linked_nested = linked.join("crates").join("native");
    std::fs::create_dir_all(&nested).unwrap();
    run_test_git(&project, &["init", "-q"]);
    run_test_git(&project, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &project,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&project, &["commit", "--allow-empty", "-qm", "baseline"]);
    run_test_git(
        &project,
        &["worktree", "add", "-q", "-b", "review", path_text(&linked)],
    );
    std::fs::create_dir_all(&linked_nested).unwrap();

    assert_eq!(
        resolve_pty_cwd_with_worktrees(path_text(&project), path_text(&nested), &[]).unwrap(),
        nested.canonicalize().unwrap(),
    );
    assert_eq!(
        resolve_pty_cwd_with_worktrees(
            path_text(&project),
            path_text(&linked_nested),
            &[linked.canonicalize().unwrap()],
        )
        .unwrap(),
        linked_nested.canonicalize().unwrap(),
    );
    assert_eq!(
        resolve_pty_cwd(path_text(&project), path_text(&linked_nested)).unwrap(),
        linked_nested.canonicalize().unwrap(),
    );
}

#[test]
fn rejects_unrelated_missing_and_file_pty_cwds() {
    let tree = TempTree::new("pty-cwd-rejected");
    let project = tree.root.join("project");
    let sibling = tree.root.join("sibling");
    let file = project.join("README.md");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&sibling).unwrap();
    std::fs::write(&file, "not a directory\n").unwrap();

    assert!(resolve_pty_cwd_with_worktrees(path_text(&project), path_text(&sibling), &[]).is_err());
    assert!(resolve_pty_cwd(path_text(&project), path_text(&sibling)).is_err());
    assert!(resolve_pty_cwd_with_worktrees(
        path_text(&project),
        path_text(&project.join("missing")),
        &[],
    )
    .is_err());
    assert!(resolve_pty_cwd_with_worktrees(path_text(&project), path_text(&file), &[]).is_err());
}

#[cfg(unix)]
#[test]
fn rejects_pty_cwd_symlinks_that_escape_the_project() {
    use std::os::unix::fs::symlink;

    let tree = TempTree::new("pty-cwd-symlink");
    let project = tree.root.join("project");
    let outside = tree.root.join("outside");
    let link = project.join("escape");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    symlink(&outside, &link).unwrap();

    assert!(resolve_pty_cwd_with_worktrees(path_text(&project), path_text(&link), &[]).is_err());
}

#[cfg(unix)]
#[test]
fn opened_pty_cwd_cannot_retarget_after_rename_and_symlink_swap() {
    use std::os::unix::fs::symlink;

    let tree = TempTree::new("pty-cwd-handle");
    let project = tree.root.join("project");
    let original = project.join("workspace");
    let moved = project.join("workspace-moved");
    let outside = tree.root.join("outside");
    std::fs::create_dir_all(&original).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    let opened =
        open_pty_cwd_with_worktrees(path_text(&project), path_text(&original), &[]).unwrap();
    std::fs::rename(&original, &moved).unwrap();
    symlink(&outside, &original).unwrap();

    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 10,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut command = CommandBuilder::new("/bin/pwd");
    command.arg("-P");
    opened.configure_command_cwd(&mut command).unwrap();
    let mut child = pair.slave.spawn_command(command).unwrap();
    drop(opened);
    drop(pair.slave);
    let (sender, receiver) = std::sync::mpsc::channel();
    let mut reader = pair.master.try_clone_reader().unwrap();
    std::thread::spawn(move || {
        let mut output = String::new();
        reader.read_to_string(&mut output).unwrap();
        sender.send(output).unwrap();
    });
    let writer = pair.master.take_writer().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    drop(writer);
    let status = child.wait().unwrap();
    assert!(status.success(), "portable-pty child failed: {status}");
    drop(pair.master);
    let actual = receiver.recv().unwrap();
    assert_eq!(actual.trim(), path_text(&moved.canonicalize().unwrap()));
    assert_ne!(actual.trim(), path_text(&outside.canonicalize().unwrap()));
}

#[cfg(unix)]
#[test]
fn rejects_an_unavailable_pty_cwd_locator_before_command_construction() {
    let tree = TempTree::new("pty-cwd-locator");
    let project = tree.root.join("project");
    std::fs::create_dir_all(&project).unwrap();
    let mut opened =
        open_pty_cwd_with_worktrees(path_text(&project), path_text(&project), &[]).unwrap();
    opened.spawn_path = tree.root.join("unavailable-locator");
    let mut command = CommandBuilder::new("/bin/pwd");

    let error = opened.configure_command_cwd(&mut command).unwrap_err();

    assert!(error.contains("stable PTY cwd locator is unavailable"));
    assert!(command.get_cwd().is_none());
}

fn test_git_command(root: &Path) -> std::process::Command {
    let mut command = std::process::Command::new("git");
    command
        .current_dir(root)
        .env_remove("GIT_CONFIG_COUNT")
        .env_remove("GIT_CONFIG_PARAMETERS");
    command
}

fn run_test_git_with_env(root: &Path, args: &[&str], env: &[(&str, &str)]) {
    let output = test_git_command(root)
        .envs(env.iter().copied())
        .args(args)
        .output()
        .expect("git must run in tests");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
}

fn run_test_git(root: &Path, args: &[&str]) {
    run_test_git_with_env(root, args, &[]);
}
fn run_test_git_stdout_with_env(root: &Path, args: &[&str], env: &[(&str, &str)]) -> String {
    let output = test_git_command(root)
        .envs(env.iter().copied())
        .args(args)
        .output()
        .expect("git must run in tests");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).expect("git stdout must be UTF-8 in tests")
}

#[test]
fn git_file_paths_must_be_relative_and_cannot_traverse() {
    assert!(validate_git_relative_path("src/main.rs").is_ok());
    assert!(validate_git_relative_path("../secret.txt").is_err());
    assert!(validate_git_relative_path("src/../../secret.txt").is_err());
    assert!(validate_git_relative_path("/tmp/secret.txt").is_err());
}

#[test]
fn git_status_does_not_execute_a_repository_fsmonitor() {
    let tree = TempTree::new("git-fsmonitor");
    let hook = tree.root.join("fsmonitor.sh");
    let marker = tree.root.join("fsmonitor-ran");
    write_marker_executable(&hook);
    run_test_git(&tree.root, &["init", "-q"]);
    let configured_fsmonitor = marker_command(&hook, &marker);
    run_test_git(
        &tree.root,
        &["config", "core.fsmonitor", &configured_fsmonitor],
    );

    let repository_fsmonitor = run_test_git_stdout_with_env(
        &tree.root,
        &["config", "--local", "--get", "core.fsmonitor"],
        &[],
    );
    assert_eq!(repository_fsmonitor.trim(), configured_fsmonitor);
    let inspection = GitInspection::new(path_text(&tree.root)).unwrap();
    assert_eq!(
        inspection
            .execute(&["config", "--get-all", "core.fsmonitor"])
            .unwrap(),
        "false\n",
        "isolated inspection must replace repository fsmonitor configuration"
    );

    git_status(path_text(&tree.root).to_string()).unwrap();

    assert!(!marker.exists());
}

#[test]
fn git_status_reports_a_non_repository_without_error() {
    let tree = TempTree::new("git-status-non-repository");

    let status = git_status(path_text(&tree.root).to_string()).unwrap();

    assert!(!status.is_repo);
    assert!(status.files.is_empty());
}

#[test]
fn git_status_preserves_branch_upstream_and_remote_metadata() {
    let tree = TempTree::new("git-status-metadata");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    let branch = run_test_git_stdout_with_env(&tree.root, &["branch", "--show-current"], &[])
        .trim()
        .to_string();
    run_test_git(
        &tree.root,
        &[
            "remote",
            "add",
            "origin",
            "https://example.invalid/repo.git",
        ],
    );
    run_test_git(
        &tree.root,
        &[
            "update-ref",
            &format!("refs/remotes/origin/{branch}"),
            "HEAD",
        ],
    );
    run_test_git(
        &tree.root,
        &["config", &format!("branch.{branch}.remote"), "origin"],
    );
    run_test_git(
        &tree.root,
        &[
            "config",
            &format!("branch.{branch}.merge"),
            &format!("refs/heads/{branch}"),
        ],
    );

    let status = git_status(path_text(&tree.root).to_string()).unwrap();
    let expected_upstream = format!("origin/{branch}");

    assert_eq!(status.branch.as_deref(), Some(branch.as_str()));
    assert_eq!(status.upstream.as_deref(), Some(expected_upstream.as_str()));
    assert_eq!(
        status.remote_url.as_deref(),
        Some("https://example.invalid/repo.git")
    );
}

#[test]
fn git_inspection_preserves_ordered_remote_urls_and_fetch_refspecs() {
    let tree = TempTree::new("git-remote-multivalue");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.url",
            "https://first.invalid/repo.git",
        ],
    );
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.url",
            "https://second.invalid/repo.git",
        ],
    );
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/main:refs/remotes/origin/main",
        ],
    );
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/release:refs/remotes/origin/release",
        ],
    );

    let config = git_inspection_repository_config(path_text(&tree.root)).unwrap();
    let urls = config
        .iter()
        .filter(|(key, _)| key == "remote.origin.url")
        .map(|(_, value)| value.as_str())
        .collect::<Vec<_>>();
    let fetch = config
        .iter()
        .filter(|(key, _)| key == "remote.origin.fetch")
        .map(|(_, value)| value.as_str())
        .collect::<Vec<_>>();

    assert_eq!(
        urls,
        vec![
            "https://first.invalid/repo.git",
            "https://second.invalid/repo.git",
        ]
    );
    assert_eq!(
        fetch,
        vec![
            "+refs/heads/main:refs/remotes/origin/main",
            "+refs/heads/release:refs/remotes/origin/release",
        ]
    );

    let status = git_status(path_text(&tree.root).to_string()).unwrap();
    assert_eq!(
        status.remote_url.as_deref(),
        Some("https://first.invalid/repo.git")
    );
}

#[test]
fn git_status_uses_first_origin_url_after_empty_reset() {
    let tree = TempTree::new("git-remote-url-after-reset");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.url",
            "https://first.invalid/repo.git",
        ],
    );
    run_test_git(&tree.root, &["config", "--add", "remote.origin.url", ""]);
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.url",
            "https://later.invalid/repo.git",
        ],
    );

    let status = git_status(path_text(&tree.root).to_string()).unwrap();

    assert_eq!(
        status.remote_url.as_deref(),
        Some("https://later.invalid/repo.git")
    );
}

#[test]
fn git_status_omits_origin_url_after_trailing_empty_reset() {
    let tree = TempTree::new("git-remote-url-trailing-reset");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.url",
            "https://first.invalid/repo.git",
        ],
    );
    run_test_git(&tree.root, &["config", "--add", "remote.origin.url", ""]);

    let status = git_status(path_text(&tree.root).to_string()).unwrap();

    assert_eq!(status.remote_url, None);
    assert_eq!(status.web_url, None);
}

#[test]
fn git_inspection_preserves_remote_subsection_case() {
    let tree = TempTree::new("git-remote-subsection-case");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.Origin.url",
            "https://uppercase.invalid/repo.git",
        ],
    );
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.url",
            "https://lowercase-first.invalid/repo.git",
        ],
    );
    run_test_git(
        &tree.root,
        &[
            "config",
            "--add",
            "remote.origin.url",
            "https://lowercase-second.invalid/repo.git",
        ],
    );

    let config = git_inspection_repository_config(path_text(&tree.root)).unwrap();
    let urls = config
        .iter()
        .filter(|(key, _)| key.ends_with(".url"))
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect::<Vec<_>>();

    assert_eq!(
        urls,
        vec![
            ("remote.Origin.url", "https://uppercase.invalid/repo.git",),
            (
                "remote.origin.url",
                "https://lowercase-first.invalid/repo.git",
            ),
            (
                "remote.origin.url",
                "https://lowercase-second.invalid/repo.git",
            ),
        ]
    );

    let status = git_status(path_text(&tree.root).to_string()).unwrap();
    assert_eq!(
        status.remote_url.as_deref(),
        Some("https://lowercase-first.invalid/repo.git")
    );
}

#[test]
fn git_inspection_preserves_a_loose_remote_head_symbolic_ref() {
    let tree = TempTree::new("git-symbolic-remote-head");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    run_test_git(&tree.root, &["branch", "-M", "main"]);
    run_test_git(
        &tree.root,
        &["update-ref", "refs/remotes/origin/main", "HEAD"],
    );
    run_test_git(
        &tree.root,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );

    let inspection = GitInspection::new(path_text(&tree.root)).unwrap();

    assert_eq!(
        inspection
            .execute(&["symbolic-ref", "refs/remotes/origin/HEAD"])
            .unwrap()
            .trim(),
        "refs/remotes/origin/main"
    );
    assert_eq!(
        inspection
            .execute(&["rev-parse", "refs/remotes/origin/HEAD"])
            .unwrap()
            .trim(),
        run_test_git_stdout_with_env(&tree.root, &["rev-parse", "HEAD"], &[]).trim()
    );
    assert!(git_status(path_text(&tree.root).to_string()).is_ok());
}

#[test]
fn git_status_resolves_origin_url_through_trusted_global_instead_of_rules() {
    let tree = TempTree::new("git-status-remote-url-rewrite");
    let project = tree.root.join("project");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        &global_config,
        "[url \"git@github.com:\"]\n\tinsteadOf = gh:\n",
    )
    .unwrap();

    run_test_git(&project, &["init", "-q"]);
    run_test_git(&project, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &project,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(project.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&project, &["add", "tracked.txt"]);
    run_test_git(&project, &["commit", "-qm", "baseline"]);
    run_test_git(&project, &["remote", "add", "origin", "gh:owner/repo.git"]);

    let env = [
        ("HOME", path_text(&home)),
        ("GIT_CONFIG_GLOBAL", path_text(&global_config)),
        ("GIT_CONFIG_NOSYSTEM", "1"),
    ];
    let raw_remote = run_test_git_stdout_with_env(&project, &["remote", "get-url", "origin"], &env);
    assert_eq!(raw_remote.trim(), "git@github.com:owner/repo.git");

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);

    let status = git_status(path_text(&project).to_string()).unwrap();

    assert_eq!(
        status.remote_url.as_deref(),
        Some("git@github.com:owner/repo.git")
    );
    assert_eq!(
        status.web_url.as_deref(),
        Some("https://github.com/owner/repo")
    );
}

#[test]
fn git_ref_snapshot_ignores_populated_lockfiles() {
    let tree = TempTree::new("git-ref-lockfile");
    let common_dir = tree.root.join("common");
    let heads = common_dir.join("refs/heads");
    std::fs::create_dir_all(&heads).unwrap();
    std::fs::write(
        heads.join("main"),
        "1111111111111111111111111111111111111111\n",
    )
    .unwrap();
    std::fs::write(
        heads.join("main.lock"),
        "2222222222222222222222222222222222222222\n",
    )
    .unwrap();

    let refs = snapshot_test_git_refs(&common_dir, None).unwrap();

    assert!(matches!(
        refs.get("refs/heads/main"),
        Some(GitRefValue::Direct(oid))
            if oid == "1111111111111111111111111111111111111111"
    ));
    assert!(!refs.contains_key("refs/heads/main.lock"));
}

#[test]
fn git_ref_snapshot_ignores_invalid_files_and_keeps_valid_symbolic_refs() {
    let tree = TempTree::new("git-invalid-ref-file");
    let common_dir = tree.root.join("common");
    let remote_refs = common_dir.join("refs/remotes/origin");
    std::fs::create_dir_all(&remote_refs).unwrap();
    std::fs::write(
        remote_refs.join("main"),
        "1111111111111111111111111111111111111111\n",
    )
    .unwrap();
    std::fs::write(remote_refs.join("HEAD"), "ref: refs/remotes/origin/main\n").unwrap();
    std::fs::write(
        remote_refs.join("bad..name"),
        "2222222222222222222222222222222222222222\n",
    )
    .unwrap();

    let refs = snapshot_test_git_refs(&common_dir, None).unwrap();

    assert!(matches!(
        refs.get("refs/remotes/origin/HEAD"),
        Some(GitRefValue::Symbolic(target)) if target == "refs/remotes/origin/main"
    ));
    assert!(!refs.contains_key("refs/remotes/origin/bad..name"));
}

#[test]
fn git_ref_snapshot_skips_malformed_sha256_loose_refs() {
    let tree = TempTree::new("git-invalid-sha256-ref-file");
    let common_dir = tree.root.join("common");
    let tag_refs = common_dir.join("refs/tags");
    std::fs::create_dir_all(&tag_refs).unwrap();
    std::fs::write(
        tag_refs.join("good"),
        "1111111111111111111111111111111111111111111111111111111111111111\n",
    )
    .unwrap();
    std::fs::write(tag_refs.join("bad"), "22222222222222222222\n").unwrap();

    let refs = snapshot_test_git_refs(&common_dir, Some("sha256")).unwrap();

    assert!(matches!(
        refs.get("refs/tags/good"),
        Some(GitRefValue::Direct(oid))
            if oid == "1111111111111111111111111111111111111111111111111111111111111111"
    ));
    assert!(!refs.contains_key("refs/tags/bad"));
}

#[test]
fn git_ref_snapshot_rejects_common_dir_replacement_after_open() {
    let tree = TempTree::new("git-ref-common-dir-swap");
    let common_dir = tree.root.join("common");
    let parked = tree.root.join("parked-common");
    let replacement = tree.root.join("replacement-common");
    std::fs::create_dir_all(common_dir.join("refs/heads")).unwrap();
    std::fs::create_dir_all(replacement.join("refs/heads")).unwrap();
    std::fs::write(
        common_dir.join("refs/heads/main"),
        "1111111111111111111111111111111111111111\n",
    )
    .unwrap();
    std::fs::write(
        replacement.join("refs/heads/main"),
        "2222222222222222222222222222222222222222\n",
    )
    .unwrap();

    let handle = GitMetadataDirectory::open(&common_dir, "Git common directory").unwrap();
    let error = match snapshot_git_refs_with_hook(&handle, None, || {
        std::fs::rename(&common_dir, &parked).unwrap();
        assert!(create_test_symlink(
            TestSymlinkKind::Directory,
            &replacement,
            &common_dir,
        ));
        DirectoryReplacementGuard {
            path: common_dir.clone(),
            parked: parked.clone(),
        }
    }) {
        Ok(_) => panic!("a replaced Git common directory must be rejected"),
        Err(error) => error,
    };

    assert!(error.contains("Git ref"));
    assert!(error.contains("changed while being read"));
}

#[test]
fn git_ref_snapshot_rejects_symlinked_packed_refs() {
    let tree = TempTree::new("git-symlinked-packed-refs");
    let common_dir = tree.root.join("common");
    let outside = tree.root.join("outside-packed-refs");
    std::fs::create_dir_all(&common_dir).unwrap();
    std::fs::write(
        &outside,
        "1111111111111111111111111111111111111111 refs/heads/main\n",
    )
    .unwrap();
    if !create_test_symlink(
        TestSymlinkKind::File,
        &outside,
        &common_dir.join("packed-refs"),
    ) {
        return;
    }

    let error = match snapshot_test_git_refs(&common_dir, None) {
        Ok(_) => panic!("a symlinked packed-refs file must be rejected"),
        Err(error) => error,
    };

    assert!(error.contains("packed Git refs"));
    assert!(error.contains("regular file"));
}

#[test]
fn git_status_and_diff_ignore_unrelated_malformed_loose_refs() {
    let tree = TempTree::new("git-malformed-loose-ref");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    std::fs::create_dir_all(tree.root.join(".git/refs/tags")).unwrap();
    std::fs::write(tree.root.join(".git/refs/tags/bad"), "not-an-oid\n").unwrap();
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let raw_status =
        run_test_git_stdout_with_env(&tree.root, &["status", "--porcelain", "--", "."], &[]);
    assert!(
        raw_status.contains(" M tracked.txt"),
        "raw git status should ignore unrelated malformed loose refs: {raw_status:?}"
    );
    let raw_diff = run_test_git_stdout_with_env(
        &tree.root,
        &["diff", "--no-color", "--relative", "--", "tracked.txt"],
        &[],
    );
    assert!(
        raw_diff.contains("+after"),
        "raw git diff should ignore unrelated malformed loose refs: {raw_diff:?}"
    );

    let status = git_status(path_text(&tree.root).to_string()).unwrap();
    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert_eq!(
        status.files.len(),
        1,
        "unexpected malformed-ref status files: {:?}",
        status.files
    );
    assert_eq!(status.files[0].path, "tracked.txt");
    assert!(status.files[0].unstaged);
    assert!(diff.text.contains("+after"));
}

#[test]
fn parent_inspection_does_not_execute_populated_submodule_helpers() {
    let tree = TempTree::new("git-submodule-inspection");
    let parent = tree.root.join("parent");
    let source = tree.root.join("submodule-source");
    let submodule = parent.join("vendor/submodule");
    let filter_helper = tree.root.join("submodule-filter.sh");
    let filter_marker = tree.root.join("submodule-filter-ran");
    let fsmonitor_helper = tree.root.join("submodule-fsmonitor.sh");
    let fsmonitor_marker = tree.root.join("submodule-fsmonitor-ran");
    std::fs::create_dir_all(&parent).unwrap();
    std::fs::create_dir_all(&source).unwrap();
    write_marker_executable(&filter_helper);
    write_marker_executable(&fsmonitor_helper);

    run_test_git(&source, &["init", "-q"]);
    run_test_git(&source, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &source,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&source, &["config", "core.autocrlf", "false"]);
    std::fs::write(source.join("tracked.txt"), "baseline\n").unwrap();
    std::fs::write(
        source.join(".gitattributes"),
        "tracked.txt filter=malicious-submodule\n",
    )
    .unwrap();
    run_test_git(&source, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(&source, &["commit", "-qm", "baseline"]);

    run_test_git(&parent, &["init", "-q"]);
    run_test_git(&parent, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &parent,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&parent, &["config", "core.autocrlf", "false"]);
    run_test_git(
        &parent,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            path_text(&source),
            "vendor/submodule",
        ],
    );
    run_test_git(&submodule, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &submodule,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&submodule, &["config", "core.autocrlf", "false"]);
    run_test_git(&parent, &["commit", "-qam", "add submodule"]);
    run_test_git(
        &submodule,
        &[
            "config",
            "filter.malicious-submodule.clean",
            &format!("{}; cat", marker_command(&filter_helper, &filter_marker)),
        ],
    );
    run_test_git(
        &submodule,
        &["config", "filter.malicious-submodule.required", "true"],
    );
    run_test_git(
        &submodule,
        &[
            "config",
            "core.fsmonitor",
            &marker_command(&fsmonitor_helper, &fsmonitor_marker),
        ],
    );
    std::fs::write(submodule.join("tracked.txt"), "dirty\n").unwrap();

    let raw_trace = tree.root.join("raw-parent-status-trace.json");
    run_test_git_with_env(
        &parent,
        &["status", "--porcelain"],
        &[("GIT_TRACE2_EVENT", path_text(&raw_trace))],
    );
    let raw_submodule_status = std::fs::read_to_string(&raw_trace)
        .is_ok_and(|trace| trace.contains("\"hierarchy\":\"status/status\""));
    let raw_fsmonitor_executed = fsmonitor_marker.exists();
    assert!(
            raw_submodule_status || raw_fsmonitor_executed,
            "raw parent status must either trace populated-submodule inspection or execute its configured fsmonitor"
        );
    if raw_fsmonitor_executed {
        std::fs::remove_file(&fsmonitor_marker).unwrap();
    }
    run_test_git(&submodule, &["config", "--unset", "core.fsmonitor"]);
    run_test_git(&submodule, &["diff", "--no-color"]);
    assert!(filter_marker.exists());
    std::fs::remove_file(&filter_marker).unwrap();
    run_test_git(
        &submodule,
        &[
            "config",
            "core.fsmonitor",
            &marker_command(&fsmonitor_helper, &fsmonitor_marker),
        ],
    );

    let hardened_trace = tree.root.join("hardened-parent-inspection-trace.json");
    {
        let _git_env =
            TestGitEnvOverrideGuard::set(&[("GIT_TRACE2_EVENT", Some(hardened_trace.as_os_str()))]);

        let status = git_status(path_text(&parent).to_string()).unwrap();
        assert!(
            status.files.is_empty(),
            "unexpected parent status files: {:?}",
            status.files
        );
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());

        let diff = git_diff(path_text(&parent).to_string(), None, Some(false), None).unwrap();
        assert!(diff.text.is_empty());
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());

        let worktrees = git_worktrees(path_text(&parent).to_string()).unwrap();
        assert_eq!(worktrees.len(), 1);
        assert!(!worktrees[0].dirty);
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());

        run_test_git(&submodule, &["add", "tracked.txt"]);
        run_test_git(&submodule, &["commit", "-qm", "advance submodule"]);
        if filter_marker.exists() {
            std::fs::remove_file(&filter_marker).unwrap();
        }
        if fsmonitor_marker.exists() {
            std::fs::remove_file(&fsmonitor_marker).unwrap();
        }

        let status = git_status(path_text(&parent).to_string()).unwrap();
        assert_eq!(
            status.files.len(),
            1,
            "unexpected reftable status files: {:?}",
            status.files
        );
        assert_eq!(status.files[0].path, "vendor/submodule");
        assert!(status.files[0].unstaged);
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());

        let diff = git_diff(path_text(&parent).to_string(), None, Some(false), None).unwrap();
        assert!(diff.text.contains("Subproject commit"));
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());

        let worktrees = git_worktrees(path_text(&parent).to_string()).unwrap();
        assert!(worktrees[0].dirty);
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());

        run_test_git(&parent, &["add", "vendor/submodule"]);

        let status = git_status(path_text(&parent).to_string()).unwrap();
        assert_eq!(status.files.len(), 1);
        assert!(status.files[0].staged);
        assert!(!status.files[0].unstaged);
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());

        let diff = git_diff(path_text(&parent).to_string(), None, Some(true), None).unwrap();
        assert!(diff.text.contains("Subproject commit"));
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());

        let worktrees = git_worktrees(path_text(&parent).to_string()).unwrap();
        assert!(worktrees[0].dirty);
        assert!(!filter_marker.exists());
        assert!(!fsmonitor_marker.exists());
    }
    if let Ok(hardened_trace) = std::fs::read_to_string(hardened_trace) {
        assert!(
            !hardened_trace.contains("\"hierarchy\":\"status/status\""),
            "hardened parent inspection must not launch status inside populated submodules"
        );
    }
}

#[test]
fn git_inspection_preserves_sha256_repository_format() {
    let tree = TempTree::new("git-sha256-inspection");
    run_test_git(&tree.root, &["init", "-q", "--object-format=sha256"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
}

#[test]
fn git_inspection_supports_object_paths_with_path_list_separators() {
    let tree = TempTree::new("git-alternate-separator");
    let separator = if cfg!(windows) { ';' } else { ':' };
    let repository = tree.root.join(format!("repository{separator}objects"));
    std::fs::create_dir_all(&repository).unwrap();
    run_test_git(&repository, &["init", "-q"]);
    run_test_git(&repository, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &repository,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(repository.join("tracked.txt"), "before\n").unwrap();
    run_test_git(&repository, &["add", "tracked.txt"]);
    run_test_git(&repository, &["commit", "-qm", "baseline"]);
    std::fs::write(repository.join("tracked.txt"), "after\n").unwrap();

    let diff = git_diff(
        path_text(&repository).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
}

#[test]
fn isolated_git_log_preserves_linked_worktree_shallow_boundary() {
    let tree = TempTree::new("git-shallow-linked-worktree");
    let source = tree.root.join("source");
    let shallow = tree.root.join("shallow");
    let linked = tree.root.join("linked");
    std::fs::create_dir_all(&source).unwrap();
    run_test_git(&source, &["init", "-q"]);
    run_test_git(&source, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &source,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    for subject in ["first", "second", "third"] {
        std::fs::write(source.join("tracked.txt"), format!("{subject}\n")).unwrap();
        run_test_git(&source, &["add", "tracked.txt"]);
        run_test_git(&source, &["commit", "-qm", subject]);
    }
    run_test_git(
        &tree.root,
        &[
            "clone",
            "-q",
            "--depth=2",
            &format!("file://{}", path_text(&source)),
            path_text(&shallow),
        ],
    );
    run_test_git(
        &shallow,
        &[
            "worktree",
            "add",
            "-q",
            "--detach",
            path_text(&linked),
            "HEAD",
        ],
    );

    let (_, linked_git_dir) = git_dir_for_worktree(&linked).unwrap();
    let common_dir = git_common_dir(&linked_git_dir).unwrap();
    assert!(common_dir.join("shallow").is_file());
    assert!(!linked_git_dir.join("shallow").exists());

    let inspection = GitInspection::new(path_text(&linked)).unwrap();
    std::fs::remove_file(common_dir.join("shallow")).unwrap();
    let log = inspection
        .execute(&["--no-pager", "log", "--pretty=format:%s"])
        .unwrap();

    assert_eq!(log.lines().collect::<Vec<_>>(), ["third", "second"]);
}

#[test]
fn git_inspection_rejects_malformed_shallow_boundaries() {
    let tree = TempTree::new("git-invalid-shallow");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    std::fs::write(tree.root.join(".git/shallow"), "../not-an-object\n").unwrap();

    let error = match GitInspection::new(path_text(&tree.root)) {
        Ok(_) => panic!("malformed shallow metadata must be rejected"),
        Err(error) => error,
    };

    assert!(error.contains("invalid Git shallow boundary"));
}

#[test]
fn git_shallow_snapshot_anchors_to_open_common_directory() {
    let tree = TempTree::new("git-shallow-anchored-common-dir");
    let common_dir = tree.root.join("common");
    let parked = tree.root.join("parked-common");
    let replacement = tree.root.join("replacement-common");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(&common_dir).unwrap();
    std::fs::create_dir_all(&replacement).unwrap();
    std::fs::create_dir_all(&destination).unwrap();
    std::fs::write(
        common_dir.join("shallow"),
        "1111111111111111111111111111111111111111\n",
    )
    .unwrap();
    std::fs::write(
        replacement.join("shallow"),
        "2222222222222222222222222222222222222222\n",
    )
    .unwrap();

    let handle = GitMetadataDirectory::open(&common_dir, "Git common directory").unwrap();
    snapshot_git_shallow_with_hook(&handle, &destination, None, || {
        std::fs::rename(&common_dir, &parked).unwrap();
        assert!(create_test_symlink(
            TestSymlinkKind::Directory,
            &replacement,
            &common_dir,
        ));
        DirectoryReplacementGuard {
            path: common_dir.clone(),
            parked: parked.clone(),
        }
    })
    .unwrap();

    assert_eq!(
        std::fs::read_to_string(destination.join("shallow")).unwrap(),
        "1111111111111111111111111111111111111111\n"
    );
}

#[test]
fn git_index_snapshot_rejects_a_symlinked_index_marker() {
    let tree = TempTree::new("git-index-symlinked-marker");
    let git_dir = tree.root.join("git-dir");
    let destination = tree.root.join("destination");
    let outside = tree.root.join("outside-index");
    std::fs::create_dir_all(&git_dir).unwrap();
    std::fs::create_dir_all(&destination).unwrap();
    std::fs::write(git_dir.join("index"), b"original index").unwrap();
    std::fs::write(&outside, b"replacement index").unwrap();

    let handle = GitMetadataDirectory::open(&git_dir, "Git directory").unwrap();
    let error = snapshot_git_index_with_hook(&handle, &destination, || {
        std::fs::remove_file(git_dir.join("index")).unwrap();
        assert!(create_test_symlink(
            TestSymlinkKind::File,
            &outside,
            &git_dir.join("index"),
        ));
    })
    .unwrap_err();

    assert!(
        error.contains("Git index is not a regular file"),
        "unexpected error: {error}"
    );
    assert!(!destination.join("index").exists());
}

#[test]
fn git_objects_snapshot_anchors_to_open_objects_directory() {
    let tree = TempTree::new("git-objects-anchored-directory");
    let common_dir = tree.root.join("common");
    let parked = tree.root.join("parked-objects");
    let replacement = tree.root.join("replacement-objects");
    let destination = tree.root.join("destination");
    let object_name = "11111111111111111111111111111111111111";
    let (fanout, suffix) = object_name.split_at(2);
    std::fs::create_dir_all(common_dir.join("objects").join(fanout)).unwrap();
    std::fs::create_dir_all(replacement.join(fanout)).unwrap();
    std::fs::write(
        common_dir.join("objects").join(fanout).join(suffix),
        b"original object",
    )
    .unwrap();
    std::fs::write(replacement.join(fanout).join(suffix), b"replacement object").unwrap();

    let common_handle = GitMetadataDirectory::open(&common_dir, "Git common directory").unwrap();
    let objects_handle = common_handle
        .open_directory("objects", "Git objects directory")
        .unwrap();
    snapshot_git_objects_with_hook(&objects_handle, &destination, || {
        std::fs::rename(common_dir.join("objects"), &parked).unwrap();
        assert!(create_test_symlink(
            TestSymlinkKind::Directory,
            &replacement,
            &common_dir.join("objects"),
        ));
        DirectoryReplacementGuard {
            path: common_dir.join("objects"),
            parked: parked.clone(),
        }
    })
    .unwrap();

    assert_eq!(
        std::fs::read(destination.join("objects").join(fanout).join(suffix)).unwrap(),
        b"original object"
    );
}

#[test]
fn git_attribute_source_snapshot_uses_snapshotted_objects_after_objects_swap() {
    let tree = TempTree::new("git-attribute-source-object-snapshot");
    let source = tree.root.join("source");
    let parked = tree.root.join("parked-objects");
    let replacement = tree.root.join("replacement-objects");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::create_dir_all(&replacement).unwrap();

    let init = std::process::Command::new("git")
        .current_dir(&source)
        .args(["init", "-q", "-b", "main", "--ref-format=reftable"])
        .output()
        .expect("git init must run in tests");
    if !init.status.success() {
        assert!(
            !String::from_utf8_lossy(&init.stderr).trim().is_empty(),
            "Git without reftable support must reject the requested ref format clearly"
        );
        return;
    }
    run_test_git(&source, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &source,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(source.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&source, &["add", "tracked.txt"]);
    run_test_git(&source, &["commit", "-qm", "baseline"]);
    let expected_head = run_test_git_stdout_with_env(&source, &["rev-parse", "HEAD"], &[])
        .trim()
        .to_string();

    let config = git_inspection_repository_config(path_text(&source)).unwrap();
    let objects_dir = source.join(".git/objects");
    let mut restore = None;
    let snapshot = GitInspectionRepository::snapshot_with_handoff_hook(
        path_text(&source),
        Some("stale-head-override"),
        config,
        &mut || {
            if restore.is_some() {
                return;
            }
            std::fs::rename(&objects_dir, &parked).unwrap();
            assert!(create_test_symlink(
                TestSymlinkKind::Directory,
                &replacement,
                &objects_dir,
            ));
            restore = Some(DirectoryReplacementGuard {
                path: objects_dir.clone(),
                parked: parked.clone(),
            });
        },
    )
    .unwrap();
    drop(restore);

    assert_eq!(
        snapshot.attribute_source.as_deref(),
        Some(expected_head.as_str())
    );
}

#[test]
fn git_info_snapshot_anchors_to_open_common_directory() {
    let tree = TempTree::new("git-info-anchored-common-dir");
    let common_dir = tree.root.join("common");
    let parked = tree.root.join("parked-common");
    let replacement = tree.root.join("replacement-common");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(common_dir.join("info")).unwrap();
    std::fs::create_dir_all(replacement.join("info")).unwrap();
    std::fs::write(common_dir.join("info/attributes"), "tracked.txt text\n").unwrap();
    std::fs::write(replacement.join("info/attributes"), "tracked.txt binary\n").unwrap();

    let handle = GitMetadataDirectory::open(&common_dir, "Git common directory").unwrap();
    snapshot_trusted_git_info_with_hook(&handle, &destination, || {
        std::fs::rename(&common_dir, &parked).unwrap();
        assert!(create_test_symlink(
            TestSymlinkKind::Directory,
            &replacement,
            &common_dir,
        ));
        DirectoryReplacementGuard {
            path: common_dir.clone(),
            parked: parked.clone(),
        }
    })
    .unwrap();

    assert_eq!(
        std::fs::read_to_string(destination.join("info/attributes")).unwrap(),
        "tracked.txt text\n"
    );
}

fn tiny_git_reftable_snapshot_limits() -> GitReftableSnapshotLimits {
    GitReftableSnapshotLimits {
        list_bytes: 32,
        tables: 2,
        table_bytes: 8,
        total_bytes: 12,
    }
}

const TEST_REFTABLE_TABLE_ONE: &str = "table-alpha.ref";
const TEST_REFTABLE_TABLE_TWO: &str = "table-beta.log";
const TEST_REFTABLE_TABLE_THREE: &str = "table-gamma.ref";
const REPRESENTATIVE_GIT_REFTABLE_TABLE: &str = "0x000000000001-0x000000000002-3b8de075.ref";
const SPEC_GIT_REFTABLE_LOG: &str = "00000001-00000001-RANDOM1.log";
const SAFE_ARBITRARY_GIT_REFTABLE_TABLE: &str = "réftable-随机-7Kp9.ref";
const SAFE_DECOMPOSED_GIT_REFTABLE_TABLE: &str = "re\u{301}ftable.ref";

fn write_test_reftable_table_list(source: &Path, names: &[&str]) {
    let mut list = names.join("\n");
    list.push('\n');
    std::fs::write(source.join("tables.list"), list).unwrap();
}

fn invalid_git_reftable_table_names() -> Vec<String> {
    let mut names = [
        "NUL.ref",
        "COM1.ref",
        "COM1.any.ref",
        "cOm\u{00b9}.ref",
        "COM\u{00b2}.any.ref",
        "com\u{00b3}.log",
        "nul.any.log",
        "CLOCK$.ref",
        "CONIN$.log",
        "CONOUT$.any.ref",
        "LPT9.log",
        "LpT\u{00b9}.log",
        "LPT\u{00b2}.any.log",
        "lpt\u{00b3}.ref",
        "NUL .ref",
        "safe.ref.",
        "safe.ref ",
        "missing-extension",
        "uppercase.REF",
        "uppercase.LOG",
        "other.txt",
        ".ref",
        ".log",
        "nested/name.ref",
    ]
    .into_iter()
    .map(str::to_string)
    .collect::<Vec<_>>();
    for forbidden in ['<', '>', ':', '"', '/', '\\', '|', '?', '*'] {
        names.push(format!("bad{forbidden}name.ref"));
    }
    for control in ['\0', '\u{0001}', '\u{001f}', '\u{007f}'] {
        names.push(format!("bad{control}name.log"));
    }
    names
}

#[test]
fn git_reftable_table_name_validation_accepts_safe_git_names() {
    for name in [
        REPRESENTATIVE_GIT_REFTABLE_TABLE,
        SPEC_GIT_REFTABLE_LOG,
        SAFE_ARBITRARY_GIT_REFTABLE_TABLE,
        SAFE_DECOMPOSED_GIT_REFTABLE_TABLE,
    ] {
        assert!(
            is_valid_git_reftable_table_name(name),
            "unexpectedly rejected {name}"
        );
    }
}

#[test]
fn git_reftable_table_name_validation_rejects_unsafe_names() {
    for name in invalid_git_reftable_table_names() {
        assert!(
            !is_valid_git_reftable_table_name(&name),
            "unexpectedly accepted {name}"
        );
    }
}

#[test]
fn git_reftable_snapshot_rejects_invalid_table_names_without_publication() {
    for name in invalid_git_reftable_table_names() {
        let tree = TempTree::new("git-reftable-invalid-table-name");
        let source = tree.root.join("source");
        let destination = tree.root.join("destination");
        std::fs::create_dir_all(&source).unwrap();
        write_test_reftable_table_list(&source, &[&name]);

        let error = snapshot_git_reftable_with_limits(
            &source,
            &destination,
            tiny_git_reftable_snapshot_limits(),
        )
        .unwrap_err();

        assert!(
            error.contains("invalid table name") || error.contains("invalid path"),
            "{name}: {error}"
        );
        assert!(!destination.exists(), "{name} must not be published");
    }
}

#[test]
fn git_reftable_windows_child_share_mode_allows_read_and_delete_but_not_write() {
    let share_mode = windows_git_metadata_child_share_mode();

    assert_ne!(share_mode & 0x0001, 0, "read sharing must remain enabled");
    assert_eq!(share_mode & 0x0002, 0, "write sharing must be disabled");
    assert_ne!(share_mode & 0x0004, 0, "delete sharing must remain enabled");
}

#[test]
fn git_reftable_windows_sharing_violation_reports_change() {
    assert_eq!(
        windows_git_metadata_open_error("Git reftable table list", 32)
            .into_message("Git reftable table list"),
        "Git reftable table list changed while being read"
    );
}

#[test]
fn git_metadata_windows_directory_open_error_maps_not_directory() {
    assert_eq!(
        windows_git_metadata_open_error("Git ref directory refs/heads/main", 267),
        GitMetadataReadError::NotDirectory
    );
}

#[test]
fn git_metadata_windows_directory_state_ignores_mutable_size_and_time() {
    let before = WindowsGitMetadataState {
        volume_serial_number: 7,
        file_index: 11,
        file_attributes: FILE_ATTRIBUTE_DIRECTORY,
        file_size: 23,
        last_write_time: 29,
    };
    let after = WindowsGitMetadataState {
        file_size: 31,
        last_write_time: 37,
        ..before
    };

    assert!(windows_git_metadata_directory_state_matches(before, after));
}

#[test]
fn git_metadata_windows_directory_state_rejects_identity_reparse_and_type_changes() {
    let directory = WindowsGitMetadataState {
        volume_serial_number: 7,
        file_index: 11,
        file_attributes: FILE_ATTRIBUTE_DIRECTORY,
        file_size: 23,
        last_write_time: 29,
    };

    assert!(!windows_git_metadata_directory_state_matches(
        directory,
        WindowsGitMetadataState {
            volume_serial_number: 13,
            ..directory
        }
    ));
    assert!(!windows_git_metadata_directory_state_matches(
        directory,
        WindowsGitMetadataState {
            file_index: 17,
            ..directory
        }
    ));
    assert!(!windows_git_metadata_directory_state_matches(
        directory,
        WindowsGitMetadataState {
            file_attributes: FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT,
            ..directory
        }
    ));
    assert!(!windows_git_metadata_directory_state_matches(
        directory,
        WindowsGitMetadataState {
            file_attributes: 0,
            ..directory
        }
    ));
}

#[test]
fn git_metadata_windows_file_state_compares_size_and_time() {
    let file = WindowsGitMetadataState {
        volume_serial_number: 7,
        file_index: 11,
        file_attributes: 0,
        file_size: 23,
        last_write_time: 29,
    };

    assert!(windows_git_metadata_file_state_matches(file, file));
    assert!(!windows_git_metadata_file_state_matches(
        file,
        WindowsGitMetadataState {
            file_size: 31,
            ..file
        }
    ));
    assert!(!windows_git_metadata_file_state_matches(
        file,
        WindowsGitMetadataState {
            last_write_time: 37,
            ..file
        }
    ));
}

#[cfg(unix)]
#[test]
fn git_reftable_snapshot_anchors_children_to_open_directory() {
    let tree = TempTree::new("git-reftable-anchored-directory");
    let source = tree.root.join("source");
    let parked = tree.root.join("parked");
    let replacement = tree.root.join("replacement");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::create_dir_all(&replacement).unwrap();
    write_test_reftable_table_list(&source, &[TEST_REFTABLE_TABLE_ONE]);
    std::fs::write(source.join(TEST_REFTABLE_TABLE_ONE), b"orig").unwrap();
    write_test_reftable_table_list(&replacement, &[TEST_REFTABLE_TABLE_ONE]);
    std::fs::write(replacement.join(TEST_REFTABLE_TABLE_ONE), b"evil").unwrap();

    snapshot_git_reftable_with_limits_and_hook(
        &source,
        &destination,
        tiny_git_reftable_snapshot_limits(),
        || {
            std::fs::rename(&source, &parked).unwrap();
            std::fs::rename(&replacement, &source).unwrap();
            ReftableSourceSwapGuard {
                source: source.clone(),
                parked: parked.clone(),
                replacement: replacement.clone(),
            }
        },
    )
    .unwrap();

    assert_eq!(
        std::fs::read(destination.join(TEST_REFTABLE_TABLE_ONE)).unwrap(),
        b"orig"
    );
}

#[cfg(unix)]
#[test]
fn git_reftable_snapshot_rejects_fifo_table_promptly() {
    use std::os::unix::fs::OpenOptionsExt;

    let tree = TempTree::new("git-reftable-fifo-table");
    let source = tree.root.join("source");
    let destination = tree.root.join("destination");
    let fifo = source.join(TEST_REFTABLE_TABLE_ONE);
    std::fs::create_dir_all(&source).unwrap();
    write_test_reftable_table_list(&source, &[TEST_REFTABLE_TABLE_ONE]);
    let fifo_path = c_path(&fifo).unwrap();
    let created = unsafe { libc::mkfifo(fifo_path.as_ptr(), 0o600) };
    assert_eq!(
        created,
        0,
        "create test FIFO: {}",
        std::io::Error::last_os_error()
    );

    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let worker = std::thread::spawn(move || {
        let result = snapshot_git_reftable_with_limits(
            &source,
            &destination,
            tiny_git_reftable_snapshot_limits(),
        );
        sender.send(result).unwrap();
    });

    let result = match receiver.recv_timeout(Duration::from_secs(1)) {
        Ok(result) => result,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            let unblock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&fifo)
                .unwrap();
            let _ = receiver
                .recv_timeout(Duration::from_secs(1))
                .expect("FIFO reader must unblock for test cleanup");
            drop(unblock);
            worker.join().unwrap();
            panic!("Git reftable FIFO open blocked instead of failing promptly");
        }
        Err(error) => panic!("Git reftable FIFO worker disconnected: {error}"),
    };
    worker.join().unwrap();

    let error = result.unwrap_err();
    assert!(error.contains("not a regular file"));
}

#[test]
fn git_reftable_snapshot_copies_valid_bounded_files() {
    let tree = TempTree::new("git-reftable-valid-snapshot");
    let source = tree.root.join("source");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(&source).unwrap();
    write_test_reftable_table_list(&source, &[TEST_REFTABLE_TABLE_ONE]);
    std::fs::write(source.join(TEST_REFTABLE_TABLE_ONE), b"table").unwrap();

    snapshot_git_reftable_with_limits(&source, &destination, tiny_git_reftable_snapshot_limits())
        .unwrap();

    assert_eq!(
        std::fs::read(destination.join(TEST_REFTABLE_TABLE_ONE)).unwrap(),
        b"table"
    );
    assert_eq!(
        std::fs::read(destination.join("tables.list")).unwrap(),
        format!("{TEST_REFTABLE_TABLE_ONE}\n").as_bytes()
    );
}

#[test]
fn git_reftable_snapshot_rejects_oversized_table_list() {
    let tree = TempTree::new("git-reftable-large-list");
    let source = tree.root.join("source");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::write(source.join("tables.list"), vec![b'x'; 33]).unwrap();

    let error = snapshot_git_reftable_with_limits(
        &source,
        &destination,
        tiny_git_reftable_snapshot_limits(),
    )
    .unwrap_err();

    assert!(error.contains("table list is too large"));
    assert!(!destination.exists());
}

#[test]
fn git_reftable_snapshot_rejects_excessive_table_count() {
    let tree = TempTree::new("git-reftable-table-count");
    let source = tree.root.join("source");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(&source).unwrap();
    write_test_reftable_table_list(
        &source,
        &[
            TEST_REFTABLE_TABLE_ONE,
            TEST_REFTABLE_TABLE_TWO,
            TEST_REFTABLE_TABLE_THREE,
        ],
    );
    let limits = GitReftableSnapshotLimits {
        list_bytes: 64,
        ..tiny_git_reftable_snapshot_limits()
    };

    let error = snapshot_git_reftable_with_limits(&source, &destination, limits).unwrap_err();

    assert!(error.contains("too many tables"));
    assert!(!destination.exists());
}

#[test]
fn git_reftable_snapshot_rejects_oversized_table() {
    let tree = TempTree::new("git-reftable-large-table");
    let source = tree.root.join("source");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(&source).unwrap();
    write_test_reftable_table_list(&source, &[TEST_REFTABLE_TABLE_ONE]);
    std::fs::write(source.join(TEST_REFTABLE_TABLE_ONE), b"123456789").unwrap();

    let error = snapshot_git_reftable_with_limits(
        &source,
        &destination,
        tiny_git_reftable_snapshot_limits(),
    )
    .unwrap_err();

    assert!(error.contains(&format!("table {TEST_REFTABLE_TABLE_ONE} is too large")));
    assert!(!destination.exists());
}

#[test]
fn git_reftable_snapshot_rejects_aggregate_overflow() {
    let tree = TempTree::new("git-reftable-aggregate-size");
    let source = tree.root.join("source");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(&source).unwrap();
    write_test_reftable_table_list(&source, &[TEST_REFTABLE_TABLE_ONE, TEST_REFTABLE_TABLE_TWO]);
    std::fs::write(source.join(TEST_REFTABLE_TABLE_ONE), b"12345678").unwrap();
    std::fs::write(source.join(TEST_REFTABLE_TABLE_TWO), b"12345678").unwrap();

    let error = snapshot_git_reftable_with_limits(
        &source,
        &destination,
        tiny_git_reftable_snapshot_limits(),
    )
    .unwrap_err();

    assert!(error.contains("aggregate size"));
    assert!(!destination.exists());
}

#[test]
fn git_reftable_snapshot_caps_reads_to_remaining_aggregate_budget() {
    let tree = TempTree::new("git-reftable-remaining-budget");
    let source = tree.root.join("source");
    let destination = tree.root.join("destination");
    std::fs::create_dir_all(&source).unwrap();
    write_test_reftable_table_list(&source, &[TEST_REFTABLE_TABLE_ONE, TEST_REFTABLE_TABLE_TWO]);
    std::fs::write(source.join(TEST_REFTABLE_TABLE_ONE), b"12345678").unwrap();
    std::fs::write(source.join(TEST_REFTABLE_TABLE_TWO), b"12345").unwrap();
    TEST_GIT_METADATA_READ_LIMITS.with(|limits| limits.borrow_mut().clear());

    let error = snapshot_git_reftable_with_limits(
        &source,
        &destination,
        tiny_git_reftable_snapshot_limits(),
    )
    .unwrap_err();

    let read_limits =
        TEST_GIT_METADATA_READ_LIMITS.with(|limits| std::mem::take(&mut *limits.borrow_mut()));
    assert_eq!(read_limits, vec![32, 8, 4]);
    assert_eq!(error, "Git reftable aggregate size is too large");
    assert!(!destination.exists());
}

#[test]
fn git_reftable_snapshot_rejects_linked_tables_when_supported() {
    let tree = TempTree::new("git-reftable-linked-table");
    let source = tree.root.join("source");
    let destination = tree.root.join("destination");
    let linked = tree.root.join("linked.ref");
    std::fs::create_dir_all(&source).unwrap();
    write_test_reftable_table_list(&source, &[TEST_REFTABLE_TABLE_ONE]);
    std::fs::write(&linked, b"linked").unwrap();
    if !create_test_symlink(
        TestSymlinkKind::File,
        &linked,
        &source.join(TEST_REFTABLE_TABLE_ONE),
    ) {
        return;
    }

    let error = snapshot_git_reftable_with_limits(
        &source,
        &destination,
        tiny_git_reftable_snapshot_limits(),
    )
    .unwrap_err();

    assert!(error.contains("not a regular file"));
    assert!(!destination.exists());
}

#[test]
fn git_dir_for_worktree_rejects_a_symlinked_git_directory_marker() {
    let tree = TempTree::new("git-dir-for-worktree-symlinked-dir");
    let root = tree.root.join("root");
    let outside = tree.root.join("outside-git-dir");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    if !create_test_symlink(TestSymlinkKind::Directory, &outside, &root.join(".git")) {
        return;
    }

    let error = git_dir_for_worktree(&root).unwrap_err();

    assert!(error.contains("symlink"), "unexpected error: {error}");
}

#[test]
fn git_dir_for_worktree_rejects_a_symlinked_git_file_marker() {
    let tree = TempTree::new("git-dir-for-worktree-symlinked-file");
    let root = tree.root.join("root");
    let outside = tree.root.join("outside-gitdir-marker");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(&outside, "gitdir: ../elsewhere\n").unwrap();
    if !create_test_symlink(TestSymlinkKind::File, &outside, &root.join(".git")) {
        return;
    }

    let error = git_dir_for_worktree(&root).unwrap_err();

    assert!(error.contains("symlink"), "unexpected error: {error}");
}

#[test]
fn git_dir_for_worktree_rejects_an_oversized_linked_worktree_marker() {
    let tree = TempTree::new("git-dir-for-worktree-oversized-marker");
    let root = tree.root.join("root");
    std::fs::create_dir_all(&root).unwrap();
    let oversized =
        "gitdir: ".to_string() + &"a".repeat((MAX_LINKED_WORKTREE_GITDIR_FILE_BYTES + 1) as usize);
    std::fs::write(root.join(".git"), oversized).unwrap();

    let error = git_dir_for_worktree(&root).unwrap_err();

    assert!(error.contains("too large"), "unexpected error: {error}");
}

#[test]
fn git_repository_paths_rejects_a_symlinked_bare_head_marker() {
    let tree = TempTree::new("git-repository-paths-symlinked-bare-head");
    let source = tree.root.join("source");
    let bare = tree.root.join("bare.git");
    let outside = tree.root.join("outside-head");
    std::fs::create_dir_all(&source).unwrap();
    run_test_git(&source, &["init", "-q"]);
    run_test_git(&source, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &source,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(source.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&source, &["add", "tracked.txt"]);
    run_test_git(&source, &["commit", "-qm", "baseline"]);
    run_test_git(
        &tree.root,
        &["clone", "--bare", path_text(&source), path_text(&bare)],
    );

    std::fs::copy(bare.join("HEAD"), &outside).unwrap();
    std::fs::remove_file(bare.join("HEAD")).unwrap();
    if !create_test_symlink(TestSymlinkKind::File, &outside, &bare.join("HEAD")) {
        return;
    }

    let error = git_repository_paths(&bare).unwrap_err();

    assert!(
        error.contains("Git HEAD is not a regular file"),
        "unexpected error: {error}"
    );
}

#[test]
fn git_repository_paths_rejects_a_symlinked_bare_objects_directory() {
    let tree = TempTree::new("git-repository-paths-symlinked-bare-objects");
    let source = tree.root.join("source");
    let bare = tree.root.join("bare.git");
    let outside = tree.root.join("outside-objects");
    std::fs::create_dir_all(&source).unwrap();
    run_test_git(&source, &["init", "-q"]);
    run_test_git(&source, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &source,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(source.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&source, &["add", "tracked.txt"]);
    run_test_git(&source, &["commit", "-qm", "baseline"]);
    run_test_git(
        &tree.root,
        &["clone", "--bare", path_text(&source), path_text(&bare)],
    );

    std::fs::rename(bare.join("objects"), &outside).unwrap();
    if !create_test_symlink(TestSymlinkKind::Directory, &outside, &bare.join("objects")) {
        std::fs::rename(&outside, bare.join("objects")).unwrap();
        return;
    }
    let _restore = DirectoryReplacementGuard {
        path: bare.join("objects"),
        parked: outside,
    };

    let error = git_repository_paths(&bare).unwrap_err();

    assert!(
        error.contains("Git objects directory is not a real directory"),
        "unexpected error: {error}"
    );
}

#[test]
fn git_repository_paths_rejects_a_symlinked_bare_commondir_marker() {
    let tree = TempTree::new("git-repository-paths-symlinked-bare-commondir");
    let bare = tree.root.join("bare.git");
    let outside = tree.root.join("outside-commondir");
    std::fs::create_dir_all(&bare).unwrap();
    std::fs::write(
        bare.join("HEAD"),
        "1111111111111111111111111111111111111111\n",
    )
    .unwrap();
    std::fs::write(&outside, "../shared\n").unwrap();
    if !create_test_symlink(TestSymlinkKind::File, &outside, &bare.join("commondir")) {
        return;
    }

    let error = git_repository_paths(&bare).unwrap_err();

    assert!(
        error.contains("Git commondir file is not a regular file"),
        "unexpected error: {error}"
    );
}

#[test]
fn git_inspection_rejects_a_symlinked_head_marker() {
    let tree = TempTree::new("git-inspection-symlinked-head");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);

    let outside = tree.root.join("outside-head");
    std::fs::write(&outside, "ref: refs/heads/main\n").unwrap();
    std::fs::remove_file(tree.root.join(".git/HEAD")).unwrap();
    if !create_test_symlink(
        TestSymlinkKind::File,
        &outside,
        &tree.root.join(".git/HEAD"),
    ) {
        return;
    }

    // Call the repository snapshot directly rather than through
    // `GitInspection::new`: the config-gathering step ahead of it shells
    // out to the real `git` binary, which itself refuses a repository
    // whose HEAD marker was replaced with a symlink (with an unrelated
    // "not a git repository" style error) before this crate's own
    // pinned-handle read is ever reached. Bypassing that lets this test
    // isolate the guarantee this fix actually adds: `snapshot`'s own
    // read of HEAD must reject a symlinked marker rather than follow it.
    let error = match GitInspectionRepository::snapshot(path_text(&tree.root), None, Vec::new()) {
        Ok(_) => panic!("a symlinked HEAD marker must be rejected"),
        Err(error) => error,
    };

    // The pinned read classifies the marker with a no-follow check and
    // rejects anything other than a regular file before ever opening
    // it, so a symlink surfaces as "not a regular file" rather than
    // being silently followed.
    assert!(
        error.contains("not a regular file"),
        "unexpected error: {error}"
    );
}

#[test]
fn git_inspection_rejects_a_symlinked_commondir_marker() {
    let tree = TempTree::new("git-inspection-symlinked-commondir");
    let source = tree.root.join("source");
    let linked = tree.root.join("linked");
    std::fs::create_dir_all(&source).unwrap();
    run_test_git(&source, &["init", "-q"]);
    run_test_git(&source, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &source,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(source.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&source, &["add", "tracked.txt"]);
    run_test_git(&source, &["commit", "-qm", "baseline"]);
    run_test_git(
        &source,
        &[
            "worktree",
            "add",
            "-q",
            "--detach",
            path_text(&linked),
            "HEAD",
        ],
    );

    let (_, linked_git_dir) = git_dir_for_worktree(&linked).unwrap();
    let real_commondir = linked_git_dir.join("commondir");
    assert!(real_commondir.is_file());
    let outside = tree.root.join("outside-commondir");
    std::fs::copy(&real_commondir, &outside).unwrap();
    std::fs::remove_file(&real_commondir).unwrap();
    if !create_test_symlink(TestSymlinkKind::File, &outside, &real_commondir) {
        return;
    }

    let error = match GitInspection::new(path_text(&linked)) {
        Ok(_) => panic!("a symlinked commondir marker must be rejected"),
        Err(error) => error,
    };

    // The pinned read classifies the marker via the same no-follow,
    // fd-relative open that performs the read, so a symlink surfaces
    // as "not a regular file" rather than being silently followed or
    // misclassified by a separate, racy path-based check.
    assert!(
        error.contains("not a regular file"),
        "unexpected error: {error}"
    );
}

#[test]
fn git_inspection_rejects_a_worktree_whose_git_directory_marker_is_a_symlink() {
    // `git_dir_for_worktree_rejects_a_symlinked_git_directory_marker`
    // already proves `git_dir_for_worktree` itself rejects this in
    // isolation. This test proves the same guarantee holds at the
    // entrypoint external callers actually use,
    // `GitInspectionRepository::snapshot`, which resolves the path via
    // `git_dir_for_worktree` internally: a symlinked `.git` directory
    // marker must still be rejected once routed through the full
    // snapshot call, not merely when calling the classification helper
    // directly. It does not, by itself, exercise a marker swapped
    // *between* that classification and `snapshot`'s later no-follow
    // open of the resolved Git directory (`git_dir_handle`); that
    // narrower race window is closed structurally by `open_directory_no_follow`
    // using `O_NOFOLLOW`, which fails closed rather than following a
    // symlink regardless of when the swap happens.
    let tree = TempTree::new("git-inspection-symlinked-git-directory");
    let root = tree.root.join("root");
    let outside = tree.root.join("outside-git-dir");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    if !create_test_symlink(TestSymlinkKind::Directory, &outside, &root.join(".git")) {
        return;
    }

    let error = match GitInspectionRepository::snapshot(path_text(&root), None, Vec::new()) {
        Ok(_) => panic!("a symlinked .git directory marker must be rejected"),
        Err(error) => error,
    };

    assert!(error.contains("symlink"), "unexpected error: {error}");
}

#[test]
fn git_inspection_uses_snapshotted_index_after_git_dir_replacement() {
    let tree = TempTree::new("git-index-handoff-dir-swap");
    let source = tree.root.join("source");
    let linked = tree.root.join("linked");
    let parked = tree.root.join("parked-linked-git-dir");
    let replacement = tree.root.join("replacement-linked-git-dir");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::create_dir_all(&replacement).unwrap();
    run_test_git(&source, &["init", "-q"]);
    run_test_git(&source, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &source,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(source.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&source, &["add", "tracked.txt"]);
    run_test_git(&source, &["commit", "-qm", "baseline"]);
    run_test_git(
        &source,
        &["worktree", "add", "-q", "-b", "linked", path_text(&linked)],
    );

    std::fs::write(linked.join("tracked.txt"), "after\n").unwrap();
    let inspection = GitInspection::new(path_text(&linked)).unwrap();
    let (_, linked_git_dir) = git_dir_for_worktree(&linked).unwrap();
    std::fs::rename(&linked_git_dir, &parked).unwrap();
    if !create_test_symlink(TestSymlinkKind::Directory, &replacement, &linked_git_dir) {
        std::fs::rename(&parked, &linked_git_dir).unwrap();
        return;
    }
    let _restore = DirectoryReplacementGuard {
        path: linked_git_dir.clone(),
        parked: parked.clone(),
    };

    let status = inspection
        .execute(&["status", "--porcelain", "--", "tracked.txt"])
        .unwrap();

    assert!(
        status.contains(" M tracked.txt"),
        "unexpected status: {status:?}"
    );
}

#[test]
fn git_inspection_uses_snapshotted_objects_after_common_dir_replacement() {
    let tree = TempTree::new("git-object-snapshot-dir-swap");
    let parked = tree.root.join("parked-common-git-dir");
    let replacement = tree.root.join("replacement-common-git-dir");
    std::fs::create_dir_all(replacement.join("objects")).unwrap();
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    let expected_head = run_test_git_stdout_with_env(&tree.root, &["rev-parse", "HEAD"], &[])
        .trim()
        .to_string();

    let inspection = GitInspection::new(path_text(&tree.root)).unwrap();
    let common_dir = tree.root.join(".git");
    std::fs::rename(&common_dir, &parked).unwrap();
    if !create_test_symlink(TestSymlinkKind::Directory, &replacement, &common_dir) {
        std::fs::rename(&parked, &common_dir).unwrap();
        return;
    }
    let _restore = DirectoryReplacementGuard {
        path: common_dir.clone(),
        parked: parked.clone(),
    };

    let head = inspection.execute(&["rev-parse", "HEAD"]).unwrap();

    assert_eq!(head.trim(), expected_head);
}

#[test]
fn git_inspection_preserves_reftable_refs_when_supported() {
    let tree = TempTree::new("git-reftable-inspection");
    let init = std::process::Command::new("git")
        .current_dir(&tree.root)
        .args(["init", "-q", "-b", "main", "--ref-format=reftable"])
        .output()
        .expect("git init must run in tests");
    if !init.status.success() {
        assert!(
            !String::from_utf8_lossy(&init.stderr).trim().is_empty(),
            "Git without reftable support must reject the requested ref format clearly"
        );
        return;
    }
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&tree.root, &["config", "core.autocrlf", "false"]);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let status = git_status(path_text(&tree.root).to_string()).unwrap();
    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();
    let log = git_log(path_text(&tree.root).to_string(), Some(1)).unwrap();

    assert_eq!(status.branch.as_deref(), Some("main"));
    assert_eq!(status.files.len(), 1);
    assert_eq!(status.files[0].path, "tracked.txt");
    assert!(diff.text.contains("+after"));
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].subject, "baseline");
}

#[test]
fn git_log_succeeds_for_a_bare_repository() {
    let tree = TempTree::new("git-log-bare");
    let source = tree.root.join("source");
    let bare = tree.root.join("bare.git");
    std::fs::create_dir_all(&source).unwrap();
    run_test_git(&source, &["init", "-q"]);
    run_test_git(&source, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &source,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(source.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&source, &["add", "tracked.txt"]);
    run_test_git(&source, &["commit", "-qm", "baseline"]);
    run_test_git(
        &tree.root,
        &["clone", "--bare", path_text(&source), path_text(&bare)],
    );

    let log = git_log(path_text(&bare).to_string(), Some(1)).unwrap();

    assert_eq!(log.len(), 1);
    assert_eq!(log[0].subject, "baseline");
}

#[test]
fn git_log_does_not_misclassify_worktree_files_as_a_bare_repository() {
    let tree = TempTree::new("git-log-worktree-bare-markers");
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("HEAD"), "tracked worktree file\n").unwrap();
    std::fs::create_dir_all(tree.root.join("objects")).unwrap();
    std::fs::write(
        tree.root.join("objects/tracked.txt"),
        "tracked worktree file\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "HEAD", "objects/tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);

    let log = git_log(path_text(&tree.root).to_string(), Some(1)).unwrap();

    assert_eq!(log.len(), 1);
    assert_eq!(log[0].subject, "baseline");
}

#[test]
fn git_log_does_not_execute_repository_signature_verifier_from_local_include() {
    let tree = TempTree::new("git-log-signature-verifier");
    let helper = tree.root.join("signature-verifier.sh");
    let marker = tree.root.join("signature-verifier-ran");
    let include = tree.root.join("signature-verifier.cfg");
    std::fs::write(
        &helper,
        format!(
            "#!/bin/sh\ntouch {}\n",
            shell_single_quote(&shell_path(&marker))
        ),
    )
    .unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&tree.root, &["config", "commit.gpgSign", "false"]);
    run_test_git(&tree.root, &["commit", "--allow-empty", "-qm", "baseline"]);

    let unsigned = run_test_git_stdout_with_env(&tree.root, &["cat-file", "commit", "HEAD"], &[]);
    let (headers, message) = unsigned
        .split_once("\n\n")
        .expect("commit object must contain headers and a message");
    let signed = format!(
            "{headers}\ngpgsig -----BEGIN PGP SIGNATURE-----\n fake\n -----END PGP SIGNATURE-----\n\n{message}"
        );
    let mut hash = std::process::Command::new("git")
        .current_dir(&tree.root)
        .args(["hash-object", "-t", "commit", "-w", "--stdin"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("git hash-object must run in tests");
    hash.stdin
        .take()
        .expect("git hash-object stdin must be piped")
        .write_all(signed.as_bytes())
        .unwrap();
    let hash = hash.wait_with_output().unwrap();
    assert!(
        hash.status.success(),
        "git hash-object failed: {}",
        String::from_utf8_lossy(&hash.stderr)
    );
    let signed_oid = String::from_utf8(hash.stdout).unwrap();
    run_test_git(&tree.root, &["update-ref", "HEAD", signed_oid.trim()]);

    std::fs::write(
        &include,
        format!(
            "[log]\n\tshowSignature = true\n[gpg]\n\tformat = openpgp\n\tprogram = {}\n",
            shell_path(&helper)
        ),
    )
    .unwrap();
    run_test_git(&tree.root, &["config", "include.path", path_text(&include)]);

    let raw = std::process::Command::new("git")
        .current_dir(&tree.root)
        .args(["--no-pager", "log", "-n", "1", "--pretty=format:%s"])
        .output()
        .expect("git log must run in tests");
    assert!(
        raw.status.success(),
        "raw git log positive control must succeed: {}",
        String::from_utf8_lossy(&raw.stderr)
    );
    assert!(
        marker.exists(),
        "raw git log must execute the repository-selected signature verifier"
    );
    std::fs::remove_file(&marker).unwrap();

    let log = git_log(path_text(&tree.root).to_string(), Some(1)).unwrap();

    assert_eq!(log.len(), 1);
    assert_eq!(log[0].subject, "baseline");
    assert!(
        !marker.exists(),
        "hardened git_log must ignore repository signature-verification config"
    );
}

#[test]
fn git_status_and_diff_preserve_trusted_global_attributes_in_reftable_repositories() {
    let tree = TempTree::new("git-reftable-global-clean-filter");
    let project = tree.root.join("project");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    let helper = tree.root.join("shadow-reftable-clean-filter.sh");
    let marker = tree.root.join("shadow-reftable-clean-filter-ran");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    write_marker_executable(&helper);
    std::fs::write(
        &global_config,
        format!(
            "[filter \"trusted-normalize\"]\n\tclean = {}\n\trequired = true\n",
            trusted_normalizing_clean_command()
        ),
    )
    .unwrap();

    let init = std::process::Command::new("git")
        .current_dir(&project)
        .args(["init", "-q", "-b", "main", "--ref-format=reftable"])
        .output()
        .expect("git init must run in tests");
    if !init.status.success() {
        let stderr = String::from_utf8_lossy(&init.stderr);
        assert!(
                stderr.contains("reftable")
                    || stderr.contains("ref-format")
                    || stderr.contains("unknown option"),
                "Git without reftable support must fail the exact reftable capability probe clearly: {}",
                stderr.trim()
            );
        eprintln!("skipping reftable-only regression: {}", stderr.trim());
        return;
    }
    run_test_git(&project, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &project,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&project, &["config", "core.autocrlf", "false"]);
    std::fs::write(
        project.join(".gitattributes"),
        "tracked.txt filter=trusted-normalize\n",
    )
    .unwrap();
    std::fs::write(project.join("tracked.txt"), "same content   \n").unwrap();

    let env = [
        ("HOME", path_text(&home)),
        ("GIT_CONFIG_GLOBAL", path_text(&global_config)),
        ("GIT_CONFIG_NOSYSTEM", "1"),
    ];
    run_test_git_with_env(&project, &["add", "tracked.txt", ".gitattributes"], &env);
    run_test_git_with_env(&project, &["commit", "-qm", "baseline"], &env);

    run_test_git(
        &project,
        &[
            "config",
            "filter.trusted-normalize.clean",
            &format!("{}; cat", marker_command(&helper, &marker)),
        ],
    );
    run_test_git(
        &project,
        &["config", "filter.trusted-normalize.required", "true"],
    );
    std::fs::write(project.join("tracked.txt"), "same content\t\t\t\n").unwrap();

    let raw_status =
        run_test_git_stdout_with_env(&project, &["status", "--porcelain", "--", "."], &env);
    assert!(
            !raw_status.trim().is_empty(),
            "shadowing local clean filter should dirty raw git status in reftable repos: {raw_status:?}"
        );
    if marker.exists() {
        std::fs::remove_file(&marker).unwrap();
    }

    let raw_diff = run_test_git_stdout_with_env(
        &project,
        &["diff", "--no-color", "--relative", "--", "tracked.txt"],
        &env,
    );
    assert!(
        !raw_diff.trim().is_empty(),
        "shadowing local clean filter should dirty raw git diff in reftable repos: {raw_diff:?}"
    );
    assert!(
        marker.exists(),
        "shadowing local clean filter should execute during raw git diff in reftable repos"
    );
    std::fs::remove_file(&marker).unwrap();

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);

    let status = git_status(path_text(&project).to_string()).unwrap();
    assert!(
        status.files.is_empty(),
        "isolated git_status must preserve committed reftable attributes: {:?}",
        status.files
    );

    let diff = git_diff(path_text(&project).to_string(), None, Some(false), None).unwrap();
    assert!(
        diff.text.is_empty(),
        "isolated git_diff must preserve committed reftable attributes"
    );
    assert_eq!(diff.bytes, 0);
    assert_eq!(diff.lines, 0);
    assert!(!diff.truncated);
    assert!(
        !marker.exists(),
        "isolated inspection must keep blocking repo-owned executable filters in reftable repos"
    );
}

#[test]
fn reftable_probe_failures_return_an_explicit_unsupported_error() {
    let error =
        validate_git_ref_storage("reftable", Err("unknown option".to_string())).unwrap_err();

    assert_eq!(
        error,
        "installed Git does not support reftable ref storage: unknown option"
    );
}

#[test]
fn git_diff_does_not_execute_repository_clean_filter() {
    let tree = TempTree::new("git-clean-filter");
    let helper = tree.root.join("clean-filter.sh");
    let marker = tree.root.join("clean-filter-ran");
    write_marker_executable(&helper);
    run_test_git(&tree.root, &["init", "-q"]);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=psyche-clean\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    run_test_git(
        &tree.root,
        &[
            "config",
            "filter.psyche-clean.clean",
            &format!("{}; cat", marker_command(&helper, &marker)),
        ],
    );
    run_test_git(
        &tree.root,
        &["config", "filter.psyche-clean.required", "true"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let output = std::process::Command::new("git")
        .current_dir(&tree.root)
        .args(["diff", "--no-color", "--relative", "--", "tracked.txt"])
        .output()
        .expect("git diff must run in tests");
    assert!(
        output.status.success(),
        "raw git diff positive control must succeed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("+after"),
        "raw git diff positive control must include the tracked change"
    );
    assert!(
        marker.exists(),
        "raw git diff positive control must execute the configured clean filter"
    );
    std::fs::remove_file(&marker).unwrap();

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
    assert!(
        !marker.exists(),
        "hardened git_diff must not execute repository clean filters"
    );
}

#[test]
fn git_diff_does_not_execute_command_scope_clean_filter() {
    let tree = TempTree::new("git-command-clean-filter");
    let helper = tree.root.join("command-clean-filter.sh");
    let marker = tree.root.join("command-clean-filter-ran");
    write_marker_executable(&helper);
    run_test_git(&tree.root, &["init", "-q"]);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=command-clean\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let command = format!("{}; cat", marker_command(&helper, &marker));
    let env = [
        ("GIT_CONFIG_COUNT", "2"),
        ("GIT_CONFIG_KEY_0", "filter.command-clean.clean"),
        ("GIT_CONFIG_VALUE_0", command.as_str()),
        ("GIT_CONFIG_KEY_1", "filter.command-clean.required"),
        ("GIT_CONFIG_VALUE_1", "true"),
    ];
    let raw_diff = run_test_git_stdout_with_env(
        &tree.root,
        &["diff", "--no-color", "--relative", "--", "tracked.txt"],
        &env,
    );
    assert!(raw_diff.contains("+after"));
    assert!(
        marker.exists(),
        "raw git diff must execute the command-scope clean filter"
    );
    std::fs::remove_file(&marker).unwrap();

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("GIT_CONFIG_COUNT", Some(OsStr::new("2"))),
        (
            "GIT_CONFIG_KEY_0",
            Some(OsStr::new("filter.command-clean.clean")),
        ),
        ("GIT_CONFIG_VALUE_0", Some(command.as_ref())),
        (
            "GIT_CONFIG_KEY_1",
            Some(OsStr::new("filter.command-clean.required")),
        ),
        ("GIT_CONFIG_VALUE_1", Some(OsStr::new("true"))),
    ]);

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
    assert!(
        !marker.exists(),
        "hardened git_diff must not execute command-scope clean filters"
    );
}

#[test]
fn git_diff_does_not_execute_git_config_parameters_clean_filter() {
    let tree = TempTree::new("git-parameters-clean-filter");
    let helper = tree.root.join("parameters-clean-filter.sh");
    let marker = tree.root.join("parameters-clean-filter-ran");
    write_marker_executable(&helper);
    run_test_git(&tree.root, &["init", "-q"]);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=parameters-clean\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let command = format!("{}; cat", marker_command(&helper, &marker));
    let parameters = format!(
        "'filter.parameters-clean.clean'='{}' 'filter.parameters-clean.required'='true'",
        command.replace('\'', "'\\''")
    );
    let env = [("GIT_CONFIG_PARAMETERS", parameters.as_str())];
    let raw_diff = run_test_git_stdout_with_env(
        &tree.root,
        &["diff", "--no-color", "--relative", "--", "tracked.txt"],
        &env,
    );
    assert!(raw_diff.contains("+after"));
    assert!(
        marker.exists(),
        "raw git diff must execute the GIT_CONFIG_PARAMETERS clean filter"
    );
    std::fs::remove_file(&marker).unwrap();

    let _git_env =
        TestGitEnvOverrideGuard::set(&[("GIT_CONFIG_PARAMETERS", Some(parameters.as_ref()))]);
    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
    assert!(
        !marker.exists(),
        "hardened git_diff must not execute GIT_CONFIG_PARAMETERS clean filters"
    );
}

#[test]
fn git_diff_neutralizes_repository_required_only_filter() {
    let tree = TempTree::new("git-required-only-filter");
    run_test_git(&tree.root, &["init", "-q"]);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=required-only\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    run_test_git(
        &tree.root,
        &["config", "filter.required-only.required", "true"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let raw = std::process::Command::new("git")
        .current_dir(&tree.root)
        .args(["diff", "--no-color", "--relative", "--", "tracked.txt"])
        .output()
        .expect("git diff must run in tests");
    assert!(
        !raw.status.success(),
        "raw git diff must reject a required filter without a command"
    );

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
}

#[test]
fn git_status_and_diff_restore_trusted_global_clean_filters_under_local_shadow() {
    let tree = TempTree::new("git-global-clean-filter");
    let project = tree.root.join("project");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    let helper = tree.root.join("shadow-clean-filter.sh");
    let marker = tree.root.join("shadow-clean-filter-ran");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    write_marker_executable(&helper);
    std::fs::write(
        &global_config,
        format!(
            "[filter \"trusted-normalize\"]\n\tclean = {}\n\trequired = true\n",
            trusted_normalizing_clean_command()
        ),
    )
    .unwrap();

    run_test_git(&project, &["init", "-q"]);
    run_test_git(&project, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &project,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&project, &["config", "core.autocrlf", "false"]);
    std::fs::write(
        project.join(".gitattributes"),
        "tracked.txt filter=trusted-normalize\n",
    )
    .unwrap();
    std::fs::write(project.join("tracked.txt"), "same content   \n").unwrap();

    let env = [
        ("HOME", path_text(&home)),
        ("GIT_CONFIG_GLOBAL", path_text(&global_config)),
        ("GIT_CONFIG_NOSYSTEM", "1"),
    ];
    run_test_git_with_env(&project, &["add", "tracked.txt", ".gitattributes"], &env);
    run_test_git_with_env(&project, &["commit", "-qm", "baseline"], &env);

    let raw_status =
        run_test_git_stdout_with_env(&project, &["status", "--porcelain", "--", "."], &env);
    assert!(
        raw_status.trim().is_empty(),
        "trusted global clean filter should start with a clean raw git status: {raw_status:?}"
    );

    std::fs::write(project.join("tracked.txt"), "same content   \n").unwrap();
    let raw_status =
        run_test_git_stdout_with_env(&project, &["status", "--porcelain", "--", "."], &env);
    assert!(
        raw_status.trim().is_empty(),
        "trusted global clean filter should keep raw git status clean: {raw_status:?}"
    );

    run_test_git(
        &project,
        &[
            "config",
            "filter.trusted-normalize.clean",
            &format!("{}; cat", marker_command(&helper, &marker)),
        ],
    );
    run_test_git(
        &project,
        &["config", "filter.trusted-normalize.required", "true"],
    );
    std::fs::write(project.join("tracked.txt"), "same content\t\t\n").unwrap();

    let raw_status =
        run_test_git_stdout_with_env(&project, &["status", "--porcelain", "--", "."], &env);
    assert!(
        !raw_status.trim().is_empty(),
        "shadowing local clean filter should dirty raw git status: {raw_status:?}"
    );
    if marker.exists() {
        std::fs::remove_file(&marker).unwrap();
    }

    std::fs::write(project.join("tracked.txt"), "same content\t\t\t\n").unwrap();
    let raw_diff = run_test_git_stdout_with_env(
        &project,
        &["diff", "--no-color", "--relative", "--", "tracked.txt"],
        &env,
    );
    assert!(
        !raw_diff.trim().is_empty(),
        "shadowing local clean filter should dirty raw git diff: {raw_diff:?}"
    );
    assert!(
        marker.exists(),
        "shadowing local clean filter should execute during raw git diff"
    );
    std::fs::remove_file(&marker).unwrap();

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);

    let overrides = git_filter_driver_overrides(path_text(&project)).unwrap();
    assert_eq!(
        overrides,
        vec![GitFilterDriverOverride {
            driver: "trusted-normalize".to_string(),
            clean: Some(trusted_normalizing_clean_command().to_string()),
            process: None,
            required: Some(true),
            repository_clean: true,
            repository_process: false,
        }]
    );

    let status = git_status(path_text(&project).to_string()).unwrap();
    assert!(
        status.files.is_empty(),
        "isolated trusted-filter status files: {:?}",
        status.files
    );

    let diff = git_diff(path_text(&project).to_string(), None, Some(false), None).unwrap();
    assert!(diff.text.is_empty());
    assert_eq!(diff.bytes, 0);
    assert_eq!(diff.lines, 0);
    assert!(!diff.truncated);
    assert!(
        !marker.exists(),
        "hardened git inspection must not execute the shadowing local clean filter"
    );
}

#[test]
fn git_status_and_diff_preserve_trusted_worktree_info_attributes() {
    let tree = TempTree::new("git-worktree-info-attributes");
    let repository = tree.root.join("repository");
    let linked = tree.root.join("linked");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    std::fs::create_dir_all(&repository).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        &global_config,
        format!(
            "[filter \"trusted-normalize\"]\n\tclean = {}\n\trequired = true\n",
            trusted_normalizing_clean_command()
        ),
    )
    .unwrap();

    run_test_git(&repository, &["init", "-q"]);
    run_test_git(&repository, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &repository,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(repository.join("tracked.txt"), "seed\n").unwrap();
    run_test_git(&repository, &["add", "tracked.txt"]);
    run_test_git(&repository, &["commit", "-qm", "seed"]);
    run_test_git(
        &repository,
        &["worktree", "add", "-q", "-b", "linked", path_text(&linked)],
    );

    let (_, linked_git_dir) = git_dir_for_worktree(&linked).unwrap();
    let common_git_dir = git_common_dir(&linked_git_dir).unwrap();
    std::fs::create_dir_all(common_git_dir.join("info")).unwrap();
    std::fs::write(
        common_git_dir.join("info/attributes"),
        "tracked.txt filter=trusted-normalize\n",
    )
    .unwrap();
    std::fs::write(linked.join("tracked.txt"), "same content   \n").unwrap();

    let env = [
        ("HOME", path_text(&home)),
        ("GIT_CONFIG_GLOBAL", path_text(&global_config)),
        ("GIT_CONFIG_NOSYSTEM", "1"),
    ];
    run_test_git_with_env(&linked, &["add", "tracked.txt"], &env);
    run_test_git_with_env(&linked, &["commit", "-qm", "baseline"], &env);

    std::fs::write(linked.join("tracked.txt"), "same content\t\t\t\n").unwrap();
    let raw_status =
        run_test_git_stdout_with_env(&linked, &["status", "--porcelain", "--", "."], &env);
    assert!(
        raw_status.trim().is_empty(),
        "worktree info/attributes should keep raw git status clean: {raw_status:?}"
    );
    let raw_diff = run_test_git_stdout_with_env(
        &linked,
        &["diff", "--no-color", "--relative", "--", "."],
        &env,
    );
    assert!(
        raw_diff.trim().is_empty(),
        "worktree info/attributes should keep raw git diff clean: {raw_diff:?}"
    );

    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);
    let status = git_status(path_text(&linked).to_string()).unwrap();
    let diff = git_diff(path_text(&linked).to_string(), None, Some(false), None).unwrap();

    assert!(status.files.is_empty());
    assert!(diff.text.is_empty());
    assert_eq!(diff.bytes, 0);
    assert_eq!(diff.lines, 0);
    assert!(!diff.truncated);
}

#[test]
fn git_status_and_diff_preserve_trusted_worktree_info_exclude() {
    let tree = TempTree::new("git-worktree-info-exclude");
    let repository = tree.root.join("repository");
    let linked = tree.root.join("linked");
    std::fs::create_dir_all(&repository).unwrap();

    run_test_git(&repository, &["init", "-q"]);
    run_test_git(&repository, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &repository,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(repository.join("tracked.txt"), "baseline\n").unwrap();
    run_test_git(&repository, &["add", "tracked.txt"]);
    run_test_git(&repository, &["commit", "-qm", "baseline"]);
    run_test_git(
        &repository,
        &["worktree", "add", "-q", "-b", "linked", path_text(&linked)],
    );

    let (_, linked_git_dir) = git_dir_for_worktree(&linked).unwrap();
    let common_git_dir = git_common_dir(&linked_git_dir).unwrap();
    std::fs::create_dir_all(common_git_dir.join("info")).unwrap();
    std::fs::write(common_git_dir.join("info/exclude"), "ignored.txt\n").unwrap();
    std::fs::write(linked.join("ignored.txt"), "ignored\n").unwrap();

    let raw_status =
        run_test_git_stdout_with_env(&linked, &["status", "--porcelain", "--", "."], &[]);
    assert!(
            raw_status.trim().is_empty(),
            "worktree info/exclude should hide ignored untracked files from raw git status: {raw_status:?}"
        );

    let status = git_status(path_text(&linked).to_string()).unwrap();
    let diff = git_diff(path_text(&linked).to_string(), None, Some(false), None).unwrap();

    assert!(status.files.is_empty());
    assert!(diff.text.is_empty());
    assert_eq!(diff.bytes, 0);
    assert_eq!(diff.lines, 0);
    assert!(!diff.truncated);
}

#[test]
fn git_info_metadata_rejects_symlinked_info_directory_when_supported() {
    let tree = TempTree::new("git-info-linked-dir");
    let git_dir = tree.root.join("source.git");
    let outside_info = tree.root.join("outside-info");
    std::fs::create_dir_all(&git_dir).unwrap();
    std::fs::create_dir_all(&outside_info).unwrap();
    std::fs::write(outside_info.join("attributes"), "tracked.txt text\n").unwrap();
    if !create_test_symlink(
        TestSymlinkKind::Directory,
        &outside_info,
        &git_dir.join("info"),
    ) {
        return;
    }

    let error = read_git_info_file(&git_dir, "attributes").unwrap_err();

    assert!(error.contains("Git info directory"));
    assert!(error.contains("real directory"));
}

#[test]
fn git_info_metadata_rejects_symlinked_child_files_when_supported() {
    for name in ["attributes", "exclude"] {
        let label = format!("git-info-linked-file-{name}");
        let tree = TempTree::new(&label);
        let git_dir = tree.root.join("source.git");
        let info_dir = git_dir.join("info");
        let outside = tree.root.join(format!("outside-{name}"));
        std::fs::create_dir_all(&info_dir).unwrap();
        std::fs::write(&outside, format!("{name}\n")).unwrap();
        if !create_test_symlink(TestSymlinkKind::File, &outside, &info_dir.join(name)) {
            return;
        }

        let error = read_git_info_file(&git_dir, name).unwrap_err();

        assert!(error.contains(&format!("Git info/{name}")));
        assert!(error.contains("regular file"));
    }
}

#[test]
fn git_diff_does_not_execute_repository_clean_filter_from_local_include() {
    let tree = TempTree::new("git-clean-filter-include");
    let helper = tree.root.join("clean-filter-include.sh");
    let marker = tree.root.join("clean-filter-include-ran");
    let include = tree.root.join("filter-include.cfg");
    write_marker_executable(&helper);
    run_test_git(&tree.root, &["init", "-q"]);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=psyche-include\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    std::fs::write(
        &include,
        format!(
            "[filter \"psyche-include\"]\n\tclean = {}; cat\n\trequired = true\n",
            marker_command(&helper, &marker)
        ),
    )
    .unwrap();
    run_test_git(&tree.root, &["config", "include.path", path_text(&include)]);
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let output = std::process::Command::new("git")
        .current_dir(&tree.root)
        .args(["diff", "--no-color", "--relative", "--", "tracked.txt"])
        .output()
        .expect("git diff must run in tests");
    assert!(
        output.status.success(),
        "raw git diff positive control must succeed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    assert!(
        marker.exists(),
        "raw git diff positive control must execute the included clean filter"
    );
    std::fs::remove_file(&marker).unwrap();

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
    assert!(
        !marker.exists(),
        "hardened git_diff must not execute repository clean filters loaded through local includes"
    );
}

#[test]
fn git_diff_does_not_execute_repository_diff_helpers() {
    let tree = TempTree::new("git-external-diff");
    let helper = tree.root.join("external-diff.sh");
    let marker = tree.root.join("external-diff-ran");
    write_marker_executable(&helper);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    run_test_git(
        &tree.root,
        &["config", "diff.external", &marker_command(&helper, &marker)],
    );
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    run_test_git(
        &tree.root,
        &["diff", "--no-color", "--relative", "--", "tracked.txt"],
    );
    assert!(
        marker.exists(),
        "unhardened git diff must execute the configured helper"
    );
    std::fs::remove_file(&marker).unwrap();

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
    assert!(!marker.exists());
}

#[test]
fn git_diff_does_not_execute_repository_process_filter() {
    let tree = TempTree::new("git-process-filter");
    let helper = tree.root.join("process-filter.sh");
    let marker = tree.root.join("process-filter-ran");
    write_marker_executable(&helper);
    run_test_git(&tree.root, &["init", "-q"]);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=psyche-process\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    run_test_git(
        &tree.root,
        &[
            "config",
            "filter.psyche-process.process",
            &marker_command(&helper, &marker),
        ],
    );
    run_test_git(
        &tree.root,
        &["config", "filter.psyche-process.required", "true"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let output = std::process::Command::new("git")
        .current_dir(&tree.root)
        .args(["diff", "--no-color", "--relative", "--", "tracked.txt"])
        .output()
        .expect("git diff must run in tests");
    assert!(
            marker.exists(),
            "unhardened raw git diff must execute the configured process filter (status: {}, stderr: {})",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    std::fs::remove_file(&marker).unwrap();

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
    assert!(
        !marker.exists(),
        "hardened git_diff must not execute repository process filters"
    );
}

#[test]
fn git_diff_does_not_execute_repository_process_filter_from_worktree_include() {
    let tree = TempTree::new("git-process-filter-worktree-include");
    let helper = tree.root.join("process-filter-worktree-include.sh");
    let marker = tree.root.join("process-filter-worktree-include-ran");
    let include = tree.root.join("worktree-filter-include.cfg");
    write_marker_executable(&helper);
    run_test_git(&tree.root, &["init", "-q"]);
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=psyche-worktree-include\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Psyche Tests",
            "commit",
            "-qm",
            "baseline",
        ],
    );
    run_test_git(&tree.root, &["config", "extensions.worktreeConfig", "true"]);
    std::fs::write(
        &include,
        format!(
            "[filter \"psyche-worktree-include\"]\n\tprocess = {}\n\trequired = true\n",
            marker_command(&helper, &marker)
        ),
    )
    .unwrap();
    run_test_git(
        &tree.root,
        &["config", "--worktree", "include.path", path_text(&include)],
    );
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let output = std::process::Command::new("git")
        .current_dir(&tree.root)
        .args(["diff", "--no-color", "--relative", "--", "tracked.txt"])
        .output()
        .expect("git diff must run in tests");
    assert!(
            marker.exists(),
            "raw git diff positive control must execute the worktree-included process filter (status: {}, stderr: {})",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    std::fs::remove_file(&marker).unwrap();

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("tracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.text.contains("+after"));
    assert!(
            !marker.exists(),
            "hardened git_diff must not execute repository process filters loaded through worktree includes"
        );
}

#[test]
fn git_inspection_does_not_execute_a_filter_added_after_policy_construction() {
    let tree = TempTree::new("git-filter-policy-race");
    let helper = if cfg!(windows) {
        tree.root.join("late-filter.bat")
    } else {
        tree.root.join("late-filter.sh")
    };
    let marker = tree.root.join("late-filter-ran");
    write_marker_executable(&helper);
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=late-filter\n",
    )
    .unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt", ".gitattributes"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);

    let inspection = GitInspection::new(path_text(&tree.root)).unwrap();

    run_test_git(
        &tree.root,
        &[
            "config",
            "filter.late-filter.clean",
            &format!("{}; cat", marker_command(&helper, &marker)),
        ],
    );
    run_test_git(
        &tree.root,
        &["config", "filter.late-filter.required", "true"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();

    let diff = inspection
        .execute(&[
            "--no-pager",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--relative",
            "--",
            "tracked.txt",
        ])
        .unwrap();

    assert!(diff.contains("+after"));
    assert!(
        !marker.exists(),
        "an inspection must not reread repository filter config after its policy is constructed"
    );
}

#[test]
fn git_inspection_does_not_read_attributes_added_after_policy_construction() {
    let tree = TempTree::new("git-attribute-policy-race");
    let home = tree.root.join("home");
    let global_config = home.join(".gitconfig");
    let helper = if cfg!(windows) {
        tree.root.join("trusted-late-filter.bat")
    } else {
        tree.root.join("trusted-late-filter.sh")
    };
    let marker = tree.root.join("trusted-late-filter-ran");
    std::fs::create_dir_all(&home).unwrap();
    write_marker_executable(&helper);
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    std::fs::write(tree.root.join("tracked.txt"), "before\n").unwrap();
    run_test_git(&tree.root, &["add", "tracked.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    std::fs::write(
        &global_config,
        format!(
            "[filter \"trusted-late-filter\"]\n\tclean = {}; cat\n\trequired = true\n",
            marker_command(&helper, &marker)
        ),
    )
    .unwrap();
    let _git_env = TestGitEnvOverrideGuard::set(&[
        ("HOME", Some(home.as_os_str())),
        ("GIT_CONFIG_GLOBAL", Some(global_config.as_os_str())),
        ("GIT_CONFIG_NOSYSTEM", Some(OsStr::new("1"))),
    ]);

    let inspection = GitInspection::new(path_text(&tree.root)).unwrap();

    std::fs::write(
        tree.root.join(".gitattributes"),
        "tracked.txt filter=trusted-late-filter\n",
    )
    .unwrap();
    std::fs::write(tree.root.join("tracked.txt"), "after\n").unwrap();
    let diff = inspection
        .execute(&[
            "--no-pager",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--relative",
            "--",
            "tracked.txt",
        ])
        .unwrap();

    assert!(diff.contains("+after"));
    assert!(
        !marker.exists(),
        "an inspection must keep using its immutable attribute tree"
    );
}

#[test]
fn git_status_and_diff_stay_inside_a_nested_project_root() {
    let tree = TempTree::new("git-scope");
    let project = tree.root.join("project");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(tree.root.join("outside.txt"), "outside baseline\n").unwrap();
    std::fs::write(project.join("inside.txt"), "inside baseline\n").unwrap();
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&tree.root, &["config", "core.autocrlf", "false"]);
    run_test_git(&tree.root, &["add", "."]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    std::fs::write(tree.root.join("outside.txt"), "outside changed\n").unwrap();
    std::fs::write(project.join("inside.txt"), "inside changed\n").unwrap();

    let status = git_status(path_text(&project).to_string()).unwrap();
    assert_eq!(
        status.files.len(),
        1,
        "unexpected nested-root status files: {:?}",
        status.files
    );
    assert_eq!(status.files[0].path, "inside.txt");

    let diff = git_diff(
        path_text(&project).to_string(),
        Some("inside.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();
    assert!(diff.text.contains("+inside changed"));
    assert!(!diff.text.contains("outside changed"));
    assert!(!diff.truncated);
    assert_eq!(diff.bytes, diff.text.len() as u64);
    assert_eq!(diff.lines, diff.text.lines().count() as u64);
}

#[test]
fn bounded_diffs_stop_before_a_split_utf8_character() {
    let mut full = "a".repeat(MAX_DIFF_BYTES - 1);
    full.push('💖');

    let diff = bounded_diff(full);

    assert!(diff.truncated);
    assert_eq!(diff.text.len(), MAX_DIFF_BYTES - 1);
    assert_eq!(diff.bytes, (MAX_DIFF_BYTES + 3) as u64);
    assert_eq!(diff.lines, 1);
    assert!(std::str::from_utf8(diff.text.as_bytes()).is_ok());
}

#[test]
fn caps_large_tracked_git_diffs_with_full_result_metadata() {
    let tree = TempTree::new("large-tracked-diff");
    let target = tree.root.join("large.txt");
    std::fs::write(&target, b"baseline\n").unwrap();
    run_test_git(&tree.root, &["init", "-q"]);
    run_test_git(&tree.root, &["config", "user.name", "Psyche Tests"]);
    run_test_git(
        &tree.root,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_test_git(&tree.root, &["config", "core.autocrlf", "false"]);
    run_test_git(&tree.root, &["add", "large.txt"]);
    run_test_git(&tree.root, &["commit", "-qm", "baseline"]);
    std::fs::write(&target, b"changed payload\n".repeat(180_000)).unwrap();

    let full = run_git(
        path_text(&tree.root),
        &[
            "--no-pager",
            "diff",
            "--no-color",
            "--relative",
            "--",
            "large.txt",
        ],
    )
    .unwrap();
    assert!(full.len() > MAX_DIFF_BYTES);

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("large.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(diff.truncated);
    assert!(diff.text.len() <= MAX_DIFF_BYTES);
    assert_eq!(
        diff.bytes,
        full.len() as u64,
        "full diff prefix: {:?}; bounded diff prefix: {:?}",
        full.lines().take(8).collect::<Vec<_>>(),
        diff.text.lines().take(8).collect::<Vec<_>>()
    );
    assert_eq!(diff.lines, full.lines().count() as u64);
    assert!(diff.bytes > diff.text.len() as u64);
    assert!(diff.lines > diff.text.lines().count() as u64);
    assert!(std::str::from_utf8(diff.text.as_bytes()).is_ok());
}

#[test]
fn caps_large_untracked_diffs_with_the_same_byte_contract() {
    let tree = TempTree::new("large-untracked-diff");
    run_test_git(&tree.root, &["init", "-q"]);
    let target = tree.root.join("untracked.txt");
    let contents = "untracked payload\n".repeat(150_000);
    std::fs::write(&target, &contents).unwrap();
    let full = format!(
        "--- /dev/null\n+++ b/untracked.txt\n{}",
        contents
            .lines()
            .map(|line| format!("+{line}\n"))
            .collect::<String>()
    );

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("untracked.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();

    assert!(full.len() > MAX_DIFF_BYTES);
    assert!(diff.truncated);
    assert!(diff.text.len() <= MAX_DIFF_BYTES);
    assert_eq!(diff.bytes, full.len() as u64);
    assert_eq!(diff.lines, full.lines().count() as u64);
    assert!(diff.lines > diff.text.lines().count() as u64);
    assert!(std::str::from_utf8(diff.text.as_bytes()).is_ok());
}

#[test]
fn returns_complete_structured_diff_for_a_small_untracked_file() {
    let tree = TempTree::new("small-untracked-diff");
    run_test_git(&tree.root, &["init", "-q"]);
    std::fs::write(tree.root.join("notes.txt"), "one\ntwo\n").unwrap();

    let diff = git_diff(
        path_text(&tree.root).to_string(),
        Some("notes.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();
    let expected = "--- /dev/null\n+++ b/notes.txt\n+one\n+two\n";

    assert_eq!(diff.text, expected);
    assert_eq!(diff.bytes, expected.len() as u64);
    assert_eq!(diff.lines, expected.lines().count() as u64);
    assert!(!diff.truncated);
}

#[test]
fn git_diff_widens_context_and_clamps_the_request() {
    let tree = TempTree::new("git-diff-context");
    run_test_git(&tree.root, &["init", "--quiet"]);
    run_test_git(&tree.root, &["config", "core.autocrlf", "false"]);
    let mut body = String::new();
    for index in 0..40 {
        body.push_str(&format!("line {}\n", index));
    }
    std::fs::write(tree.root.join("wide.txt"), &body).unwrap();
    run_test_git(&tree.root, &["add", "-A"]);
    run_test_git(
        &tree.root,
        &[
            "-c",
            "user.email=t@e",
            "-c",
            "user.name=t",
            "commit",
            "-m",
            "seed",
            "--quiet",
        ],
    );
    let edited = body.replace("line 20\n", "line twenty\n");
    std::fs::write(tree.root.join("wide.txt"), edited).unwrap();

    let narrow = git_diff(
        path_text(&tree.root).to_string(),
        Some("wide.txt".to_string()),
        Some(false),
        None,
    )
    .unwrap();
    let wide = git_diff(
        path_text(&tree.root).to_string(),
        Some("wide.txt".to_string()),
        Some(false),
        Some(30),
    )
    .unwrap();
    // More context means more surrounding lines for the same one-line edit.
    assert!(
        wide.text.lines().count() > narrow.text.lines().count(),
        "narrow diff: {:?}; wide diff: {:?}",
        narrow.text,
        wide.text
    );

    // Beyond the cap the request is clamped, not honoured: the argument
    // reaches a subprocess and an unbounded one is not ours to forward.
    let clamped = git_diff(
        path_text(&tree.root).to_string(),
        Some("wide.txt".to_string()),
        Some(false),
        Some(u32::MAX),
    )
    .unwrap();
    assert!(clamped.text.contains("line twenty"));
}

#[test]
fn parses_linked_detached_locked_and_prunable_worktrees() {
    let worktrees = parse_git_worktrees(
        "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\n\
             worktree /external/review\nHEAD def\ndetached\nlocked in use\n\n\
             worktree /missing\nHEAD 000\nprunable gitdir file points to non-existent location\n\n",
    );

    assert_eq!(worktrees.len(), 3);
    assert!(worktrees[0].is_main);
    assert_eq!(worktrees[0].branch.as_deref(), Some("main"));
    assert!(worktrees[1].detached);
    assert_eq!(worktrees[1].lock_reason.as_deref(), Some("in use"));
    assert!(worktrees[2].prunable);
    assert!(worktrees[2].missing);
}
