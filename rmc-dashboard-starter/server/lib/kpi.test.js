import test from "node:test";
import assert from "node:assert/strict";
import { scoreTier, quarterBounds, incentiveShares } from "./kpi.js";
import { catchUpEndedQuarter, computeTeamQuarter, currentQuarter, getTeamDrilldown, getTeamQuarter, mostRecentEndedQuarter, quarterLastDay, seedKpiConfig, snapshotQuarter } from "./kpi.js";
import { buildDashboard, classifyVendorLiability, vendorComplianceCounts, vendorIsExempt } from "./aggregator.js";
import { getDb, queryOne, run } from "./db.js";
import { indexPropertyGroupDirectory, mergePropertyGroups, observeNonRevenue, propertyGroupValues } from "./sync.js";
import { commercialGroupSyncNote, isCommercialGroupName, isCommercialTenant, isPrimaryTenant, resolveCommercialGroup } from "./team-metrics.js";
import { DEFAULT_TEAM_SETTINGS, REQUIRED_KPI_DEFAULTS } from "./team-settings.js";
import { completionStat, inspectionCountsAsBuilding, inspectionIsCompleted, mapChargeDetailRow, mapInspectionDetailRow, vacancyGap, vendorInsuranceSummary } from "./team-metrics.js";

test("lower-is-better delinquency thresholds award the highest met tier", () => {
  const tiers = Object.fromEntries(Object.entries(REQUIRED_KPI_DEFAULTS.bk_delinquent_rent)
    .map(([name, threshold]) => [name, { threshold, payout: 0 }]));
  assert.equal(scoreTier(1.9, tiers, "lower_is_better", true).tier, "best");
  assert.equal(scoreTier(2, tiers, "lower_is_better", true).tier, "better");
  assert.equal(scoreTier(4.99, tiers, "lower_is_better", true).tier, "better");
  assert.equal(scoreTier(5, tiers, "lower_is_better", true).tier, "good");
  assert.equal(scoreTier(9.99, tiers, "lower_is_better", true).tier, "good");
  assert.equal(scoreTier(10, tiers, "lower_is_better", true).tier, "none");
});

test("inspection and program defaults match the approved values", () => {
  assert.deepEqual(REQUIRED_KPI_DEFAULTS.pm_inspections, { good: 15, better: 20, best: 25 });
  assert.deepEqual(DEFAULT_TEAM_SETTINGS.tier_payouts, { good: 0.5, better: 0.75, best: 1 });
  assert.equal(DEFAULT_TEAM_SETTINGS.quarterly_incentive, 1000);
  assert.equal(DEFAULT_TEAM_SETTINGS.discretionary_questions.length, 7);
  assert.match(DEFAULT_TEAM_SETTINGS.inspection_name_contains, /building walkthrough/);
  assert.match(DEFAULT_TEAM_SETTINGS.inspection_name_contains, /common area/);
  assert.match(DEFAULT_TEAM_SETTINGS.inspection_name_contains, /walk-through/);
  assert.equal(DEFAULT_TEAM_SETTINGS.inspection_count_property_level, true);
  assert.ok(DEFAULT_TEAM_SETTINGS.inspection_exclude_names.includes("turnover"));
});

test("quarter boundaries are calendar-aligned for retroactive Q1–Q3 scoring", () => {
  assert.deepEqual(quarterBounds("2026-Q1"), ["2026-01-01", "2026-04-01"]);
  assert.deepEqual(quarterBounds("2026-Q3"), ["2026-07-01", "2026-10-01"]);
});

test("strict mode is KPI-specific and does not change inclusive operational thresholds", () => {
  const tiers = { good: { threshold: 30 }, better: { threshold: 20 }, best: { threshold: 10 } };
  assert.equal(scoreTier(30, tiers, "lower_is_better").tier, "good");
  assert.equal(scoreTier(30, tiers, "lower_is_better", true).tier, "none");
});

test("vendor custom exemptions require an affirmative value, never a truthy 'No'", () => {
  assert.equal(vendorIsExempt({ liability_expires: "", custom_fields: '{"exempt":"No"}' }, "exempt"), false);
  assert.equal(vendorIsExempt({ liability_expires: "", custom_fields: '{"exempt":"yes"}' }, "exempt"), true);
  assert.equal(vendorIsExempt({ liability_expires: "", custom_fields: '{"exempt":true}' }, "exempt"), true);
});

test("AppFolio comma-separated property_group_id values preserve exact IDs", () => {
  const groups = propertyGroupValues({ property_group_id: "1, 10, 14" });
  assert.deepEqual(groups.map((g) => g.id), ["1", "10", "14"]);
  assert.deepEqual(groups.map((g) => g.label), ["AppFolio group 1", "AppFolio group 10", "AppFolio group 14"]);
  assert.notEqual(groups[0].id, groups[1].id);
});

test("Commercial Properties matches only the trimmed group name", () => {
  assert.equal(isCommercialGroupName("Commercial Properties"), true);
  assert.equal(isCommercialGroupName("  commercial properties  "), true);
  assert.equal(isCommercialGroupName("COMMERCIAL PROPERTIES"), true);
  assert.equal(isCommercialGroupName("Commercial Property"), false);
  assert.equal(isCommercialGroupName("AppFolio group 11"), false);
  const named = [{ id: "property_group_id:4", label: "  Commercial Properties " }, { id: "property_group_id:2", label: "AppFolio group 2" }];
  assert.equal(resolveCommercialGroup(named, { reportAvailable: true }).id, "property_group_id:4");
  assert.equal(resolveCommercialGroup([{ id: "property_group_id:11", label: "AppFolio group 11" }], {
    reportAvailable: true, configuredGroupId: "11",
  }).found, false);
  assert.equal(resolveCommercialGroup([{ id: "property_group_id:11", label: "AppFolio group 11" }], {
    reportAvailable: false, configuredGroupId: "11",
  }).id, "property_group_id:11");
  assert.equal(resolveCommercialGroup([{ id: "property_group_id:11", label: "AppFolio group 11" }], {
    reportAvailable: false, configuredGroupId: "",
  }).found, false);
  assert.equal(commercialGroupSyncNote([{ id: "property_group_id:11", label: "AppFolio group 11" }], {
    reportAvailable: true, configuredGroupId: "11",
  }), "Commercial Properties group was not found in property_group_directory.");
});

test("property group directory stores the group id, name, and member properties", () => {
  const indexed = indexPropertyGroupDirectory([
    { property_group_id: 11, property_group_name: "Commercial Properties", property_id: 1062 },
    { property_group_id: "11", property_group_name: "Commercial Properties", property_id: "1249" },
    { property_group_id: 4, property_group_name: "Other", property_id: 9 },
    { portfolio: "Main", portfolio_id: 1, property_id: 3 },
  ]);
  assert.equal(indexed.length, 2);
  const commercial = indexed.find((group) => group.id === "11");
  assert.equal(commercial.label, "Commercial Properties");
  assert.deepEqual([...commercial.propertyIds].sort(), ["1062", "1249"]);
  const merged = mergePropertyGroups([
    { id: "property_group_id:11", label: "AppFolio group 11", source_field: "property_group_id", propertyIds: ["old"] },
  ], indexed);
  const stored = merged.find((group) => group.id === "property_group_id:11");
  assert.equal(stored.label, "Commercial Properties");
  assert.equal(stored.source_field, "property_group_directory");
  assert.deepEqual([...stored.propertyIds].sort(), ["1062", "1249"]);
  assert.equal(merged.some((group) => group.id === "property_group_id:4"), true);
});

