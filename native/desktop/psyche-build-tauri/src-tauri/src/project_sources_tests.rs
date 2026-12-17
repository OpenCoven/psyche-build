use std::cell::RefCell;
use std::time::{Duration, Instant};

use super::*;

fn git_ok(root: &Path, args: &[&str]) {
    let output = git_in(root)
        .args([
            "-c",
            "user.name=Psyche Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn folder(parent: &Path, name: &str) -> PathBuf {
    let path = parent.join(name);
    std::fs::create_dir_all(&path).unwrap();
    path.canonicalize().unwrap()
}

fn repository_at(parent: &Path, name: &str) -> PathBuf {
    let path = folder(parent, name);
    git_ok(&path, &["init", "--quiet"]);
    std::fs::write(path.join("README.md"), "hello\n").unwrap();
    git_ok(&path, &["add", "README.md"]);
    git_ok(&path, &["commit", "--quiet", "-m", "first"]);
    path
}

fn names_in(folder: &Path) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

fn widget() -> Repository {
    Repository::new("OpenCoven", "widget").unwrap()
}

fn copy(location: &Path, addresses: &[String]) -> Result<Copy, CloneFailure> {
    copy_repository(
        &CloneJob::default(),
        &widget(),
        location,
        addresses,
        "file",
        &|_| {},
    )
}

fn file_address(path: &Path) -> String {
    format!("file://{}", path.display())
}

#[test]
fn a_working_copy_is_ready_at_its_root_and_inside_it() {
    let tree = tempfile::tempdir().unwrap();
    let root = repository_at(tree.path(), "project");
    let nested = folder(&root, "packages/app");
    assert_eq!(folder_git(&root), Ok(FolderGit::Ready));
    assert_eq!(folder_git(&nested), Ok(FolderGit::Ready));
}

#[test]
fn a_plain_folder_needs_git_and_says_when_it_only_holds_projects() {
    let tree = tempfile::tempdir().unwrap();
    let plain = folder(tree.path(), "notes");
    std::fs::write(plain.join("todo.txt"), "milk").unwrap();
    assert_eq!(
        folder_git(&plain),
        Ok(FolderGit::Missing {
            holds_projects: false
        })
    );
    let shelf = folder(tree.path(), "shelf");
    repository_at(&shelf, "project");
    assert_eq!(
        folder_git(&shelf),
        Ok(FolderGit::Missing {
            holds_projects: true
        })
    );
}

#[test]
fn folders_that_must_not_become_projects_are_refused() {
    let tree = tempfile::tempdir().unwrap();
    let root = repository_at(tree.path(), "project");
    assert!(folder_git(&root.join(".git"))
        .unwrap_err()
        .contains("Git's own data"));

    let damaged = folder(tree.path(), "damaged");
    std::fs::write(damaged.join(".git"), "gitdir: /nowhere/at/all\n").unwrap();
    assert!(folder_git(&damaged).unwrap_err().contains("damaged"));
    assert!(set_up_git(&damaged).is_err());
    assert_eq!(
        std::fs::read_to_string(damaged.join(".git")).unwrap(),
        "gitdir: /nowhere/at/all\n"
    );

    let home = folder(tree.path(), "users/me");
    for above in [home.clone(), home.parent().unwrap().to_path_buf()] {
        assert!(folder_git_with_home(&above, Some(&home))
            .unwrap_err()
            .contains("home folder"));
    }
    let inside = folder(&home, "notes");
    assert!(folder_git_with_home(&inside, Some(&home)).is_ok());
}

#[test]
fn setting_up_git_keeps_every_file_and_starts_on_main() {
    let tree = tempfile::tempdir().unwrap();
    let root = folder(tree.path(), "notes");
    std::fs::write(root.join("todo.txt"), "milk").unwrap();

    set_up_git(&root).unwrap();

    assert_eq!(folder_git(&root), Ok(FolderGit::Ready));
    assert_eq!(names_in(&root), [".git", "todo.txt"]);
    assert_eq!(
        std::fs::read_to_string(root.join("todo.txt")).unwrap(),
        "milk"
    );
    let head = std::fs::read_to_string(root.join(".git/HEAD")).unwrap();
    assert_eq!(head.trim(), "ref: refs/heads/main");
    // The rest of the app can list a repository that has no commits yet.
    let worktrees = git_control::git_worktrees(root.to_string_lossy().into_owned()).unwrap();
    assert_eq!(worktrees.len(), 1);
    assert_eq!(worktrees[0].branch.as_deref(), Some("main"));
    assert!(!worktrees[0].missing);
    // Asking again changes nothing.
    set_up_git(&root).unwrap();
}

#[test]
fn only_real_github_names_become_addresses() {
    for (owner, name) in [
        ("OpenCoven", "psyche-build"),
        ("a", ".github"),
        ("acme_corp", "x.y_z"),
    ] {
        assert!(Repository::new(owner, name).is_some(), "{owner}/{name}");
    }
    for (owner, name) in [
        ("", "repo"),
        ("org", ""),
        ("-upload-pack", "repo"),
        ("org", ".."),
        ("org", "."),
        ("org", "repo.git"),
        ("org", ".git"),
        ("org", "a/b"),
        ("org", "a b"),
        ("org/..", "repo"),
        ("org", "a\nb"),
        ("org@evil.example", "repo"),
    ] {
        assert!(Repository::new(owner, name).is_none(), "{owner}/{name}");
    }
    assert_eq!(
        widget().addresses(false),
        [
            "https://github.com/OpenCoven/widget.git",
            "git@github.com:OpenCoven/widget.git"
        ]
    );
    assert_eq!(
        widget().addresses(true)[0],
        "git@github.com:OpenCoven/widget.git"
    );
}

#[test]
fn remotes_are_recognised_however_they_are_written() {
    for url in [
        "https://github.com/OpenCoven/widget",
        "https://github.com/opencoven/Widget.git",
        "git@github.com:OpenCoven/widget.git",
        "ssh://git@github.com/OpenCoven/widget.git/",
    ] {
        let remote = Repository::from_remote(url).unwrap();
        assert!(remote.is(&widget()), "{url}");
    }
    for url in [
        "https://github.com.evil.example/OpenCoven/widget",
        "https://gitlab.com/OpenCoven/widget",
        "https://github.com/OpenCoven",
    ] {
        assert_eq!(Repository::from_remote(url), None, "{url}");
    }
}

#[test]
fn a_copy_lands_complete_and_leaves_nothing_else_behind() {
    let tree = tempfile::tempdir().unwrap();
    let source = repository_at(tree.path(), "source");
    let location = folder(tree.path(), "projects");
    let percents = RefCell::new(Vec::new());

    let made = copy_repository(
        &CloneJob::default(),
        &widget(),
        &location,
        &[file_address(&source)],
        "file",
        &|percent| percents.borrow_mut().push(percent),
    )
    .unwrap();

    assert_eq!(made, Copy::Made(location.join("widget")));
    assert_eq!(names_in(&location), ["widget"]);
    assert_eq!(
        std::fs::read_to_string(location.join("widget/README.md")).unwrap(),
        "hello\n"
    );
    assert_eq!(folder_git(&location.join("widget")), Ok(FolderGit::Ready));
    assert!(percents.borrow().is_sorted());
}

#[test]
fn the_other_address_is_tried_only_when_access_is_refused() {
    let tree = tempfile::tempdir().unwrap();
    let source = repository_at(tree.path(), "source");
    let location = folder(tree.path(), "projects");
    let refused = file_address(&tree.path().join("absent"));

    assert_eq!(
        copy(&location, std::slice::from_ref(&refused)),
        Err(CloneFailure::Access)
    );
    assert!(names_in(&location).is_empty());

    assert_eq!(
        copy(&location, &[refused, file_address(&source)]),
        Ok(Copy::Made(location.join("widget")))
    );
}

#[test]
fn a_copy_that_is_already_there_is_opened_instead() {
    let tree = tempfile::tempdir().unwrap();
    let location = folder(tree.path(), "projects");
    let existing = repository_at(&location, "widget");
    git_ok(
        &existing,
        &[
            "remote",
            "add",
            "origin",
            "git@github.com:opencoven/widget.git",
        ],
    );
    assert_eq!(copy(&location, &[]), Ok(Copy::Found(existing)));
}

#[test]
fn anything_else_with_the_name_is_left_alone() {
    let tree = tempfile::tempdir().unwrap();
    let source = repository_at(tree.path(), "source");
    let addresses = [file_address(&source)];

    let other = folder(tree.path(), "other");
    let unrelated = repository_at(&other, "widget");
    git_ok(
        &unrelated,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/someone/else.git",
        ],
    );
    assert_eq!(copy(&other, &addresses), Err(CloneFailure::NameTaken));

    let files = folder(tree.path(), "files");
    std::fs::write(folder(&files, "widget").join("mine.txt"), "keep").unwrap();
    assert_eq!(copy(&files, &addresses), Err(CloneFailure::NameTaken));
    assert_eq!(
        std::fs::read_to_string(files.join("widget/mine.txt")).unwrap(),
        "keep"
    );

    let single = folder(tree.path(), "single");
    std::fs::write(single.join("widget"), "a file").unwrap();
    assert_eq!(copy(&single, &addresses), Err(CloneFailure::NameTaken));

    #[cfg(unix)]
    {
        // A link could lead out of the folder the person picked.
        let linked = folder(tree.path(), "linked");
        std::os::unix::fs::symlink(&source, linked.join("widget")).unwrap();
        assert_eq!(copy(&linked, &addresses), Err(CloneFailure::NameTaken));
    }

    let empty = folder(tree.path(), "empty");
    folder(&empty, "widget");
    assert_eq!(
        copy(&empty, &addresses),
        Ok(Copy::Made(empty.join("widget")))
    );
}

#[cfg(unix)]
#[test]
fn cancelling_ends_git_at_once_and_leaves_nothing_behind() {
    let tree = tempfile::tempdir().unwrap();
    let location = folder(tree.path(), "projects");
    let job = Arc::new(CloneJob::default());
    let started = Instant::now();
    let worker = {
        let (job, location) = (job.clone(), location.clone());
        std::thread::spawn(move || {
            copy_repository(
                &job,
                &widget(),
                &location,
                &["ext::sleep 60".to_string()],
                "ext",
                &|_| {},
            )
        })
    };
    while job.child.lock().is_none() && started.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(5));
    }
    job.cancel();
    assert_eq!(worker.join().unwrap(), Err(CloneFailure::Cancelled));
    assert!(started.elapsed() < Duration::from_secs(30));
    assert!(names_in(&location).is_empty());
    // A cancelled copy never starts Git again.
    assert_eq!(
        job.run("ext::true", "ext", &location.join("x"), &|_| {}),
        Err(CloneFailure::Cancelled)
    );
}

