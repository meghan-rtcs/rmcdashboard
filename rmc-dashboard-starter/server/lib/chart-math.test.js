import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { donutCenterTotal, funnelStageRate, funnelStages, showingChartParts } from "./chart-math.js";
import { buildMaintenance, buildMarketing, getDrilldown } from "./aggregator.js";
import { getDb, run } from "./db.js";

const DASH = "\u2014";

function stageLabel(stage, index) {
  if (!(index > 0 && stage.rate != null)) return "";
  return stage.rate + (stage.arrow === "down" ? " \u2193" : "");
}

test("funnel rate is this stage over the previous stage only when the comparison is valid", () => {
  assert.deepEqual(funnelStageRate(26, 100, true), { text: "26%", arrow: "down" });
  assert.deepEqual(funnelStageRate(10, 10, true), { text: "100%", arrow: null });
  assert.deepEqual(funnelStageRate(0, 8, true), { text: "0%", arrow: "down" });
  assert.deepEqual(funnelStageRate(39, 26, true), { text: DASH, arrow: null });
  assert.deepEqual(funnelStageRate(429, 39, true), { text: DASH, arrow: null });
  assert.deepEqual(funnelStageRate(4, 0, true), { text: DASH, arrow: null });
  assert.deepEqual(funnelStageRate(4, 10, false), { text: DASH, arrow: null });
  assert.deepEqual(funnelStageRate(4, 10, undefined), { text: DASH, arrow: null });

  const stages = funnelStages([
    { label: "Inquiries", value: 100, period: "this_month" },
    { label: "Applications", value: 26, period: "this_month" },
    { label: "Approved", value: 39, period: "this_month" },
    { label: "Converted", value: 429, period: "last_month" },
  ]);
  assert.equal(stageLabel(stages[0], 0), "");
  assert.equal(stageLabel(stages[1], 1), "26% \u2193");
  assert.equal(stageLabel(stages[2], 2), DASH);
  assert.equal(stages[2].arrow, null);
  assert.equal(stageLabel(stages[3], 3), DASH);
  assert.equal(stages[3].arrow, null);
});

test("an empty donut total is zero, and showing slices cannot invent a row", () => {
  assert.equal(donutCenterTotal({ Completed: 0, "No-shows": 0, Other: 0 }), 0);
  assert.equal(donutCenterTotal({}), 0);
  assert.equal(donutCenterTotal(null), 0);
  const empty = showingChartParts(0, 1, 1);
  assert.deepEqual(empty, { Completed: 0, "No-shows": 0, Other: 0 });
  assert.equal(donutCenterTotal(empty), 0);
  const one = showingChartParts(1, 1, 0);
  assert.equal(donutCenterTotal(one), 1);
  assert.equal(one.Completed + one["No-shows"] + one.Other, 1);
});

function extractFunction(source, name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, name);
  let i = source.indexOf("(", start);
  let depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === "(") depth++;
    else if (source[i] === ")") {
      depth--;
      if (depth === 0) { i++; break; }
    }
  }
  while (source[i] !== "{") i++;
  depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error("unclosed " + name);
}

test("the page uses the same donut total and does not paint a down arrow on every funnel stage", () => {
  const html = fs.readFileSync(fileURLToPath(new URL("../../public/index.html", import.meta.url)), "utf8");
  const pageFn = extractFunction(html, "donutCenterTotal");
  const context = {};
  vm.runInNewContext(pageFn + "\nthis.fn = donutCenterTotal;", context);
  for (const data of [{ Completed: 0, "No-shows": 0, Other: 0 }, { Urgent: 2, Normal: 1, Low: 0 }, null]) {
    assert.equal(context.fn(data), donutCenterTotal(data));
  }
  const donut = extractFunction(html, "Donut");
  assert.match(donut, /sum = donutCenterTotal\(data\)/);
  assert.match(donut, /sum\.toLocaleString\(\)/);
  assert.doesNotMatch(donut, /const total = .* \|\| 1/);
  const funnel = extractFunction(html, "Funnel");
  assert.match(funnel, /s\.arrow === "down"/);
  assert.doesNotMatch(funnel, /steps\[i - 1\]\.value/);
  assert.match(html, /donutCenterTotal\(showingsData\) \+ " scheduled"/);
  assert.match(html, /m\.funnel\.stages/);
});

function ymd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

