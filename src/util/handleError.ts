import { DEBUG, IS_CALL_DEBUG_ENABLED } from '../config';
import { isCurrentTabMaster } from './establishMultitabRole';
import { throttle } from './schedulers';

const DEBUG_ALERT_MSG = 'Shoot!\nSomething went wrong, please see the error details in Dev Tools Console.';
// Off in this local copy: an alert stops the whole page until it is closed, a running call included.
// With the call diagnostics built in (`CALL_DEBUG=1`), errors are written to their local log instead.
const ARE_ERROR_ALERTS_ENABLED = false;
// TEMP DEBUG: the local receiver of the call diagnostics (call-debug-receiver.py)
const ERROR_REPORT_URL = 'http://127.0.0.1:8799/';
const MAX_REPORTED_MESSAGE_LENGTH = 300;
const MAX_REPORTED_STACK_LINES = 25;

let showError = true;
let error: Error | undefined;

window.addEventListener('error', handleErrorEvent);
window.addEventListener('unhandledrejection', handleErrorEvent);

if (DEBUG && ARE_ERROR_ALERTS_ENABLED) {
  window.addEventListener('focus', () => {
    if (!isCurrentTabMaster()) {
      return;
    }
    showError = true;
    if (error) {
      window.alert(getErrorMessage(error));
      error = undefined;
    }
  });
  window.addEventListener('blur', () => {
    if (!isCurrentTabMaster()) {
      return;
    }
    showError = false;
  });
}

const throttleError = throttle((err) => {
  if (showError) {
    window.alert(getErrorMessage(err));
  } else {
    error = err;
  }
}, 1500);

export function handleError(err: Error) {
  // eslint-disable-next-line no-console
  console.error(err);
  reportErrorLocally(err);
  if (DEBUG && ARE_ERROR_ALERTS_ENABLED) {
    throttleError(err);
  }
}

// TEMP DEBUG: only the error text and the code locations it came through, no message or chat data
function reportErrorLocally(err: Error) {
  if (!IS_CALL_DEBUG_ENABLED) return;

  try {
    const message = String(err?.message || err).slice(0, MAX_REPORTED_MESSAGE_LENGTH);
    const stack = typeof err?.stack === 'string'
      ? err.stack.split('\n').slice(1, MAX_REPORTED_STACK_LINES + 1).map((line) => line.trim())
      : undefined;

    fetch(ERROR_REPORT_URL, {
      method: 'POST',
      mode: 'no-cors',
      body: JSON.stringify({
        at: Date.now(), kind: 'error', message, stack,
      }),
    }).catch(() => undefined);
  } catch {
    // Reporting must never fail the caller
  }
}

function handleErrorEvent(e: ErrorEvent | PromiseRejectionEvent) {
  if (e instanceof ErrorEvent) {
    // https://stackoverflow.com/questions/49384120/resizeobserver-loop-limit-exceeded
    if (e.message === 'ResizeObserver loop limit exceeded') {
      return;
    }

    // Flood wait errors
    if (e.message.includes('A wait of')) {
      return;
    }
  }

  e.preventDefault();
  handleError(e instanceof ErrorEvent ? (e.error || e.message) : e.reason);
}

function getErrorMessage(err: Error) {
  return `${DEBUG_ALERT_MSG}\n\n${(err?.message) || err}\n${err?.stack}`;
}