#[test]
fn progress_fills_one_bar() {
    assert_eq!(clone_percent("Receiving objects:   0% (1/900)"), Some(0));
    assert_eq!(
        clone_percent("Receiving objects:  50% (450/900), 1.2 MiB | 2 MiB/s"),
        Some(40)
    );
    assert_eq!(
        clone_percent("Resolving deltas: 100% (9/9), done."),
        Some(92)
    );
    assert_eq!(
        clone_percent("Updating files: 100% (4/4), done."),
        Some(100)
    );
    assert_eq!(clone_percent("remote: Counting objects:  10% (1/9)"), None);

    let percents = RefCell::new(Vec::new());
    let output =
        "Cloning into 'x'...\nReceiving objects:  50% (1/2)\rReceiving objects:  50% (1/2)\r\
                  Receiving objects: 100% (2/2), done.\nfatal: it broke\n";
    let message = read_clone_output(output.as_bytes(), &|percent| {
        percents.borrow_mut().push(percent)
    });
    assert_eq!(*percents.borrow(), [40, 80]);
    assert_eq!(git_reason(&message), "it broke");
}

#[test]
fn failures_say_what_to_do_next() {
    let cases = [
        (
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
            CloneFailure::Access,
        ),
        (
            "ERROR: Repository not found.\nfatal: Could not read from remote repository.",
            CloneFailure::Access,
        ),
        (
            "git@github.com: Permission denied (publickey).",
            CloneFailure::Access,
        ),
        (
            "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
            CloneFailure::Network,
        ),
        (
            "ssh: Could not resolve hostname github.com: nodename nor servname provided\nfatal: Could not read from remote repository.",
            CloneFailure::Network,
        ),
        (
            "error: unable to write file: No space left on device",
            CloneFailure::Space,
        ),
    ];
    for (stderr, failure) in cases {
        assert_eq!(CloneFailure::from_git(stderr), failure, "{stderr}");
    }
    assert!(CloneFailure::Access
        .message(&widget())
        .contains("OpenCoven/widget"));
    assert_eq!(
        CloneFailure::from_git("xcrun: error: invalid active developer path"),
        CloneFailure::Other(GIT_MISSING.to_string())
    );
    // An address Git rewrote from settings may carry a token.
    assert_eq!(
        CloneFailure::from_git("fatal: bad 'https://token:x@github.com/a/b.git/' reply"),
        CloneFailure::Other(
            "Git couldn't copy the project: bad 'https://github.com/a/b.git/' reply".to_string()
        )
    );
}

