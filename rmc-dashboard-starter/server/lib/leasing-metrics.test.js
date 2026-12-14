import test from "node:test";
import assert from "node:assert/strict";
import { buildMarketing, countActiveProspects, daysAgoIso, getDrilldown } from "./aggregator.js";
import { getDb, query, run } from "./db.js";
import {
  fetchGuestCardWindow,
  GUEST_CARD_HISTORY_START,
  GUEST_CARD_INQUIRY_COLUMNS,
  guestCardIdentity,
  guestCardSyncWindows,
  loadGuestCardRows,
  mapGuestCardRow,
  reportCalendarDate,
} from "./sync.js";

function ymd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

test("inquiry received dates use the report calendar date, not interest or activity", () => {
  assert.equal(reportCalendarDate("2026-12-07"), "2026-12-07");
  assert.equal(reportCalendarDate("2026-12-07T23:30:00-06:00"), "2026-12-07");
  assert.equal(reportCalendarDate("2026-12-08T04:30:00Z"), "2026-12-07");
  assert.equal(reportCalendarDate("2026-12-08"), "2026-12-08");
  assert.equal(reportCalendarDate("2026-12-08T04:30:00"), "2026-12-08");
  assert.equal(reportCalendarDate("12/7/2026 at 10:00 PM"), "2026-12-07");
  assert.equal(reportCalendarDate("12/07/2026"), "2026-12-07");
  assert.equal(reportCalendarDate(""), "");
  assert.equal(reportCalendarDate("not a date"), "");

  const row = mapGuestCardRow({
    guest_card_id: 42,
    inquiry_id: 7,
    name: "Ada",
    received: "2026-12-07T23:30:00-06:00",
    latest_interest_date: "2026-11-01",
    last_activity_date: "12/08/2026 at 1:00 AM",
    status: "Active",
    source: "Zillow",
  }, "synced");
  assert.equal(row.received_date, "2026-12-07");
  assert.equal(row.last_activity_date, "2026-12-08");
  assert.equal(row.guest_card_id, "42");
  assert.equal(row.inquiry_id, "7");
  assert.equal(row.prospect_name, "Ada");

  const uuidOnly = mapGuestCardRow({
    guest_card_uuid: "abc",
    latest_interest_date: "2026-12-01",
    last_activity_date: "2026-12-02",
  }, "synced");
  assert.equal(uuidOnly.received_date, "");
  assert.equal(uuidOnly.guest_card_id, "abc");
  assert.equal(uuidOnly.last_activity_date, "2026-12-02");

  assert.equal(guestCardIdentity({ inquiry_id: 99 }), "");
  assert.equal(guestCardIdentity({ guest_card_id: 99, inquiry_id: 99, guest_card_uuid: "card-uuid" }), "card-uuid");
  assert.equal(mapGuestCardRow({ guest_card_id: 99, inquiry_id: 99 }, "synced").guest_card_id, "");
  assert.equal(mapGuestCardRow({ inquiry_id: 55 }, "synced").guest_card_id, "");
  assert.equal(mapGuestCardRow({ inquiry_id: 55 }, "synced").inquiry_id, "55");
});

