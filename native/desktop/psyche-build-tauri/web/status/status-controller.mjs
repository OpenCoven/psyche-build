import { createMetricsPoller, isStoppedNativeRequest } from './metrics-poller.mjs';
import {
  DEFAULT_METRIC_ORDER,
  METRICS,
  chooseVisibleMetrics,
  createActivityTracker,
  createFrameSampler,
  evaluateSeverity,
  flushActivity,
  formatLiveDiagnostics,
  median,
  normalizePreferences,
  noteOperation as noteOperationMetric,
  notePtyChunk,
  pushTrend,
  samplingDelay,
  sparklinePath,
  summarizeWorkspace,
} from './status-model.mjs';
import {
  VIRTUAL_LIST_OVERSCAN,
  shouldVirtualize,
  virtualizeItems,
} from '../runtime/virtual-list.ts';

const STORAGE_KEY = 'psyche.tauri.status.v1';
const SPARKLINE_WIDTH = 72;
const SPARKLINE_HEIGHT = 18;
const FIVE_MINUTES_MS = 5 * 60_000;
const FAILURE_DEGRADED_WINDOW_MS = 10_000;
const FAILURE_DEGRADED_COUNT = 2;
const FAILURE_DISCONNECTED_WINDOW_MS = 30_000;
const FAILURE_DISCONNECTED_COUNT = 5;
const DEFAULT_NATIVE_POLL_TIMEOUT_MS = 10_000;
// Counts of what the sidebar already lists. They stay in the More menu, with
// their detail panels, and never take a place in the footer itself.
const MENU_ONLY_METRICS = new Set(['agents', 'shells', 'tasks']);
const METRIC_WIDTH_FALLBACKS = Object.freeze({
  connection: 140,
  performance: 108,
  fps: 64,
  activity: 112,
});
const PANEL_TITLES = Object.freeze({
  connection: 'Connection',
  agents: 'Agents',
  shells: 'Shells',
  tasks: 'Tasks',
  performance: 'Performance',
  activity: 'Activity',
});
const TONE_RANK = Object.freeze({ neutral: 0, warn: 1, danger: 2 });
const STATUS_DETAIL_ROW_HEIGHT = 68;