#[test]
fn a_pick_belongs_to_the_document_that_asked_for_it_and_is_used_once() {
    let sources = ProjectSources::default();
    let path = PathBuf::from("/picked");
    assert!(!sources.take_folder(&path, 1));
    assert_eq!(sources.location(1), None);

    sources.hold_folder(path.clone(), 1);
    sources.hold_location(path.clone(), 1);
    assert!(!sources.take_folder(Path::new("/other"), 1));
    assert!(!sources.take_folder(&path, 2));
    assert_eq!(sources.location(2), None);
    assert!(sources.take_folder(&path, 1));
    assert!(!sources.take_folder(&path, 1));
    assert_eq!(sources.location(1), Some(path));
}

fn reconciled_authority() -> NativeProjectAuthority {
    let authority = NativeProjectAuthority::default();
    authority.reconcile_startup_roots(&[]).unwrap();
    authority
}

#[test]
fn git_is_set_up_only_in_a_folder_picked_for_this_page_and_only_once() {
    let tree = tempfile::tempdir().unwrap();
    let root = folder(tree.path(), "plain").canonicalize().unwrap();
    let text = root.to_string_lossy().into_owned();
    let authority = reconciled_authority();
    let sources = ProjectSources::default();
    let document = authority.main_document();

    assert_eq!(
        init_project(&authority, &sources, &text, document),
        Err("Choose this folder again to set up Git in it.".to_string())
    );
    sources.hold_folder(root.clone(), document);
    assert_eq!(
        init_project(&authority, &sources, &text, document + 1),
        Err(OPEN_DOCUMENT_REPLACED.to_string())
    );
    assert!(!root.join(".git").exists());

    assert_eq!(
        init_project(&authority, &sources, &text, document),
        Ok(text.clone())
    );
    assert!(root.join(".git").is_dir());
    // Closed again, the folder needs a new pick: the first one is used up.
    assert_eq!(authority.revoke_native_open(&root), Ok(true));
    assert_eq!(
        init_project(&authority, &sources, &text, document),
        Err("Choose this folder again to set up Git in it.".to_string())
    );
}

