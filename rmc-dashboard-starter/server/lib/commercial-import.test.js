import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "path";
import { fileURLToPath } from "url";
import { getDb, query, run } from "./db.js";
import { buildDashboard } from "./aggregator.js";
import { isCommercialTenant } from "./team-metrics.js";
import { formatCommercialPlan, matchCommercialUnit, planCommercialImport } from "./commercial-import.js";
import sheet from "../../scripts/data/commercial-units.json" with { type: "json" };

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("commercial list has 24 properties, 48 units, and 5 vacant rows", () => {
  assert.equal(sheet.headers.length, 24);
  assert.equal(sheet.units.length, 48);
  assert.equal(sheet.units.filter((row) => row.tenant === "VACANT").length, 5);
});

test("obvious unit typos match the directory unit and a second import does not duplicate", () => {
  getDb();
  run("DELETE FROM units");
  run("DELETE FROM commercial_units");
  run("DELETE FROM tenant_insurance");
  run(`INSERT INTO units (id, property_name, unit_name, tenant_name, address) VALUES
    ('church','Church and Cesar Chavez','1451 Church Street','',''),
    ('valencia','1014-1024 Valencia Street','1018','','1018 Valencia Street')`);
  const sample = {
    units: [
      sheet.units.find((row) => row.unit === "1451 Chrurch Street"),
      sheet.units.find((row) => row.unit === "1018 Valencia Street"),
      sheet.units.find((row) => row.tenant === "VACANT" && row.unit === "530 Castro"),
    ],
  };
  const found = matchCommercialUnit(sample.units[0], query("SELECT id, property_name, unit_name, tenant_name, address FROM units"));
  assert.equal(found.matched, true);
  assert.equal(found.unit.id, "church");
  let plan = planCommercialImport(sample, query("SELECT id, property_name, unit_name, tenant_name, address FROM units"), []);
  assert.equal(plan.filter((row) => row.matched).length, 2);
  assert.equal(plan.filter((row) => row.sheet_unit === "530 Castro")[0].matched, false);
  assert.equal(plan.filter((row) => row.action === "insert").length, 3);
  const text = formatCommercialPlan(plan, { dryRun: true });
  assert.match(text, /matched 2/);
  assert.match(text, /unmatched 1/);
  assert.match(text, /MATCHED/);
  assert.match(text, /UNMATCHED/);
  assert.match(text, /1451 Chrurch Street/);
  assert.match(text, /dry-run/);
  for (const row of plan) {
    run(`INSERT INTO commercial_units (unit_id, property_name, unit_name, tenant_name, created_at) VALUES (?, ?, ?, ?, ?)`,
      [row.unit_id, row.property_name, row.unit_name, row.tenant_name, "now"]);
  }
  plan = planCommercialImport(sample, query("SELECT id, property_name, unit_name, tenant_name, address FROM units"),
    query("SELECT id, unit_id, property_name, unit_name, tenant_name FROM commercial_units"));
  assert.equal(plan.every((row) => row.action === "skip"), true);
  assert.equal(isCommercialTenant({
    unit_id: "church", property_name: "Church and Cesar Chavez", unit: "1451 Church Street", tenant_name: "Someone New",
    tenant_type: "Commercial", primary_tenant: "Yes", status: "Current", property_id: "church-property",
  }, { found: true, propertyIds: new Set(["somewhere-else"]), statuses: ["Current"] }), false);
});

test("operations commercial count uses the property group and ignores imported unit marks", async () => {
  getDb();
  run("DELETE FROM tenant_insurance");
  run("DELETE FROM commercial_units");
  run("DELETE FROM units");
  run("DELETE FROM properties");
  run("DELETE FROM property_groups");
  run("DELETE FROM property_group_members");
  run("DELETE FROM app_state WHERE key = 'property_group_directory'");
  run("INSERT INTO properties (id, property_name) VALUES ('p1','P'), ('p2','Home')");
  run(`INSERT INTO property_groups (id, label, source_field, synced_at) VALUES
    ('property_group_id:11',' commercial properties ','property_group_directory','now')`);
  run("INSERT INTO property_group_members (group_id, property_id) VALUES ('property_group_id:11','p1')");
  run(`INSERT INTO app_state (key, value) VALUES ('property_group_directory', '{"ok":true}')`);
  run(`INSERT INTO tenant_insurance (tenant_name, property_name, property_id, unit, tenant_type, status, insurance_expiration, primary_tenant) VALUES
    ('Shop','P','p1','Store','','Current','2099-01-01','Yes'),
    ('Roommate','P','p1','Store','Other Occupant','Current','2099-01-01','No'),
    ('Home','Home','p2','2','Residential','Current','2099-01-01','Yes')`);
  run(`INSERT INTO commercial_units (unit_id, property_name, unit_name, tenant_name, created_at) VALUES
    ('u-home','Home','2','Home','now')`);
  const dashboard = await buildDashboard("this_month");
  assert.equal(dashboard.dashboard.operations.insurance.tenants.commercialTracked, 1);
});

test("import script dry-run prints matched and unmatched rows", () => {
  getDb();
  run("DELETE FROM units");
  run("DELETE FROM commercial_units");
  run(`INSERT INTO units (id, property_name, unit_name) VALUES ('church','Church and Cesar Chavez','1451 Church Street')`);
  const result = spawnSync(process.execPath, ["scripts/import-commercial-units.js", "--dry-run"], {
    cwd: root,
    env: { ...process.env },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /matched /);
  assert.match(result.stdout, /unmatched /);
  assert.match(result.stdout, /1451 Chrurch Street/);
  assert.match(result.stdout, /dry-run/);
  assert.equal(query("SELECT COUNT(*) c FROM commercial_units")[0].c, 0);
  const apply = spawnSync(process.execPath, ["scripts/import-commercial-units.js"], {
    cwd: root,
    env: { ...process.env },
    encoding: "utf8",
  });
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(query("SELECT COUNT(*) c FROM commercial_units")[0].c, 48);
  const again = spawnSync(process.execPath, ["scripts/import-commercial-units.js"], {
    cwd: root,
    env: { ...process.env },
    encoding: "utf8",
  });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(query("SELECT COUNT(*) c FROM commercial_units")[0].c, 48);
  assert.match(again.stdout, /skipped 48/);
});