function asObject(value) {
  return value && typeof value === 'object' ? value : {};
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function parentNodeOf(node) {
  return node?.parentNode ?? node?.parentElement ?? null;
}

function nodeAttachedToDocument(doc, node) {
  let current = node && typeof node === 'object' ? node : null;

  while (current) {
    if (current === doc) return true;
    current = parentNodeOf(current);
  }

  return false;
}

function nodeHiddenFromView(doc, node) {
  let current = node && typeof node === 'object' ? node : null;

  while (current) {
    if (current === doc) return false;
    if (current.hidden === true) return true;
    current = parentNodeOf(current);
  }

  return true;
}

function canFocusNode(doc, node) {
  return Boolean(
    node
    && typeof node.focus === 'function'
    && node.disabled !== true
    && nodeAttachedToDocument(doc, node)
    && !nodeHiddenFromView(doc, node),
  );
}

function findMatchingNode(start, boundary, predicate) {
  let node = start && typeof start === 'object' ? start : null;

  while (node) {
    if (predicate(node)) return node;
    if (node === boundary) break;
    node = parentNodeOf(node);
  }

  return null;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseTimestamp(value) {
  const numeric = finiteNumber(value);
  if (numeric != null) return numeric;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Never relay arbitrary provider messages, paths or exception text.
function formatError(error) {
  const message = typeof error === 'string' ? error : error?.message;
  if (error?.name === 'NativeMetricsTimeoutError' && /^Native metrics timed out after [0-9]{1,6}m?s$/.test(message)) {
    return message;
  }
  if (message === 'Discovery timed out') return 'Discovery timed out';
  if (message === 'Discovery failed') return 'Discovery failed';
  if (message === 'offline') return 'offline';
  if (message === 'timeout') return 'timeout';
  return 'Refresh failed';
}

function maxTone(...tones) {
  return tones.reduce((best, tone) => (
    (TONE_RANK[tone] ?? 0) > (TONE_RANK[best] ?? 0) ? tone : best
  ), 'neutral');
}

function metricDisplayName(id) {
  return PANEL_TITLES[METRICS[id]?.panel] ?? METRICS[id]?.label ?? 'Metric';
}

function metricAnnouncementLabel(id) {
  return METRICS[id]?.label ?? 'Metric';
}

function metricCandidates(preferences, severity, availableMetrics) {
  const visible = new Set((preferences.visible ?? []).filter((id) => availableMetrics.has(id)));
  const pinned = new Set((preferences.pinned ?? []).filter((id) => availableMetrics.has(id)));
  const forced = new Set(['connection']);

  for (const id of DEFAULT_METRIC_ORDER) {
    if (!availableMetrics.has(id)) continue;
    if (severity[id] && severity[id] !== 'neutral') {
      forced.add(id);
      continue;
    }
    if (pinned.has(id)) {
      forced.add(id);
    }
  }

  return (preferences.order ?? DEFAULT_METRIC_ORDER)
    .filter((id) => availableMetrics.has(id))
    .filter((id) => visible.has(id) || forced.has(id));
}

function measureWidth(element, fallback = 0) {
  if (!element) return fallback;

  if (typeof element.getBoundingClientRect === 'function') {
    const width = finiteNumber(element.getBoundingClientRect().width);
    if (width != null && width > 0) return width;
  }

  const clientWidth = finiteNumber(element.clientWidth);
  if (clientWidth != null && clientWidth > 0) return clientWidth;

  const offsetWidth = finiteNumber(element.offsetWidth);
  if (offsetWidth != null && offsetWidth > 0) return offsetWidth;

  return fallback;
}

function sanitizeMetricList(value) {
  return Array.isArray(value)
    ? value.filter((id, index, list) => METRICS[id] && list.indexOf(id) === index)
    : [];
}

function shortMemory(bytes) {
  const value = finiteNumber(bytes);
  if (value == null) return '--';
  if (value >= 1024 ** 3) {
    const gb = value / 1024 ** 3;
    return `${gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)}G`;
  }
  if (value >= 1024 ** 2) {
    return `${Math.round(value / 1024 ** 2)}M`;
  }
  if (value >= 1024) {
    return `${Math.round(value / 1024)}K`;
  }
  return `${Math.round(value)}B`;
}

function formatMemory(bytes) {
  const value = finiteNumber(bytes);
  if (value == null) return '--';
  if (value >= 1024 ** 3) {
    return `${value / 1024 ** 3 >= 10 ? (value / 1024 ** 3).toFixed(0) : (value / 1024 ** 3).toFixed(1)} GB`;
  }
  return `${Math.round(value / 1024 / 1024)} MB`;
}

function formatPercent(value) {
  const number = finiteNumber(value);
  return number == null ? '--' : `${Math.round(number)}%`;
}

function formatRate(value, suffix) {
  if (!Number.isFinite(value)) return '--';
  const count = Math.round(value);
  return `${count} ${count === 1 ? suffix.replace('s/s', '/s') : suffix}`;
}

function formatRuntime(milliseconds) {
  const value = finiteNumber(milliseconds);
  if (value == null) return '';

  const seconds = Math.max(0, Math.floor(value / 1000));
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder > 0 ? `${hours}h ${remainder}m` : `${hours}h`;
}

function formatStaleAge(milliseconds) {
  const value = finiteNumber(milliseconds);
  return value == null ? '' : formatRuntime(value);
}

function formatTokens(tokens) {
  if (!tokens || (!Number.isFinite(tokens.input) && !Number.isFinite(tokens.output))) {
    return '';
  }

  const parts = [];
  if (Number.isFinite(tokens.input)) {
    parts.push(`${Math.round(tokens.input).toLocaleString()} in`);
  }
  if (Number.isFinite(tokens.output)) {
    parts.push(`${Math.round(tokens.output).toLocaleString()} out`);
  }
  return parts.join(' · ');
}

function formatTime(value) {
  const at = parseTimestamp(value);
  return at == null ? '' : new Date(at).toLocaleTimeString();
}

function nativeFailureWindows(health, sampledAt) {
  const failures = Array.isArray(health?.failureAt)
    ? health.failureAt.filter((at) => finiteNumber(at) != null)
    : [];
  const recentFailures = failures.filter((at) => sampledAt - at <= FAILURE_DISCONNECTED_WINDOW_MS);

  return {
    recentFailures,
    degradedCount: recentFailures.filter((at) => sampledAt - at <= FAILURE_DEGRADED_WINDOW_MS).length,
    disconnectedCount: recentFailures.length,
  };
}

function staleAgeMs(health, sampledAt) {
  const lastSuccessAt = parseTimestamp(health?.lastSuccessAt);
  return lastSuccessAt == null ? null : Math.max(0, sampledAt - lastSuccessAt);
}

// Keep the real measurement timestamp for display. The outage clock only
// includes time when we expected a response, even if the first retry fails.
function bridgeAgeMs(health, sampledAt) {
  return health.resumedAt == null
    ? staleAgeMs(health, sampledAt)
    : Math.max(0, sampledAt - health.resumedAt);
}

function resolveNativeHealthStatus(health, sampledAt) {
  const { degradedCount, disconnectedCount } = nativeFailureWindows(health, sampledAt);
  const ageMs = bridgeAgeMs(health, sampledAt);

  if (health.samplingPhase === 'paused' && staleAgeMs(health, sampledAt) >= FAILURE_DEGRADED_WINDOW_MS) {
    return 'paused';
  }
  if (ageMs != null && ageMs >= FAILURE_DISCONNECTED_WINDOW_MS) return 'disconnected';
  if (disconnectedCount >= FAILURE_DISCONNECTED_COUNT) return 'disconnected';
  if (ageMs != null && ageMs >= FAILURE_DEGRADED_WINDOW_MS) return 'degraded';
  if (degradedCount >= FAILURE_DEGRADED_COUNT) return 'degraded';
  // While refreshing, any error predates the pause; the first retry is still pending.
  if (health.resumedAt != null && health.error && health.samplingPhase !== 'refreshing') return 'degraded';
  if (health.samplingPhase === 'refreshing' && staleAgeMs(health, sampledAt) >= FAILURE_DEGRADED_WINDOW_MS) {
    return 'refreshing';
  }
  return ageMs == null ? 'starting' : 'ready';
}

function nextNativeHealthTransitionDelay(health, sampledAt) {
  const ageMs = bridgeAgeMs(health, sampledAt);
  if (ageMs == null) return null;
  if (ageMs < FAILURE_DEGRADED_WINDOW_MS) {
    // The reading can become stale before the first resumed request is overdue.
    const readingAge = staleAgeMs(health, sampledAt);
    const nextAge = readingAge != null && readingAge < FAILURE_DEGRADED_WINDOW_MS
      ? Math.max(ageMs, readingAge) : ageMs;
    return FAILURE_DEGRADED_WINDOW_MS - nextAge;
  }
  if (ageMs < FAILURE_DISCONNECTED_WINDOW_MS) {
    return FAILURE_DISCONNECTED_WINDOW_MS - ageMs;
  }
  return null;
}

function createEmptyActivitySample() {
  return {
    workspace: {
      bytesPerSecond: null,
      linesPerSecond: null,
      operationsPerSecond: null,
      errors: null,
    },
    threads: [],
  };
}

function createEmptyFrameSample() {
  return {
    fps: null,
    renderLatencyMs: null,
    droppedFrames: null,
    framePacingHz: null,
  };
}

function diagnosticsShell(scope) {
  // Diagnostics are a bounded text snapshot, not a row collection, so there is
  // no diagnostics-list surface to virtualize.
  return {
    sampledAt: Date.now(),
    scope: scope === 'focused' ? 'focused' : 'workspace',
    metrics: {},
    services: [],
  };
}

function appendVirtualSpacer(body, doc, position, height) {
  const spacer = doc.createElement('div');
  spacer.className = `virtual-list-spacer virtual-list-spacer-${position}`;
  spacer.setAttribute('aria-hidden', 'true');
  spacer.setAttribute('role', 'presentation');
  spacer.setAttribute('style', `height:${Math.max(0, height)}px`);
  body.appendChild(spacer);
}

function renderVirtualStatusRows(viewport, body, doc, items, getKey, renderRow) {
  if (!shouldVirtualize(items.length)) {
    resetNode(body);
    items.forEach((item, index) => {
      body.appendChild(renderRow(item, getKey(item, index)));
    });
    return;
  }
  const window = virtualizeItems(items, {
    rowHeight: STATUS_DETAIL_ROW_HEIGHT,
    viewportHeight: viewport.clientHeight || STATUS_DETAIL_ROW_HEIGHT * 10,
    scrollTop: viewport.scrollTop || 0,
    overscan: VIRTUAL_LIST_OVERSCAN,
    getKey,
  });
  // Measuring an emptied viewport collapses its scroll range to zero.
  resetNode(body);
  appendVirtualSpacer(body, doc, 'before', window.before);
  for (const item of window.items) body.appendChild(renderRow(item.item, item.key));
  appendVirtualSpacer(body, doc, 'after', window.after);
}

function readPreferences(storage) {
  try {
    const value = storage.getItem(STORAGE_KEY);
    return normalizePreferences(value ? JSON.parse(value) : {});
  } catch (error) {
    console.warn('[status preferences] load failed:', error);
    return normalizePreferences({});
  }
}

function savePreferences(storage, preferences) {
  const normalized = normalizePreferences(preferences);
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch (error) {
    console.warn('[status preferences] save failed:', error);
  }
  return normalized;
}

function resolveScopeName(button) {
  const datasetName = typeof button?.dataset?.statusScope === 'string'
    ? button.dataset.statusScope.trim().toLowerCase()
    : '';
  if (datasetName === 'focused') return 'focused';
  if (datasetName === 'workspace') return 'workspace';

  const id = typeof button?.id === 'string' ? button.id.toLowerCase() : '';
  if (id.includes('focused')) return 'focused';
  return 'workspace';
}

function buttonScopeValue(button) {
  return resolveScopeName(button) === 'focused' ? 'focused' : 'workspace';
}

function collectScopeButtons(elements) {
  const explicit = Array.isArray(elements.scopeButtons)
    ? elements.scopeButtons
    : Array.from(elements.scopeButtons ?? []);
  if (explicit.length) return [...new Set(explicit.filter(Boolean))];

  const roots = [elements.bar, elements.detail].filter(Boolean);
  const buttons = [];
  for (const root of roots) {
    if (typeof root.querySelectorAll !== 'function') continue;
    buttons.push(...root.querySelectorAll('[data-status-scope], .status-scope-btn, .status-detail-scope-btn'));
  }

  return [...new Set(buttons.filter(Boolean))];
}

function assertFunction(name, value) {
  if (typeof value !== 'function') {
    throw new TypeError(`createStatusController requires ${name}()`);
  }
  return value;
}

function assertElement(name, value) {
  if (!value || typeof value !== 'object') {
    throw new TypeError(`createStatusController requires elements.${name}`);
  }
  return value;
}

function resolveStorage(storage) {
  const candidate = storage ?? globalThis.localStorage;
  if (!candidate || typeof candidate.getItem !== 'function' || typeof candidate.setItem !== 'function') {
    throw new TypeError('createStatusController requires storage with getItem/setItem');
  }
  return candidate;
}

function resolveCopyText(copyText) {
  if (typeof copyText === 'function') return copyText;

  const clipboard = globalThis.navigator?.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    return (text) => clipboard.writeText(text);
  }

  throw new TypeError('createStatusController requires copyText(text)');
}

function documentHidden(doc) {
  return doc?.visibilityState === 'hidden' || doc?.hidden === true;
}

function captureFocusToken(doc, elements) {
  const active = doc?.activeElement;
  if (!active || typeof active !== 'object') return null;

  const roots = [elements.bar, elements.detail, elements.moreMenu];
  if (!findMatchingNode(active, doc, node => roots.includes(node))) return null;
  if (active.id) return { type: 'id', value: active.id };
  const focusKey = active.dataset?.focusKey;
  if (typeof focusKey === 'string' && focusKey) {
    return { type: 'focus-key', value: focusKey };
  }
  const metric = active.dataset?.metric;
  if (typeof metric === 'string' && metric) {
    return { type: 'metric', value: metric };
  }
  if (active === elements.more) {
    return { type: 'more', value: 'more' };
  }
  return null;
}

function restoreFocusToken(doc, elements, token) {
  if (!token) return;

  let target = null;
  if (token.type === 'id' && typeof doc.getElementById === 'function') {
    target = doc.getElementById(token.value);
  } else if (token.type === 'focus-key' && typeof doc.querySelector === 'function') {
    target = doc.querySelector(`[data-focus-key="${token.value}"]`);
  } else if (token.type === 'metric' && typeof elements.metrics.querySelector === 'function') {
    target = elements.metrics.querySelector(`[data-metric="${token.value}"]`);
  } else if (token.type === 'more') {
    target = elements.more;
  }

  if (token.type === 'id' && token.value.endsWith('-scope-focused') && target?.disabled) {
    target = doc.getElementById(token.value.replace(/focused$/, 'workspace'));
  }
  if (canFocusNode(doc, target)) {
    if (target !== doc.activeElement) target.focus({ preventScroll: true });
    return;
  }

  if ((token.type === 'focus-key' || token.type === 'metric') && canFocusNode(doc, elements.more)) {
    elements.more.focus();
  }
}

function focusPrimaryDetailControl(doc, elements) {
  for (const control of [elements.close, elements.copy, elements.pin]) {
    if (canFocusNode(doc, control)) {
      control.focus();
      return true;
    }
  }

  return false;
}

function resetNode(node) {
  while (node.firstChild) {
    node.firstChild.remove();
  }
}

function appendTextCell(doc, className, text) {
  const cell = doc.createElement('span');
  cell.className = className;
  cell.textContent = text;
  if (className === 'status-row-name' || className === 'status-row-task') cell.title = text;
  return cell;
}

function appendOptionalRowText(doc, row, className, text) {
  if (!text) return;
  row.appendChild(appendTextCell(doc, className, text));
}

function appendEmpty(body, doc, message) {
  const empty = doc.createElement('div');
  empty.className = 'status-empty';
  empty.textContent = message;
  body.appendChild(empty);
}

function renderSparkline(doc, values) {
  const pathData = sparklinePath(values, SPARKLINE_WIDTH, SPARKLINE_HEIGHT);
  if (!pathData) return null;

  const svg = typeof doc.createElementNS === 'function'
    ? doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
    : doc.createElement('svg');
  svg.setAttribute('class', 'status-sparkline');
  svg.setAttribute('viewBox', `0 0 ${SPARKLINE_WIDTH} ${SPARKLINE_HEIGHT}`);
  if (values.length < 2) {
    svg.setAttribute('aria-hidden', 'true');
  } else {
    svg.setAttribute('role', 'img');
    const direction = values.at(-1) > values[0] ? 'higher' : values.at(-1) < values[0] ? 'lower' : 'unchanged';
    svg.setAttribute('aria-label', `Trend across ${values.length} samples, latest ${direction} compared with the first`);
  }

  const path = typeof doc.createElementNS === 'function'
    ? doc.createElementNS('http://www.w3.org/2000/svg', 'path')
    : doc.createElement('path');
  path.setAttribute('d', pathData);
  svg.appendChild(path);
  return svg;
}

function createMetricNode(doc, cache, id) {
  let record = cache.get(id);
  if (record) return record;

  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'status-metric';
  button.dataset.metric = id;
  button.dataset.focusKey = `metric:${id}`;
  button.setAttribute('aria-controls', 'status-detail');

  const label = doc.createElement('span');
  label.className = 'status-metric-label';
  label.textContent = METRICS[id].compactLabel;

  const value = doc.createElement('span');
  value.className = 'status-metric-value';

  button.append(label, value);
  record = { button, label, value };
  cache.set(id, record);
  return record;
}

function seedMetricNodes(doc, container, cache) {
  if (typeof container.querySelectorAll !== 'function') return;

  for (const existing of container.querySelectorAll('[data-metric]')) {
    const id = typeof existing.dataset?.metric === 'string' ? existing.dataset.metric : '';
    if (!METRICS[id] || cache.has(id)) continue;

    const label = existing.querySelector('.status-metric-label') ?? doc.createElement('span');
    if (!label.parentNode) {
      label.className = 'status-metric-label';
      existing.appendChild(label);
    }
    const value = existing.querySelector('.status-metric-value') ?? doc.createElement('span');
    if (!value.parentNode) {
      value.className = 'status-metric-value';
      existing.appendChild(value);
    }

    existing.type = 'button';
    existing.dataset.metric = id;
    existing.dataset.focusKey = `metric:${id}`;
    existing.setAttribute('aria-controls', 'status-detail');
    cache.set(id, { button: existing, label, value });
  }
}

function peakValue(trend, current = null) {
  const peak = Number.isFinite(trend?.peak) ? trend.peak : null;
  return Number.isFinite(current) ? Math.max(peak ?? current, current) : peak;
}

function cloneTrendValues(trend) {
  return Array.isArray(trend?.values) ? [...trend.values] : [];
}

function normalizeFailureTimestamps(value) {
  if (Array.isArray(value)) {
    return value
      .map((entry) => parseTimestamp(entry))
      .filter((entry) => entry != null);
  }

  const parsed = parseTimestamp(value);
  return parsed == null ? [] : [parsed];
}

function metricDisplayValue(valueText, menuText = valueText) {
  const text = valueText == null ? null : String(valueText);
  return {
    available: text != null,
    valueText: text,
    menuText: menuText == null ? null : String(menuText),
  };
}

function coerceBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function compactConnection(nativeHealth, covenHealth) {
  let state = 'connected';
  let valueText = 'Connected';

  if (['paused', 'refreshing'].includes(nativeHealth.status) &&
      !['incompatible', 'error'].includes(covenHealth.phase)) {
    state = 'connecting';
    valueText = nativeHealth.status === 'paused' ? 'Paused' : 'Refreshing';
  } else if (nativeHealth.status === 'disconnected') {
    state = 'disconnected';
    valueText = 'Disconnected';
  } else if (nativeHealth.status === 'starting') {
    state = 'connecting';
    valueText = 'Connecting';
  } else if (
    nativeHealth.status === 'degraded'
    || ['incompatible', 'error'].includes(covenHealth.phase)
  ) {
    state = 'degraded';
    valueText = 'Degraded';
  }

  return {
    available: true,
    state,
    valueText,
    menuText: valueText,
    severity: state === 'disconnected' ? 'danger' : state === 'degraded' ? 'warn' : 'neutral',
  };
}

function compactTasks(summary) {
  const parts = [
    `${summary.counts.running} Run`,
    `${summary.counts.waiting} Wait`,
  ];
  if (summary.counts.failed > 0) {
    parts.push(`${summary.counts.failed} Fail`);
  }
  return parts.join('  ');
}

function compactActivity(activity) {
  const lines = finiteNumber(activity?.workspace?.linesPerSecond) ?? 0;
  const bytes = finiteNumber(activity?.workspace?.bytesPerSecond) ?? 0;
  if (!lines && bytes > 0) return `${Math.round(bytes)} B/s`;
  if (activity?.workspace?.linesPerSecond == null) return '--';
  const operations = activity?.focused ? 0 : finiteNumber(activity?.workspace?.operationsPerSecond) ?? 0;
  if (lines <= 0 && operations <= 0) return 'idle';
  if (lines > 0) return `${Math.round(lines)} l/s`;
  return `${Math.round(operations)} ops`;
}

function menuTasks(summary) {
  const parts = [
    `${summary.counts.running} running`,
    `${summary.counts.waiting} waiting`,
  ];
  if (summary.counts.failed > 0) {
    parts.push(`${summary.counts.failed} failed`);
  }
  return parts.join(' · ');
}

function menuActivity(activity) {
  const lines = finiteNumber(activity?.workspace?.linesPerSecond) ?? 0;
  const bytes = finiteNumber(activity?.workspace?.bytesPerSecond) ?? 0;
  if (!lines && bytes > 0) return `${Math.round(bytes)} B/s`;
  if (activity?.workspace?.linesPerSecond == null) return '--';
  const operations = activity?.focused ? 0 : finiteNumber(activity?.workspace?.operationsPerSecond) ?? 0;
  if (lines <= 0 && operations <= 0) return 'idle';
  if (lines > 0) return formatRate(lines, 'lines/s');
  const roundedOperations = Math.round(operations);
  return `${roundedOperations} ${roundedOperations === 1 ? 'op/s' : 'ops/s'}`;
}

function nativeReadingStale(health) {
  return Boolean(health.error) || health.staleAgeMs >= FAILURE_DEGRADED_WINDOW_MS;
}

function buildMetricDisplays(sample) {
  const nativeSnapshot = sample.nativeSnapshot;
  const stale = nativeReadingStale(sample.nativeHealth);
  const frame = sample.frame;
  const activity = sample.activity;
  const summary = sample.summary;

  return {
    connection: compactConnection(sample.nativeHealth, sample.covenHealth),
    agents: metricDisplayValue(String(summary.counts.agents), `${summary.counts.agents} active`),
    shells: metricDisplayValue(String(summary.counts.shells), `${summary.counts.shells} running`),
    tasks: metricDisplayValue(compactTasks(summary), menuTasks(summary)),
    performance: metricDisplayValue(
      nativeSnapshot
        ? stale ? 'Stale' : `${formatPercent(nativeSnapshot.workspace?.cpuPercent)} ${shortMemory(nativeSnapshot.workspace?.memoryBytes)}`
        : null,
      nativeSnapshot
        ? `${stale ? 'Stale · ' : ''}CPU ${formatPercent(nativeSnapshot.workspace?.cpuPercent)} · ${formatMemory(nativeSnapshot.workspace?.memoryBytes)}`
        : null,
    ),
    fps: metricDisplayValue(
      Number.isFinite(frame?.fps) ? String(Math.round(frame.fps)) : null,
      Number.isFinite(frame?.fps) ? `${Math.round(frame.fps)} FPS` : null,
    ),
    activity: metricDisplayValue(compactActivity(activity), menuActivity(activity)),
  };
}

function setPlainMetricValue(record, text) {
  record.value.textContent = text;
  record.value.setAttribute('data-connection-state', 'none');
}

function setConnectionMetricValue(doc, record, display) {
  resetNode(record.value);
  record.value.setAttribute('data-connection-state', display.state);

  const indicator = doc.createElement('span');
  indicator.className = 'status-connection-indicator';
  indicator.setAttribute('aria-hidden', 'true');

  const text = doc.createElement('span');
  text.className = 'status-connection-text';
  text.textContent = display.valueText;

  record.value.append(indicator, text);
}

function applyButtonState(doc, record, id, display, severity, expanded) {
  if (record.label.textContent !== METRICS[id].compactLabel) record.label.textContent = METRICS[id].compactLabel;
  if (record.value.textContent !== (display?.valueText ?? '--') ||
      (id === 'connection' && record.value.dataset.connectionState !== display.state)) {
    if (id === 'connection') setConnectionMetricValue(doc, record, display);
    else setPlainMetricValue(record, display?.valueText ?? '--');
  }
  record.button.dataset.metric = id;
  record.button.dataset.severity = severity ?? 'neutral';
  record.button.title = METRICS[id].tooltip;
  record.button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
}

function buildDiagnostics(sample, effectiveScope, trends) {
  const metrics = {};
  const peaks = {};
  const trendValues = {};

  if (sample.nativeSnapshot) {
    metrics.cpuPercent = finiteNumber(sample.nativeSnapshot.workspace?.cpuPercent);
    metrics.memoryBytes = finiteNumber(sample.nativeSnapshot.workspace?.memoryBytes);
    metrics.memoryPressurePercent = finiteNumber(sample.nativeSnapshot.memoryPressurePercent);
    peaks.cpuPercent = peakValue(trends.cpuPercent, metrics.cpuPercent);
    peaks.memoryBytes = peakValue(trends.memoryBytes, metrics.memoryBytes);
    peaks.memoryPressurePercent = peakValue(trends.memoryPressurePercent, metrics.memoryPressurePercent);
    trendValues.cpuPercent = cloneTrendValues(trends.cpuPercent);
    trendValues.memoryBytes = cloneTrendValues(trends.memoryBytes);
    trendValues.memoryPressurePercent = cloneTrendValues(trends.memoryPressurePercent);
  }

  metrics.fps = finiteNumber(sample.frame?.fps);
  metrics.renderLatencyMs = finiteNumber(sample.frame?.renderLatencyMs);
  metrics.droppedFrames = finiteNumber(sample.frame?.droppedFrames);
  metrics.framePacingHz = finiteNumber(sample.frame?.framePacingHz);
  peaks.fps = peakValue(trends.fps, metrics.fps);
  peaks.renderLatencyMs = peakValue(trends.renderLatencyMs, metrics.renderLatencyMs);
  peaks.droppedFrames = peakValue(trends.droppedFrames, metrics.droppedFrames);
  trendValues.fps = cloneTrendValues(trends.fps);
  trendValues.renderLatencyMs = cloneTrendValues(trends.renderLatencyMs);
  trendValues.droppedFrames = cloneTrendValues(trends.droppedFrames);

  metrics.outputLinesPerSecond = finiteNumber(sample.activity?.workspace?.linesPerSecond);
  metrics.outputBytesPerSecond = finiteNumber(sample.activity?.workspace?.bytesPerSecond);
  metrics.operationsPerSecond = finiteNumber(sample.activity?.workspace?.operationsPerSecond);
  metrics.errors = finiteNumber(sample.activity?.workspace?.errors);
  peaks.outputLinesPerSecond = peakValue(trends.outputLinesPerSecond, metrics.outputLinesPerSecond);
  peaks.outputBytesPerSecond = peakValue(trends.outputBytesPerSecond, metrics.outputBytesPerSecond);
  peaks.operationsPerSecond = peakValue(trends.operationsPerSecond, metrics.operationsPerSecond);
  peaks.errors = peakValue(trends.errors, metrics.errors);
  trendValues.outputLinesPerSecond = cloneTrendValues(trends.outputLinesPerSecond);
  trendValues.outputBytesPerSecond = cloneTrendValues(trends.outputBytesPerSecond);
  trendValues.operationsPerSecond = cloneTrendValues(trends.operationsPerSecond);
  trendValues.errors = cloneTrendValues(trends.errors);

  return {
    sampledAt: sample.sampledAt,
    scope: effectiveScope,
    stale: nativeReadingStale(sample.nativeHealth),
    metrics,
    peaks,
    trends: trendValues,
    services: [
      {
        name: 'Native',
        status: sample.nativeHealth.status,
        latencyMs: sample.nativeHealth.latencyMs,
      },
      {
        name: 'Coven',
        status: sample.covenHealth.phase,
        latencyMs: sample.covenHealth.latencyMs,
      },
    ],
  };
}

function mergeNativeHealthState(previous, value) {
  const input = asObject(value);

  return {
    ...previous,
    status: typeof input.status === 'string' ? input.status : previous.status,
    reconnects: hasOwn(input, 'reconnects')
      ? (finiteNumber(input.reconnects) ?? previous.reconnects)
      : previous.reconnects,
    latencyMs: hasOwn(input, 'latencyMs')
      ? finiteNumber(input.latencyMs)
      : previous.latencyMs,
    lastSuccessAt: hasOwn(input, 'lastSuccessAt')
      ? parseTimestamp(input.lastSuccessAt)
      : previous.lastSuccessAt,
    error: hasOwn(input, 'error')
      ? (input.error ? formatError(input.error) : '')
      : previous.error,
    failureAt: hasOwn(input, 'failureAt')
      ? normalizeFailureTimestamps(input.failureAt)
      : previous.failureAt,
  };
}

function mergeCovenHealthState(previous, value) {
  const input = asObject(value);
  const hasPhase = hasOwn(input, 'phase');
  const hasStatus = hasOwn(input, 'status');
  const hasRefreshedAt = hasOwn(input, 'refreshedAt')
    || hasOwn(input, 'sampledAt')
    || hasOwn(input, 'updatedAt');
  const parsedRefreshedAt = hasRefreshedAt
    ? parseTimestamp(input.refreshedAt ?? input.sampledAt ?? input.updatedAt)
    : null;
  const phase = hasPhase
    ? (typeof input.phase === 'string' ? input.phase : previous.phase)
    : hasStatus
      ? (typeof input.status === 'string' ? input.status : previous.phase)
      : previous.phase;
  const failurePhase = phase === 'error' || phase === 'unavailable' || phase === 'incompatible';

  return {
    ...previous,
    phase,
    reconnects: hasOwn(input, 'reconnects')
      ? (finiteNumber(input.reconnects) ?? previous.reconnects)
      : previous.reconnects,
    latencyMs: hasOwn(input, 'latencyMs')
      ? finiteNumber(input.latencyMs)
      : previous.latencyMs,
    refreshedAt: phase === 'ready'
      ? (parsedRefreshedAt ?? previous.refreshedAt)
      : failurePhase
        ? previous.refreshedAt
        : (parsedRefreshedAt ?? previous.refreshedAt),
    error: phase === 'ready'
      ? ''
      : hasOwn(input, 'error')
        ? (input.error ? formatError(input.error) : '')
        : previous.error,
  };
}

function nativeRequestScope(scopeState) {
  const threadId = typeof scopeState?.activeThreadId === 'string' && scopeState.activeThreadId
    ? scopeState.activeThreadId
    : null;
  if (scopeState?.scopeName === 'focused' && threadId) {
    return {
      key: `focused:${threadId}`,
      scope: { threadId },
    };
  }

  return {
    key: 'workspace',
    scope: undefined,
  };
}

function scopedSummary(context, scope, now) {
  const threads = context?.threads ?? [];
  const sessions = context?.covenSessions ?? [];
  if (scope.scopeName !== 'focused') {
    return summarizeWorkspace({ ...context, now });
  }
  const thread = threads.find(item => item.id === scope.activeThreadId);
  return summarizeWorkspace({
    now,
    activeThreadId: scope.activeThreadId,
    threads: thread ? [thread] : [],
    covenSessions: thread?.covenSessionId
      ? sessions.filter(session => session.id === thread.covenSessionId)
      : [],
  });
}

// Only PTY counts can be attributed to a thread. Operations and errors are app-wide.
function scopedActivity(activity, scope) {
  if (scope.scopeName !== 'focused' || activity.workspace.linesPerSecond == null) return activity;
  const row = activity.threads?.find(item => item.threadId === scope.activeThreadId);
  return {
    focused: true,
    threads: row ? [row] : [],
    workspace: {
      ...activity.workspace,
      bytesPerSecond: row?.bytesPerSecond ?? 0,
      linesPerSecond: row?.linesPerSecond ?? 0,
    },
  };
}

function scopedSnapshot(snapshot, scope) {
  if (snapshot?.totalMemoryBytes === 0) snapshot = { ...snapshot, memoryPressurePercent: null };
  if (scope.scopeName !== 'focused') return snapshot;
  // The native aggregate of an empty process set is zero, not a measured idle process.
  return snapshot?.processes?.some(row => row.threadId === scope.activeThreadId) ? snapshot : null;
}

function renderAgents(viewport, body, doc, summary) {
  if (!summary.agents.length) {
    resetNode(body);
    appendEmpty(body, doc, 'No active agents.');
    return;
  }

  renderVirtualStatusRows(viewport, body, doc, summary.agents, (agent, index) => (
    agent.id ?? agent.threadId ?? `${agent.name}:${index}`
  ), (agent, key) => {
    const row = doc.createElement('div');
    row.className = 'status-agent-row';
    row.dataset.virtualKey = String(key);
    row.append(
      appendTextCell(doc, 'status-row-name', agent.name),
      appendTextCell(doc, 'status-row-state', agent.status),
      appendTextCell(doc, 'status-row-runtime', formatRuntime(agent.runtimeMs)),
    );
    appendOptionalRowText(doc, row, 'status-row-meta', [agent.harness, agent.model].filter(Boolean).join(' · '));
    appendOptionalRowText(doc, row, 'status-row-task', [
      agent.currentTask,
      formatTokens(agent.tokens),
    ].filter(Boolean).join(' · '));
    return row;
  });
}

function renderShells(viewport, body, doc, summary, nativeSnapshot, activity, activeThreadId) {
  if (!summary.shells.length) {
    resetNode(body);
    appendEmpty(body, doc, 'No active shells.');
    return;
  }

  const processByThreadId = new Map((nativeSnapshot?.processes ?? []).map((row) => [row.threadId, row]));
  const activityByThreadId = new Map((activity?.threads ?? []).map((row) => [row.threadId, row]));

  renderVirtualStatusRows(viewport, body, doc, summary.shells, (shell, index) => (
    shell.threadId ?? `${shell.name}:${index}`
  ), (shell, key) => {
    const process = processByThreadId.get(shell.threadId) ?? null;
    const rate = activityByThreadId.get(shell.threadId) ?? null;
    const cpuPercent = finiteNumber(process?.cpuPercent);
    const memoryBytes = finiteNumber(process?.memoryBytes);
    const linesPerSecond = finiteNumber(rate?.linesPerSecond);
    const row = doc.createElement('div');
    row.className = 'status-shell-row';
    row.dataset.virtualKey = String(key);
    row.append(
      appendTextCell(doc, 'status-row-name', shell.name),
      appendTextCell(
        doc,
        'status-row-state',
        cpuPercent != null ? `${Math.round(cpuPercent)}% CPU` : 'CPU --',
      ),
      appendTextCell(
        doc,
        'status-row-runtime',
        memoryBytes != null ? formatMemory(memoryBytes) : 'MEM --',
      ),
    );

    const metaParts = [shell.threadId === activeThreadId ? 'Focused' : '', formatRuntime(shell.runtimeMs)].filter(Boolean);
    if (process?.processName) metaParts.push(process.processName);
    if (Number.isFinite(process?.pid)) metaParts.push(`PID ${process.pid}`);
    appendOptionalRowText(doc, row, 'status-row-meta', metaParts.join(' · '));
    if (linesPerSecond != null) {
      appendOptionalRowText(doc, row, 'status-row-task', formatRate(linesPerSecond, 'lines/s'));
    }
    return row;
  });
}

function renderTasks(body, doc, summary) {
  resetNode(body);
  if (!summary.tasks.length) {
    appendEmpty(body, doc, 'No active tasks.');
    return;
  }

  for (const status of ['failed', 'waiting', 'blocked', 'running', 'completed']) {
    const tasks = summary.tasks.filter((task) => task.status === status);
    if (!tasks.length) continue;

    const group = doc.createElement('section');
    group.className = 'status-task-group';
    group.dataset.state = status;
    group.appendChild(appendTextCell(doc, 'status-task-heading', `${status} · ${tasks.length}`));

    for (const task of tasks.slice(0, 20)) {
      const row = doc.createElement('div');
      row.className = 'status-task-row';
      row.append(
        appendTextCell(doc, 'status-row-name', task.name),
        appendTextCell(doc, 'status-row-runtime', formatRuntime(task.runtimeMs)),
      );
      group.appendChild(row);
    }

    if (tasks.length > 20) {
      group.appendChild(appendTextCell(doc, 'status-more-count', `${tasks.length - 20} more`));
    }
    body.appendChild(group);
  }
}

function performanceCell(doc, label, value, meta, values) {
  const cell = doc.createElement('div');
  cell.className = 'status-performance-cell';
  cell.append(
    appendTextCell(doc, 'status-cell-label', label),
    appendTextCell(doc, 'status-cell-value', value),
    appendTextCell(doc, 'status-cell-meta', meta),
  );
  const sparkline = renderSparkline(doc, values);
  if (sparkline) cell.appendChild(sparkline);
  return cell;
}

function renderPerformance(body, doc, sample, trends) {
  resetNode(body);

  const grid = doc.createElement('div');
  grid.className = 'status-performance-grid';
  let cellCount = 0;
  const hasBasicFrameSample = Number.isFinite(sample.frame?.fps)
    && Number.isFinite(sample.frame?.renderLatencyMs);

  const systemParts = [];
  if (sample.nativeSnapshot) {
    const workspace = sample.nativeSnapshot.workspace ?? {};
    const usedSystem = finiteNumber(sample.nativeSnapshot.usedMemoryBytes);
    const totalSystem = finiteNumber(sample.nativeSnapshot.totalMemoryBytes);
    const pressure = finiteNumber(sample.nativeSnapshot.memoryPressurePercent);
    grid.appendChild(performanceCell(
      doc,
      'CPU',
      formatPercent(workspace.cpuPercent),
      `Peak ${formatPercent(peakValue(trends.cpuPercent, workspace.cpuPercent))}`,
      trends.cpuPercent.values,
    ));
    cellCount += 1;
    if (usedSystem != null && totalSystem > 0) {
      systemParts.push(`System memory ${formatMemory(usedSystem)} / ${formatMemory(totalSystem)}`);
    }
    if (pressure != null && totalSystem > 0) {
      systemParts.push(`${Math.round(pressure)}% used`);
    }
    grid.appendChild(performanceCell(
      doc,
      'Memory',
      formatMemory(workspace.memoryBytes),
      `Peak ${formatMemory(peakValue(trends.memoryBytes, workspace.memoryBytes))}`,
      trends.memoryBytes.values,
    ));
    cellCount += 1;
  }

  if (hasBasicFrameSample) {
    grid.appendChild(performanceCell(
      doc,
      'Frame rate',
      `${Math.round(sample.frame.fps)} FPS`,
      `${sample.frame.renderLatencyMs.toFixed(1)} ms${Number.isFinite(sample.frame.framePacingHz) ? ` · rAF cadence ${Math.round(sample.frame.framePacingHz)} Hz` : ''}`,
      trends.fps.values,
    ));
    cellCount += 1;
    const droppedFrames = finiteNumber(sample.frame.droppedFrames);
    grid.appendChild(performanceCell(
      doc,
      'Dropped',
      droppedFrames == null ? '--' : String(Math.round(droppedFrames)),
      droppedFrames == null ? 'Calibrating' : `Peak ${Math.round(peakValue(trends.droppedFrames, droppedFrames))} / sample`,
      trends.droppedFrames.values,
    ));
    cellCount += 1;
  }

  if (!cellCount) {
    appendEmpty(body, doc, 'No active performance metrics.');
    return;
  }

  body.appendChild(grid);
  if (hasBasicFrameSample) systemParts.push('Frame rate and drops measure the app');
  appendOptionalRowText(doc, body, 'status-context', systemParts.join(' · '));
}

function activityCell(doc, label, value, meta, values) {
  const cell = doc.createElement('div');
  cell.className = 'status-activity-cell';
  cell.append(
    appendTextCell(doc, 'status-cell-label', label),
    appendTextCell(doc, 'status-cell-value', value),
    appendTextCell(doc, 'status-cell-meta', meta),
  );
  const sparkline = renderSparkline(doc, values);
  if (sparkline) cell.appendChild(sparkline);
  return cell;
}

function renderActivity(body, doc, activity, trends, spikes, agentToolCalls) {
  resetNode(body);
  const grid = doc.createElement('div');
  grid.className = 'status-activity-grid';

  grid.append(
    activityCell(
      doc,
      'Lines',
      formatRate(activity.workspace.linesPerSecond, 'lines/s'),
      `Peak ${formatRate(peakValue(trends.outputLinesPerSecond, activity.workspace.linesPerSecond), 'lines/s')}`,
      trends.outputLinesPerSecond.values,
    ),
    activityCell(
      doc,
      'Bytes',
      formatRate(activity.workspace.bytesPerSecond, 'bytes/s'),
      `Peak ${formatRate(peakValue(trends.outputBytesPerSecond, activity.workspace.bytesPerSecond), 'bytes/s')}`,
      trends.outputBytesPerSecond.values,
    ),
    activityCell(
      doc,
      'Ops',
      formatRate(activity.workspace.operationsPerSecond, 'ops/s'),
      `Peak ${formatRate(peakValue(trends.operationsPerSecond, activity.workspace.operationsPerSecond), 'ops/s')}`,
      trends.operationsPerSecond.values,
    ),
    activityCell(
      doc,
      'Errors',
      activity.workspace.errors == null ? '--' : String(Math.round(activity.workspace.errors)),
      activity.workspace.errors == null ? 'Pending' : `Peak ${Math.round(peakValue(trends.errors, activity.workspace.errors))} / sample`,
      trends.errors.values,
    ),
  );

  if (Number.isFinite(agentToolCalls)) {
    grid.appendChild(activityCell(
      doc,
      'Agent tools',
      String(Math.round(agentToolCalls)),
      'Structured Coven events only',
      [],
    ));
  }

  body.appendChild(grid);

  const scopeNote = Number.isFinite(agentToolCalls)
    ? 'App-wide ops and errors · Workspace tool calls' : 'App-wide ops and errors';
  appendOptionalRowText(doc, body, 'status-context',
    `Terminal line breaks include tmux redraws · ${scopeNote}`);
  if (spikes.length) {
    const list = doc.createElement('div');
    list.className = 'status-spikes';
    for (const spike of spikes) {
      const row = doc.createElement('div');
      row.className = 'status-spike';
      row.textContent = `${formatTime(spike.at)} · ${metricDisplayName(spike.metric)} ${spike.severity}`;
      list.appendChild(row);
    }
    body.appendChild(list);
    return;
  }


}

function serviceRow(doc, service) {
  const row = doc.createElement('div');
  row.className = 'status-service-row';
  const refreshedAt = parseTimestamp(service.refreshedAt);
  row.append(
    appendTextCell(doc, 'status-row-name', service.name),
    appendTextCell(doc, 'status-row-state', service.status),
    appendTextCell(doc, 'status-row-runtime', service.latencyMs != null ? `${Math.round(service.latencyMs)} ms` : ''),
  );

  const showStaleAge = ['degraded', 'disconnected', 'paused', 'refreshing'].includes(service.status);
  const note = [
    `Reconnects ${service.reconnects}`,
    showStaleAge
      ? (service.staleAgeMs != null
        ? `Stale ${formatStaleAge(service.staleAgeMs)}`
        : 'Stale age unavailable')
      : '',
    refreshedAt != null
      ? `Last refresh ${formatTime(refreshedAt)}`
      : (showStaleAge ? 'Last refresh unavailable' : ''),
  ].filter(Boolean).join(' · ');
  appendOptionalRowText(doc, row, 'status-row-meta', note);
  appendOptionalRowText(doc, row, 'status-row-task', service.error ?? '');
  return row;
}

function renderConnection(body, doc, nativeHealth, covenHealth) {
  resetNode(body);

  body.append(
    serviceRow(doc, {
      name: 'Native bridge',
      status: nativeHealth.status,
      latencyMs: nativeHealth.latencyMs,
      reconnects: nativeHealth.reconnects,
      staleAgeMs: nativeHealth.staleAgeMs,
      refreshedAt: nativeHealth.lastSuccessAt,
      error: nativeHealth.error,
    }),
    serviceRow(doc, {
      name: 'Coven',
      status: covenHealth.phase,
      latencyMs: covenHealth.latencyMs,
      reconnects: covenHealth.reconnects,
      refreshedAt: covenHealth.refreshedAt,
      error: covenHealth.error,
    }),
  );
}

// Measure cached buttons before choosing overflow. Only measure mounted
// buttons again after the DOM reflects this frame's visibility decision.
function renderMetricStrip({
  doc, elements, liveSample, labels, metricDisplays, metricNodeCache, widthCache,
  currentMetricSeverity, activeTriggerMetric, preferencesState,
}) {
  const availableMetrics = new Set(['connection', 'agents', 'shells', 'tasks', 'activity']);
  if (labels.performance != null && liveSample.nativeSnapshot) {
    availableMetrics.add('performance');
  }
  if (labels.fps != null) {
    availableMetrics.add('fps');
  }

  const footerMetrics = new Set([...availableMetrics].filter((id) => !MENU_ONLY_METRICS.has(id)));
  const footerSeverity = Object.fromEntries(
    Object.entries(currentMetricSeverity).filter(([id]) => footerMetrics.has(id)),
  );
  const visiblePreference = preferencesState.value.visible.filter((id) => footerMetrics.has(id));
  const pinnedPreference = preferencesState.value.pinned.filter((id) => footerMetrics.has(id));
  const order = preferencesState.value.order;

  const buttonRecords = new Map();
  for (const id of footerMetrics) {
    const record = createMetricNode(doc, metricNodeCache, id);
    applyButtonState(
      doc,
      record,
      id,
      metricDisplays[id],
      currentMetricSeverity[id] ?? 'neutral',
      activeTriggerMetric === id,
    );
    buttonRecords.set(id, record);
    widthCache.set(id, measureWidth(record.button, widthCache.get(id) ?? METRIC_WIDTH_FALLBACKS[id] ?? 80));
  }

  const widths = {};
  for (const id of DEFAULT_METRIC_ORDER) {
    widths[id] = widthCache.get(id) ?? METRIC_WIDTH_FALLBACKS[id] ?? 80;
  }

  const availableWidth = measureWidth(elements.bar, 0);
  const fixedWidth = measureWidth(elements.trailing, measureWidth(elements.more, 60));
  const visibleMetrics = chooseVisibleMetrics({
    order,
    visible: visiblePreference,
    pinned: pinnedPreference,
    severity: footerSeverity,
    widths,
    availableWidth: elements.metrics.clientWidth || availableWidth,
    fixedWidth: elements.metrics.clientWidth ? 0 : fixedWidth,
  }).filter((id) => footerMetrics.has(id));
  const overflowed = metricCandidates(preferencesState.value, footerSeverity, footerMetrics)
    .filter((id) => !visibleMetrics.includes(id));

  const buttons = visibleMetrics.map(id => buttonRecords.get(id).button);
  const current = Array.from(elements.metrics.childNodes);
  if (buttons.length !== current.length || buttons.some((button, i) => current[i] !== button)) {
    resetNode(elements.metrics);
    for (const button of buttons) elements.metrics.appendChild(button);
  }
  for (const id of visibleMetrics) {
    widthCache.set(id, measureWidth(buttonRecords.get(id).button, widths[id]));
  }

  const overflowTone = overflowed.reduce((best, id) => maxTone(best, currentMetricSeverity[id] ?? 'neutral'), 'neutral');
  elements.more.dataset.severity = overflowTone;
  elements.more.textContent = overflowed.length ? `More ${overflowed.length}` : 'More';
  elements.more.title = overflowed.length
    ? `${overflowed.length} metrics hidden at this width`
    : 'Customize footer metrics';
  return { availableMetrics, visibleMetrics, overflowed };
}

function renderDetailPanel(panelId, elements, doc, liveSample, trends, spikes) {
  if (panelId == null) {
    resetNode(elements.detailBody);
  } else if (panelId === 'agents') {
    renderAgents(elements.detail, elements.detailBody, doc, liveSample.summary);
  } else if (panelId === 'shells') {
    renderShells(elements.detail, elements.detailBody, doc, liveSample.summary, liveSample.nativeSnapshot, liveSample.activity, liveSample.context?.activeThreadId);
  } else if (panelId === 'tasks') {
    renderTasks(elements.detailBody, doc, liveSample.summary);
  } else if (panelId === 'performance') {
    renderPerformance(elements.detailBody, doc, liveSample, trends);
  } else if (panelId === 'activity') {
    renderActivity(
      elements.detailBody,
      doc,
      liveSample.activity,
      trends,
      spikes,
      Number.isFinite(liveSample.context?.agentToolCalls) ? liveSample.context.agentToolCalls : null,
    );
  } else if (panelId === 'connection') {
    renderConnection(elements.detailBody, doc, liveSample.nativeHealth, liveSample.covenHealth);
  }
}

function renderMoreMenuState({
  target,
  body,
  doc,
  availableMetrics,
  currentMetricSeverity,
  metricDisplays,
  elements,
  overflowed,
  preferences,
  currentTriggerMetric,
}) {
  resetNode(body);
  body.setAttribute('role', 'dialog');
  body.setAttribute('aria-modal', 'false');
  body.setAttribute('aria-labelledby', 'status-more-title');

  const head = doc.createElement('div');
  head.className = 'status-more-head';
  head.id = 'status-more-title';
  head.textContent = `Status options · ${target}`;
  head.title = target;
  body.appendChild(head);

  const columns = doc.createElement('div');
  columns.className = 'status-more-columns';
  columns.setAttribute('aria-hidden', 'true');
  for (const label of ['Metric', 'Reading', 'Visible', 'Order']) {
    columns.appendChild(appendTextCell(doc, 'status-more-column', label));
  }
  body.appendChild(columns);

  for (const id of preferences.order) {
    const row = doc.createElement('div');
    row.className = 'status-more-row';
    row.dataset.metricKind = ['performance', 'fps', 'activity'].includes(id)
      ? 'telemetry'
      : 'status';

    const open = doc.createElement('button');
    open.type = 'button';
    open.className = 'status-more-item status-more-open';
    open.dataset.focusKey = `more-open:${id}`;
    open.dataset.metric = id;
    open.dataset.moreAction = 'open-metric';
    open.dataset.severity = currentMetricSeverity[id] ?? 'neutral';
    open.title = METRICS[id].tooltip;
    open.setAttribute('aria-expanded', currentTriggerMetric === id ? 'true' : 'false');
    const display = metricDisplays[id];
    const available = display?.available !== false;
    open.disabled = !available;

    const label = appendTextCell(doc, 'status-more-open-label', METRICS[id].label);
    const value = doc.createElement('span');
    value.className = 'status-more-open-value';
    if (id === 'connection') {
      setConnectionMetricValue(doc, { value }, display);
      value.className = 'status-more-open-value';
    } else {
      setPlainMetricValue(
        { value },
        available ? (display?.menuText ?? '--') : 'Unavailable',
      );
      value.className = 'status-more-open-value';
    }
    open.append(label, value);

    const toggle = doc.createElement('label');
    toggle.className = 'status-more-toggle';
    const checkbox = doc.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = id === 'connection'
      || preferences.visible.includes(id)
      || preferences.pinned.includes(id);
    checkbox.disabled = id === 'connection';
    checkbox.dataset.focusKey = `more-show:${id}`;
    checkbox.dataset.metric = id;
    checkbox.dataset.moreAction = 'toggle-visible';
    checkbox.setAttribute('aria-label', `Show ${METRICS[id].label}`);
    // A menu-only metric has no footer place to show, hide or reorder, so its
    // row keeps only the button that opens its panel; the empty cells hold the
    // columns in line with the other rows.
    const menuOnly = MENU_ONLY_METRICS.has(id);
    if (!menuOnly) {
      toggle.append(
        checkbox,
        appendTextCell(doc, 'status-more-toggle-label', 'Visible'),
      );
      toggle.querySelector('.status-more-toggle-label')?.setAttribute('aria-hidden', 'true');
    }

    const badges = [];
    if (!availableMetrics.has(id)) badges.push('unavailable');
    if (overflowed.includes(id)) badges.push('hidden by width');
    if (preferences.pinned.includes(id) && !menuOnly) badges.push('pinned');

    const controls = doc.createElement('div');
    controls.className = 'status-more-controls';
    const earlier = doc.createElement('button');
    earlier.type = 'button';
    earlier.className = 'status-more-move';
    earlier.dataset.focusKey = `more-earlier:${id}`;
    earlier.dataset.metric = id;
    earlier.dataset.moreAction = 'move-earlier';
    earlier.textContent = '↑';
    earlier.title = `Move ${METRICS[id].label} earlier`;
    earlier.setAttribute('aria-label', earlier.title);
    earlier.disabled = preferences.order.indexOf(id) <= 0;

    const later = doc.createElement('button');
    later.type = 'button';
    later.className = 'status-more-move';
    later.dataset.focusKey = `more-later:${id}`;
    later.dataset.metric = id;
    later.dataset.moreAction = 'move-later';
    later.textContent = '↓';
    later.title = `Move ${METRICS[id].label} later`;
    later.setAttribute('aria-label', later.title);
    later.disabled = preferences.order.indexOf(id) >= preferences.order.length - 1;

    if (!menuOnly) controls.append(earlier, later);
    row.append(open, toggle, controls);
    if (badges.length > 0) {
      const meta = doc.createElement('div');
      meta.className = 'status-more-meta';
      meta.textContent = badges.join(' · ');
      row.appendChild(meta);
    }
    body.appendChild(row);
  }

  elements.more.setAttribute('aria-expanded', body.hidden ? 'false' : 'true');
}

function nativeHealthView(health, sampledAt = Date.now()) {
  return {
    status: resolveNativeHealthStatus(health, sampledAt),
    reconnects: health.reconnects,
    latencyMs: health.latencyMs,
    lastSuccessAt: health.lastSuccessAt,
    staleAgeMs: staleAgeMs(health, sampledAt),
    error: health.error,
  };
}

function covenHealthView(health) {
  return {
    phase: ['idle', 'loading', 'ready', 'unavailable', 'error', 'incompatible', 'discovering'].includes(health.phase)
      ? health.phase : 'unknown',
    reconnects: health.reconnects,
    latencyMs: health.latencyMs,
    refreshedAt: health.refreshedAt,
    error: health.error,
  };
}

export function createStatusController(options = {}) {
  const source = asObject(options);
  const elementsInput = asObject(source.elements);
  const elements = {
    bar: assertElement('bar', elementsInput.bar),
    metrics: assertElement('metrics', elementsInput.metrics),
    detail: assertElement('detail', elementsInput.detail),
    detailTitle: assertElement('detailTitle', elementsInput.detailTitle),
    detailBody: assertElement('detailBody', elementsInput.detailBody),
    more: assertElement('more', elementsInput.more),
    moreMenu: assertElement('moreMenu', elementsInput.moreMenu),
    live: assertElement('live', elementsInput.live),
    alert: assertElement('alert', elementsInput.alert),
    pin: assertElement('pin', elementsInput.pin),
    copy: assertElement('copy', elementsInput.copy),
    close: assertElement('close', elementsInput.close),
    trailing: elementsInput.trailing ?? elementsInput.more?.parentElement ?? null,
  };

  const doc = source.document ?? globalThis.document;
  if (!doc || typeof doc.createElement !== 'function' || typeof doc.addEventListener !== 'function') {
    throw new TypeError('createStatusController requires a document implementation');
  }

  const ResizeObserverClass = source.ResizeObserver ?? globalThis.ResizeObserver;
  if (typeof ResizeObserverClass !== 'function') {
    throw new TypeError('createStatusController requires ResizeObserver');
  }

  const now = assertFunction('now', source.now ?? Date.now);
  const requestFrame = assertFunction('requestFrame', source.requestFrame ?? globalThis.requestAnimationFrame);
  const cancelFrame = assertFunction('cancelFrame', source.cancelFrame ?? globalThis.cancelAnimationFrame);
  const setTimer = assertFunction('setTimer', source.setTimer ?? globalThis.setTimeout);
  const clearTimer = assertFunction('clearTimer', source.clearTimer ?? globalThis.clearTimeout);
  const performanceApi = source.performance ?? globalThis.performance;
  if (!performanceApi || typeof performanceApi.now !== 'function') {
    throw new TypeError('createStatusController requires performance.now()');
  }

  const storage = resolveStorage(source.storage);
  const copyText = resolveCopyText(source.copyText);
  const fetchMetrics = assertFunction('fetchMetrics', source.fetchMetrics);
  const nativePollTimeoutMs = (() => {
    const value = finiteNumber(source.nativePollTimeoutMs);
    return value != null && value > 0 ? value : DEFAULT_NATIVE_POLL_TIMEOUT_MS;
  })();
  const getContext = assertFunction('getContext', source.getContext);
  const scopeButtons = collectScopeButtons(elementsInput);

  const preferencesState = { value: readPreferences(storage) };
  const activity = createActivityTracker();
  const frameSampler = createFrameSampler();
  const metricNodeCache = new Map();
  const widthCache = new Map();
  const trends = {
    cpuPercent: { values: [], peak: Number.NEGATIVE_INFINITY },
    memoryBytes: { values: [], peak: Number.NEGATIVE_INFINITY },
    memoryPressurePercent: { values: [], peak: Number.NEGATIVE_INFINITY },
    fps: { values: [], peak: Number.NEGATIVE_INFINITY },
    renderLatencyMs: { values: [], peak: Number.NEGATIVE_INFINITY },
    droppedFrames: { values: [], peak: Number.NEGATIVE_INFINITY },
    outputLinesPerSecond: { values: [], peak: Number.NEGATIVE_INFINITY },
    outputBytesPerSecond: { values: [], peak: Number.NEGATIVE_INFINITY },
    operationsPerSecond: { values: [], peak: Number.NEGATIVE_INFINITY },
    errors: { values: [], peak: Number.NEGATIVE_INFINITY },
  };
  const resizeObserver = new ResizeObserverClass(() => {
    if (lastSampleContext) {
      renderView();
    }
  });
  let cleanupCallbacks = [];

  function pushCleanup(callback) {
    cleanupCallbacks.push(callback);
    return callback;
  }

  function drainCleanup() {
    while (cleanupCallbacks.length) {
      const callback = cleanupCallbacks.pop();
      callback?.();
    }
  }

  function registerListener(target, type, handler, options) {
    if (!target || typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') {
      return;
    }

    target.addEventListener(type, handler, options);
    pushCleanup(() => {
      target.removeEventListener(type, handler, options);
    });
  }

  activity.lastFlushAt = now();
  seedMetricNodes(doc, elements.metrics, metricNodeCache);

  let running = false;
  let timerId = null;
  let nativeHealthTimerId = null;
  let frameId = null;
  let detailRenderFrameId = null;
  let pollInFlight = null;
  let refreshQueued = false;
  const poller = createMetricsPoller({ fetchMetrics, setTimer, clearTimer, nativePollTimeoutMs });
  let lifecycleToken = 0;
  let lastFrameFlushAt = now();
  let lastSuccessfulSnapshot = null;
  let lastActivityAt = now();
  let lastActivitySample = createEmptyActivitySample();
  let lastFrameSample = createEmptyFrameSample();
  let lastSampleContext = null;
  let lastRenderedDiagnostics = diagnosticsShell(preferencesState.value.scope);
  let lastView = null;
  let thresholdState = {};
  let currentMetricSeverity = {};
  let previousMetricSeverity = {};
  let spikes = [];
  let activeTriggerMetric = null;
  let activePanelId = null;
  let nativeHealth = {
    status: 'starting',
    reconnects: 0,
    latencyMs: null,
    lastSuccessAt: null,
    error: '',
    failureAt: [],
  };
  let covenHealth = {
    phase: 'idle',
    reconnects: 0,
    latencyMs: null,
    refreshedAt: null,
    error: '',
  };

  function clearNativeHealthTimer() {
    if (nativeHealthTimerId == null) return;
    clearTimer(nativeHealthTimerId);
    nativeHealthTimerId = null;
  }

  function scheduleNativeHealthTransition(at = now()) {
    clearNativeHealthTimer();
    if (!running) return;

    const delay = nextNativeHealthTransitionDelay(nativeHealth, at);
    if (delay == null) return;

    nativeHealthTimerId = setTimer(() => {
      nativeHealthTimerId = null;
      if (!running) return;
      render();
    }, delay);
  }

  function liveHealthSample(sample, at = now()) {
    return {
      ...sample,
      nativeHealth: nativeHealthView(nativeHealth, at),
      covenHealth: covenHealthView(covenHealth),
    };
  }

  function recordTrend(name, value) {
    const trend = trends[name];
    const next = pushTrend(trend.values, finiteNumber(value), trend.peak);
    trends[name] = { values: next.values, peak: next.peak };
    return trends[name];
  }

  function writePreferences(next) {
    preferencesState.value = savePreferences(storage, next);
    return preferencesState.value;
  }

  function effectiveScopeForContext(context) {
    const thread = Array.isArray(context?.threads)
      ? context.threads.find((candidate) => candidate?.id === context.activeThreadId)
      : null;
    const focusedAvailable = thread?.processBacked === true;
    const scopeName = preferencesState.value.scope === 'focused' && focusedAvailable
      ? 'focused'
      : 'workspace';
    return {
      focusedAvailable,
      scopeName,
      activeThreadId: focusedAvailable ? thread.id : null,
      paneName: focusedAvailable ? thread.name : null,
    };
  }

  // A single history belongs to the current selection. Invalidate before awaiting
  // native I/O, including A → B → A while the first request is still in flight.
  let scopeGeneration = 0;
  function syncScope(context, scope) {
    const previous = lastSampleContext?.scopeState;
    if (previous && nativeRequestScope(previous).key === nativeRequestScope(scope).key) {
      if (previous.focusedAvailable !== scope.focusedAvailable ||
          previous.activeThreadId !== scope.activeThreadId || previous.paneName !== scope.paneName) {
        lastSampleContext = { ...lastSampleContext, context, scopeState: scope };
        renderView();
      }
      return;
    }
    scopeGeneration += 1;
    lastSuccessfulSnapshot = null;
    for (const trend of Object.values(trends)) {
      trend.values = [];
      trend.peak = Number.NEGATIVE_INFINITY;
    }
    thresholdState = {};
    currentMetricSeverity = {};
    previousMetricSeverity = {};
    spikes = [];
    lastActivitySample = createEmptyActivitySample();
    lastSampleContext = null;
    elements.detail.scrollTop = 0;
  }

  function closeMoreMenu({ restoreFocus = false } = {}) {
    if (elements.moreMenu.hidden) return;
    elements.moreMenu.hidden = true;
    elements.more.setAttribute('aria-expanded', 'false');
    if (restoreFocus && canFocusNode(doc, elements.more)) {
      elements.more.focus();
    }
  }

  function noteActivity(at = now()) {
    const value = finiteNumber(at) ?? now();
    const wasIdle = value - lastActivityAt >= 30_000;
    lastActivityAt = value;
    // A busy PTY must not continually push the next sample into the future.
    if (running && (timerId == null || wasIdle)) schedulePoll();
  }

  function openMetric(id, fromMoreMenu = false) {
    if (!METRICS[id]) return;
    if (activeTriggerMetric === id) {
      closePanel();
      return;
    }

    elements.detail.scrollTop = 0;
    activeTriggerMetric = id;
    activePanelId = METRICS[id].panel;
    elements.detail.hidden = false;
    if (fromMoreMenu) {
      closeMoreMenu();
    }
    renderView();
    if (fromMoreMenu) {
      focusPrimaryDetailControl(doc, elements);
    }
  }

  function toggleMetric(id) {
    if (activeTriggerMetric === id) {
      closePanel();
      return;
    }
    openMetric(id);
  }

  function closePanel() {
    const restoreMetric = activeTriggerMetric;
    activeTriggerMetric = null;
    activePanelId = null;
    elements.detail.hidden = true;
    renderView();

    const trigger = restoreMetric && typeof elements.metrics.querySelector === 'function'
      ? elements.metrics.querySelector(`[data-metric="${restoreMetric}"]`)
      : null;
    if (canFocusNode(doc, trigger) && trigger.getClientRects?.().length !== 0) {
      trigger.focus();
      return;
    }
    if (typeof elements.more.focus === 'function') {
      elements.more.focus();
    }
  }

  function moveMetric(id, delta) {
    const order = [...preferencesState.value.order];
    const index = order.indexOf(id);
    if (index === -1) return;
    const target = Math.max(0, Math.min(order.length - 1, index + delta));
    if (index === target) return;

    order.splice(index, 1);
    order.splice(target, 0, id);
    writePreferences({ ...preferencesState.value, order });
    renderView();
  }

  function toggleVisibleMetric(id, visible) {
    let nextVisible = sanitizeMetricList(preferencesState.value.visible);
    let nextPinned = sanitizeMetricList(preferencesState.value.pinned);
    if (id === 'connection') {
      writePreferences({ ...preferencesState.value, visible: nextVisible, pinned: nextPinned });
      renderView();
      return;
    }

    if (visible) {
      nextVisible = [...new Set([...nextVisible, id])];
    } else {
      nextVisible = nextVisible.filter((metricId) => metricId !== id);
      nextPinned = nextPinned.filter((metricId) => metricId !== id);
    }

    writePreferences({ ...preferencesState.value, visible: nextVisible, pinned: nextPinned });
    renderView();
  }

  function togglePinnedMetric(id) {
    if (!id || !METRICS[id]) return;

    const pinned = new Set(preferencesState.value.pinned);
    const visible = sanitizeMetricList(preferencesState.value.visible);
    let announcement = '';
    if (pinned.has(id)) {
      pinned.delete(id);
      announcement = `Unpinned ${metricAnnouncementLabel(id)}`;
    } else {
      pinned.add(id);
      if (!visible.includes(id)) {
        visible.push(id);
      }
      announcement = `Pinned ${metricAnnouncementLabel(id)}`;
    }
    writePreferences({ ...preferencesState.value, visible, pinned: [...pinned] });
    renderView();
    elements.live.textContent = announcement;
    elements.alert.textContent = '';
  }

  let copyTimer = null;
  let copyGeneration = 0;
  async function copyDiagnostics() {
    const generation = ++copyGeneration;
    let copied = false;
    try {
      await copyText(formatLiveDiagnostics(lastRenderedDiagnostics));
      copied = true;
    } catch {
      // Clipboard errors can contain protected host details.
    }
    if (generation !== copyGeneration) return;
    elements.copy.textContent = copied ? 'Copied' : 'Retry copy';
    elements.live.textContent = copied ? 'Diagnostics copied' : '';
    elements.alert.textContent = copied ? '' : 'Unable to copy diagnostics: Clipboard unavailable';
    if (copyTimer != null) clearTimer(copyTimer);
    copyTimer = setTimer(() => {
      copyTimer = null;
      elements.copy.textContent = 'Copy diagnostics';
    }, 2500);
  }

  function updateNativeHealthFromSuccess(snapshot, latencyMs, sampledAt) {
    const previousStatus = resolveNativeHealthStatus(nativeHealth, sampledAt);
    const recovered = previousStatus === 'degraded' || previousStatus === 'disconnected';
    nativeHealth = {
      status: 'ready',
      samplingPhase: documentHidden(doc) ? 'paused' : null,
      reconnects: nativeHealth.reconnects + (recovered ? 1 : 0),
      latencyMs,
      lastSuccessAt: snapshot?.sampledAtMs ?? sampledAt,
      error: '',
      failureAt: [],
    };
    scheduleNativeHealthTransition(sampledAt);
  }

  function updateNativeHealthFromFailure(error, latencyMs, sampledAt, requestedWhilePaused) {
    const recent = [...nativeHealth.failureAt, sampledAt]
      .filter((at) => sampledAt - at <= FAILURE_DISCONNECTED_WINDOW_MS);
    // One late failure from before the pause does not end it. Repeated failures,
    // or a request made during the pause, are evidence of an outage.
    const stillPaused = nativeHealth.samplingPhase === 'paused' && !requestedWhilePaused &&
      nativeFailureWindows({ failureAt: recent }, sampledAt).degradedCount < FAILURE_DEGRADED_COUNT;

    nativeHealth = {
      ...nativeHealth,
      samplingPhase: stillPaused ? 'paused' : null,
      latencyMs,
      error: formatError(error),
      failureAt: recent,
    };
    nativeHealth.status = resolveNativeHealthStatus(nativeHealth, sampledAt);
    scheduleNativeHealthTransition(sampledAt);
  }

  function recordSpikes(metricSeverity, sampledAt) {
    for (const [metric, severity] of Object.entries(metricSeverity)) {
      const previous = previousMetricSeverity[metric] ?? 'neutral';
      if (severity !== 'neutral' && previous === 'neutral') {
        spikes.unshift({ metric, severity, at: sampledAt });
      }
    }
    previousMetricSeverity = { ...metricSeverity };
    spikes = spikes
      .filter((spike) => sampledAt - spike.at <= FIVE_MINUTES_MS)
      .slice(0, 20);
  }

  function processSample(rawSample) {
    const { summary } = rawSample;
    const fresh = nativeReadingStale(rawSample.nativeHealth)
      ? null : rawSample.nativeSnapshot;

    const lineHistory = trends.outputLinesPerSecond.values.slice(-30);
    const outputBaseline = median(lineHistory);
    const thresholds = evaluateSeverity({
      cpuPercent: fresh?.workspace?.cpuPercent ?? null,
      memoryPressurePercent: fresh?.memoryPressurePercent ?? null,
      fps: rawSample.frame?.fps ?? null,
      renderLatencyMs: rawSample.frame?.renderLatencyMs ?? null,
      outputLinesPerSecond: rawSample.activity?.workspace?.linesPerSecond ?? null,
      outputBaseline,
    }, thresholdState);
    thresholdState = thresholds.state;

    const tasksFailed = summary.tasks.some((task) => task.status === 'failed');
    const tasksWaiting = summary.tasks.some((task) => task.status === 'waiting');
    const metricSeverity = {
      connection: compactConnection(rawSample.nativeHealth, rawSample.covenHealth).severity,
      agents: summary.agents.some((agent) => agent.status === 'waiting') ? 'warn' : 'neutral',
      shells: 'neutral',
      tasks: tasksFailed ? 'danger' : tasksWaiting ? 'warn' : 'neutral',
      performance: maxTone(thresholds.severity.cpu, thresholds.severity.memory),
      fps: maxTone(thresholds.severity.fps, thresholds.severity.latency),
      activity: thresholds.severity.activity,
    };
    currentMetricSeverity = metricSeverity;
    recordSpikes(metricSeverity, rawSample.sampledAt);

    recordTrend('cpuPercent', fresh?.workspace?.cpuPercent);
    recordTrend('memoryBytes', fresh?.workspace?.memoryBytes);
    recordTrend('memoryPressurePercent', fresh?.memoryPressurePercent);
    recordTrend('fps', rawSample.frame?.fps);
    recordTrend('renderLatencyMs', rawSample.frame?.renderLatencyMs);
    recordTrend('droppedFrames', rawSample.frame?.droppedFrames);
    recordTrend('outputLinesPerSecond', rawSample.activity?.workspace?.linesPerSecond);
    recordTrend('outputBytesPerSecond', rawSample.activity?.workspace?.bytesPerSecond);
    recordTrend('operationsPerSecond', rawSample.activity?.workspace?.operationsPerSecond);
    recordTrend('errors', rawSample.activity?.workspace?.errors);

    lastSampleContext = {
      ...rawSample,
      outputBaseline,
      summary,
    };

    renderView();
  }

  function renderView(sample = lastSampleContext) {
    if (!sample) return null;

    const renderedAt = now();
    const liveSample = liveHealthSample(sample, renderedAt);
    const focusToken = captureFocusToken(doc, elements);
    const metricDisplays = buildMetricDisplays(liveSample);
    // Health timers and discovery can update the connection between polls.
    currentMetricSeverity.connection = metricDisplays.connection.severity;
    const labels = Object.fromEntries(
      Object.entries(metricDisplays).map(([id, display]) => [id, display?.available ? display.valueText : null]),
    );
    const { focusedAvailable, scopeName } = liveSample.scopeState ?? effectiveScopeForContext(liveSample.context ?? {});
    liveSample.scopeState = {
      focusedAvailable,
      scopeName,
      activeThreadId: liveSample.context?.activeThreadId ?? null,
    };

    const { availableMetrics, visibleMetrics, overflowed } = renderMetricStrip({
      doc, elements, liveSample, labels, metricDisplays, metricNodeCache, widthCache,
      currentMetricSeverity, activeTriggerMetric, preferencesState,
    });

    const pane = liveSample.context?.threads?.find(thread => thread.id === liveSample.context.activeThreadId);
    const focused = scopeName === 'focused';
    const target = focused ? pane?.name || 'Current pane' : 'Workspace';
    const hint = focusedAvailable ? `Inspect ${pane?.name || 'the active pane'}` : 'Select a terminal or agent to use Focused';
    for (const button of scopeButtons) {
      const scopeNameForButton = buttonScopeValue(button);
      const selected = scopeNameForButton === scopeName;
      button.disabled = scopeNameForButton === 'focused' && !focusedAvailable;
      const description = scopeNameForButton === 'focused' ? hint : 'Inspect the whole workspace';
      button.title = description;
      button.setAttribute('aria-description', description);
      button.setAttribute('aria-pressed', selected ? 'true' : 'false');
    }

    const panelId = activePanelId;
    elements.detail.hidden = panelId == null;
    const title = panelId === 'connection' ? 'Connection · App services'
      : panelId ? `${PANEL_TITLES[panelId]} · ${target}` : 'Workspace metrics';
    if (elements.detailTitle.textContent !== title) elements.detailTitle.textContent = title;
    elements.detailTitle.title = title;
    elements.detail.setAttribute('aria-labelledby', elements.detailTitle.id);
    elements.close.setAttribute('aria-label', 'Close metric details');
    elements.more.title = `${elements.more.title} · ${target}`;
    if (activeTriggerMetric && !visibleMetrics.includes(activeTriggerMetric)) {
      elements.more.setAttribute('aria-description', `Showing ${title}`);
    } else {
      elements.more.setAttribute('aria-description', elements.more.title);
    }
    elements.pin.hidden = MENU_ONLY_METRICS.has(activeTriggerMetric);
    elements.pin.disabled = activeTriggerMetric == null || elements.pin.hidden;
    const pinned = activeTriggerMetric != null && preferencesState.value.pinned.includes(activeTriggerMetric);
    elements.pin.textContent = pinned ? 'Unpin metric' : 'Pin metric';
    elements.pin.setAttribute('aria-pressed', pinned ? 'true' : 'false');

    renderDetailPanel(panelId, elements, doc, liveSample, trends, spikes);
    if (panelId && panelId !== 'connection') {
      const notes = [];
      if (!focusedAvailable) notes.push(hint);
      if (panelId === 'activity') {
        notes.push(liveSample.activity.workspace.linesPerSecond == null
          ? 'Waiting for output sample' : `Updated ${formatTime(liveSample.sampledAt)}`);
      }
      if (panelId === 'agents' || panelId === 'tasks') {
        const service = liveSample.covenHealth;
        if (['error', 'unavailable', 'incompatible'].includes(service.phase)) {
          notes.push(service.refreshedAt == null ? 'Coven session data unavailable'
            : `Coven data may be stale · Last refresh ${formatTime(service.refreshedAt)}`);
        }
      }
      if (panelId === 'performance' || panelId === 'shells') {
        const health = liveSample.nativeHealth;
        if (!liveSample.nativeSnapshot) notes.push('Process readings unavailable');
        else if (nativeReadingStale(health)) {
          notes.push(`Stale · Last reading ${formatTime(health.lastSuccessAt)}`);
        } else notes.push(`Updated ${formatTime(health.lastSuccessAt ?? liveSample.sampledAt)}`);
      }
      if (panelId === 'performance' || panelId === 'activity') {
        notes.push('Peaks since selection · Trends up to 60 samples');
      }
      appendOptionalRowText(doc, elements.detailBody, 'status-context', notes.join(' · '));
    }

    if (!elements.moreMenu.hidden) renderMoreMenuState({
      target,
      body: elements.moreMenu,
      doc,
      availableMetrics,
      currentMetricSeverity,
      metricDisplays,
      elements,
      overflowed,
      preferences: preferencesState.value,
      currentTriggerMetric: activeTriggerMetric,
    });

    const effectiveDiagnosticsScope = scopeName === 'focused' ? 'focused' : 'workspace';
    lastRenderedDiagnostics = buildDiagnostics(liveSample, effectiveDiagnosticsScope, trends);
    lastView = {
      activeMetric: activeTriggerMetric,
      activePanel: activePanelId,
      effectiveScope: effectiveDiagnosticsScope,
      visibleMetrics,
      overflowed,
      labels,
      metricSeverity: { ...currentMetricSeverity },
      diagnostics: lastRenderedDiagnostics,
    };

    restoreFocusToken(doc, elements, focusToken);
    return lastView;
  }

  function frameLoop(frameAt) {
    frameSampler.frame(frameAt);
    if (!running || documentHidden(doc)) {
      frameId = null;
      return;
    }
    frameId = requestFrame(frameLoop);
  }

  function ensureFrameLoop() {
    if (frameId != null || documentHidden(doc)) return;
    frameId = requestFrame(frameLoop);
  }

  function stopFrameLoop() {
    if (frameId == null) return;
    cancelFrame(frameId);
    frameId = null;
  }

  function schedulePoll() {
    if (!running) return;
    if (timerId != null) {
      clearTimer(timerId);
      timerId = null;
    }

    const delay = samplingDelay({
      hidden: documentHidden(doc),
      idleForMs: now() - lastActivityAt,
    });
    if (delay == null) return;

    timerId = setTimer(() => {
      timerId = null;
      refresh();
    }, delay);
  }

  async function runPoll(token, context, scopeState) {
    const generation = scopeGeneration;
    const requestScope = nativeRequestScope(scopeState);
    const startedAt = performanceApi.now();
    const requestedWhilePaused = nativeHealth.samplingPhase === 'paused';

    try {
      const result = await poller.request(requestScope.scope);
      const latencyMs = performanceApi.now() - startedAt;
      if (isStoppedNativeRequest(result)) {
        return lastView;
      }
      if (token !== lifecycleToken || !poller.isCurrent(result.generation)) {
        return lastView;
      }
      const sampledAt = now();
      const currentContext = getContext();
      const currentScopeState = effectiveScopeForContext(currentContext);
      syncScope(currentContext, currentScopeState);
      if (!lastSampleContext) render({ context: currentContext, scopeState: currentScopeState });
      const superseded = generation !== scopeGeneration
        || requestScope.key !== nativeRequestScope(currentScopeState).key;
      if (result.ok) {
        updateNativeHealthFromSuccess(result.snapshot, latencyMs, sampledAt);
        if (!superseded) lastSuccessfulSnapshot = scopedSnapshot(result.snapshot, currentScopeState);
      } else {
        updateNativeHealthFromFailure(result.error, latencyMs, sampledAt, requestedWhilePaused);
      }
      if (superseded) {
        // Snapshot applicability is scope-bound, but native bridge health is global.
        if (!documentHidden(doc)) refreshQueued = true;
        return lastView;
      }
      context = currentContext;
      scopeState = currentScopeState;
    } catch (error) {
      const latencyMs = performanceApi.now() - startedAt;
      if (token !== lifecycleToken) {
        return lastView;
      }
      updateNativeHealthFromFailure(error, latencyMs, now(), requestedWhilePaused);
    }

    if (token !== lifecycleToken) {
      return lastView;
    }

    const sampledAt = now();
    const activitySample = scopedActivity(flushActivity(activity, sampledAt), scopeState);
    const frameSample = frameSampler.flush(Math.max(1, sampledAt - lastFrameFlushAt));
    lastFrameFlushAt = sampledAt;
    lastActivitySample = activitySample;
    lastFrameSample = frameSample;

    processSample({
      sampledAt,
      context,
      summary: scopedSummary(context, scopeState, sampledAt),
      scopeState,
      nativeSnapshot: lastSuccessfulSnapshot,
      nativeHealth: nativeHealthView(nativeHealth, sampledAt),
      activity: activitySample,
      frame: frameSample,
      covenHealth: covenHealthView(covenHealth),
    });

    return lastView;
  }

  function refresh() {
    const context = getContext();
    const scopeState = effectiveScopeForContext(context);
    syncScope(context, scopeState);
    if (!lastSampleContext) render({ context, scopeState });
    if (pollInFlight) {
      refreshQueued = true;
      return pollInFlight;
    }

    const token = lifecycleToken;
    const request = runPoll(token, context, scopeState);
    const trackedRequest = request.finally(() => {
      if (pollInFlight === trackedRequest) {
        pollInFlight = null;
      }
      if (refreshQueued) {
        refreshQueued = false;
        refresh();
        return;
      }
      if (running && token === lifecycleToken) {
        schedulePoll();
      }
    });
    pollInFlight = trackedRequest;

    return pollInFlight;
  }

  function handleVisibilityChange() {
    if (documentHidden(doc)) {
      // Drop automatic work from before suspension. Explicit requests made
      // while hidden can still queue, and returning always requests fresh data.
      refreshQueued = false;
      const status = resolveNativeHealthStatus(nativeHealth, now());
      if (['ready', 'refreshing', 'paused'].includes(status)) {
        nativeHealth.samplingPhase = 'paused';
        nativeHealth.resumedAt = null;
      }
      if (timerId != null) {
        clearTimer(timerId);
        timerId = null;
      }
      stopFrameLoop();
      return;
    }

    if (nativeHealth.samplingPhase === 'paused') {
      nativeHealth.samplingPhase = 'refreshing';
      nativeHealth.resumedAt = now();
      scheduleNativeHealthTransition();
      if (lastSampleContext) renderView();
    }
    noteActivity();
    ensureFrameLoop();
    refresh();
  }

  function handleKeydown(event) {
    noteActivity();
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === 'Escape' && !elements.moreMenu.hidden) {
      event.preventDefault();
      closeMoreMenu({ restoreFocus: true });
      return;
    }
    if (event.key === 'Escape' && activeTriggerMetric) {
      // Leave terminal, editor and composer Escape handling to their owners.
      if (event.target && event.target !== doc && !captureFocusToken(doc, elements)) return;
      event.preventDefault();
      closePanel();
      return;
    }
  }

  function handleDetailScroll() {
    if (detailRenderFrameId != null ||
        (activePanelId !== 'agents' && activePanelId !== 'shells')) return;
    detailRenderFrameId = requestFrame(() => {
      detailRenderFrameId = null;
      if (lastSampleContext) renderView();
    });
  }

  function handleMetricsClick(event) {
    noteActivity();
    const trigger = findMatchingNode(
      event?.target,
      elements.metrics,
      (node) => typeof node?.dataset?.metric === 'string' && METRICS[node.dataset.metric],
    );
    if (!trigger) return;
    // WebKit pointer clicks can leave focus on the page, outside the footer's Escape handler.
    trigger.focus({ preventScroll: true });
    toggleMetric(trigger.dataset.metric);
  }

  function handleMoreClick() {
    elements.more.focus({ preventScroll: true });
    noteActivity();
    const willOpen = elements.moreMenu.hidden;
    elements.moreMenu.hidden = !willOpen;
    elements.more.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) {
      renderView();
    }
  }

  function handleMoreMenuClick(event) {
    noteActivity();
    const control = findMatchingNode(
      event?.target,
      elements.moreMenu,
      (node) => typeof node?.dataset?.moreAction === 'string',
    );
    if (!control) return;

    const id = control.dataset.metric;
    if (!id || !METRICS[id]) return;

    if (control.dataset.moreAction === 'open-metric') {
      openMetric(id, true);
      return;
    }
    control.focus({ preventScroll: true });
    if (control.dataset.moreAction === 'move-earlier') {
      moveMetric(id, -1);
      return;
    }
    if (control.dataset.moreAction === 'move-later') {
      moveMetric(id, 1);
    }
  }

  function handleMoreMenuChange(event) {
    noteActivity();
    const control = findMatchingNode(
      event?.target,
      elements.moreMenu,
      (node) => node?.dataset?.moreAction === 'toggle-visible',
    );
    if (!control) return;

    const id = control.dataset.metric;
    if (!id || !METRICS[id]) return;
    control.focus({ preventScroll: true });
    toggleVisibleMetric(id, control.checked === true);
  }

  function handlePinClick() {
    elements.pin.focus({ preventScroll: true });
    noteActivity();
    togglePinnedMetric(activeTriggerMetric);
  }

  function handleCopyClick() {
    elements.copy.focus({ preventScroll: true });
    noteActivity();
    void copyDiagnostics();
  }

  function handleCloseClick() {
    noteActivity();
    closePanel();
  }

  function handleScopeClick(event) {
    const button = event?.currentTarget ?? event?.target;
    button?.focus?.({ preventScroll: true });
    const scopeName = buttonScopeValue(button);
    setScope(scopeName);
  }

  function notePtyData(threadId, bytes, at = now()) {
    const payload = coerceBytes(bytes);
    if (typeof threadId !== 'string' || !payload) return;
    notePtyChunk(activity, threadId, payload, at);
    noteActivity(at);
  }

  function noteOperation(nameOrRecord, maybeDurationOrOk, maybeOk) {
    let name = '';
    let ok = true;

    if (nameOrRecord && typeof nameOrRecord === 'object') {
      name = nameOrRecord.name ?? nameOrRecord.command ?? '';
      ok = nameOrRecord.ok !== false;
    } else {
      name = typeof nameOrRecord === 'string' ? nameOrRecord : '';
      if (typeof maybeOk === 'boolean') ok = maybeOk;
      else if (typeof maybeDurationOrOk === 'boolean') ok = maybeDurationOrOk;
    }

    if (name === 'workspace_metrics') return;

    noteOperationMetric(activity, ok);
    noteActivity();
  }

  function noteCovenSample(sample = {}) {
    const input = asObject(sample);
    const phase = typeof input.phase === 'string'
      ? input.phase
      : typeof input.status === 'string'
        ? input.status
        : 'idle';
    const recovered = covenHealth.phase !== 'ready' && covenHealth.phase !== 'idle' && phase === 'ready';
    const nextRefreshedAt = parseTimestamp(input.refreshedAt ?? input.sampledAt ?? input.updatedAt);
    const hasError = hasOwn(input, 'formattedError') || hasOwn(input, 'error');
    const failurePhase = phase === 'error' || phase === 'unavailable' || phase === 'incompatible';
    covenHealth = {
      phase,
      reconnects: covenHealth.reconnects + (recovered ? 1 : 0),
      latencyMs: finiteNumber(input.latencyMs),
      refreshedAt: phase === 'ready'
        ? (nextRefreshedAt ?? now())
        : covenHealth.refreshedAt,
      error: phase === 'ready'
        ? ''
        : (failurePhase && hasError)
          ? formatError(input.formattedError ?? input.error)
          : covenHealth.error,
    };

    if (lastSampleContext) {
      lastSampleContext = {
        ...lastSampleContext,
        covenHealth: covenHealthView(covenHealth),
      };
      renderView();
    }
  }

  function setScope(scopeName) {
    const normalizedScope = scopeName === 'focused' ? 'focused' : 'workspace';
    writePreferences({ ...preferencesState.value, scope: normalizedScope });
    noteActivity();
    return refresh();
  }

  function render(sample) {
    if (sample) {
      // A selection update supplies context without sampling any measurements.
      const contextOnly = sample.context && !sample.nativeSnapshot && !sample.activity && !sample.frame;
      const sampledAt = finiteNumber(sample.sampledAt)
        ?? (contextOnly ? lastSampleContext?.sampledAt : null) ?? now();
      const context = sample.context ?? getContext();
      const scopeState = sample.scopeState ?? effectiveScopeForContext(context);
      syncScope(context, scopeState);
      if (Object.prototype.hasOwnProperty.call(sample, 'nativeSnapshot')) {
        lastSuccessfulSnapshot = scopedSnapshot(sample.nativeSnapshot, scopeState);
      }
      if (sample.nativeHealth) {
        nativeHealth = mergeNativeHealthState(nativeHealth, sample.nativeHealth);
      }
      if (sample.covenHealth) {
        covenHealth = mergeCovenHealthState(covenHealth, sample.covenHealth);
      }
      lastSampleContext = {
        sampledAt,
        context,
        summary: scopeState.scopeName === 'focused' || !sample.summary
          ? scopedSummary(context, scopeState, sampledAt) : sample.summary,
        scopeState,
        nativeSnapshot: lastSuccessfulSnapshot,
        nativeHealth: nativeHealthView(nativeHealth, sampledAt),
        activity: sample.activity ? scopedActivity(sample.activity, scopeState) : lastActivitySample,
        frame: sample.frame ?? lastFrameSample,
        covenHealth: covenHealthView(covenHealth),
      };
    } else if (!lastSampleContext) {
      const sampledAt = now();
      const context = getContext();
      return render({ sampledAt, context });
    }

    scheduleNativeHealthTransition();
    return renderView(lastSampleContext);
  }

  function start() {
    if (running) return controller;
    drainCleanup();
    running = true;
    lifecycleToken += 1;
    registerListener(doc, 'visibilitychange', handleVisibilityChange);
    registerListener(doc, 'keydown', handleKeydown);
    registerListener(elements.metrics, 'click', handleMetricsClick);
    registerListener(elements.more, 'click', handleMoreClick);
    registerListener(elements.moreMenu, 'click', handleMoreMenuClick);
    registerListener(elements.moreMenu, 'change', handleMoreMenuChange);
    registerListener(elements.pin, 'click', handlePinClick);
    registerListener(elements.copy, 'click', handleCopyClick);
    registerListener(elements.close, 'click', handleCloseClick);
    registerListener(elements.detail, 'scroll', handleDetailScroll);
    for (const button of scopeButtons) {
      registerListener(button, 'click', handleScopeClick);
    }
    resizeObserver.observe(elements.bar);
    pushCleanup(() => resizeObserver.disconnect());
    ensureFrameLoop();
    scheduleNativeHealthTransition();
    handleVisibilityChange();
    return controller;
  }

  function stop() {
    copyGeneration += 1;
    elements.copy.textContent = 'Copy diagnostics';
    if (copyTimer != null) clearTimer(copyTimer);
    copyTimer = null;
    if (!running
      && !cleanupCallbacks.length
      && timerId == null
      && nativeHealthTimerId == null
      && !poller.hasPending()
      && frameId == null) {
      return controller;
    }
    running = false;
    lifecycleToken += 1;
    refreshQueued = false;
    pollInFlight = null;
    clearNativeHealthTimer();
    poller.cancelAll();
    if (timerId != null) {
      clearTimer(timerId);
      timerId = null;
    }
    stopFrameLoop();
    if (detailRenderFrameId != null) {
      cancelFrame(detailRenderFrameId);
      detailRenderFrameId = null;
    }
    drainCleanup();
    return controller;
  }

  const controller = {
    start,
    stop,
    refresh,
    noteActivity,
    notePtyData,
    noteOperation,
    noteCovenSample,
    setScope,
    toggleMetric,
    closePanel,
    render,
  };

  return controller;
}