#[test]
fn an_open_project_gets_git_without_a_new_grant() {
    let tree = tempfile::tempdir().unwrap();
    let root = folder(tree.path(), "open").canonicalize().unwrap();
    let text = root.to_string_lossy().into_owned();
    let authority = reconciled_authority();
    let sources = ProjectSources::default();
    let document = authority.main_document();
    authority
        .authorize_native_open_for(&root, document)
        .unwrap();

    assert_eq!(
        init_project(&authority, &sources, &text, document),
        Ok(text.clone())
    );
    assert!(root.join(".git").is_dir());
    assert_eq!(authority.open_project_roots(), [root.clone()]);
    // Closing it takes the grant away, and setting up Git does not bring it back.
    assert_eq!(authority.revoke_native_open(&root), Ok(true));
    assert!(init_project(&authority, &sources, &text, document).is_err());
    assert!(authority.open_project_roots().is_empty());
}

#[test]
fn a_pick_survives_a_set_up_that_fails() {
    let tree = tempfile::tempdir().unwrap();
    let root = folder(tree.path(), "plain").canonicalize().unwrap();
    let text = root.to_string_lossy().into_owned();
    // Startup reconciliation has not run, so opening is refused after Git is set up.
    let authority = NativeProjectAuthority::default();
    let sources = ProjectSources::default();
    let document = authority.main_document();
    sources.hold_folder(root.clone(), document);
    assert!(init_project(&authority, &sources, &text, document).is_err());
    assert!(sources.take_folder(&root, document));
}

#[test]
fn a_copy_needs_the_current_page_a_real_name_and_a_picked_location() {
    let authority = reconciled_authority();
    let sources = ProjectSources::default();
    let document = authority.main_document();
    let location = PathBuf::from("/projects");
    let refusal = |owner: &str, document: u64| {
        clone_request(&authority, &sources, owner, "widget", document).map(|_| ())
    };
    assert_eq!(
        refusal("OpenCoven", document),
        Err("Choose where to save the project first.".to_string())
    );
    sources.hold_location(location.clone(), document);
    assert_eq!(
        refusal("OpenCoven", document + 1),
        Err(OPEN_DOCUMENT_REPLACED.to_string())
    );
    assert_eq!(
        refusal("-OpenCoven", document),
        Err("That isn't a GitHub repository name.".to_string())
    );
    let (repository, picked) =
        clone_request(&authority, &sources, "OpenCoven", "widget", document).unwrap();
    assert_eq!(repository, widget());
    assert_eq!(picked, location);
}

#[test]
fn a_new_copy_ends_the_one_a_replaced_page_left_running() {
    let sources = ProjectSources::default();
    let first = sources.begin_clone();
    let second = sources.begin_clone();
    assert!(first.is_cancelled());
    assert!(!second.is_cancelled());
    // The first one finishing must not forget the second.
    sources.end_clone(&first);
    sources.cancel_clone();
    assert!(second.is_cancelled());
}

#[cfg(desktop)]
#[test]
fn a_dialog_starts_in_the_closest_folder_that_exists() {
    let tree = tempfile::tempdir().unwrap();
    let projects = folder(tree.path(), "projects");
    let text = |path: &Path| path.to_string_lossy().into_owned();
    assert_eq!(starting_folder(&text(&projects)), Some(projects.clone()));
    assert_eq!(
        starting_folder(&text(&projects.join("gone/deeper"))),
        Some(projects)
    );
    assert_eq!(starting_folder("/definitely-not-here-psyche"), None);
    assert_eq!(starting_folder("relative/path"), None);
}
