import { resolveProjectAppearance } from './project-appearance.mjs';

// Dirty state belongs to a branch. The count and its accessible description
// use the same attention totals on both levels of the tree.
function createSessionCount(document, level, { count: total, attentionCount }, dirty = false) {
  const label = total + " session" + (total === 1 ? "" : "s")
    + (attentionCount > 0 ? ", " + attentionCount + " need attention" : "");
  const count = document.createElement("span");
  count.className = "session-" + level + "-count";
  count.textContent = String(total) + (dirty ? " ±" : "");
  count.setAttribute("aria-label", label);
  if (attentionCount > 0) {
    const attention = document.createElement("span");
    attention.className = "session-attention-count session-attention-badge";
    attention.textContent = "!" + attentionCount;
    count.appendChild(attention);
  }
  return { count, label };
}

export function createBranchGroup(branchModel, options, {
  document, createDisclosure, appendHighlightedText, attachTooltip,
}) {
  const unavailableState = branchModel.worktree.virtual
    ? "sessions with no available worktree"
    : branchModel.worktree.missing ? "worktree is missing" : "";
  const tooltip = branchModel.worktree.virtual
    ? "Sessions with no available worktree"
    : (branchModel.worktree.path || branchModel.title) +
      (branchModel.worktree.missing ? " — worktree is missing" : "") +
      (branchModel.autoExpanded
        ? " — temporarily expanded for search; clear search to restore saved collapse state"
        : "");
  const group = document.createElement("div");
  group.className = "session-branch session-worktree-group"
    + (options.active ? " is-active selected" : "")
    + (branchModel.worktree.missing ? " is-missing missing" : "");
  group.dataset.treeItem = "branch";
  group.dataset.treeKey = branchModel.key;
  group.setAttribute("role", "treeitem");
  group.setAttribute("aria-level", "2");
  group.setAttribute("tabindex", options.tabindex);
  group.setAttribute("aria-expanded", branchModel.expanded ? "true" : "false");

  const head = document.createElement("div");
  head.className = "session-branch-head session-worktree-head";
  const disclosure = createDisclosure(
    branchModel.title,
    branchModel.expanded,
    branchModel.autoExpanded
  );
  if (unavailableState) {
    disclosure.disabled = true;
    disclosure.setAttribute("aria-disabled", "true");
    disclosure.setAttribute(
      "aria-label",
      branchModel.title + " unavailable — " + tooltip
    );
    disclosure.title = tooltip;
    attachTooltip(disclosure, tooltip);
  }
  const title = document.createElement("span");
  title.className = "session-branch-name worktree-name";
  appendHighlightedText(title, branchModel.title, branchModel.titleMatches);
  const { count, label } = createSessionCount(document, "branch", branchModel, branchModel.worktree.dirty);
  head.appendChild(disclosure);
  head.appendChild(title);
  head.appendChild(count);
  attachTooltip(head, tooltip);
  group.setAttribute(
    "aria-label",
    branchModel.title + ", " + label +
      (unavailableState ? ", " + unavailableState : "") +
      (branchModel.autoExpanded ? ", temporarily expanded for search" : "")
  );
  group.title = tooltip;

  const children = document.createElement("div");
  children.className = "session-branch-children";
  children.setAttribute("role", "group");
  group.appendChild(head);
  return {
    group: group,
    head: head,
    disclosure: disclosure,
    children: children,
  };
}

export function createProjectGroup(projectModel, options, {
  document, createDisclosure, appendHighlightedText, attachTooltip,
}) {
  const appearance = options.appearance || resolveProjectAppearance(projectModel.project, options.appearances);
  const group = document.createElement("section");
  group.className = "session-project session-group"
    + (options.current ? " is-current" : "");
  group.dataset.treeItem = "project";
  group.dataset.treeKey = projectModel.key;
  group.dataset.projectId = projectModel.project.id;
  group.dataset.projectAccent = appearance.accent.id;
  group.dataset.projectAppearance = appearance.customized ? "custom" : "automatic";
  group.setAttribute("role", "treeitem");
  group.setAttribute("aria-level", "1");
  group.setAttribute("tabindex", options.tabindex);
  group.setAttribute("aria-expanded", projectModel.expanded ? "true" : "false");

  const head = document.createElement("div");
  head.className = "session-project-head session-group-head";
  head.style.setProperty("--project-accent-rgb", appearance.accent.rgb);
  const disclosure = createDisclosure(
    projectModel.title,
    projectModel.expanded,
    projectModel.autoExpanded
  );
  head.appendChild(disclosure);
  if (appearance.glyph) {
    const glyph = document.createElement("span");
    glyph.className = "session-project-glyph";
    glyph.textContent = appearance.glyph.value;
    glyph.setAttribute("aria-hidden", "true");
    head.appendChild(glyph);
  }
  const title = document.createElement("span");
  title.className = "session-project-name";
  appendHighlightedText(title, projectModel.title, projectModel.titleMatches);
  const { count, label } = createSessionCount(document, "project", projectModel);
  // Show brings back the panes hidden on the project's branch; once none
  // are hidden, Hide puts them away. A project with no panes has neither.
  const paneCounts = options.paneCounts || { hidden: 0, shown: 0 };
  let panes = null;
  if (paneCounts.hidden > 0 || paneCounts.shown > 0) {
    panes = document.createElement("button");
    panes.type = "button";
    panes.className = "session-project-panes";
    panes.dataset.projectPanes = projectModel.project.id;
    panes.dataset.paneAction = paneCounts.hidden > 0 ? "show" : "hide";
    panes.textContent = paneCounts.hidden > 0 ? "Show " + paneCounts.hidden : "Hide";
    panes.setAttribute(
      "aria-label",
      paneCounts.hidden > 0
        ? "Show " + paneCounts.hidden + " hidden pane" +
          (paneCounts.hidden === 1 ? "" : "s") + " in " + projectModel.title
        : "Hide panes in " + projectModel.title
    );
  }
  head.appendChild(title);
  head.appendChild(count);
  if (panes) head.appendChild(panes);
  attachTooltip(
    head,
    (projectModel.project.root || projectModel.title) +
      (projectModel.autoExpanded
        ? " — temporarily expanded for search; clear search to restore saved collapse state"
        : "")
  );
  group.setAttribute(
    "aria-label",
    projectModel.title + ", " + label +
      (projectModel.autoExpanded ? ", temporarily expanded for search" : "")
  );
  group.title = projectModel.project.root || projectModel.title;

  const children = document.createElement("div");
  children.className = "session-project-children";
  children.setAttribute("role", "group");
  group.appendChild(head);
  return {
    group: group,
    head: head,
    disclosure: disclosure,
    panes: panes,
    children: children,
  };
}
