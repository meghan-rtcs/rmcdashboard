import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { fileURLToPath } from "url";
import { buildDelinquencyAging, getDrilldown } from "./aggregator.js";
import { getDb, run } from "./db.js";
import { mapDelinquencyRow } from "./sync.js";

const cents = (n) => Math.round(Number(n) * 100);

function insert(row) {
  run(
    `INSERT INTO delinquency (
      property_name, unit, tenant_name, amount_receivable, current_amount,
      thirty_plus, sixty_plus, ninety_plus
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.property_name || "",
      row.unit || "",
      row.tenant_name || "",
      row.amount_receivable,
      row.current_amount,
      row.thirty_plus,
      row.sixty_plus || 0,
      row.ninety_plus || 0,
    ]
  );
}

function clear() {
  getDb();
  run("DELETE FROM delinquency");
}

// Portfolio totals from the delinquency report: 0-30 + 30+ = amount receivable.
// The extra 60+/90+ figures are the ones the old panel charted beside 30+.
const LIVE_ROWS = [
  {
    property_name: "One",
    unit: "1",
    name: "Ada",
    amount_receivable: "100000.00",
    "00_to30": "80000.00",
    "30_plus": "20000.00",
    "60_plus": "5000.00",
    "90_plus": "1000.00",
    current: "99999.00",
  },
  {
    property_name: "Two",
    unit: "2",
    name: "Bea",
    amount_receivable: "12677.21",
    "00_to30": "12164.89",
    "30_plus": "512.32",
    "60_plus": "5808.00",
    "90_plus": "7026.00",
    current: "1.00",
  },
];

test("delinquency rows read 00_to30 and 30_plus and drop the other aging fields", () => {
  const mapped = LIVE_ROWS.map((row) => mapDelinquencyRow(row, "synced"));
  assert.equal(mapped[0].current_amount, 80000);
  assert.equal(mapped[0].thirty_plus, 20000);
  assert.equal(mapped[0].amount_receivable, 100000);
  assert.equal(mapped[0].sixty_plus, 0);
  assert.equal(mapped[0].ninety_plus, 0);
  assert.equal(mapped[1].current_amount, 12164.89);
  assert.equal(mapped[1].thirty_plus, 512.32);
  assert.equal(cents(mapped[0].current_amount + mapped[1].current_amount), 9216489);
  assert.equal(cents(mapped[0].thirty_plus + mapped[1].thirty_plus), 2051232);
  assert.equal(
    cents(mapped.reduce((sum, row) => sum + row.amount_receivable, 0)),
    cents(mapped.reduce((sum, row) => sum + row.current_amount + row.thirty_plus, 0))
  );

  const ignored = mapDelinquencyRow({
    amount_receivable: "112677.21",
    current: "92164.89",
    "30_plus": "20512.32",
    "60_plus": "10808",
    "90_plus": "8026",
  }, "synced");
  assert.equal(ignored.current_amount, 0);
  assert.equal(ignored.thirty_plus, 20512.32);
  assert.equal(ignored.sixty_plus, 0);
  assert.equal(ignored.ninety_plus, 0);
});

test("0-30 and 30+ partition the delinquency total and ignore stored 60+ and 90+", async () => {
  clear();
  for (const row of LIVE_ROWS) insert(mapDelinquencyRow(row, "synced"));

  const aging = buildDelinquencyAging();
  assert.equal(aging.accounts, 2);
  assert.equal(aging.zeroToThirty, 92164.89);
  assert.equal(aging.thirtyPlus, 20512.32);
  assert.equal(aging.total, 112677.21);
  assert.equal(cents(aging.zeroToThirty + aging.thirtyPlus), cents(aging.total));
  assert.equal(aging.reconciles, true);
  assert.equal(Object.hasOwn(aging, "sixtyPlus"), false);
  assert.equal(Object.hasOwn(aging, "ninetyPlus"), false);

  const drill = await getDrilldown("delinquency", "this_month");
  assert.deepEqual(drill.cols.map((col) => col.label), ["Property", "Unit", "Tenant", "Total Due", "0-30", "30+"]);
  assert.ok(drill.cols.filter((col) => col.money).every((col) => col.cents === true));
  const listed = drill.rows.reduce((sum, row) => sum + row.zero_to_thirty + row.thirty_plus, 0);
  const due = drill.rows.reduce((sum, row) => sum + row.amount_receivable, 0);
  assert.equal(cents(listed), cents(due));
  assert.equal(cents(drill.rows.reduce((sum, row) => sum + row.zero_to_thirty, 0)), 9216489);

  const zeroToThirty = await getDrilldown("delinquencyCurrent", "this_month");
  assert.equal(zeroToThirty.title, "0-30");
  assert.equal(zeroToThirty.rows.length, 2);
  const thirty = await getDrilldown("delinquency30", "this_month");
  assert.equal(thirty.title, "30+");
  assert.equal(await getDrilldown("delinquency60", "this_month"), null);
  assert.equal(await getDrilldown("delinquency90", "this_month"), null);
});

test("rows synced before 00_to30 was mapped still partition amount receivable", () => {
  clear();
  insert({
    property_name: "One",
    amount_receivable: 100000,
    current_amount: 0,
    thirty_plus: 20000,
    sixty_plus: 5000,
    ninety_plus: 1000,
  });
  insert({
    property_name: "Two",
    amount_receivable: 12677.21,
    current_amount: 0,
    thirty_plus: 512.32,
    sixty_plus: 5808,
    ninety_plus: 7026,
  });

  const aging = buildDelinquencyAging();
  assert.equal(aging.zeroToThirty, 92164.89);
  assert.equal(aging.thirtyPlus, 20512.32);
  assert.equal(aging.total, 112677.21);
  assert.equal(aging.reconciles, true);
  assert.notEqual(cents(aging.zeroToThirty + aging.thirtyPlus), cents(20512.32 + 10808 + 8026));
});

test("a stored 0-30 figure is kept when it does not equal amount receivable minus 30+", () => {
  clear();
  insert({
    amount_receivable: 100,
    current_amount: 10,
    thirty_plus: 50,
    sixty_plus: 40,
    ninety_plus: 40,
  });
  const aging = buildDelinquencyAging();
  assert.equal(aging.zeroToThirty, 10);
  assert.equal(aging.thirtyPlus, 50);
  assert.equal(aging.total, 100);
  assert.equal(aging.reconciles, false);
});

test("the aging panel labels are only 0-30 and 30+", () => {
  const html = fs.readFileSync(fileURLToPath(new URL("../../public/index.html", import.meta.url)), "utf8");
  const labels = html.match(/label: "0-30", value: f\.aging\.zeroToThirty/g) || [];
  const thirties = html.match(/label: "30\+", value: f\.aging\.thirtyPlus/g) || [];
  assert.equal(labels.length, 2);
  assert.equal(thirties.length, 2);
  assert.doesNotMatch(html, /60\+ days/);
  assert.doesNotMatch(html, /90\+ days/);
  assert.doesNotMatch(html, /label: "Current"/);
  assert.doesNotMatch(html, /sixtyPlus/);
  assert.doesNotMatch(html, /ninetyPlus/);
  assert.doesNotMatch(html, /aging\.current/);
});
