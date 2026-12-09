// Staff sign-in, against the real Express app. Env is set before the server
// loads. The database is a temp file and is removed at the end.
//
//   node scripts/rtcs-staff-test.mjs
//
// Covers: password set / unset / wrong, constant-time helper, existing
// dashboard cookie and password-only login, CEO View, Team Performance, and
// owner-gated routes, sync, and the separate owner login staying valid.
// Runs every check, then exits non-zero if any failed.

import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rtcs-staff-"));
const SESSION_SALT = "rmc-dashboard-session-v1";
const COOKIE_NAME = "rmc_auth";
const OWNER_COOKIE = "rmc_owner";
const DASHBOARD_PASSWORD = "dashboard-password-test-value";
const OWNER_PASSWORD = "owner-password-test-value";
const STAFF_PASSWORD = "staff-password-test-value";
const CEO_PASSWORD = "ceo-password-test-value";
const SECRETS = [DASHBOARD_PASSWORD, OWNER_PASSWORD, STAFF_PASSWORD, CEO_PASSWORD];

process.env.RMC_TEST_MODE = "1";
process.env.NODE_ENV = "test";
process.env.DASHBOARD_NO_LISTEN = "1";
process.env.RMC_DB_PATH = path.join(tmp, "dashboard.db");
process.env.DASHBOARD_PASSWORD = DASHBOARD_PASSWORD;
process.env.OWNER_PASSWORD = OWNER_PASSWORD;
process.env.CEO_PASSWORD = CEO_PASSWORD;
process.env.RTCS_STAFF_PASSWORD = STAFF_PASSWORD;
process.env.APPFOLIO_DOMAIN = "";
process.env.APPFOLIO_CLIENT_ID = "";
process.env.APPFOLIO_CLIENT_SECRET = "";
process.env.GOOGLE_SERVICE_ACCOUNT_FILE = "";
process.env.PORT = "0";

const leaks = [];
for (const method of ["log", "info", "warn", "error", "debug"]) {
  const orig = console[method].bind(console);
  console[method] = (...args) => {
    const text = args.map((a) => {
      if (typeof a === "string") return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(" ");
    if (SECRETS.some((secret) => text.includes(secret))) leaks.push(method);
    orig(...args);
  };
}

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log("  ok  " + name);
  } else {
    failed++;
    console.error("  FAIL " + name + (extra ? " — " + extra : ""));
  }
}

function dashboardToken() {
  return crypto.createHmac("sha256", DASHBOARD_PASSWORD).update(SESSION_SALT).digest("hex");
}