test("guest card history is all-time, with a year fallback and a 400 retry", async () => {
  assert.equal(daysAgoIso(90, new Date(2026, 11, 8)), "2026-09-09");
  const windows = guestCardSyncWindows("2026-12-08");
  assert.equal(windows.length, 2026 - 2000 + 1);
  assert.deepEqual(windows[0], ["2000-01-01", "2000-12-31"]);
  assert.deepEqual(windows.at(-1), ["2026-01-01", "2026-12-08"]);
  for (let i = 1; i < windows.length; i++) assert.ok(windows[i - 1][1] < windows[i][0]);

  const calls = [];
  const rows = await loadGuestCardRows(async (from, to) => {
    calls.push([from, to]);
    if (from === GUEST_CARD_HISTORY_START && to === "2026-12-08") throw new Error("range too wide");
    return [{ from, to }];
  }, "2026-12-08");
  assert.deepEqual(calls[0], [GUEST_CARD_HISTORY_START, "2026-12-08"]);
  assert.equal(rows.length, windows.length);
  assert.deepEqual(rows[0], { from: "2000-01-01", to: "2000-12-31" });
  assert.deepEqual(rows.at(-1), { from: "2026-01-01", to: "2026-12-08" });

  const bodies = [];
  const fetched = await fetchGuestCardWindow(async (from, to, body) => {
    bodies.push({ from, to, body });
    if (body.filter_date_range_by) throw new Error("AppFolio 400 guest_card_inquiries.json: unknown filter");
    return [{ guest_card_id: 1 }];
  }, "2026-12-01", "2026-12-07");
  assert.equal(fetched.length, 1);
  assert.equal(bodies[0].body.filter_date_range_by, "inquiry");
  assert.deepEqual(bodies[0].body.guest_card_statuses, ["all"]);
  assert.ok(bodies[0].body.columns.includes("guest_card_id"));
  assert.ok(bodies[0].body.columns.includes("guest_card_uuid"));
  assert.ok(bodies[0].body.columns.includes("inquiry_id"));
  assert.deepEqual(bodies[1].body.columns, GUEST_CARD_INQUIRY_COLUMNS);
  assert.equal(bodies[1].body.filter_date_range_by, undefined);

  let attempts = 0;
  await assert.rejects(
    () => fetchGuestCardWindow(async () => {
      attempts += 1;
      throw new Error("network down");
    }, "2026-12-01", "2026-12-07"),
    /network down/
  );
  assert.equal(attempts, 1);
});

