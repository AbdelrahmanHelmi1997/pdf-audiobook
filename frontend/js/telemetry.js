// Privacy-friendly counts and error reports (see backend/observe.py and privacy.html).
// An event is just a name; the server adds one to today's total. No cookies, no ids,
// nothing about the book or the person.

function send(path, data) {
  try {
    const body = new Blob([JSON.stringify(data)], { type: "application/json" });
    if (!navigator.sendBeacon?.(path, body)) fetch(path, { method: "POST", body, keepalive: true }).catch(() => {});
  } catch {
    // counting is never worth an error
  }
}

const counted = new Set();
// Counts an event, at most once per page view (so one person reading doesn't count twice).
export function track(name) {
  if (counted.has(name)) return;
  counted.add(name);
  send("api/event", { name });
}

// Browser errors, so problems in the field can be fixed. Only the message, file and line.
let reported = 0;
function report(message, source = "", line = 0) {
  if (reported++ >= 5) return; // a page that keeps failing shouldn't flood the log
  send("api/client-error", { message: String(message).slice(0, 500), source: String(source).slice(0, 300), line: Number(line) || 0 });
}

addEventListener("error", (event) => {
  if (event.message) report(event.message, event.filename, event.lineno);
});
addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  report(reason?.message || String(reason), reason?.fileName || "", reason?.lineNumber || 0);
});
