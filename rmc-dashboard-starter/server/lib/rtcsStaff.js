// RTCS staff login. Drop this file in unchanged, then wire three call sites
// (see the header below). When RTCS_STAFF_PASSWORD is unset or empty, every
// function behaves as if the module were not installed.
//
// Wire-up:
//   1. Sign-in. If the posted username is "rtcs" and staff login is enabled,
//      accept only RTCS_STAFF_PASSWORD and set the existing session cookie to
//      the returned token. Any other username — including a blank one — keeps
//      the dashboard's existing login, unchanged.
//   2. Session check. A request is signed in when it carries the existing
//      owner cookie OR isStaffSession(cookie, sessionSalt) is true. Use the
//      dashboard's current SESSION_SALT. Do not add a new salt or cookie name,
//      and do not change how the owner token is derived.
//   3. Secondary locks. Wherever a tab, admin, or owner password is checked,
//      treat a staff session as already unlocked. Do not prompt. For a lock
//      that lives only in the browser, inject a boolean (and nothing else)
//      into the page when isStaffSession is true, and skip that prompt.
//
// The staff token is a hash of the session salt and the staff password. It is
// not the owner token, so existing sessions stay valid. The password is never
// logged, stored, or returned. Compare it only through constantTimeEqual.
//
// Failed staff attempts are limited to STAFF_FAILURE_LIMIT per
// STAFF_FAILURE_WINDOW_MS per caller-supplied key (use the request IP). Owner
// sign-in is not counted.

import crypto from "crypto";

export const STAFF_USERNAME = "rtcs";
export const STAFF_FAILURE_LIMIT = 8;
export const STAFF_FAILURE_WINDOW_MS = 15 * 60 * 1000;

const failures = new Map();

export function staffPassword() {
  const value = process.env.RTCS_STAFF_PASSWORD;
  return typeof value === "string" ? value : "";
}

export function staffLoginEnabled() {
  return staffPassword().length > 0;
}

export function isStaffUsername(username) {
  return String(username ?? "").trim().toLowerCase() === STAFF_USERNAME;
}

// Hash both sides so different lengths still take the same compare path.
export function constantTimeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a), "utf8").digest();
  const hb = crypto.createHash("sha256").update(String(b), "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function staffSessionToken(sessionSalt) {
  const password = staffPassword();
  if (!password) return "";
  return crypto
    .createHash("sha256")
    .update(String(sessionSalt) + "\0rtcs-staff\0" + password, "utf8")
    .digest("hex");
}

export function isStaffSession(cookieValue, sessionSalt) {
  const token = staffSessionToken(sessionSalt);
  if (!token || cookieValue == null || cookieValue === "") return false;
  return constantTimeEqual(cookieValue, token);
}

function failureRow(key) {
  const id = String(key ?? "");
  const row = failures.get(id);
  if (!row) return { id, row: null };
  if (Date.now() >= row.resetAt) {
    failures.delete(id);
    return { id, row: null };
  }
  return { id, row };
}

export function staffAttemptsLimited(key) {
  return (failureRow(key).row?.count ?? 0) >= STAFF_FAILURE_LIMIT;
}

export function recordStaffFailure(key) {
  const { id, row } = failureRow(key);
  if (!row) {
    failures.set(id, { count: 1, resetAt: Date.now() + STAFF_FAILURE_WINDOW_MS });
    return;
  }
  row.count += 1;
}

export function clearStaffFailures(key) {
  failures.delete(String(key ?? ""));
}

export function resetStaffFailures() {
  failures.clear();
}

// Only call this with the raw posted username and password. Do not log either.
// status "disabled" means the caller must continue with the existing login.
// status "reject" must not fall through to the owner password.
export function authenticateStaff(username, password, sessionSalt, rateKey) {
  if (!isStaffUsername(username) || !staffLoginEnabled()) {
    return { status: "disabled" };
  }
  const provided = String(password ?? "");
  if (staffAttemptsLimited(rateKey)) {
    constantTimeEqual(provided, staffPassword());
    return { status: "limited" };
  }
  if (constantTimeEqual(provided, staffPassword())) {
    clearStaffFailures(rateKey);
    return { status: "ok", token: staffSessionToken(sessionSalt) };
  }
  recordStaffFailure(rateKey);
  return { status: "reject" };
}
