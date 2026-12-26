export function browserUrlsMatch(left, right) {
  if (!left || !right) return left === right;
  try { return new URL(String(left)).href === new URL(String(right)).href; }
  catch (_) { return String(left) === String(right); }
}

export function browserUrlsShareOrigin(left, right) {
  if (!left || !right) return false;
  try {
    var leftUrl = new URL(String(left));
    var rightUrl = new URL(String(right));
    return leftUrl.origin !== "null" && leftUrl.origin === rightUrl.origin;
  } catch (_) {
    return false;
  }
}

// A native same-document event can arrive after back/forward. Prefer the
// nearest matching entry behind the cursor, then search the forward entries.
// Only truncate forward history once the previous location is established.
export function recordBrowserHistoryUrl(tab, url, previousUrl) {
  if (!tab || !url) return;
  var history = Array.isArray(tab.history)
    ? tab.history.filter(Boolean).map(function (entry) { return String(entry); })
    : [];
  var currentIndex = Number.isInteger(tab.historyIndex)
    ? tab.historyIndex
    : history.length - 1;
  currentIndex = Math.max(-1, Math.min(currentIndex, history.length - 1));
  var fallbackCurrentUrl = previousUrl ? String(previousUrl) : null;
  if (fallbackCurrentUrl) {
    var matchingIndex = -1;
    var backwardStart = Math.min(currentIndex, history.length - 1);
    for (var i = backwardStart; i >= 0; i--) {
      if (browserUrlsMatch(history[i], fallbackCurrentUrl)) {
        matchingIndex = i;
        break;
      }
    }
    if (matchingIndex === -1) {
      for (var j = history.length - 1; j > backwardStart; j--) {
        if (browserUrlsMatch(history[j], fallbackCurrentUrl)) {
          matchingIndex = j;
          break;
        }
      }
    }
    if (matchingIndex >= 0) currentIndex = matchingIndex;
  }
  history = history.slice(0, currentIndex + 1);
  var currentUrl = currentIndex >= 0 ? history[currentIndex] : null;
  if (fallbackCurrentUrl &&
      (!currentUrl || !browserUrlsMatch(currentUrl, fallbackCurrentUrl))) {
    history.push(fallbackCurrentUrl);
    currentIndex = history.length - 1;
    currentUrl = history[currentIndex];
  }
  if (currentUrl && browserUrlsMatch(currentUrl, url)) {
    tab.history = history;
    tab.historyIndex = currentIndex;
    return;
  }
  history.push(String(url));
  tab.history = history;
  tab.historyIndex = history.length - 1;
}

export function normaliseBrowserEventTitle(title) {
  if (title == null) return "";
  var trimmed = String(title).trim();
  return trimmed ? trimmed.slice(0, 512) : "";
}

export function browserNativeUrl(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    var parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" ||
        parsed.href === "about:blank") return parsed.href;
  } catch (_) {}
  return null;
}

// The caller needs this navigation's result. A successor only waits for its
// settlement, and must still run if the previous navigation rejected.
export function queueBrowserNavigation(lifecycle, runNavigation) {
  const operation = { id: lifecycle.operationGeneration + 1, promise: null };
  lifecycle.operationGeneration = operation.id;
  const navigation = lifecycle.navigationTail
    ? lifecycle.navigationTail.then(runNavigation, runNavigation)
    : runNavigation();
  function settle() {
    if (lifecycle.pendingOperation === operation) lifecycle.pendingOperation = null;
  }
  operation.promise = navigation.then(settle, settle);
  lifecycle.pendingOperation = operation;
  lifecycle.navigationTail = operation.promise;
  return navigation;
}
