'use strict';

// Keeps news to the pages from coming too often. Nothing here imports `vscode`.

/** Runs `run` at once, or `gap` after the last time: calls in between become one, and none is lost. */
function throttle(run, gap) {
  let timer;
  let last = 0;
  let isDisposed = false;
  const call = () => {
    if (timer || isDisposed) return;
    timer = setTimeout(() => {
      timer = undefined;
      last = Date.now();
      run();
    }, Math.max(0, last + gap - Date.now()));
    timer.unref?.();
  };
  call.dispose = () => {
    isDisposed = true;
    clearTimeout(timer);
  };
  return call;
}

module.exports = throttle;