test("only an affirmative primary_tenant flag is the primary tenant", () => {
  const group = { found: true, propertyIds: new Set(["p1"]), statuses: ["Current"] };
  const base = { property_id: "p1", status: "Current", tenant_type: "Financially Responsible" };
  assert.equal(isPrimaryTenant({ primary_tenant: "Yes" }), true);
  assert.equal(isPrimaryTenant({ primary_tenant: " YES " }), true);
  assert.equal(isCommercialTenant({ ...base, primary_tenant: "Yes" }, group), true);
  assert.equal(isCommercialTenant({ ...base, primary_tenant: "No", tenant_type: "Co-signer" }, group), false);
  assert.equal(isCommercialTenant({ ...base, primary_tenant: "No", tenant_type: "Other Occupant" }, group), false);
  assert.equal(isCommercialTenant({ ...base, primary_tenant: "", tenant_type: "Financially Responsible" }, group), false);
  assert.equal(isCommercialTenant({ ...base, primary_tenant: "Yes", property_id: "p2" }, group), false);
  assert.equal(isCommercialTenant({ ...base, primary_tenant: "Yes", status: "Past" }, group), false);
  assert.equal(isCommercialTenant({ ...base, primary_tenant: "Yes" }, { found: false, propertyIds: new Set(["p1"]), statuses: ["Current"] }), false);
});

test("even KPI shares retain every cent of a $1,000 incentive", () => {
  const shares = incentiveShares(1000, 3);
  assert.deepEqual(shares, [333.34, 333.33, 333.33]);
  assert.equal(shares.reduce((sum, value) => sum + value, 0), 1000);
});

test("closed snapshot replacement is explicitly protected and retro snapshots are re-scored", () => {
  getDb();
  snapshotQuarter("2020-Q2", true); // initializes the KPI configuration in isolated test SQLite
  const payload = {
    kpis: [{ id: "bk_delinquent_rent", value: 5, tier: "best", active: true, configured: true }],
    departments: [], employees: [], historicalUnallocatedBonus: 125,
    historicalAdjustment: "Retired share removed; remaining frozen employee amounts were not redistributed.",
  };
  run("INSERT INTO quarter_results (quarter, payload, snapshot_at) VALUES (?, ?, ?)",
    ["2020-Q1", JSON.stringify(payload), "2020-04-01T00:00:00.000Z"]);
  assert.throws(() => snapshotQuarter("2020-Q1"), (err) => err.statusCode === 409);
  const viewed = getTeamQuarter("2020-Q1", true);
  assert.equal(viewed.retroactive, true);
  assert.equal(viewed.kpis[0].tier, "good"); // strict <5 means an exact 5 is only Good
  assert.equal("historicalUnallocatedBonus" in viewed, false); // never leaks to the team API object
  const oldDrilldown = getTeamDrilldown("team_bk_delinquent_rent", "2020-Q1");
  assert.equal(oldDrilldown.historicalUnavailable, true);
  assert.match(oldDrilldown.scopeNotice, /historical property scope was not captured/i);
  assert.match(oldDrilldown.scopeNotice, /not substituted/i);
});

test("per-KPI property scopes inherit, narrow values and drilldowns, and freeze in snapshots", () => {
  getDb();
  for (const table of ["quarter_results", "property_group_members", "property_group_config", "property_groups",
    "work_orders", "units", "properties"]) run(`DELETE FROM ${table}`);
  run("INSERT INTO properties (id, property_name, unit_count) VALUES ('p1','Alpha',1),('p2','Beta',1)");
  run("INSERT INTO property_groups (id,label,source_field,synced_at) VALUES ('group:1','AppFolio group 1','property_group_id','now'),('group:2','AppFolio group 2','property_group_id','now')");
  run("INSERT INTO property_group_members (group_id,property_id) VALUES ('group:1','p1'),('group:2','p2')");
  run("INSERT INTO property_group_config (group_id,display_name,updated_at) VALUES ('group:1','Quality Turns','now')");
  run(`INSERT INTO units (id,property_id,property_name,unit_name,move_in_date,rentable)
       VALUES ('u1','p1','Alpha','1','2020-01-10','Yes'),('u2','p2','Beta','2','2020-01-11','Yes')`);
  run(`INSERT INTO work_orders (id,property_id,property_name,unit_id,unit,description,status,assigned_user,created_date,completed_date)
       VALUES ('wo1','p1','Alpha','u1','1','Repair','Completed','Scott','2020-01-12','2020-01-15'),
              ('wo2','p2','Beta','u2','2','Repair','Completed','Scott','2020-01-12','2020-03-30')`);
  run(`INSERT INTO team_settings (key,value,updated_at) VALUES ('bonus_eligible_property_group','"group:1"','now')
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`);

  // With no global and no override, null inherits the all-properties default.
  run("UPDATE team_settings SET value = '\"\"' WHERE key = 'bonus_eligible_property_group'");
  run("UPDATE kpi_config SET property_group_override = NULL WHERE id = 'mnt_clean_movein'");
  let result = computeTeamQuarter("2020-Q1");
  let clean = result.kpis.find((k) => k.id === "mnt_clean_movein");
  assert.equal(clean.propertyScope.source, "all");
  assert.equal(clean.detail, "0 clean of 2 move-ins");

  // Null means inherit the global Quality Turns group.
  run("UPDATE team_settings SET value = '\"group:1\"' WHERE key = 'bonus_eligible_property_group'");
  run("UPDATE kpi_config SET property_group_override = NULL WHERE id = 'mnt_clean_movein'");
  result = computeTeamQuarter("2020-Q1");
  clean = result.kpis.find((k) => k.id === "mnt_clean_movein");
  assert.equal(clean.propertyScope.id, "group:1");
  assert.equal(clean.propertyScope.source, "global");
  assert.equal(clean.propertyScope.label, "Quality Turns");
  assert.equal(clean.detail, "0 clean of 1 move-ins");
  let drill = getTeamDrilldown("team_mnt_clean_movein", "2020-Q1");
  assert.deepEqual(drill.rows.map((r) => r.property_name), ["Alpha"]);
  assert.match(drill.scopeNotice, /Quality Turns/);

  // A KPI override supersedes global and drives both value and row identity.
  run("UPDATE kpi_config SET property_group_override = 'group:2' WHERE id = 'mnt_clean_movein'");
  result = computeTeamQuarter("2020-Q1");
  clean = result.kpis.find((k) => k.id === "mnt_clean_movein");
  assert.equal(clean.propertyScope.source, "kpi_override");
  assert.equal(clean.propertyScope.differsFromGlobal, true);
  assert.equal(clean.detail, "0 clean of 1 move-ins");
  drill = getTeamDrilldown("team_mnt_clean_movein", "2020-Q1");
  assert.deepEqual(drill.rows.map((r) => r.property_name), ["Beta"]);

  // Work-order KPI is another property-attributable source and cannot ignore scope.
  run("UPDATE kpi_config SET property_group_override = 'group:1' WHERE id = 'mnt_wo_30days'");
  result = computeTeamQuarter("2020-Q1");
  const wo = result.kpis.find((k) => k.id === "mnt_wo_30days");
  assert.equal(wo.value, 100);
  assert.deepEqual(getTeamDrilldown("team_mnt_wo_30days", "2020-Q1").rows.map((r) => r.property_name), ["Alpha"]);

  // Mixed-attribution metrics fail visibly instead of fabricating a scoped result.
  run("UPDATE kpi_config SET property_group_override = 'group:1' WHERE id = 'mnt_util_scott'");
  const utilization = computeTeamQuarter("2020-Q1").kpis.find((k) => k.id === "mnt_util_scott");
  assert.equal(utilization.value, null);
  assert.match(utilization.dataQuality, /no reliable property ID/);
  const utilizationDrill = getTeamDrilldown("team_mnt_util_scott", "2020-Q1");
  assert.equal(utilizationDrill.rows.length, 0);
  assert.match(utilizationDrill.scopeNotice, /cannot be computed/);

  // An older payload that captured scope/value but not drilldown rows must not
  // pretend current live rows are exact historical evidence.
  run("UPDATE kpi_config SET property_group_override = 'group:1' WHERE id = 'mnt_clean_movein'");
  const frozen = computeTeamQuarter("2020-Q1");
  run("INSERT INTO quarter_results (quarter,payload,snapshot_at) VALUES ('2020-Q1',?,'2020-04-01T00:00:00Z')", [JSON.stringify(frozen)]);
  run("UPDATE kpi_config SET property_group_override = 'group:2' WHERE id = 'mnt_clean_movein'");
  const locked = getTeamQuarter("2020-Q1");
  const retro = getTeamQuarter("2020-Q1", true);
  assert.equal(locked.kpis.find((k) => k.id === "mnt_clean_movein").propertyScope.id, "group:1");
  assert.equal(retro.kpis.find((k) => k.id === "mnt_clean_movein").propertyScope.id, "group:1");
  assert.equal(retro.kpis.find((k) => k.id === "mnt_clean_movein").value,
    frozen.kpis.find((k) => k.id === "mnt_clean_movein").value);
  const legacyDrilldown = getTeamDrilldown("team_mnt_clean_movein", "2020-Q1");
  assert.equal(legacyDrilldown.historicalUnavailable, true);
  assert.match(legacyDrilldown.scopeNotice, /older snapshot did not capture/i);

  // New snapshots freeze records as well as scope/value. Later config,
  // membership, and source-record changes cannot alter the locked drilldown.
  run("DELETE FROM quarter_results WHERE quarter = '2020-Q1'");
  run("UPDATE kpi_config SET property_group_override = 'group:1' WHERE id = 'mnt_clean_movein'");
  snapshotQuarter("2020-Q1", true);
  const capturedValue = getTeamQuarter("2020-Q1").kpis.find((k) => k.id === "mnt_clean_movein").value;
  run("UPDATE kpi_config SET property_group_override = 'group:2' WHERE id = 'mnt_clean_movein'");
  run("DELETE FROM property_group_members WHERE group_id = 'group:1'");
  run("INSERT OR REPLACE INTO property_group_members (group_id,property_id) VALUES ('group:1','p2')");
  run("UPDATE units SET property_name = 'Changed after lock' WHERE id = 'u1'");
  run("DELETE FROM work_orders WHERE id = 'wo1'");
  const frozenRows = getTeamDrilldown("team_mnt_clean_movein", "2020-Q1");
  assert.deepEqual(frozenRows.rows.map((r) => r.property_name), ["Alpha"]);
  assert.equal(frozenRows.propertyScope.id, "group:1");
  assert.equal(getTeamQuarter("2020-Q1").kpis.find((k) => k.id === "mnt_clean_movein").value, capturedValue);
  assert.equal(getTeamQuarter("2020-Q1", true).kpis.find((k) => k.id === "mnt_clean_movein").value, capturedValue);
});

