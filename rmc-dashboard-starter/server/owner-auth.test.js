import assert from "node:assert/strict";
import test from "node:test";
import { app, applyOwnerPassword } from "./index.js";
import { queryOne, run } from "./lib/db.js";

const CEO_PASSWORD = process.env.DASHBOARD_PASSWORD;
const CEO_VIEW_PASSWORD = process.env.CEO_PASSWORD;
const ownerPassword = process.env.OWNER_PASSWORD;
assert.equal(process.env.RMC_TEST_MODE, "1", "owner HTTP tests must run in test mode");
assert.ok(CEO_VIEW_PASSWORD && ownerPassword, "test-only owner/CEO passwords must be configured");
assert.ok(CEO_PASSWORD, "test-only CEO password must be configured by the test command");

let server;
let baseUrl;

function cookie(response) {
  const value = response.headers.get("set-cookie");
  return value ? value.split(";")[0] : "";
}
function originHeaders(cookies = "") {
  return {
    Origin: baseUrl,
    ...(cookies ? { Cookie: cookies } : {}),
  };
}
async function request(path, options = {}, cookies = "") {
  const headers = { ...originHeaders(cookies), ...(options.headers || {}) };
  return fetch(baseUrl + path, { ...options, headers });
}
async function json(response) {
  return { response, body: await response.json() };
}

test.before(async () => {
  await applyOwnerPassword();
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
});

