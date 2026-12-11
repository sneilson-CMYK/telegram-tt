// TEMP DEBUG (black video tiles): while a group call runs, posts a technical snapshot of it to a local receiver
// every few seconds. Carries states, counters and numeric ids only. To be removed once the cause is found.
// Only a build made with `CALL_DEBUG=1` reports anything: otherwise every function here returns right away.
import { IS_CALL_DEBUG_ENABLED } from '../../../config';

const REPORT_URL = 'http://127.0.0.1:8799/';
const REPORT_INTERVAL = 10000;
const MAX_EVENTS = 200;
const MAX_EVENT_DATA_LENGTH = 700;

let events: object[] = [];
let reportInterval: number | undefined;
let callStartedAt = 0;
let layoutInfo: object | undefined;

// What the call window last worked out about its tiles
export function debugSetCallLayoutInfo(info: object) {
  if (!IS_CALL_DEBUG_ENABLED) return;

  layoutInfo = { at: Date.now(), ...info };
}

export function debugGetCallLayoutInfo() {
  if (!IS_CALL_DEBUG_ENABLED) return undefined;

  return layoutInfo;
}

let counters: Record<string, number> = {};

// Counts how often something happens between two reports
export function debugCallCount(name: string) {
  if (!IS_CALL_DEBUG_ENABLED) return;

  counters[name] = (counters[name] || 0) + 1;
}

let uiInfo: object | undefined;

// What the call window knows about the participants' videos
export function debugSetCallUiInfo(info: object) {
  if (!IS_CALL_DEBUG_ENABLED) return;

  uiInfo = info;
}

export function debugGetCallUiInfo() {
  if (!IS_CALL_DEBUG_ENABLED) return undefined;

  return uiInfo;
}

export function debugCallEvent(message: string, data?: object) {
  if (!IS_CALL_DEBUG_ENABLED) return;

  let details: string | undefined;
  if (data) {
    try {
      details = JSON.stringify(data).slice(0, MAX_EVENT_DATA_LENGTH);
    } catch (err) {
      details = 'unserializable';
    }
  }

  events.push({ at: Date.now(), message, details });
  if (events.length > MAX_EVENTS) events.shift();
}

export function startDebugCallReports(buildSnapshot: () => Promise<object | undefined>) {
  if (!IS_CALL_DEBUG_ENABLED) return;

  stopDebugCallReports();
  callStartedAt = Date.now();

  const report = async () => {
    let snapshot: object | undefined;
    try {
      snapshot = await buildSnapshot();
    } catch (err) {
      snapshot = { snapshotError: err instanceof Error ? err.message : String(err) };
    }

    sendDebugCallReport({ snapshot });
  };

  reportInterval = window.setInterval(report, REPORT_INTERVAL);
}

export function stopDebugCallReports() {
  if (!IS_CALL_DEBUG_ENABLED || reportInterval === undefined) return;

  window.clearInterval(reportInterval);
  reportInterval = undefined;
  sendDebugCallReport({ isLast: true });
}

function sendDebugCallReport(data: object) {
  const body = JSON.stringify({
    at: Date.now(),
    kind: 'groupCall',
    callAge: Math.round((Date.now() - callStartedAt) / 1000),
    ...data,
    counters,
    events,
  });
  events = [];
  counters = {};
  fetch(REPORT_URL, { method: 'POST', mode: 'no-cors', body }).catch(() => undefined);
}
