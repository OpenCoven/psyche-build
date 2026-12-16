const WORKTREE_STATUS_RETRY_MS = 15000;

// Restore has already placed panes against this list. Never adopt a second
// list, even if Git now reports a new worktree or a different order.
function mergeWorktreeStatus(project, worktrees) {
  const byPath = new Map((Array.isArray(worktrees) ? worktrees : []).map(item => [item.path, item]));
  for (const worktree of project.worktrees || []) {
    const checked = worktree && byPath.get(worktree.path);
    if (!checked) continue;
    worktree.dirty = checked.dirty === true;
    worktree.missing = checked.missing === true;
  }
}

function requestWorktreeStatus(project, { invoke, obsolete, redraw }) {
  function check(canRetry) {
    invoke("git_worktrees", { root: project.root }).then(worktrees => {
      if (obsolete()) return;
      try {
        mergeWorktreeStatus(project, worktrees);
        redraw();
      } catch (error) {
        // Drawing errors do not warrant another Git scan.
        console.warn("[git_worktrees] could not show dirty flags: " + String(error));
      }
    }, () => {
      if (!canRetry || obsolete()) return;
      setTimeout(() => {
        if (!obsolete()) check(false);
      }, WORKTREE_STATUS_RETRY_MS);
    });
  }
  check(true);
}

export function refreshProjectWorktrees(project, options, {
  state, invoke, worktreeRefreshGenerations, activeWorkspaceRoot, suspendGitRequests,
  mergeWorktreePresentationState, selectedWorktree, assignSelectedWorktreePath,
  refreshSidebar, saveWorkspaceSoon, refreshStatusController, refreshCovenSessions,
}) {
  // options.deferStatus asks for the worktree list without the status check
  // per worktree, so a caller such as restore, which needs only the paths,
  // does not wait seconds for dirty flags (#649). The flags follow in a second
  // call and are merged into that list, unless a newer refresh has begun.
  if (!project) return Promise.resolve([]);
  const deferStatus = Boolean(options && options.deferStatus);
  const generation = (worktreeRefreshGenerations.get(project.id) || 0) + 1;
  worktreeRefreshGenerations.set(project.id, generation);
  function superseded() {
    return worktreeRefreshGenerations.get(project.id) !== generation;
  }
  const previousWorkspaceRoot = activeWorkspaceRoot(project);
  function invalidateChangedDiffScope() {
    if (project.id === state.activeProjectId &&
        activeWorkspaceRoot(project) !== previousWorkspaceRoot) {
      suspendGitRequests();
    }
  }
  function showRootOnly() {
    project.worktrees = mergeWorktreePresentationState(project, [{
      path: project.root, branch: null, is_main: true, dirty: false, missing: false,
    }]);
    assignSelectedWorktreePath(project, project.root);
    invalidateChangedDiffScope();
    refreshSidebar();
    if (typeof refreshStatusController === "function") refreshStatusController();
    refreshCovenSessions();
    return project.worktrees;
  }
  if (state.env && state.env.native_workspace_v2 === false) {
    return Promise.resolve(showRootOnly());
  }
  const request = deferStatus ? { root: project.root, status: false } : { root: project.root };
  return invoke("git_worktrees", request).then(function (worktrees) {
    if (superseded()) return project.worktrees;
    project.worktrees = mergeWorktreePresentationState(project, worktrees);
    const selected = selectedWorktree(project);
    assignSelectedWorktreePath(project, selected ? selected.path : project.root);
    invalidateChangedDiffScope();
    refreshSidebar();
    saveWorkspaceSoon();
    if (typeof refreshStatusController === "function") refreshStatusController();
    refreshCovenSessions();
    if (deferStatus) {
      requestWorktreeStatus(project, {
        invoke,
        obsolete: () => superseded() || state.projects.indexOf(project) === -1,
        redraw() {
          refreshSidebar();
          if (typeof refreshStatusController === "function") refreshStatusController();
          refreshCovenSessions();
        },
      });
    }
    return project.worktrees;
  }).catch(function () {
    // A plain folder also fails discovery. Protect only a restore that
    // would lose a saved linked selection or its sidebar presentation.
    if (state.workspaceRestorePending &&
        ((project.selectedWorktreePath && project.selectedWorktreePath !== project.root) ||
          (project.worktrees || []).some(function (item) { return item && item.path !== project.root; }))) {
      state.workspaceNotRestored = true;
    }
    // Pausing saves above is fail-closed, so even a stale failure may do it;
    // only the newest refresh may replace the project's worktrees.
    if (superseded()) return project.worktrees;
    return showRootOnly();
  });
}
