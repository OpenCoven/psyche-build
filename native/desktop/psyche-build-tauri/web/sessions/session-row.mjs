import { matchTextRanges } from './sidebar-model.mjs';

// Only local threads participate in canvas and focus sets. Membership can be
// expensive to compute, so callers supply it only for rows in the window.
export function sessionRowOptions(row, { selectedKey, query, onCanvasIds, setsForThread }) {
  const local = row.source === 'psyche';
  return {
    selected: row.selectionKey === selectedKey,
    tabindex: '-1',
    tooltip: row.title + ' — ' + row.meta + ' — ' + row.status.tooltip,
    query,
    onCanvas: local && onCanvasIds.indexOf(row.id) !== -1,
    sets: local ? setsForThread(row.value) : [],
  };
}

// The caller owns focus, gestures and session actions. A tree item is a div
// because its close control is a separate interactive descendant.
export function createSessionRow(rowModel, options, {
  document, attachTooltip, paneGlyphFor, appendHighlightedText, createStatusIndicator,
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
  row.setAttribute("aria-level", "3");
  row.setAttribute("aria-selected", options.selected ? "true" : "false");
  row.setAttribute("tabindex", options.tabindex);
  if (options.selected) row.setAttribute("aria-current", "true");
  attachTooltip(row, options.tooltip);

  const icon = document.createElement("span");
  icon.className = "session-type-icon session-glyph";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = rowModel.source === "coven"
    ? "✳"
    : paneGlyphFor(rowModel.kind);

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
  if (options.sets && options.sets.length) {
    const swatches = document.createElement("span");
    swatches.className = "session-sets";
    options.sets.forEach(function (set) {
      const swatch = document.createElement("span");
      swatch.className = "session-set-swatch";
      swatch.dataset.set = String(Math.min(4, Math.max(1, Number(set.index) || 1)));
      swatch.setAttribute("aria-label", "In " + (set.name || "a focus set"));
      attachTooltip(swatch, "In " + (set.name || "a focus set"));
      swatches.appendChild(swatch);
    });
    titleLine.appendChild(swatches);
  }
  const meta = document.createElement("span");
  meta.className = "session-meta session-sub";
  if (rowModel.source === "coven" &&
      String(rowModel.meta || "").toLowerCase().indexOf("coven") === -1) {
    const source = document.createElement("span");
    source.className = "session-source";
    appendHighlightedText(
      source,
      "Coven · ",
      matchTextRanges("Coven · ", options.query)
    );
    meta.appendChild(source);
  }
  appendHighlightedText(meta, rowModel.meta, rowModel.metaMatches);
  text.appendChild(titleLine);
  text.appendChild(meta);

  row.appendChild(icon);
  row.appendChild(text);
  row.appendChild(createStatusIndicator(rowModel.status, rowModel.statusMatches));
  wrapper.appendChild(row);
  return { wrapper: wrapper, row: row, title: title };
}
