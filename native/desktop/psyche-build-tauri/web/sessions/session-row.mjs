import { matchTextRanges } from './sidebar-model.mjs';

// The branch leads a row's second line, so the tooltip names it and its state.
export function sessionRowTooltip(row) {
  const worktree = row.branch.worktree || {};
  let branch = row.branch.title;
  if (worktree.missing && !worktree.virtual) branch += " (worktree is missing)";
  else if (worktree.dirty) branch += " (uncommitted changes)";
  return [row.title, branch, row.meta, row.status.tooltip, worktree.path]
    .filter(Boolean)
    .join(" — ");
}

// Only local threads can be on the canvas.
export function sessionRowOptions(row, { selectedKey, query, onCanvasIds }) {
  return {
    selected: row.selectionKey === selectedKey,
    tabindex: '-1',
    tooltip: sessionRowTooltip(row),
    query,
    onCanvas: row.source === 'psyche' && onCanvasIds.indexOf(row.id) !== -1,
  };
}

// The caller owns focus, gestures and session actions. A tree item is a div
// because its close control is a separate interactive descendant.
export function createSessionRow(rowModel, options, {
  document, attachTooltip, setSessionGlyph, appendHighlightedText, createStatusIndicator,
}) {
  const wrapper = document.createElement("div");
  wrapper.className = "session-row-wrap";
  wrapper.setAttribute("role", "none");
  const legacyStatus = rowModel.status.key === "active"
    ? " running"
    : rowModel.status.key === "busy"
      ? " starting"
      : rowModel.status.key === "exited" ? " exited" : "";
  const row = document.createElement("div");
  row.className = "session-row kind-" + rowModel.type.slice(0, -1)
    + " status-" + rowModel.status.key
    + legacyStatus
    + (options.selected ? " is-selected active" : "")
    + (rowModel.needsAttention ? " needs-attention" : "");
  row.dataset.treeItem = "session";
  row.dataset.treeKey = rowModel.key;
  row.dataset.selectionKey = rowModel.selectionKey;
  row.setAttribute("role", "treeitem");
  row.setAttribute("aria-level", "2");
  row.setAttribute("aria-selected", options.selected ? "true" : "false");
  row.setAttribute("tabindex", options.tabindex);
  if (options.selected) row.setAttribute("aria-current", "true");
  attachTooltip(row, options.tooltip);

  const icon = document.createElement("span");
  icon.className = "session-type-icon session-glyph";
  setSessionGlyph(icon, rowModel.agent, rowModel.kind);

  const text = document.createElement("span");
  text.className = "session-text";
  const titleLine = document.createElement("span");
  titleLine.className = "session-title-line session-title-row";
  const title = document.createElement("span");
  title.className = "session-title";
  appendHighlightedText(title, rowModel.title, rowModel.titleMatches);
  titleLine.appendChild(title);
  if (options.onCanvas) {
    const onCanvas = document.createElement("span");
    onCanvas.className = "session-oncanvas";
    onCanvas.textContent = "▣";
    onCanvas.setAttribute("aria-label", "On the canvas");
    attachTooltip(onCanvas, "On the canvas");
    titleLine.appendChild(onCanvas);
  }
  // The branch leads the second line, so rows need no branch level above them.
  const meta = document.createElement("span");
  meta.className = "session-meta session-sub";
  const worktree = rowModel.branch.worktree || {};
  const missing = worktree.missing && !worktree.virtual;
  const branch = document.createElement("span");
  branch.className = "session-row-branch" + (missing ? " is-missing" : "");
  const branchName = document.createElement("span");
  branchName.className = "session-row-branch-name";
  appendHighlightedText(branchName, rowModel.branch.title, rowModel.branch.titleMatches);
  branch.appendChild(branchName);
  if (missing || worktree.dirty) {
    const branchState = document.createElement("span");
    branchState.className = "session-row-branch-state";
    branchState.textContent = missing ? "missing" : "±";
    if (!missing) branchState.setAttribute("aria-label", "uncommitted changes");
    branch.appendChild(branchState);
  }
  meta.appendChild(branch);
  if (rowModel.meta) {
    const detail = document.createElement("span");
    detail.className = "session-row-detail";
    if (rowModel.source === "coven" &&
        String(rowModel.meta).toLowerCase().indexOf("coven") === -1) {
      const source = document.createElement("span");
      source.className = "session-source";
      appendHighlightedText(
        source,
        "Coven · ",
        matchTextRanges("Coven · ", options.query)
      );
      detail.appendChild(source);
    }
    appendHighlightedText(detail, rowModel.meta, rowModel.metaMatches);
    meta.appendChild(detail);
  }
  text.appendChild(titleLine);
  text.appendChild(meta);

  row.appendChild(icon);
  row.appendChild(text);
  row.appendChild(createStatusIndicator(rowModel.status, rowModel.statusMatches));
  wrapper.appendChild(row);
  return { wrapper: wrapper, row: row, title: title };
}