test("leasing counts match unique guest cards and cumulative approval", async () => {
  getDb();
  run("DELETE FROM guest_cards");
  run("DELETE FROM applications");

  const now = new Date();
  const inPeriod = ymd(new Date(now.getFullYear(), now.getMonth(), 15));
  const outPeriod = ymd(new Date(now.getFullYear(), now.getMonth() - 1, 15));
  const since90 = daysAgoIso(90, now);

  function insertCard(fields) {
    run(
      `INSERT INTO guest_cards (
         guest_card_id, inquiry_id, prospect_name, property_name, source, status, received_date, last_activity_date
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fields.guest_card_id,
        fields.inquiry_id || "",
        fields.prospect_name,
        fields.property_name || "One",
        fields.source || "Zillow",
        fields.status,
        fields.received_date,
        fields.last_activity_date || "",
      ]
    );
  }

  // 27 guest cards in the period, 7 of them with a second inquiry row: 34 rows.
  const statuses = {
    21: "Pre-Qualified",
    22: "Waitlisted",
    23: "pre qualified",
    24: "pre_qualified",
    27: "Inactive",
  };
  for (let i = 1; i <= 27; i++) {
    insertCard({
      guest_card_id: String(i),
      inquiry_id: `inq-${i}`,
      prospect_name: `Prospect ${i}`,
      source: i === 21 ? "Website" : "Zillow",
      status: statuses[i] || "Active",
      received_date: inPeriod,
      last_activity_date: inPeriod,
    });
  }
  for (let i = 1; i <= 7; i++) {
    insertCard({
      guest_card_id: String(i),
      inquiry_id: `inq-${i}-b`,
      prospect_name: `Prospect ${i}`,
      property_name: "Second interest",
      source: "Other",
      status: "Active",
      received_date: inPeriod,
      last_activity_date: inPeriod,
    });
  }
  insertCard({
    guest_card_id: "28",
    prospect_name: "Last month",
    status: "Inactive",
    received_date: outPeriod,
  });
  insertCard({
    guest_card_id: "100",
    prospect_name: "Ancient active",
    status: "Active",
    received_date: "2019-06-01",
    last_activity_date: "2019-06-01",
  });
  insertCard({
    guest_card_id: "101",
    prospect_name: "Recent activity",
    status: "Active",
    received_date: "2019-01-01",
    last_activity_date: daysAgoIso(3, now),
  });
  insertCard({
    guest_card_id: "102",
    prospect_name: "Ancient prequalified",
    status: "Pre-Qualified",
    received_date: "2018-01-01",
    last_activity_date: "2018-01-01",
  });
  insertCard({
    guest_card_id: "103",
    prospect_name: "Ancient inactive",
    status: "Inactive",
    received_date: "2017-01-01",
    last_activity_date: "2017-01-01",
  });
  insertCard({
    guest_card_id: "104",
    prospect_name: "Cold",
    status: "Cold",
    received_date: "2016-01-01",
  });

  const [monthStart, monthEnd] = [
    ymd(new Date(now.getFullYear(), now.getMonth(), 1)),
    ymd(new Date(now.getFullYear(), now.getMonth() + 1, 1)),
  ];
  const rawInPeriod = query(
    "SELECT COUNT(*) c FROM guest_cards WHERE received_date >= ? AND received_date < ?",
    [monthStart, monthEnd]
  )[0].c;
  assert.equal(rawInPeriod, 34);

  const apps = [
    ["Ali Hamade", "Converted", inPeriod],
    ["Yusuf Ahmed", "Canceled", inPeriod],
    ["Pat", "Approved", inPeriod],
    ["Sam", "Converting", inPeriod],
    ["Dee", "Denied", inPeriod],
    ["Pending", "Decision Pending", inPeriod],
    ["Lower", "converted", inPeriod],
    ["Spaced", " Approved ", inPeriod],
    ["Old", "Converted", outPeriod],
  ];
  for (const [name, status, received] of apps) {
    run(
      "INSERT INTO applications (applicant_name, status, received_date) VALUES (?, ?, ?)",
      [name, status, received]
    );
  }

  const marketing = buildMarketing("this_month");
  assert.equal(marketing.inquiries, 27);
  assert.equal(marketing.funnel.inquiries, 27);
  assert.equal(marketing.inquiriesBySource.reduce((sum, row) => sum + row.count, 0), 27);
  assert.deepEqual(
    marketing.inquiriesBySource.map((row) => [row.source, row.count]).sort(),
    [["Website", 1], ["Zillow", 26]]
  );

  assert.equal(marketing.funnel.applications, 8);
  assert.equal(marketing.funnel.approved, 4);
  assert.equal(marketing.funnel.converted, 1);
  assert.ok(marketing.funnel.converted <= marketing.funnel.approved);
  assert.ok(marketing.funnel.approved <= marketing.funnel.applications);

  // The tile is the 90-day active set. All-time stays available for the sync log.
  assert.equal(marketing.activeProspects, 27);
  assert.equal(countActiveProspects(since90), 27);
  assert.equal(countActiveProspects(), 29);
  assert.throws(() => countActiveProspects("yesterday"), /YYYY-MM-DD/);

  const inquiries = await getDrilldown("inquiries", "this_month");
  assert.equal(inquiries.rows.length, 27);
  assert.equal(new Set(inquiries.rows.map((row) => row.prospect_name)).size, 27);
  assert.equal(inquiries.rows.some((row) => row.prospect_name === "Prospect 27"), true);
  assert.equal(inquiries.rows.some((row) => row.property_name === "Second interest"), false);
  assert.equal(inquiries.rows.some((row) => row.prospect_name === "Last month"), false);

  const active = await getDrilldown("activeProspects", "this_month");
  assert.equal(active.rows.length, marketing.activeProspects);
  const activeNames = new Set(active.rows.map((row) => row.prospect_name));
  for (const name of ["Recent activity", "Prospect 21", "Prospect 23", "Prospect 24"]) {
    assert.equal(activeNames.has(name), true, name);
  }
  for (const name of ["Ancient active", "Ancient prequalified", "Prospect 27", "Last month", "Ancient inactive", "Cold"]) {
    assert.equal(activeNames.has(name), false, name);
  }

  run("INSERT INTO guest_cards (inquiry_id, prospect_name, status, received_date, source) VALUES ('inq-x', 'Inquiry only A', 'Active', ?, 'Zillow')", [inPeriod]);
  run("INSERT INTO guest_cards (inquiry_id, prospect_name, status, received_date, source) VALUES ('inq-y', 'Inquiry only B', 'Active', ?, 'Zillow')", [inPeriod]);
  assert.equal(buildMarketing("this_month").inquiries, 29);
});
