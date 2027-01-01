import { resolveProjectAppearance } from './project-appearance.mjs';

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
  title.className = "session-project-name" + (options.hint ? " has-hint" : "");
  appendHighlightedText(title, projectModel.title, projectModel.titleMatches);
  // Another open project has this name: the folder this one is in tells them apart.
  let hint = null;
  if (options.hint) {
    hint = document.createElement("span");
    hint.className = "session-project-hint";
    hint.textContent = options.hint;
  }
  // Sessions are counted by their rows; only ones waiting on the user are
  // worth a mark here, where it still shows while the project is folded.
  let attention = null;
  if (projectModel.attentionCount > 0) {
    attention = document.createElement("span");
    attention.className = "session-attention-count session-attention-badge";
    attention.textContent = "!" + projectModel.attentionCount;
    attention.setAttribute("aria-label", projectModel.attentionCount + " need attention");
  }
  // The Show indicator appears only while the project's branch has hidden
  // panes; the browser toggle and New session are always there and keep the
  // last slots, so they don't move when the indicator comes and goes.
  let panes = null;
  if (options.hiddenPaneCount > 0) {
    const showLabel = "Show " + options.hiddenPaneCount + " hidden pane" +
      (options.hiddenPaneCount === 1 ? "" : "s");
    panes = document.createElement("button");
    panes.type = "button";
    panes.className = "session-project-panes";
    panes.dataset.projectControl = "panes:" + projectModel.project.id;
    panes.title = showLabel;
    panes.setAttribute("aria-label", showLabel + " in " + projectModel.title);
    const hiddenCount = document.createElement("span");
    hiddenCount.className = "session-project-panes-count";
    hiddenCount.textContent = String(options.hiddenPaneCount);
    panes.appendChild(hiddenCount);
  }
  const browser = document.createElement("button");
  browser.type = "button";
  browser.className = "session-project-browser";
  browser.dataset.projectControl = "browser:" + projectModel.project.id;
  browser.title = options.browserOpen ? "Hide browser" : "Show browser";
  browser.setAttribute("aria-label", "Browser in " + projectModel.title);
  browser.setAttribute("aria-pressed", options.browserOpen ? "true" : "false");
  const add = document.createElement("button");
  add.type = "button";
  add.className = "session-project-new";
  add.dataset.projectControl = "new:" + projectModel.project.id;
  add.title = "New session";
  add.setAttribute("aria-label", "New session in " + projectModel.title);
  head.appendChild(title);
  if (hint) head.appendChild(hint);
  if (attention) head.appendChild(attention);
  if (panes) head.appendChild(panes);
  head.appendChild(browser);
  head.appendChild(add);
  attachTooltip(
    head,
    (projectModel.project.root || projectModel.title) +
      (projectModel.autoExpanded
        ? " — temporarily expanded for search; clear search to restore saved collapse state"
        : "")
  );
  group.setAttribute(
    "aria-label",
    projectModel.title + ", " + projectModel.count + " session" +
      (projectModel.count === 1 ? "" : "s") +
      (projectModel.attentionCount > 0
        ? ", " + projectModel.attentionCount + " need attention"
        : "") +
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
    browser: browser,
    add: add,
    children: children,
  };
}