test("property display names survive discovery replacement and invalid scopes fail closed", () => {
  run("DELETE FROM property_groups");
  run("INSERT INTO property_groups (id,label,source_field,synced_at) VALUES ('group:1','AppFolio group 1','property_group_id','later')");
  assert.equal(queryOne(`SELECT COALESCE(pgc.display_name,pg.label) label FROM property_groups pg
    LEFT JOIN property_group_config pgc ON pgc.group_id=pg.id WHERE pg.id='group:1'`).label, "Quality Turns");

  run("UPDATE kpi_config SET property_group_override = 'missing-group' WHERE id = 'mnt_clean_movein'");
  const kpi = computeTeamQuarter("2020-Q2").kpis.find((k) => k.id === "mnt_clean_movein");
  assert.equal(kpi.propertyScope.valid, false);
  assert.equal(kpi.value, null);
  assert.match(kpi.dataQuality, /not present/);
});

function unscoped() {
  run("INSERT INTO team_settings (key, value, updated_at) VALUES ('bonus_eligible_property_group', '\"\"', 'now') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  run("UPDATE kpi_config SET property_group_override = NULL");
  run("DELETE FROM quarter_results");
}

test("work order time to completion uses average or median and saved thresholds", () => {
  getDb();
  unscoped();
  run("DELETE FROM work_orders");
  run(`INSERT INTO work_orders (id, property_name, unit, description, assigned_user, created_date, completed_date) VALUES
    ('a','P','1','A','Ada','2020-01-01','2020-01-02'),
    ('b','P','2','B','Bea','2020-01-01','2020-01-11'),
    ('c','P','3','C','Cy','2020-01-01','2020-01-31'),
    ('neg','P','4','Neg','Ada','2020-02-01','2020-01-15'),
    ('out','P','5','Out','Ada','2020-04-01','2020-05-01')`);
  run(`INSERT INTO team_settings (key, value, updated_at) VALUES ('wo_completion_stat', '"average"', 'now')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  run("UPDATE kpi_config SET active = 1, tiers = ? WHERE id = 'mnt_wo_ttc'", [JSON.stringify({
    good: { threshold: 12, payout: 0 }, better: { threshold: 5, payout: 0 }, best: { threshold: 2, payout: 0 },
  })]);
  assert.equal(completionStat([1, 10, 30], "average"), 13.7);
  assert.equal(completionStat([1, 10, 30], "median"), 10);
  let kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "mnt_wo_ttc");
  assert.equal(kpi.value, 13.7);
  assert.equal(kpi.tier, "none");
  assert.equal(getTeamDrilldown("team_mnt_wo_ttc", "2020-Q1").rows.length, 3);
  run(`UPDATE team_settings SET value = '"median"' WHERE key = 'wo_completion_stat'`);
  kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "mnt_wo_ttc");
  assert.equal(kpi.value, 10);
  assert.equal(kpi.tier, "good");
  run(`UPDATE team_settings SET value = '"Ada"' WHERE key = 'wo_ttc_assignees'`);
  kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "mnt_wo_ttc");
  assert.equal(kpi.value, 1);
  run(`UPDATE team_settings SET value = '""' WHERE key = 'wo_ttc_assignees'`);
});

test("an inspection is completed from inspected_on or a normalized status, and open or canceled rows stay out", () => {
  const completed = ["Done", "Completed", "Complete"];
  const excluded = ["Scheduled", "Pending", "In Progress", "New"];
  assert.equal(inspectionIsCompleted({ status: "DONE", inspected_on: "2020-02-01" }, completed, excluded), true);
  assert.equal(inspectionIsCompleted({ status: "signed" }, completed, excluded), true);
  assert.equal(inspectionIsCompleted({ status: "Inspected" }, completed, excluded), true);
  assert.equal(inspectionIsCompleted({ status: "CLOSED" }, completed, excluded), true);
  assert.equal(inspectionIsCompleted({ status: "", inspected_on: "2020-02-01" }, completed, excluded), true);
  assert.equal(inspectionIsCompleted({ status: "Out for Signing", inspected_on: "2020-02-01" }, completed, excluded), true);
  assert.equal(inspectionIsCompleted({ status: "Out for Signing" }, completed, excluded), false);
  assert.equal(inspectionIsCompleted({ status: "IN-PROGRESS", inspected_on: "2020-02-01" }, completed, excluded), false);
  assert.equal(inspectionIsCompleted({ status: "NEW", inspected_on: "2020-02-01" }, completed, excluded), false);
  assert.equal(inspectionIsCompleted({ status: "Scheduled", inspected_on: "2020-02-01" }, completed, excluded), false);
  assert.equal(inspectionIsCompleted({ status: "Canceled", inspected_on: "2020-02-01", marked_done_on: "2020-02-01" }, completed, excluded), false);
  assert.equal(inspectionIsCompleted({ status: "Cancelled by User", inspected_on: "2020-02-01" }, completed, excluded), false);
  assert.equal(inspectionIsCompleted({ status: "Pending" }, completed, excluded), false);
  assert.equal(mapInspectionDetailRow({ inspection_status: "SIGNED", inspected_on: "2020-02-02", inspection_name: "Building Walkthrough" }, 4).status, "SIGNED");
  assert.equal(mapInspectionDetailRow({ status: "Done", inspection_status: "NEW" }).status, "Done");
  assert.equal(mapInspectionDetailRow({}, 3).inspection_id, "ins-3");
  const mapped = mapInspectionDetailRow({
    inspection_name: "914 Wisconsin St",
    template_name: "Common area inspection",
    template_id: 44,
    unit_id: "",
    inspection_date: "2026-11-25",
    marked_done_on: "2026-11-25",
  }, 1);
  assert.equal(mapped.template_name, "Common area inspection");
  assert.equal(mapped.template_id, "44");
  assert.equal(mapped.unit_id, "");
  assert.equal(mapped.inspected_on, "2026-11-25");
  const rule = {
    keywords: DEFAULT_TEAM_SETTINGS.inspection_name_contains,
    excludeNames: DEFAULT_TEAM_SETTINGS.inspection_exclude_names,
    countPropertyLevel: true,
  };
  assert.equal(inspectionCountsAsBuilding({ inspection_name: "914 Wisconsin St", unit: "", unit_id: "" }, rule), true);
  assert.equal(inspectionCountsAsBuilding({ inspection_name: "Unit Turnover", unit: "4", unit_id: "u4" }, rule), false);
  assert.equal(inspectionCountsAsBuilding({ inspection_name: "1223 movenout", unit: "", unit_id: "" }, rule), false);
  assert.equal(inspectionCountsAsBuilding({ inspection_name: "Move in", unit: "2", unit_id: "u2" }, rule), false);
  assert.equal(inspectionCountsAsBuilding({
    inspection_name: "4B", unit: "4B", unit_id: "u4", template_name: "Common area inspection",
  }, rule), true);
  assert.equal(inspectionCountsAsBuilding({
    inspection_name: "Building Walkthrough", unit: "1", unit_id: "u1",
  }, rule), true);
});

test("building inspections score the selected quarter as a percent of portfolio units", () => {
  getDb();
  unscoped();
  for (const table of ["inspections", "units", "properties"]) run("DELETE FROM " + table);
  run("INSERT INTO properties (id, property_name, unit_count) VALUES ('p1','One',3),('p2','Two',2),('p3','Three',1)");
  run(`INSERT INTO units (id, property_id, property_name, unit_name, rentable) VALUES
    ('i1','p1','One','1','Yes'),('i2','p1','One','2','Yes'),('i3','p1','One','3','No'),
    ('i4','p2','Two','1','Yes'),('i5','p2','Two','2','Yes')`);
  run(`INSERT INTO inspections (inspection_id, inspection_name, property_name, property_id, status, marked_done_on, inspected_on) VALUES
    ('done','Building Walkthrough','One','p1','Completed','2020-02-15','2020-02-15'),
    ('later','Building Walkthrough','Three','p3','Completed','2020-04-01','2020-04-01'),
    ('sched','Building Walkthrough','Two','p2','Scheduled','','2020-02-20')`);
  run("DELETE FROM app_state WHERE key IN ('pm_inspections_percent_v1', 'pm_inspections_tiers_v3')");
  run("UPDATE kpi_config SET tiers = ? WHERE id = 'pm_inspections'", [JSON.stringify({
    good: { threshold: 40, payout: 0 }, better: { threshold: 50, payout: 0 }, best: { threshold: 60, payout: 0 },
  })]);
  seedKpiConfig();
  const migrated = JSON.parse(queryOne("SELECT tiers FROM kpi_config WHERE id = 'pm_inspections'").tiers);
  assert.equal(migrated.good.threshold, 15);
  assert.equal(migrated.better.threshold, 20);
  assert.equal(migrated.best.threshold, 25);
  assert.equal(queryOne("SELECT unit FROM kpi_config WHERE id = 'pm_inspections'").unit, "percent");
  run("DELETE FROM app_state WHERE key IN ('pm_inspections_percent_v1', 'pm_inspections_tiers_v3')");
  run("UPDATE kpi_config SET tiers = ? WHERE id = 'pm_inspections'", [JSON.stringify({
    good: { threshold: 22, payout: 0 }, better: { threshold: 33, payout: 0 }, best: { threshold: 44, payout: 0 },
  })]);
  seedKpiConfig();
  assert.equal(JSON.parse(queryOne("SELECT tiers FROM kpi_config WHERE id = 'pm_inspections'").tiers).good.threshold, 22);
  run("UPDATE kpi_config SET tiers = ? WHERE id = 'pm_inspections'", [JSON.stringify({
    good: { threshold: 15, payout: 0 }, better: { threshold: 20, payout: 0 }, best: { threshold: 25, payout: 0 },
  })]);
  let kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "pm_inspections");
  assert.equal(kpi.value, 60);
  assert.equal(kpi.tier, "best");
  let drill = getTeamDrilldown("team_pm_inspections", "2020-Q1");
  assert.equal(drill.rows.length, 1);
  assert.equal(drill.rows[0].unit_count, 3);
  assert.match(drill.title, /3 of 5 = 60%/);
  run(`INSERT INTO team_settings (key, value, updated_at) VALUES ('inspection_include_non_revenue', 'false', 'now')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "pm_inspections");
  assert.equal(kpi.value, 50);
  drill = getTeamDrilldown("team_pm_inspections", "2020-Q1");
  assert.equal(drill.rows[0].unit_count, 2);
  assert.match(drill.title, /2 of 4 = 50%/);
  run(`UPDATE team_settings SET value = 'true' WHERE key = 'inspection_include_non_revenue'`);
});

test("inspected_on completes a walkthrough when marked_done_on is blank and the status is not open or canceled", () => {
  getDb();
  unscoped();
  for (const table of ["inspections", "units", "properties"]) run("DELETE FROM " + table);
  const properties = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"];
  run("INSERT INTO properties (id, property_name, unit_count) VALUES " + properties.map((name, i) => `('p${i + 1}','${name}',1)`).join(","));
  run("INSERT INTO units (id, property_id, property_name, unit_name, rentable) VALUES " + properties.map((name, i) => `('u${i + 1}','p${i + 1}','${name}','1','Yes')`).join(","));
  run(`INSERT INTO inspections (inspection_id, inspection_name, property_name, property_id, status, marked_done_on, inspected_on) VALUES
    ('signed','Building Walkthrough','One','p1','SIGNED','','2020-02-02'),
    ('inspected','Building Walkthrough','Two','p2','Inspected','','2020-01-15'),
    ('closed','Building Walkthrough','Three','p3','CLOSED','','2020-03-01'),
    ('dated','Building Walkthrough','Four','p4','','','2020-02-20'),
    ('sched','Building Walkthrough','Five','p5','Scheduled','','2020-02-20'),
    ('progress','Building Walkthrough','Six','p6','IN PROGRESS','','2020-02-20'),
    ('cancel','Building Walkthrough','Seven','p7','Canceled','','2020-02-20'),
    ('later','Building Walkthrough','Eight','p8','Done','','2020-05-01')`);
  run("DELETE FROM app_state WHERE key = 'inspection_status_labels_v1'");
  run(`INSERT INTO team_settings (key, value, updated_at) VALUES
    ('inspection_completed_statuses', ?, 'now'),
    ('inspection_excluded_statuses', ?, 'now')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [
    JSON.stringify(["Done", "Completed", "Complete"]),
    JSON.stringify(["Scheduled", "Pending", "In Progress", "In-Progress", "New"]),
  ]);
  seedKpiConfig();
  assert.deepEqual(JSON.parse(queryOne("SELECT value FROM team_settings WHERE key = 'inspection_completed_statuses'").value),
    ["Done", "Completed", "Complete", "Inspected", "Closed", "Signed"]);
  assert.ok(JSON.parse(queryOne("SELECT value FROM team_settings WHERE key = 'inspection_excluded_statuses'").value).includes("Canceled"));
  run(`UPDATE team_settings SET value = ? WHERE key = 'inspection_completed_statuses'`, [JSON.stringify(["Done", "Completed", "Complete"])]);
  const kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "pm_inspections");
  assert.equal(kpi.value, 50);
  assert.equal(kpi.detail, "4 of 8 units");
  const names = getTeamDrilldown("team_pm_inspections", "2020-Q1").rows.map((row) => row.property_name).sort();
  assert.deepEqual(names, ["Four", "One", "Three", "Two"]);
  const later = computeTeamQuarter("2020-Q2").kpis.find((row) => row.id === "pm_inspections");
  assert.equal(later.value, 12.5);
  assert.equal(later.detail, "1 of 8 units");
});

test("property-level inspections count without a walkthrough name, and move-out names do not", () => {
  getDb();
  unscoped();
  for (const table of ["inspections", "units", "properties"]) run("DELETE FROM " + table);
  const q4 = [
    ["511-515 Vallejo St", "NEW", ""],
    ["517-521 Vallejo St", "IN PROGRESS", ""],
    ["Baker / Grove St", "NEW", ""],
    ["1665 Golden Gate Ave", "IN PROGRESS", ""],
    ["914 Wisconsin St", "DONE", "2026-11-25"],
    ["1170 Guerrero St", "IN PROGRESS", ""],
    ["Sanchez/Elizabeth", "DONE", "2026-12-11"],
    ["179-189 Castro St", "DONE", "2026-12-11"],
    ["2852 California St", "IN PROGRESS", ""],
    ["4069-4071 24th St", "IN PROGRESS", ""],
    ["315-319 Guerrero St", "DONE", "2026-12-11"],
    ["50-60 Camp St", "DONE", "2026-12-11"],
    ["3178 16th St", "DONE", "2026-12-09"],
    ["Grant/Greenwich St", "DONE", "2026-11-04"],
    ["2300 Buchanan St", "DONE", "2026-11-03"],
    ["354 11th Ave", "DONE", "2026-10-09"],
    ["463 25th Ave", "DONE", "2026-10-12"],
    ["234 26th Ave", "DONE", "2026-12-03"],
    ["120 Parker Avenue", "DONE", "2026-10-21"],
  ];
  run("INSERT INTO properties (id, property_name, unit_count) VALUES " + q4.map((_, i) => `('p${i}','${q4[i][0].replace(/'/g, "''")}',1)`).join(","));
  run("INSERT INTO units (id, property_id, property_name, unit_name, rentable) VALUES " + q4.map((row, i) => `('u${i}','p${i}','${row[0].replace(/'/g, "''")}','1','Yes')`).join(","));
  run("INSERT INTO inspections (inspection_id, inspection_name, property_name, property_id, unit, unit_id, template_name, template_id, status, marked_done_on) VALUES " +
    q4.map((row, i) => `('q${i}','${row[0].replace(/'/g, "''")}','${row[0].replace(/'/g, "''")}','p${i}','','','','','${row[1]}','${row[2]}')`).join(","));
  run(`INSERT INTO inspections (inspection_id, inspection_name, property_name, property_id, unit, unit_id, template_name, status, marked_done_on) VALUES
    ('turn','Unit Turnover','914 Wisconsin St','p4','2','u-turn','','DONE','2026-11-01'),
    ('common','4B','4069-4071 24th St','p9','4B','u-common','Common area inspection','DONE','2026-11-02')`);
  run("DELETE FROM app_state WHERE key = 'inspection_building_rule_v1'");
  run(`INSERT INTO team_settings (key, value, updated_at) VALUES ('inspection_name_contains', ?, 'now')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [JSON.stringify("building walkthrough")]);
  seedKpiConfig();
  assert.equal(JSON.parse(queryOne("SELECT value FROM team_settings WHERE key = 'inspection_name_contains'").value),
    DEFAULT_TEAM_SETTINGS.inspection_name_contains);
  const drill = getTeamDrilldown("team_pm_inspections", "2026-Q4");
  const names = drill.rows.map((row) => row.property_name).sort();
  assert.equal(names.filter((name) => q4.some((row) => row[0] === name && row[1] === "DONE")).length, 12);
  assert.equal(q4.filter((row) => row[1] === "DONE").length, 12);
  assert.ok(!names.includes("511-515 Vallejo St"));
  assert.ok(names.includes("914 Wisconsin St"));
  assert.ok(names.includes("4069-4071 24th St"));
  assert.equal(drill.rows.find((row) => row.property_name === "4069-4071 24th St").unit_count, 1);
});

test("quarter catch-up locks only the latest ended quarter on or after 2026-12-31", () => {
  getDb();
  assert.equal(mostRecentEndedQuarter(new Date("2026-12-14T18:00:00Z")), "2026-Q3");
  assert.equal(quarterLastDay("2026-Q3"), "2026-09-30");
  assert.equal(quarterLastDay("2026-Q4"), "2026-12-31");
  run("DELETE FROM quarter_results");
  const during = catchUpEndedQuarter(new Date("2026-12-14T18:00:00Z"));
  assert.equal(during.locked, false);
  assert.equal(during.quarter, "2026-Q3");
  assert.equal(during.reason, "before-cutoff");
  assert.equal(queryOne("SELECT COUNT(*) c FROM quarter_results").c, 0);
  const lastDay = catchUpEndedQuarter(new Date("2026-12-31T23:50:00Z"));
  assert.equal(lastDay.locked, false);
  assert.equal(lastDay.quarter, "2026-Q3");
  const locked = catchUpEndedQuarter(new Date("2027-01-01T08:00:00Z"));
  assert.equal(locked.locked, true);
  assert.equal(locked.quarter, "2026-Q4");
  const again = catchUpEndedQuarter(new Date("2027-01-15T08:00:00Z"));
  assert.equal(again.locked, false);
  assert.equal(again.reason, "exists");
  assert.equal(queryOne("SELECT COUNT(*) c FROM quarter_results").c, 1);
});

test("vendor exempt tag is removed from the in-scope insurance count", () => {
  getDb();
  unscoped();
  run("DELETE FROM vendors");
  const future = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const past = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  run(`INSERT INTO vendors (id, vendor_name, liability_expires, status, tags, insurance_exempt, exempt_tag) VALUES
    ('v1','Tagged','${future}','active','No Insurance Needed',0,''),
    ('v2','Flagged','${past}','active','',1,'No Insurance Needed'),
    ('v3','Current','${future}','active','',0,''),
    ('v4','Expired','${past}','active','',0,''),
    ('v5','Hidden','${past}','do_not_use','No Insurance Needed',1,'No Insurance Needed')`);
  const kpi = computeTeamQuarter(currentQuarter()).kpis.find((row) => row.id === "bk_vendor_ins");
  assert.equal(kpi.value, 50);
  assert.equal(kpi.inScope, 2);
  assert.match(kpi.detail, /1 of 2 in scope; 2 exempt/);
  const drill = getTeamDrilldown("team_bk_vendor_ins", currentQuarter());
  assert.deepEqual(drill.rows.map((row) => row.vendor_name).sort(), ["Current", "Expired"]);
  assert.match(drill.title, /2 in scope/);
  const now = new Date();
  const vendors = [
    { vendor_name: "Tagged", liability_expires: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10), status: "active", tags: "No Insurance Needed", insurance_exempt: 0, exempt_tag: "", custom_fields: "{}" },
    { vendor_name: "Flagged", liability_expires: new Date(Date.now() - 86400000).toISOString().slice(0, 10), status: "active", tags: "", insurance_exempt: 1, exempt_tag: "No Insurance Needed", custom_fields: "{}" },
    { vendor_name: "Current", liability_expires: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10), status: "active", tags: "", insurance_exempt: 0, exempt_tag: "", custom_fields: "{}" },
    { vendor_name: "Expired", liability_expires: new Date(Date.now() - 86400000).toISOString().slice(0, 10), status: "active", tags: "", insurance_exempt: 0, exempt_tag: "", custom_fields: "{}" },
    { vendor_name: "Hidden", liability_expires: new Date(Date.now() - 86400000).toISOString().slice(0, 10), status: "do_not_use", tags: "No Insurance Needed", insurance_exempt: 1, exempt_tag: "No Insurance Needed", custom_fields: "{}" },
  ];
  const summary = vendorInsuranceSummary(vendors, DEFAULT_TEAM_SETTINGS, now);
  const ops = vendorComplianceCounts(vendors, DEFAULT_TEAM_SETTINGS, now);
  assert.equal(ops.exempt, summary.exempt);
  assert.equal(ops.inScope, summary.inScope);
  assert.equal(ops.exempt, 2);
  assert.equal(ops.inScope, 2);
  assert.equal(ops.tracked + ops.missing, ops.inScope);
  const today = new Date().toISOString().slice(0, 10);
  assert.notEqual(classifyVendorLiability({ liability_expires: today, status: "active", tags: "", insurance_exempt: 0, custom_fields: "{}" }, DEFAULT_TEAM_SETTINGS, now), "expired");
});

test("commercial tenant insurance scores in the bookkeeping rollup and expired policies are not covered", async () => {
  getDb();
  unscoped();
  run("DELETE FROM tenant_insurance");
  run("DELETE FROM commercial_units");
  run("DELETE FROM properties");
  run("DELETE FROM property_groups");
  run("DELETE FROM property_group_members");
  run("DELETE FROM app_state WHERE key = 'commercial_insurance_scored_v1'");
  run("DELETE FROM app_state WHERE key = 'property_group_directory'");
  run(`INSERT INTO team_settings (key, value, updated_at) VALUES ('commercial_insurance_bonus', 'false', 'now')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  run(`INSERT INTO team_settings (key, value, updated_at) VALUES ('commercial_property_group_id', '""', 'now')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const future = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const past = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  run(`INSERT INTO properties (id, property_name) VALUES ('p1','P'), ('p2','Other')`);
  run(`INSERT INTO property_groups (id, label, source_field, synced_at) VALUES
    ('property_group_id:11','Commercial Properties','property_group_directory','now'),
    ('property_group_id:2','AppFolio group 2','property_group_id','now')`);
  run(`INSERT INTO property_group_members (group_id, property_id) VALUES ('property_group_id:11','p1'), ('property_group_id:2','p2')`);
  run(`INSERT INTO app_state (key, value) VALUES ('property_group_directory', '{"ok":true}')`);
  run(`INSERT INTO tenant_insurance (tenant_name, property_name, property_id, unit, tenant_type, status, insurance_expiration, primary_tenant) VALUES
    ('Com Current','P','p1','1','Financially Responsible','Current','${future}','Yes'),
    ('Com Expired','P','p1','2','Financially Responsible','Current','${past}','Yes'),
    ('Com None','P','p1','3','Financially Responsible','Current','','Yes'),
    ('Com Current 2','P','p1','8','Financially Responsible','Current','${future}','Yes'),
    ('Co Signer','P','p1','1','Co-signer','Current','${future}','No'),
    ('Roommate','P','p1','1','Other Occupant','Current','${future}','No'),
    ('Shop','Other','p2','Store','Commercial','Current','${future}','Yes'),
    ('Com Past','P','p1','7','Financially Responsible','Past','${future}','Yes')`);
  const quarter = currentQuarter();
  run("INSERT INTO commercial_units (unit_id, property_name, unit_name, tenant_name, created_at) VALUES ('store','Other','Store','Shop','now')");
  const result = computeTeamQuarter(quarter);
  const commercial = result.kpis.find((row) => row.id === "bk_commercial_ins");
  assert.equal(commercial.department, "Bookkeeping");
  assert.equal(commercial.active, true);
  assert.equal(commercial.countsTowardBonus, true);
  assert.equal(commercial.configured, true);
  assert.equal(commercial.unit, "percent");
  assert.equal(commercial.direction, "higher_is_better");
  assert.deepEqual(["good", "better", "best"].map((tier) => commercial.tiers[tier].threshold), [75, 85, 95]);
  assert.equal(scoreTier(74.9, commercial.tiers, commercial.direction).tier, "none");
  assert.equal(scoreTier(75, commercial.tiers, commercial.direction).tier, "good");
  assert.equal(scoreTier(85, commercial.tiers, commercial.direction).tier, "better");
  assert.equal(scoreTier(95, commercial.tiers, commercial.direction).tier, "best");
  assert.equal(commercial.value, 50);
  assert.equal(commercial.tier, "none");
  const bookkeeper = result.employees.find((employee) => Number(employee.allocations?.Bookkeeping) > 0);
  const scoredLine = bookkeeper.breakdown.find((line) => line.kpi === "Commercial Tenant Insurance %");
  assert.ok(scoredLine);
  assert.equal(scoredLine.department, "Bookkeeping");
  assert.equal(scoredLine.tier, "none");
  assert.equal(queryOne("SELECT key FROM team_settings WHERE key = 'commercial_insurance_bonus'"), undefined);
  const commercialRows = getTeamDrilldown("team_bk_commercial_ins", quarter).rows;
  assert.deepEqual(commercialRows.map((row) => row.tenant_name).sort(), ["Com Current", "Com Current 2", "Com Expired", "Com None"]);
  assert.equal(commercialRows.some((row) => row.tenant_name === "Shop" || row.tenant_name === "Co Signer" || row.tenant_name === "Roommate"), false);
  const rentersRows = getTeamDrilldown("team_bk_renters_ins", quarter).rows;
  assert.equal(rentersRows.some((row) => ["Com Current", "Com Current 2", "Com Expired", "Com None"].includes(row.tenant_name)), false);
  assert.ok(rentersRows.some((row) => row.tenant_name === "Shop"));
  assert.ok(rentersRows.some((row) => row.tenant_name === "Co Signer"));
  const dashboard = await buildDashboard("this_month");
  const tracked = dashboard.dashboard.operations.insurance.tenants.commercialTracked;
  const withPolicy = commercialRows.filter((row) => String(row.insurance_expiration || "").trim());
  assert.equal(tracked, withPolicy.length);
  assert.equal(tracked, 3);
  run("DELETE FROM quarter_results WHERE quarter = '2019-Q4'");
  run("INSERT INTO quarter_results (quarter, payload, snapshot_at) VALUES (?, ?, ?)", [
    "2019-Q4",
    JSON.stringify({
      kpis: [{ id: "bk_commercial_ins", value: 90, unit: "percent", active: true, scope: "department", department: "Bookkeeping", countsTowardBonus: false }],
      departments: [],
      employees: [{ id: "melinda", allocations: { Bookkeeping: 1 } }],
    }),
    "2019-12-31T00:00:00.000Z",
  ]);
  const retro = getTeamQuarter("2019-Q4", true);
  const retroKpi = retro.kpis.find((row) => row.id === "bk_commercial_ins");
  assert.equal(retroKpi.countsTowardBonus, true);
  assert.equal(retroKpi.tier, "better");
  const retroLine = retro.employees.find((row) => row.id === "melinda").breakdown
    .find((line) => line.kpi === "Commercial Tenant Insurance %");
  assert.equal(retroLine.tier, "better");
  assert.equal(retroLine.payout, 750);
  run("DELETE FROM quarter_results WHERE quarter = '2019-Q4'");
});

test("a missing Commercial Properties group leaves Operations and Team Performance without a value", async () => {
  getDb();
  unscoped();
  run("DELETE FROM tenant_insurance");
  run("DELETE FROM properties");
  run("DELETE FROM property_groups");
  run("DELETE FROM property_group_members");
  run("DELETE FROM app_state WHERE key = 'property_group_directory'");
  run(`INSERT INTO team_settings (key, value, updated_at) VALUES ('commercial_property_group_id', '""', 'now')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  run("INSERT OR REPLACE INTO properties (id, property_name) VALUES ('p1','P')");
  run(`INSERT INTO property_groups (id, label, source_field, synced_at) VALUES ('property_group_id:11','AppFolio group 11','property_group_id','now')`);
  run("INSERT INTO property_group_members (group_id, property_id) VALUES ('property_group_id:11','p1')");
  run(`INSERT INTO app_state (key, value) VALUES ('property_group_directory', '{"ok":true}')`);
  run(`INSERT INTO tenant_insurance (tenant_name, property_name, property_id, unit, status, insurance_expiration, primary_tenant) VALUES
    ('Ada','P','p1','1','Current','2099-01-01','Yes')`);
  const quarter = currentQuarter();
  const missing = computeTeamQuarter(quarter).kpis.find((row) => row.id === "bk_commercial_ins");
  assert.equal(missing.value, null);
  assert.equal(missing.detail, null);
  assert.notEqual(missing.value, 0);
  let dashboard = await buildDashboard("this_month");
  assert.equal(dashboard.dashboard.operations.insurance.tenants.commercialTracked, null);
  run(`UPDATE team_settings SET value = '"11"' WHERE key = 'commercial_property_group_id'`);
  const ignored = computeTeamQuarter(quarter).kpis.find((row) => row.id === "bk_commercial_ins");
  assert.equal(ignored.value, null);
  run(`UPDATE app_state SET value = '{"ok":false}' WHERE key = 'property_group_directory'`);
  const fallback = computeTeamQuarter(quarter).kpis.find((row) => row.id === "bk_commercial_ins");
  assert.equal(fallback.value, 100);
  dashboard = await buildDashboard("this_month");
  assert.equal(dashboard.dashboard.operations.insurance.tenants.commercialTracked, 1);
  run(`UPDATE team_settings SET value = '""' WHERE key = 'commercial_property_group_id'`);
  const unset = computeTeamQuarter(quarter).kpis.find((row) => row.id === "bk_commercial_ins");
  assert.equal(unset.value, null);
  dashboard = await buildDashboard("this_month");
  assert.equal(dashboard.dashboard.operations.insurance.tenants.commercialTracked, null);
});

test("delinquency is current-period unpaid over charged rent and drops evict and manual exclusions from both sides", () => {
  getDb();
  unscoped();
  run("DELETE FROM rent_charges");
  run("DELETE FROM rent_exclusions");
  run(`INSERT INTO rent_charges (property_name, unit_name, unit_id, tenant_name, tenant_status, account_name, charge_date, charge_amount, unpaid_amount) VALUES
    ('P','1','u1','Ada','Current','Rent','2020-02-01',1000,100),
    ('P','2','u2','Bea','Past','Rent','2020-02-01',1000,1000),
    ('P','3','u3','Cy','Evict','Rent','2020-02-01',500,500),
    ('P','1','u1','Ada','Current','Utilities','2020-02-01',100,100),
    ('P','1','u1','Ada','Current','Rent','2019-12-01',800,800),
    ('P','5','u5','Eve','Current','Rent Income','2020-02-01',400,400),
    ('P','8','u8','NoAmt','Current','Rent','2020-02-01',999,NULL)`);
  run(`INSERT INTO team_settings (key, value, updated_at) VALUES ('exclude_evict_from_rent', 'true', 'now')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  let kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "bk_delinquent_rent");
  assert.equal(kpi.value, 10);
  assert.equal(kpi.tier, "none");
  assert.equal(kpi.thresholdStrict, true);
  assert.match(kpi.detail, /\$100\.00 unpaid \/ \$1,000\.00 charged; excluded \$500\.00/);
  assert.equal(kpi.unit, "percent");
  let drill = getTeamDrilldown("team_bk_delinquent_rent", "2020-Q1");
  assert.equal(drill.rows.find((row) => row.tenant_name === "Cy").excluded, "Evict");
  assert.equal(drill.rows.find((row) => row.tenant_name === "Bea").excluded, "Not current");
  assert.equal(drill.rows.some((row) => row.account_name === "Utilities"), false);
  assert.equal(drill.rows.reduce((sum, row) => sum + Number(row.excluded_amount || 0), 0), 500);
  run(`INSERT INTO rent_charges (property_name, unit_name, unit_id, tenant_name, tenant_status, account_name, charge_date, charge_amount, unpaid_amount)
       VALUES ('P','4','u4','Dee','Current','Rent','2020-02-01',200,0)`);
  run("INSERT INTO rent_exclusions (unit_id, property_name, unit_name, start_date, end_date, created_at) VALUES ('u1','P','1','','','now')");
  kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "bk_delinquent_rent");
  assert.equal(kpi.value, 0);
  assert.match(kpi.detail, /excluded \$600\.00/);
  run(`UPDATE team_settings SET value = 'false' WHERE key = 'exclude_evict_from_rent'`);
  kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "bk_delinquent_rent");
  assert.equal(kpi.value, 71.43);
  assert.match(kpi.detail, /\$500\.00 unpaid \/ \$700\.00 charged; excluded \$100\.00/);
  run(`UPDATE team_settings SET value = ? WHERE key = 'rent_gl_accounts'`, [JSON.stringify(["Rent", "Rent Assistance Payment", "Rent Income"])]);
  run(`UPDATE team_settings SET value = 'true' WHERE key = 'exclude_evict_from_rent'`);
  run("DELETE FROM rent_exclusions");
  kpi = computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "bk_delinquent_rent");
  assert.equal(kpi.value, 31.25);
  run(`UPDATE team_settings SET value = ? WHERE key = 'rent_gl_accounts'`, [JSON.stringify(["Rent", "Rent Assistance Payment"])]);
});

test("non-revenue dates and manual vacancy ranges are removed after a unit returns to revenue", () => {
  getDb();
  unscoped();
  run("DELETE FROM non_revenue_periods");
  const observed = observeNonRevenue([
    { unit_id: "n1", property_name: "P", unit_name: "1", rentable: "No" },
  ], "2020-06-01");
  assert.equal(observed.sawDates, false);
  observeNonRevenue([{ unit_id: "n1", property_name: "P", unit_name: "1", rentable: "No" }], "2020-06-05");
  assert.equal(queryOne("SELECT COUNT(*) c FROM non_revenue_periods WHERE unit_id = 'n1'").c, 1);
  observeNonRevenue([{ unit_id: "n1", property_name: "P", unit_name: "1", rentable: "Yes" }], "2020-06-10");
  assert.equal(queryOne("SELECT end_date, source FROM non_revenue_periods WHERE unit_id = 'n1'").end_date, "2020-06-09");
  const dated = observeNonRevenue([{
    unit_id: "n2", property_name: "P", unit_name: "2", rentable: "Yes",
    non_revenue_start: "2020-01-01", non_revenue_end: "2020-01-15",
  }], "2020-08-01");
  assert.equal(dated.sawDates, true);
  observeNonRevenue([{ unit_id: "n2", property_name: "P", unit_name: "2", rentable: "Yes" }], "2020-08-02");
  assert.equal(queryOne("SELECT end_date FROM non_revenue_periods WHERE unit_id = 'n2' AND source = 'appfolio'").end_date, "2020-01-15");
  const overlap = vacancyGap("2020-01-01", "2020-01-31", [
    { start_date: "2020-01-01", end_date: "2020-01-10" },
    { start_date: "2020-01-05", end_date: "2020-01-10" },
  ]);
  assert.equal(overlap.excludedDays, 10);
  assert.equal(overlap.days, 20);

  for (const table of ["lease_history", "units", "non_revenue_periods", "vacancy_exclusions", "quarter_results"]) run("DELETE FROM " + table);
  run("INSERT INTO units (id, property_id, property_name, unit_name, rentable) VALUES ('u9','p9','Elm','9','Yes')");
  run(`INSERT INTO lease_history (unit_id, property_name, unit_name, tenant_name, move_in, move_out) VALUES
    ('u9','Elm','9','Old','2019-06-01','2020-01-01'),
    ('u9','Elm','9','New','2020-01-31','')`);
  assert.equal(computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "pm_vacancy_days").value, 30);
  snapshotQuarter("2020-Q1", true);
  const stored = queryOne("SELECT payload FROM quarter_results WHERE quarter = '2020-Q1'").payload;
  assert.equal(JSON.parse(stored).kpis.find((row) => row.id === "pm_vacancy_days").value, 30);
  run(`INSERT INTO non_revenue_periods (unit_id, property_name, unit_name, start_date, end_date, source, observed_at)
       VALUES ('u9','Elm','9','2020-01-01','2020-01-10','appfolio','2020-02-01')`);
  run(`INSERT INTO vacancy_exclusions (unit_id, property_name, unit_name, start_date, end_date, created_at)
       VALUES ('u9','Elm','9','2020-01-01','2020-01-10','now')`);
  const viewed = getTeamQuarter("2020-Q1");
  assert.equal(queryOne("SELECT payload FROM quarter_results WHERE quarter = '2020-Q1'").payload, stored);
  const vacancy = viewed.kpis.find((row) => row.id === "pm_vacancy_days");
  assert.equal(vacancy.value, 20);
  assert.equal(vacancy.adjusted, true);
  assert.equal(vacancy.tier, "better");
  const storedKpis = JSON.parse(stored).kpis;
  for (const row of storedKpis) {
    if (row.id === "pm_vacancy_days") continue;
    assert.equal(viewed.kpis.find((item) => item.id === row.id).value, row.value);
  }
  const lines = viewed.employees.flatMap((employee) => employee.breakdown).filter((line) => line.kpi.startsWith("Vacancy Time"));
  assert.ok(lines.length >= 1);
  assert.ok(lines.every((line) => line.tier === "better"));
  const drill = getTeamDrilldown("team_pm_vacancy_days", "2020-Q1");
  assert.equal(drill.rows[0].gap_days, 20);
  assert.equal(drill.rows[0].excluded_days, 10);
  assert.equal(drill.adjusted, true);
});

test("a stored dollar unit for delinquent rent displays as a percent and does not rewrite the locked snapshot", () => {
  getDb();
  unscoped();
  run("UPDATE kpi_config SET unit = '$', tiers = ? WHERE id = 'bk_delinquent_rent'", [JSON.stringify({
    good: { threshold: "$10", payout: 0 }, better: { threshold: "$5", payout: 0 }, best: { threshold: "$2", payout: 0 },
  })]);
  run("UPDATE kpi_config SET unit = 'currency' WHERE id = 'bk_vendor_ins'");
  seedKpiConfig();
  assert.equal(queryOne("SELECT unit FROM kpi_config WHERE id = 'bk_delinquent_rent'").unit, "percent");
  assert.equal(queryOne("SELECT unit FROM kpi_config WHERE id = 'bk_vendor_ins'").unit, "percent");
  const tiers = JSON.parse(queryOne("SELECT tiers FROM kpi_config WHERE id = 'bk_delinquent_rent'").tiers);
  assert.deepEqual([tiers.good.threshold, tiers.better.threshold, tiers.best.threshold], [10, 5, 2]);
  const payload = {
    kpis: [{
      id: "bk_delinquent_rent", value: 13.1, unit: "currency", active: true, configured: true,
      dataQuality: "Provisional current-state reading — capture a locked month-end/quarter-end result before treating delinquency as final.",
      tiers: { good: { threshold: "$10", payout: 0 }, better: { threshold: "$5", payout: 0 }, best: { threshold: "$2", payout: 0 } },
      direction: "lower_is_better",
    }],
    departments: [], employees: [],
  };
  run("INSERT INTO quarter_results (quarter, payload, snapshot_at) VALUES ('2020-Q3', ?, '2020-10-01')", [JSON.stringify(payload)]);
  const stored = queryOne("SELECT payload FROM quarter_results WHERE quarter = '2020-Q3'").payload;
  const viewed = getTeamQuarter("2020-Q3").kpis.find((row) => row.id === "bk_delinquent_rent");
  assert.equal(viewed.unit, "percent");
  assert.equal(viewed.dataQuality, null);
  assert.equal(viewed.tiers.good.threshold, 10);
  assert.equal(queryOne("SELECT payload FROM quarter_results WHERE quarter = '2020-Q3'").payload, stored);
});

test("354B 11th Avenue is excluded from vacancy until that row is removed", () => {
  getDb();
  unscoped();
  for (const table of ["lease_history", "units", "non_revenue_periods", "vacancy_exclusions"]) run("DELETE FROM " + table);
  run("DELETE FROM app_state WHERE key = 'vacancy_whole_unit_354b'");
  seedKpiConfig();
  run("INSERT INTO units (id, property_id, property_name, unit_name, rentable) VALUES ('b','p11','11th Avenue','354B','Yes'),('o','po','Oak','1','Yes')");
  run(`INSERT INTO lease_history (unit_id, property_name, unit_name, tenant_name, move_in, move_out) VALUES
    ('b','11th Avenue','354B','A','2019-01-01','2020-01-01'),
    ('b','11th Avenue','354B','B','2020-01-31',''),
    ('o','Oak','1','C','2019-01-01','2020-01-01'),
    ('o','Oak','1','D','2020-01-11','')`);
  assert.equal(computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "pm_vacancy_days").value, 10);
  const seeded = queryOne("SELECT id FROM vacancy_exclusions WHERE unit_name = '354B 11th Avenue'");
  run("DELETE FROM vacancy_exclusions WHERE id = ?", [seeded.id]);
  seedKpiConfig();
  assert.equal(queryOne("SELECT COUNT(*) c FROM vacancy_exclusions WHERE unit_name = '354B 11th Avenue'").c, 0);
  assert.equal(computeTeamQuarter("2020-Q1").kpis.find((row) => row.id === "pm_vacancy_days").value, 20);
  snapshotQuarter("2020-Q1", true);
  const stored = queryOne("SELECT payload FROM quarter_results WHERE quarter = '2020-Q1'").payload;
  run("INSERT INTO vacancy_exclusions (unit_name, property_name, start_date, end_date, created_at) VALUES ('354-B', '11th Ave', '', '', 'now')");
  const viewed = getTeamQuarter("2020-Q1");
  assert.equal(viewed.kpis.find((row) => row.id === "pm_vacancy_days").value, 10);
  assert.equal(viewed.kpis.find((row) => row.id === "pm_vacancy_days").adjusted, true);
  assert.equal(queryOne("SELECT payload FROM quarter_results WHERE quarter = '2020-Q1'").payload, stored);
  const drill = getTeamDrilldown("team_pm_vacancy_days", "2020-Q1");
  assert.equal(drill.rows.find((row) => row.unit_name === "354B").excluded_days, "All");
});

test("charge detail rows keep an unpaid amount when only charge and paid amounts are present", () => {
  const row = mapChargeDetailRow({
    charge_amount: "1,000.00", paid_amount: "250", account_name: "Rent",
    charge_date: "2020-02-01T00:00:00Z", tenant_status: "3", unit_id: 9,
  });
  assert.equal(row.charge_amount, 1000);
  assert.equal(row.unpaid_amount, 750);
  assert.equal(row.tenant_status, "Evict");
  assert.equal(row.unit_id, "9");
  assert.equal(row.charge_date, "2020-02-01");
});