function request(port, { method = "GET", path: reqPath = "/", body = null, cookie = "" } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: reqPath,
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function setCookieList(res) {
  const raw = res.headers["set-cookie"];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

function cookiePair(res, name = COOKIE_NAME) {
  const line = setCookieList(res).find((c) => c.startsWith(name + "="));
  return line ? line.split(";")[0] : "";
}

const staff = await import("../server/lib/rtcsStaff.js");

check("enabled when the env var is set", staff.staffLoginEnabled());
{
  const token = staff.staffSessionToken(SESSION_SALT);
  check("token is stable and not the dashboard token", token && token === staff.staffSessionToken(SESSION_SALT) && token !== dashboardToken());
  check("staff cookie matches that token", staff.isStaffSession(token, SESSION_SALT));
  check("dashboard cookie is not a staff session", !staff.isStaffSession(dashboardToken(), SESSION_SALT));
  check("equal strings match", staff.constantTimeEqual("abc", "abc"));
  check("different lengths do not match", !staff.constantTimeEqual("a", "abcdef"));
  check("different values do not match", !staff.constantTimeEqual(STAFF_PASSWORD, DASHBOARD_PASSWORD));
}

{
  const ok = staff.authenticateStaff("  RTCS ", STAFF_PASSWORD, SESSION_SALT, "unit-ok");
  check("username rtcs is case-insensitive and trimmed", ok.status === "ok" && ok.token === staff.staffSessionToken(SESSION_SALT));
  const wrong = staff.authenticateStaff("rtcs", STAFF_PASSWORD + " ", SESSION_SALT, "unit-wrong");
  check("password is not trimmed and a mismatch is rejected", wrong.status === "reject");
  const other = staff.authenticateStaff("dashboard", STAFF_PASSWORD, SESSION_SALT, "unit-other");
  check("any other username leaves the existing login in charge", other.status === "disabled");
  const blank = staff.authenticateStaff("", STAFF_PASSWORD, SESSION_SALT, "unit-blank");
  check("blank username leaves the existing login in charge", blank.status === "disabled");
}

{
  const key = "unit-limit";
  let last = null;
  for (let i = 0; i < staff.STAFF_FAILURE_LIMIT; i++) {
    last = staff.authenticateStaff("rtcs", "nope", SESSION_SALT, key);
  }
  check("failures under the limit are rejects", last && last.status === "reject");
  const limited = staff.authenticateStaff("rtcs", STAFF_PASSWORD, SESSION_SALT, key);
  check("the next attempt is limited even with the right password", limited.status === "limited");
  staff.resetStaffFailures();
}

{
  const prev = process.env.RTCS_STAFF_PASSWORD;
  process.env.RTCS_STAFF_PASSWORD = "";
  check("empty env disables staff login", !staff.staffLoginEnabled());
  check("empty env does not mint a token", staff.staffSessionToken(SESSION_SALT) === "");
  check("empty env ignores the staff username", staff.authenticateStaff("rtcs", STAFF_PASSWORD, SESSION_SALT, "unit-off").status === "disabled");
  delete process.env.RTCS_STAFF_PASSWORD;
  check("unset env disables staff login", !staff.staffLoginEnabled());
  check("unset env ignores the staff username", staff.authenticateStaff("rtcs", DASHBOARD_PASSWORD, SESSION_SALT, "unit-off2").status === "disabled");
  process.env.RTCS_STAFF_PASSWORD = prev;
  check("restoring the env re-enables staff login", staff.staffLoginEnabled());
}

staff.resetStaffFailures();

const { app, applyOwnerPassword, SESSION_SALT: serverSalt } = await import("../server/index.js");
check("server uses the existing session marker as the staff salt", serverSalt === SESSION_SALT);
await applyOwnerPassword();
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const port = server.address().port;
const call = (opts) => request(port, opts);
const loginFile = fs.readFileSync(path.join(root, "public", "login.html"), "utf8");
const indexFile = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
const ownerLoginFile = fs.readFileSync(path.join(root, "public", "owner-login.html"), "utf8");

try {
  const pageOn = await call({ path: "/login.html" });
  check("sign-in page shows a username field when staff login is on", pageOn.status === 200 && pageOn.text.includes('id="u"') && pageOn.text.includes('placeholder="Username"'));
  check("sign-in page keeps the existing heading and no staff hint", pageOn.text.includes("Enter password to continue") && !/rtcs/i.test(pageOn.text) && !pageOn.text.includes(STAFF_PASSWORD));
  check("sign-in page mentions the rate-limit response", pageOn.text.includes("Too many attempts. Try again later."));
  check("sign-in page submits the username", pageOn.text.includes('document.getElementById("u").value'));

  const anonHome = await call({ path: "/" });
  check("anonymous home still redirects to the sign-in page", anonHome.status === 302 && (anonHome.headers.location || "") === "/login.html");

  const bad = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: "wrong-password" } });
  check("wrong staff password is rejected", bad.status === 401 && !cookiePair(bad));
  check("wrong staff password response does not echo it", !bad.text.includes("wrong-password"));

  const ownerAsStaff = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: DASHBOARD_PASSWORD } });
  check("staff username does not accept the dashboard password", ownerAsStaff.status === 401 && !cookiePair(ownerAsStaff));

  const staffRes = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: STAFF_PASSWORD } });
  const staffCookie = cookiePair(staffRes);
  check("staff login sets the staff token", staffRes.status === 200 && staffCookie === COOKIE_NAME + "=" + staff.staffSessionToken(SESSION_SALT));
  check("staff token is not the dashboard token", !staffCookie.endsWith(dashboardToken()));
  check("staff login does not set the owner cookie", !setCookieList(staffRes).some((c) => c.startsWith(OWNER_COOKIE + "=")));
  check("staff cookie header does not contain the password", !JSON.stringify(staffRes.headers["set-cookie"] || "").includes(STAFF_PASSWORD));

  const dashRes = await call({ method: "POST", path: "/api/login", body: { password: DASHBOARD_PASSWORD } });
  const dashCookie = cookiePair(dashRes);
  check("password-only dashboard login still works", dashRes.status === 200 && dashCookie === COOKIE_NAME + "=" + dashboardToken());

  const namedDash = await call({ method: "POST", path: "/api/login", body: { username: "dashboard", password: DASHBOARD_PASSWORD } });
  check("a non-staff username still signs in with the dashboard password", cookiePair(namedDash) === COOKIE_NAME + "=" + dashboardToken());

  const blankUser = await call({ method: "POST", path: "/api/login", body: { username: "", password: DASHBOARD_PASSWORD } });
  check("a blank username still signs in with the dashboard password", cookiePair(blankUser) === COOKIE_NAME + "=" + dashboardToken());

  const blankStaffPw = await call({ method: "POST", path: "/api/login", body: { username: "", password: STAFF_PASSWORD } });
  check("a blank username does not accept the staff password", blankStaffPw.status === 401);

  const prior = COOKIE_NAME + "=" + dashboardToken();
  const priorDash = await call({ path: "/api/sync/status", cookie: prior });
  check("a previously issued dashboard cookie is still accepted", priorDash.status === 200);

  const staffPage = await call({ path: "/", cookie: staffCookie });
  check("staff session is served the dashboard", staffPage.status === 200 && staffPage.text.includes("window.__STAFF__=true"));
  check("staff page carries no password value", !SECRETS.some((secret) => staffPage.text.includes(secret)));
  check("staff page skips the CEO and team prompt", staffPage.text.includes("window.__STAFF__ === true"));

  const dashPage = await call({ path: "/", cookie: dashCookie });
  check("dashboard page is not flagged staff", dashPage.status === 200 && dashPage.text === indexFile && !dashPage.text.includes("window.__STAFF__=true"));

  const ownerLoginPage = await call({ path: "/owner-login.html" });
  check("owner login page is unchanged", ownerLoginPage.status === 200 && ownerLoginPage.text === ownerLoginFile);

  const staffSession = await call({ path: "/api/owner/session", cookie: staffCookie });
  check("staff session does not become an owner cookie session", staffSession.status === 200 && JSON.parse(staffSession.text).owner === false);
  const dashSession = await call({ path: "/api/owner/session", cookie: dashCookie });
  check("dashboard session is still not an owner session", dashSession.status === 200 && JSON.parse(dashSession.text).owner === false);

  const staffCeo = await call({ method: "POST", path: "/api/ceo/unlock", cookie: staffCookie, body: {} });
  check("staff session unlocks CEO View without a password or cookie", staffCeo.status === 200 && JSON.parse(staffCeo.text).ok === true && setCookieList(staffCeo).length === 0);
  const dashCeoBad = await call({ method: "POST", path: "/api/ceo/unlock", cookie: dashCookie, body: { password: "nope" } });
  check("a wrong CEO password is still rejected", dashCeoBad.status === 401);
  const dashCeo = await call({ method: "POST", path: "/api/ceo/unlock", cookie: dashCookie, body: { password: CEO_PASSWORD } });
  check("dashboard user can still unlock CEO View with its password", dashCeo.status === 200 && JSON.parse(dashCeo.text).ok === true);

  const { run } = await import("../server/lib/db.js");
  run("INSERT INTO property_groups (id, label, source_field, synced_at) VALUES (?, ?, ?, ?)",
    ["group:staff-all", "All Doors", "property_group_id", new Date().toISOString()]);
  const staffGroups = await call({ path: "/api/property-groups", cookie: staffCookie });
  const dashGroups = await call({ path: "/api/property-groups", cookie: dashCookie });
  const staffGroup = JSON.parse(staffGroups.text).groups.find((g) => g.id === "group:staff-all");
  const dashGroup = JSON.parse(dashGroups.text).groups.find((g) => g.id === "group:staff-all");
  check("staff sees every property group", staffGroups.status === 200 && !!staffGroup && staffGroup.label === "All Doors");
  check("dashboard user still sees the same property groups", dashGroups.status === 200 && !!dashGroup && dashGroup.label === "All Doors");

  const routes = [
    ["/api/dashboard?propertyGroup=all", 200],
    ["/api/drilldown/owners", 200],
    ["/api/property-groups", 200],
    ["/api/sync/status", 200],
    ["/api/team", 200],
    ["/api/team/config", 200],
    ["/api/team/units?q=a", 200],
    ["/api/labor-adjustments?period=2026-12", 200],
    ["/api/owner/historical-adjustments", 200],
    ["/api/owner/scorecard?quarter=2026-Q4", 200],
  ];
  for (const [reqPath, expect] of routes) {
    const res = await call({ path: reqPath, cookie: staffCookie });
    check("staff can open " + reqPath, res.status === expect, "status " + res.status);
  }
  const locked = [
    "/api/team",
    "/api/team/config",
    "/api/team/drilldown/team_pm_owner_insurance",
    "/api/labor-adjustments?period=2026-12",
    "/api/owner/scorecard?quarter=2026-Q4",
    "/api/owner/historical-adjustments",
  ];
  for (const reqPath of locked) {
    const res = await call({ path: reqPath, cookie: dashCookie });
    check("dashboard session is still locked out of " + reqPath, res.status === 403, "status " + res.status);
  }
  const anon = await call({ path: "/api/dashboard" });
  check("anonymous dashboard request is still rejected", anon.status === 401);

  const labor = await call({
    method: "POST", path: "/api/labor-adjustments", cookie: staffCookie,
    body: { period: "2026-12", tech: "Ada Analyst", pto_hours: 4, extra_hours: 1 },
  });
  check("staff can save labor adjustments", labor.status === 200 && JSON.parse(labor.text).techs);
  const laborDenied = await call({
    method: "POST", path: "/api/labor-adjustments", cookie: dashCookie,
    body: { period: "2026-12", tech: "Ada Analyst", pto_hours: 4, extra_hours: 1 },
  });
  check("dashboard session still cannot save labor adjustments", laborDenied.status === 403);

  const cfg = JSON.parse((await call({ path: "/api/team/config", cookie: staffCookie })).text);
  const kpi = cfg.configs[0];
  const cfgSave = await call({
    method: "POST", path: "/api/team/config", cookie: staffCookie,
    body: { id: kpi.id, active: !!kpi.active },
  });
  check("staff can edit team-performance config", cfgSave.status === 200 && JSON.parse(cfgSave.text).ok === true);
  const cfgDenied = await call({
    method: "POST", path: "/api/team/config", cookie: dashCookie,
    body: { id: kpi.id, active: !!kpi.active },
  });
  check("dashboard session still cannot edit team-performance config", cfgDenied.status === 403);

  const settings = await call({
    method: "POST", path: "/api/owner/settings", cookie: staffCookie,
    body: { quarterly_incentive: 1000 },
  });
  check("staff can save owner settings", settings.status === 200 && JSON.parse(settings.text).settings.quarterly_incentive === 1000);
  const settingsDenied = await call({
    method: "POST", path: "/api/owner/settings", cookie: dashCookie,
    body: { quarterly_incentive: 1000 },
  });
  check("dashboard session still cannot save owner settings", settingsDenied.status === 403);

  const scoreDenied = await call({
    method: "POST", path: "/api/owner/scorecard", cookie: dashCookie,
    body: { quarter: "2026-Q4", employee_id: "nobody", answers: [] },
  });
  check("dashboard session still cannot post a scorecard", scoreDenied.status === 403);
  const score = await call({
    method: "POST", path: "/api/owner/scorecard", cookie: staffCookie,
    body: { quarter: "2026-Q4", employee_id: "nobody", answers: [] },
  });
  check("staff reaches the scorecard writer", score.status === 404);

  const snap = await call({
    method: "POST", path: "/api/team/snapshot?quarter=2026-Q4", cookie: staffCookie,
    body: { replaceExisting: true },
  });
  check("staff can snapshot a quarter", snap.status === 200 && JSON.parse(snap.text).ok === true);
  const snapDenied = await call({
    method: "POST", path: "/api/team/snapshot?quarter=2026-Q4", cookie: dashCookie,
    body: { replaceExisting: true },
  });
  check("dashboard session still cannot snapshot a quarter", snapDenied.status === 403);

  const sync = await call({ method: "POST", path: "/api/sync", cookie: staffCookie, body: {} });
  check("staff can invoke sync", sync.status === 200 && !/Authentication required/.test(sync.text), "status " + sync.status);
  const anonSync = await call({ method: "POST", path: "/api/sync", body: {} });
  check("anonymous sync is still rejected", anonSync.status === 401);
  const sheet = await call({ method: "POST", path: "/api/sheet/sync", cookie: staffCookie, body: {} });
  check("staff can invoke the sheet sync", sheet.status !== 401 && sheet.status !== 403, "status " + sheet.status);

  const ownerRes = await call({ method: "POST", path: "/api/owner/login", body: { password: OWNER_PASSWORD } });
  const ownerCookie = cookiePair(ownerRes, OWNER_COOKIE);
  check("owner login still works", ownerRes.status === 200 && ownerCookie.startsWith(OWNER_COOKIE + "="));
  const ownerWrong = await call({ method: "POST", path: "/api/owner/login", body: { password: "wrong-owner-password" } });
  check("a wrong owner password is still rejected", ownerWrong.status === 401);
  const ownerTeam = await call({ path: "/api/team", cookie: `${dashCookie}; ${ownerCookie}` });
  check("owner cookie plus dashboard cookie still opens team performance", ownerTeam.status === 200);
  const ownerSession = await call({ path: "/api/owner/session", cookie: `${dashCookie}; ${ownerCookie}` });
  check("owner cookie is still reported as owner", JSON.parse(ownerSession.text).owner === true);

  const loggedOut = await call({ method: "POST", path: "/api/logout", cookie: staffCookie, body: {} });
  const cleared = JSON.stringify(loggedOut.headers["set-cookie"] || "");
  check("logout still expires the session and owner cookies", loggedOut.status === 200 && cleared.includes(COOKIE_NAME + "=") && cleared.includes(OWNER_COOKIE + "="));
  const dashAfter = await call({ path: "/api/sync/status", cookie: dashCookie });
  check("logout does not invalidate the dashboard session", dashAfter.status === 200);
  const ownerAfter = await call({ path: "/api/team", cookie: `${dashCookie}; ${ownerCookie}` });
  check("logout does not invalidate the owner session", ownerAfter.status === 200);

  process.env.RTCS_STAFF_PASSWORD = "";
  const pageOff = await call({ path: "/login.html" });
  check("with the env empty, the sign-in page is the password-only file", pageOff.status === 200 && pageOff.text === loginFile && !pageOff.text.includes('id="u"'));
  const disabledStaff = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: STAFF_PASSWORD } });
  check("with the env empty, the staff password is rejected", disabledStaff.status === 401 && !cookiePair(disabledStaff));
  const disabledOwner = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: DASHBOARD_PASSWORD } });
  check("with the env empty, the dashboard password still signs in", cookiePair(disabledOwner) === COOKIE_NAME + "=" + dashboardToken());
  const disabledOnly = await call({ method: "POST", path: "/api/login", body: { password: DASHBOARD_PASSWORD } });
  check("with the env empty, password-only login still signs in", cookiePair(disabledOnly) === COOKIE_NAME + "=" + dashboardToken());
  const staffCookieWhileOff = await call({ path: "/api/sync/status", cookie: staffCookie });
  check("with the env empty, a staff cookie is no longer accepted", staffCookieWhileOff.status === 401);
  const dashWhileOff = await call({ path: "/api/sync/status", cookie: prior });
  check("with the env empty, the dashboard cookie is still accepted", dashWhileOff.status === 200);
  const staffPageOff = await call({ path: "/", cookie: dashCookie });
  check("with the env empty, the dashboard page is not flagged staff", staffPageOff.text === indexFile);

  delete process.env.RTCS_STAFF_PASSWORD;
  const unsetStaff = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: STAFF_PASSWORD } });
  check("with the env unset, the staff password is rejected", unsetStaff.status === 401);
  const unsetOwner = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: DASHBOARD_PASSWORD } });
  check("with the env unset, the dashboard password still signs in", cookiePair(unsetOwner) === COOKIE_NAME + "=" + dashboardToken());

  process.env.RTCS_STAFF_PASSWORD = STAFF_PASSWORD;
  const staffAgain = await call({ method: "POST", path: "/api/login", body: { username: "Rtcs", password: STAFF_PASSWORD } });
  check("restoring the env makes staff login work again", cookiePair(staffAgain) === COOKIE_NAME + "=" + staff.staffSessionToken(SESSION_SALT));

  staff.resetStaffFailures();
  let limitedStatus = 0;
  for (let i = 0; i < staff.STAFF_FAILURE_LIMIT + 1; i++) {
    const res = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: "nope-" + i } });
    limitedStatus = res.status;
    if (i < staff.STAFF_FAILURE_LIMIT) {
      check("staff failure " + (i + 1) + " is a 401", res.status === 401, "status " + res.status);
    }
  }
  check("further staff failures are rate-limited", limitedStatus === 429);
  const limitedRight = await call({ method: "POST", path: "/api/login", body: { username: "rtcs", password: STAFF_PASSWORD } });
  check("the right staff password stays limited", limitedRight.status === 429 && !cookiePair(limitedRight));
  const dashDuringLimit = await call({ method: "POST", path: "/api/login", body: { password: DASHBOARD_PASSWORD } });
  check("dashboard login is not rate-limited by staff failures", cookiePair(dashDuringLimit) === COOKIE_NAME + "=" + dashboardToken());
  for (let i = 0; i < 3; i++) {
    const res = await call({ method: "POST", path: "/api/login", body: { password: "dash-miss-" + i } });
    check("dashboard failure " + (i + 1) + " is still a plain 401", res.status === 401);
  }
  const ownerDuringLimit = await call({ method: "POST", path: "/api/owner/login", body: { password: OWNER_PASSWORD } });
  check("owner login is not rate-limited by staff failures", ownerDuringLimit.status === 200 && cookiePair(ownerDuringLimit, OWNER_COOKIE).startsWith(OWNER_COOKIE + "="));

  check("passwords were not logged", leaks.length === 0, leaks.length + " console call(s)");
} finally {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp dir */ }
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