test("marketing and maintenance charts use one population for the number and the total", async () => {
  getDb();
  for (const table of ["guest_cards", "applications", "showings", "work_orders"]) run(`DELETE FROM ${table}`);

  const now = new Date();
  const inPeriod = ymd(new Date(now.getFullYear(), now.getMonth(), 15));
  const outPeriod = ymd(new Date(now.getFullYear(), now.getMonth() - 1, 15));

  const empty = buildMarketing("this_month");
  assert.equal(empty.showingsTotal, 0);
  assert.equal(donutCenterTotal(empty.showingsChart), 0);
  assert.deepEqual(empty.showingsChart, { Completed: 0, "No-shows": 0, Other: 0 });

  for (let i = 0; i < 4; i++) {
    run("INSERT INTO guest_cards (prospect_name, received_date, status) VALUES (?, ?, 'active')", ["In " + i, inPeriod]);
  }
  run("INSERT INTO guest_cards (prospect_name, received_date, status) VALUES ('Old', ?, 'active')", [outPeriod]);

  const apps = [
    ["Approved", "Approved"],
    ["Converting", "Converting"],
    ["Converting 2", "Converting"],
    ["Converted", "Converted"],
    ["Converted 2", "Converted"],
    ["Converted 3", "Converted"],
    ["Denied", "Denied"],
    ["Denied 2", "Denied"],
    ["Pending", "Decision Pending"],
    ["Canceled", "Canceled"],
  ];
  for (const [name, status] of apps) {
    run("INSERT INTO applications (applicant_name, status, received_date) VALUES (?, ?, ?)", [name, status, inPeriod]);
  }
  run("INSERT INTO applications (applicant_name, status, received_date) VALUES ('Old convert', 'Converted', ?)", [outPeriod]);

  run("INSERT INTO showings (status, showing_date) VALUES ('Completed', ?)", [inPeriod]);
  run("INSERT INTO showings (status, showing_date) VALUES ('No Show', ?)", [inPeriod]);
  run("INSERT INTO showings (status, showing_date) VALUES ('Canceled', ?)", [inPeriod]);
  run("INSERT INTO showings (status, showing_date) VALUES ('Scheduled', ?)", [inPeriod]);
  run("INSERT INTO showings (status, showing_date) VALUES ('Completed', ?)", [outPeriod]);

  const marketing = buildMarketing("this_month");
  assert.equal(marketing.funnel.period, "this_month");
  assert.equal(marketing.funnel.inquiries, 4);
  assert.equal(marketing.funnel.applications, 10);
  assert.equal(marketing.funnel.approved, 6);
  assert.equal(marketing.funnel.converted, 3);
  assert.ok(marketing.funnel.approved <= marketing.funnel.applications);
  assert.ok(marketing.funnel.converted <= marketing.funnel.approved);
  const stages = marketing.funnel.stages;
  assert.equal(stages.every((stage) => stage.period === "this_month"), true);
  assert.equal(stageLabel(stages[1], 1), DASH);
  assert.equal(stages[1].arrow, null);
  assert.equal(stageLabel(stages[2], 2), "60% \u2193");
  assert.equal(stageLabel(stages[3], 3), "50% \u2193");

  assert.equal(marketing.showingsTotal, 4);
  assert.equal(marketing.showingsCompleted, 1);
  assert.equal(marketing.noShows, 1);
  assert.equal(donutCenterTotal(marketing.showingsChart), marketing.showingsTotal);
  assert.deepEqual(marketing.showingsChart, { Completed: 1, "No-shows": 1, Other: 2 });

  const rows = [
    ["o1", "Open", "Urgent"],
    ["o2", "New", "High"],
    ["o3", "Assigned", "Emergency"],
    ["o4", "Open", "Low"],
    ["o5", "Waiting", ""],
    ["o6", "Scheduled", "Normal"],
    ["c1", "Completed", "Urgent"],
    ["c2", "Canceled", "Low"],
    ["c3", "Completed No Need To Bill", "Normal"],
  ];
  for (const [id, status, priority] of rows) {
    run("INSERT INTO work_orders (id, status, priority, work_order_type) VALUES (?, ?, ?, 'Internal')", [id, status, priority]);
  }
  const maintenance = buildMaintenance("this_month");
  assert.equal(maintenance.openWorkOrders, 6);
  assert.deepEqual(maintenance.byPriority, { urgent: 3, normal: 2, low: 1 });
  assert.equal(
    maintenance.byPriority.urgent + maintenance.byPriority.normal + maintenance.byPriority.low,
    maintenance.openWorkOrders
  );

  const urgent = await getDrilldown("woUrgent", "this_month");
  assert.equal(urgent.title, "Open Urgent Work Orders");
  assert.equal(urgent.rows.length, 3);
  assert.equal(urgent.rows.every((row) => row.status !== "Completed"), true);
});
