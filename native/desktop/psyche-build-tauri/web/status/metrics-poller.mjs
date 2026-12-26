const STOP_POLL_SENTINEL = Symbol('status-controller-stop-poll');

function createNativePollTimeoutError(timeoutMs) {
  const seconds = timeoutMs % 1000 === 0
    ? `${Math.round(timeoutMs / 1000)}s`
    : `${timeoutMs}ms`;
  const error = new Error(`Native metrics timed out after ${seconds}`);
  error.name = 'NativeMetricsTimeoutError';
  return error;
}

export function isStoppedNativeRequest(result) {
  return result?.cancelled === true && result.error === STOP_POLL_SENTINEL;
}

// Each controller owns an independent queue. Stopping it immediately settles
// pending requests, even when a native invocation never returns.
export function createMetricsPoller({ fetchMetrics, setTimer, clearTimer, nativePollTimeoutMs }) {
  let nativePollGeneration = 0;
  const nativeRequestCancels = new Set();

  function requestNativeMetrics(requestedScope) {
    const generation = nativePollGeneration + 1;
    nativePollGeneration = generation;

    return new Promise((resolve) => {
      let settled = false;
      let timeoutId = null;
      let cancelRequest = null;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        if (timeoutId != null) {
          clearTimer(timeoutId);
          timeoutId = null;
        }
        if (cancelRequest) {
          nativeRequestCancels.delete(cancelRequest);
          cancelRequest = null;
        }
        resolve({ generation, ...result });
      };

      cancelRequest = () => {
        settle({
          ok: false,
          cancelled: true,
          error: STOP_POLL_SENTINEL,
        });
      };
      nativeRequestCancels.add(cancelRequest);

      // Tauri invoke is not cancellable, so a timed-out generation may still
      // settle later. Only the first settlement for this generation is allowed
      // to reach the controller; late results are ignored.
      Promise.resolve()
        .then(() => fetchMetrics(requestedScope))
        .then(
          (snapshot) => settle({ ok: true, snapshot }),
          (error) => settle({ ok: false, error }),
        );

      timeoutId = setTimer(() => {
        settle({
          ok: false,
          error: createNativePollTimeoutError(nativePollTimeoutMs),
          timedOut: true,
        });
      }, nativePollTimeoutMs);
    });
  }

  return {
    request: requestNativeMetrics,
    isCurrent: generation => generation === nativePollGeneration,
    hasPending: () => nativeRequestCancels.size > 0,
    cancelAll() {
      for (const cancelRequest of [...nativeRequestCancels]) cancelRequest();
    },
  };
}