test("admin-set owner password, separate sessions, and owner API authorization", async () => {
  let result;
  // Setup/reset/status are gone: owner and CEO passwords are admin-set only.
  for (const path of ["/api/owner/setup", "/api/owner/reset"]) {
    const gone = await request(path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "user-chosen-password", confirmPassword: "user-chosen-password", ceoPassword: CEO_VIEW_PASSWORD, confirmReset: true }),
    });
    assert.ok([401, 404].includes(gone.status), `${path} must not be usable`);
  }
    const stored = queryOne("SELECT value FROM app_state WHERE key = ?", ["owner_auth_v1"]).value;
  assert.equal(stored.includes(ownerPassword), false, "the database must not store an owner password");

  result = await json(await request("/api/owner/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "wrong-owner-password" }),
  }));
  assert.equal(result.response.status, 401);

  const loginResponse = await request("/api/owner/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: ownerPassword }),
  });
  assert.equal(loginResponse.status, 200);
  const ownerCookie = cookie(loginResponse);
  assert.match(ownerCookie, /^rmc_owner=/);

  // A dashboard/CEO session alone must not expose scores, questions, answers,
  // settings, or calculated bonus APIs.
  const ceoLogin = await request("/api/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: CEO_PASSWORD }),
  });
  assert.equal(ceoLogin.status, 200);
  const ceoCookie = cookie(ceoLogin);
  for (const path of ["/api/owner/setup", "/api/owner/reset"]) {
    const gone = await request(path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "user-chosen-password", confirmPassword: "user-chosen-password", ceoPassword: CEO_VIEW_PASSWORD, confirmReset: true }),
    }, ceoCookie);
    assert.equal(gone.status, 404, `${path} must not exist`);
  }
  assert.equal((await request("/api/owner/status", {}, ceoCookie)).status, 404);
  result = await json(await request("/api/owner/session", {}, ceoCookie));
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body, { owner: false }, "CEO access must not be reported as owner access");
  result = await json(await request("/api/labor-adjustments", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ period: "2026-07", tech: "Scott Scott", pto_hours: 64, extra_hours: 0 }),
  }, ceoCookie));
  assert.equal(result.response.status, 403);
  assert.deepEqual(result.body, { error: "Owner sign-in required" });
  for (const path of [
    "/api/team",
    "/api/team/drilldown/team_pm_owner_insurance",
    "/api/labor-adjustments?period=2026-07",
    "/api/team/config",
    "/api/owner/historical-adjustments",
    "/api/owner/scorecard?quarter=2026-Q3",
  ]) {
    const response = await request(path, {}, ceoCookie);
    assert.equal(response.status, 403, `${path} must require an owner session`);
  }
  for (const [path, body] of [
    ["/api/owner/settings", {}],
    ["/api/labor-adjustments", { period: "2026-07", tech: "Test", pto_hours: 0, extra_hours: 0 }],
    ["/api/owner/scorecard", { quarter: "2026-Q3", employee_id: "john", answers: [] }],
    ["/api/team/config", { id: "pm_vacancy_days", property_group_override: "group:http-contract" }],
    ["/api/team/property-group-label", { group_id: "group:http-contract", display_name: "Quality Turns" }],
    ["/api/team/override", { quarter: "2026-Q3", employee: "Bong", scheduled_hours: 160 }],
    ["/api/team/snapshot", { quarter: "2026-Q3" }],
  ]) {
    const response = await request(path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }, ceoCookie);
    assert.equal(response.status, 403, `${path} must require an owner session`);
  }

  // Owner access is additive: a dashboard session never becomes an owner
  // session, and the owner cookie is required alongside the normal gate.
  const authorizedCookies = `${ceoCookie}; ${ownerCookie}`;
  assert.equal((await request("/api/team/config", {}, authorizedCookies)).status, 200);
  result = await json(await request("/api/owner/session", {}, authorizedCookies));
  assert.deepEqual(result.body, { owner: true });

  // Item 3 contract: a discovered AppFolio group can be assigned per KPI,
  // cleared back to global inheritance, and given an owner-managed display name.
  const groupId = "group:http-contract";
  run("INSERT INTO property_groups (id, label, source_field, synced_at) VALUES (?, ?, ?, ?)",
    [groupId, "AppFolio group HTTP contract", "property_group_id", new Date().toISOString()]);

  result = await json(await request("/api/team/config", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "pm_vacancy_days", property_group_override: groupId }),
  }, authorizedCookies));
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body, { ok: true });

  result = await json(await request("/api/team/config", {}, authorizedCookies));
  let vacancyConfig = result.body.configs.find((config) => config.id === "pm_vacancy_days");
  assert.equal(vacancyConfig.property_group_override, groupId);

  result = await json(await request("/api/team/config", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "pm_vacancy_days", property_group_override: null }),
  }, authorizedCookies));
  assert.equal(result.response.status, 200);
  result = await json(await request("/api/team/config", {}, authorizedCookies));
  vacancyConfig = result.body.configs.find((config) => config.id === "pm_vacancy_days");
  assert.equal(vacancyConfig.property_group_override, null);

  const beforeRejectedUpdate = {
    active: vacancyConfig.active,
    tiers: vacancyConfig.tiers,
    property_group_override: vacancyConfig.property_group_override,
  };
  result = await json(await request("/api/team/config", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: "pm_vacancy_days",
      property_group_override: "group:not-discovered",
      active: !Boolean(vacancyConfig.active),
      tiers: {
        good: { threshold: null, payout: 123 },
        better: { threshold: null, payout: 123 },
        best: { threshold: null, payout: 123 },
      },
    }),
  }, authorizedCookies));
  assert.equal(result.response.status, 400);
  assert.match(result.body.error, /not discovered/i);
  result = await json(await request("/api/team/config", {}, authorizedCookies));
  vacancyConfig = result.body.configs.find((config) => config.id === "pm_vacancy_days");
  assert.deepEqual({
    active: vacancyConfig.active,
    tiers: vacancyConfig.tiers,
    property_group_override: vacancyConfig.property_group_override,
  }, beforeRejectedUpdate, "unknown group validation must happen before tiers or active are changed");

  result = await json(await request("/api/team/property-group-label", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ group_id: groupId, display_name: "Quality Turns" }),
  }, authorizedCookies));
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body, { ok: true });

  result = await json(await request("/api/owner/settings", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bonus_eligible_property_group: groupId }),
  }, authorizedCookies));
  assert.equal(result.response.status, 200);
  assert.equal(result.body.settings.bonus_eligible_property_group, groupId);

  // This directory endpoint requires only the normal dashboard session, not
  // the separate Owner cookie, and exposes both the friendly and raw labels.
  result = await json(await request("/api/property-groups", {}, ceoCookie));
  assert.equal(result.response.status, 200);
  const displayedGroup = result.body.groups.find((group) => group.id === groupId);
  assert.deepEqual(displayedGroup, {
    id: groupId,
    appfolio_id: "http-contract",
    raw_label: "AppFolio group HTTP contract",
    source_field: "property_group_id",
    label: "Quality Turns",
  });

  result = await json(await request("/api/labor-adjustments", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ period: "2026-07", tech: "Scott Scott", pto_hours: 745, extra_hours: 0 }),
  }, authorizedCookies));
  assert.equal(result.response.status, 400);
  assert.equal(result.body.error, "PTO / Sick hours for Scott Scott must be between 0 and 744.");

  result = await json(await request("/api/owner/settings", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ quarterly_incentive: -1 }),
  }, authorizedCookies));
  assert.equal(result.response.status, 400);
  assert.equal(result.body.error, "Quarterly incentive must be a non-negative number.");

  // CEO View unlock is verified server-side against CEO_PASSWORD.
  result = await json(await request("/api/ceo/unlock", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "RTCS" }),
  }, ceoCookie));
  assert.equal(result.response.status, 401);
  result = await json(await request("/api/ceo/unlock", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: CEO_VIEW_PASSWORD }),
  }, ceoCookie));
  assert.equal(result.response.status, 200);
  assert.equal((await request("/api/ceo/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);

  // Changing OWNER_PASSWORD rotates the hash and invalidates old owner cookies.
  const before = queryOne("SELECT value FROM app_state WHERE key = ?", ["owner_auth_v1"]).value;
  await applyOwnerPassword();
  assert.equal(queryOne("SELECT value FROM app_state WHERE key = ?", ["owner_auth_v1"]).value, before, "unchanged password must not rotate");
  const { syncOwnerPassword } = await import("./lib/owner-auth.js");
  assert.equal((await syncOwnerPassword("rotated-owner-password")).changed, true);
  assert.equal((await request("/api/team/config", {}, authorizedCookies)).status, 403);
  result = await json(await request("/api/owner/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: ownerPassword }),
  }));
  assert.equal(result.response.status, 401, "old owner password must stop working");
});
