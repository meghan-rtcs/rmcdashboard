// ── AppFolio → SQLite sync ───────────────────────────────────────────────────
import { appfolio } from "./appfolio.js";
import { getDb, clearTable, upsertMany, run, query, queryOne } from "./db.js";
import { buildDelinquencyAging, countActiveProspects, daysAgoIso } from "./aggregator.js";
import { catchUpEndedQuarter } from "./kpi.js";
import { recordDelinquencyMonth, recordOccupancyMonth } from "./occupancy-history.js";
import { DEFAULT_TEAM_SETTINGS } from "./team-settings.js";
import { addDays, applyVendorTagExemption, commercialGroupSyncNote, mapChargeDetailRow, mapInspectionDetailRow, nonRevenueDates, primaryTenantFieldNote, primaryTenantValue } from "./team-metrics.js";

function setting(key) {
  try {
    const row = queryOne("SELECT value FROM team_settings WHERE key = ?", [key]);
    if (!row) return DEFAULT_TEAM_SETTINGS[key];
    return JSON.parse(row.value);
  } catch {
    return DEFAULT_TEAM_SETTINGS[key];
  }
}

export function observeNonRevenue(rows, observedOn) {
  const observed = String(observedOn || "").slice(0, 10);
  const db = getDb();
  const upsert = db.prepare(`INSERT INTO non_revenue_periods
      (unit_id, property_name, unit_name, start_date, end_date, source, observed_at)
      VALUES (@unit_id, @property_name, @unit_name, @start_date, @end_date, 'appfolio', @observed_at)
      ON CONFLICT(unit_id, start_date, source) DO UPDATE SET
        end_date = excluded.end_date,
        property_name = excluded.property_name,
        unit_name = excluded.unit_name,
        observed_at = excluded.observed_at`);
  const openObservation = db.prepare(`SELECT id FROM non_revenue_periods
      WHERE unit_id = ? AND end_date IS NULL AND source = 'sync_observation'`);
  const insertObservation = db.prepare(`INSERT INTO non_revenue_periods
      (unit_id, property_name, unit_name, start_date, end_date, source, observed_at)
      VALUES (?, ?, ?, ?, NULL, 'sync_observation', ?)`);
  const closeOpen = db.prepare(`UPDATE non_revenue_periods SET end_date = ?
      WHERE unit_id = ? AND end_date IS NULL AND start_date <= ?`);
  const dropSameDay = db.prepare(`DELETE FROM non_revenue_periods
      WHERE unit_id = ? AND end_date IS NULL AND start_date >= ?`);
  let sawDates = false;
  let units = 0;
  db.transaction(() => {
    for (const row of rows || []) {
      const unitId = String(row.unit_id || "");
      if (!unitId) continue;
      units += 1;
      const dates = nonRevenueDates(row);
      const propertyName = row.property_name || "";
      const unitName = row.unit_name || "";
      if (dates.start) {
        sawDates = true;
        upsert.run({
          unit_id: unitId, property_name: propertyName, unit_name: unitName,
          start_date: dates.start, end_date: dates.end || null, observed_at: observed,
        });
        continue;
      }
      const rentable = String(row.rentable || "").trim().toLowerCase();
      if (rentable === "no") {
        if (!openObservation.get(unitId)) insertObservation.run(unitId, propertyName, unitName, observed, observed);
      } else if (rentable === "yes") {
        const prev = addDays(observed, -1);
        if (prev) closeOpen.run(prev, unitId, prev);
        dropSameDay.run(unitId, observed);
      }
    }
  })();
  return { sawDates, units };
}

const TS = () => new Date().toISOString();
const safe = (p, fb) => p.catch(e => { console.warn("[sync] non-fatal:", e.message); return fb; });

// property_directory exposes group ids. property_group_directory supplies the
// group name and its member properties when that report is available.
export function propertyGroupValues(record) {
  return Object.entries(record).flatMap(([key, value]) => {
    if (value == null || value === "") return [];
    if (/^property_group_id$/i.test(key)) {
      return String(value).split(/\s*,\s*/).filter(Boolean).map((id) => ({
        id: String(id).trim(), label: `AppFolio group ${String(id).trim()}`, field: key,
      }));
    }
    if (!/^(property_)?groups?(_name)?$/i.test(key)) return [];
    const values = Array.isArray(value) ? value : String(value).split(/\s*,\s*/);
    return values.filter(Boolean).map((item) => {
      const label = String(typeof item === "object" ? (item.name || item.label || "") : item).trim();
      return label ? { id: label, label, field: key } : null;
    }).filter(Boolean);
  });
}

// property_group_directory is one row per property membership.
export function indexPropertyGroupDirectory(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    const id = String(row.property_group_id ?? "").trim();
    if (!id) continue;
    const name = String(row.property_group_name ?? "").trim();
    const propertyId = String(row.property_id ?? "").trim();
    if (!groups.has(id)) groups.set(id, { id, label: name, propertyIds: new Set() });
    const group = groups.get(id);
    if (name && !group.label) group.label = name;
    if (propertyId) group.propertyIds.add(propertyId);
  }
  return [...groups.values()];
}

export function mergePropertyGroups(existing, directoryGroups) {
  const byId = new Map();
  for (const group of existing || []) {
    byId.set(group.id, {
      id: group.id,
      label: group.label,
      source_field: group.source_field,
      propertyIds: new Set(group.propertyIds || []),
    });
  }
  for (const directory of directoryGroups || []) {
    const id = `property_group_id:${directory.id}`;
    const name = String(directory.label || "").trim();
    const propertyIds = new Set(directory.propertyIds || []);
    const current = byId.get(id);
    if (current) {
      if (propertyIds.size) current.propertyIds = propertyIds;
      if (name) {
        current.label = name;
        current.source_field = "property_group_directory";
      }
    } else {
      byId.set(id, {
        id,
        label: name || `AppFolio group ${directory.id}`,
        source_field: name ? "property_group_directory" : "property_group_id",
        propertyIds,
      });
    }
  }
  return [...byId.values()];
}

function storedPropertyGroups() {
  const members = query("SELECT group_id, property_id FROM property_group_members");
  const byGroup = new Map();
  for (const row of members) {
    if (!byGroup.has(row.group_id)) byGroup.set(row.group_id, []);
    if (row.property_id) byGroup.get(row.group_id).push(String(row.property_id));
  }
  return query("SELECT id, label, source_field FROM property_groups").map((group) => ({
    ...group,
    propertyIds: byGroup.get(group.id) || [],
  }));
}

function writePropertyGroups(groups, syncedAt) {
  clearTable("property_group_members");
  clearTable("property_groups");
  const groupRows = groups.map((group) => ({
    id: group.id, label: group.label, source_field: group.source_field, synced_at: syncedAt,
  }));
  const memberships = groups.flatMap((group) => [...group.propertyIds].filter(Boolean).map((propertyId) => ({
    group_id: group.id, property_id: propertyId,
  })));
  if (groupRows.length) upsertMany("property_groups", groupRows, ["id", "label", "source_field", "synced_at"]);
  if (memberships.length) upsertMany("property_group_members", memberships, ["group_id", "property_id"]);
}

const PACIFIC_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Bare calendar dates stay as written. A timestamp with Z or a numeric offset
// is the Pacific calendar date. Last activity is converted the same way and
// is not substituted for a missing inquiry date.
export function reportCalendarDate(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) return PACIFIC_DAY.format(parsed);
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(s);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  return "";
}

export const GUEST_CARD_HISTORY_START = "2000-01-01";

export function guestCardSyncWindows(todayIso, start = GUEST_CARD_HISTORY_START) {
  const startYear = Number(String(start).slice(0, 4));
  const endYear = Number(String(todayIso).slice(0, 4));
  const windows = [];
  for (let year = startYear; year <= endYear; year++) {
    const from = `${year}-01-01`;
    const to = year === endYear ? String(todayIso).slice(0, 10) : `${year}-12-31`;
    if (from <= to) windows.push([from, to]);
  }
  return windows;
}

function idString(value) {
  if (value == null) return "";
  return String(value).trim();
}

// guest_card_id is the guest card. inquiry_id is one row per inquiry and must
// not be used as the card. When those two values are the same, the payload put
// the inquiry id in the guest-card field, so the uuid is the card.
export function guestCardIdentity(record) {
  const row = record || {};
  const inquiryId = idString(row.inquiry_id ?? row.inquiryid);
  const cardId = idString(row.guest_card_id ?? row.guest_cardid ?? row.guestcard_id);
  const uuid = idString(row.guest_card_uuid ?? row.guestcard_uuid);
  if (cardId && cardId !== inquiryId) return cardId;
  if (uuid) return uuid;
  if (cardId && !inquiryId) return cardId;
  return "";
}

// Id columns are omitted from the default report payload. Asking for them is
// what makes a repeated guest card collapse to one.
export const GUEST_CARD_INQUIRY_COLUMNS = [
  "name",
  "received",
  "last_activity_date",
  "source",
  "status",
  "property",
  "unit",
  "assigned_user",
  "guest_card_id",
  "guest_card_uuid",
  "inquiry_id",
  "property_id",
  "unit_id",
];

export function mapGuestCardRow(r, synced_at) {
  const record = r || {};
  return {
    property_name: record.property_name || record.property || "",
    property_id: record.property_id ? String(record.property_id) : "",
    unit: record.unit || "",
    unit_id: record.unit_id ? String(record.unit_id) : "",
    prospect_name: record.name || record.prospect_name || "",
    source: record.source || record.guest_card_source || "",
    status: record.status || "",
    received_date: reportCalendarDate(record.received || record.received_date || record.received_on),
    last_activity_date: reportCalendarDate(record.last_activity_date),
    guest_card_id: guestCardIdentity(record),
    inquiry_id: idString(record.inquiry_id ?? record.inquiryid),
    assigned_user: record.assigned_user || "",
    synced_at,
  };
}

function isBadRequest(error) {
  return /\b400\b/.test(String(error && error.message || ""));
}

// Asks for guest-card id columns and the inquiry-received window. A 400 drops
// the date filter first and keeps the id columns; a second 400 drops the columns.
export async function fetchGuestCardWindow(request, from, to) {
  const statuses = { guest_card_statuses: ["all"] };
  const withColumns = { ...statuses, columns: GUEST_CARD_INQUIRY_COLUMNS };
  try {
    return await request(from, to, { ...withColumns, filter_date_range_by: "inquiry" });
  } catch (e) {
    if (!isBadRequest(e)) throw e;
    try {
      return await request(from, to, withColumns);
    } catch (e2) {
      if (!isBadRequest(e2)) throw e2;
      return request(from, to, { ...statuses, filter_date_range_by: "inquiry" });
    }
  }
}

// Active prospects are all-time, so this is not limited to the trailing year.
// One wide pull is tried first; a rejection falls back to calendar years.
export async function loadGuestCardRows(fetchInquiries, todayIso) {
  try {
    return await fetchInquiries(GUEST_CARD_HISTORY_START, todayIso);
  } catch (wideError) {
    console.warn("[sync] guest card full history failed, fetching year by year:", wideError.message);
    const rows = [];
    for (const [from, to] of guestCardSyncWindows(todayIso)) {
      rows.push(...await fetchInquiries(from, to));
    }
    return rows;
  }
}

export function reportMoney(value) {
  if (value == null || value === "") return 0;
  const n = typeof value === "number" ? value : parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

// Delinquency-report aging is a partition of amount receivable:
//   0-30 = column 00_to30
//   30+  = column 30_plus
// The report has no `current` column. 60_plus and 90_plus are not part of
// that partition and are not stored, so they cannot be charted as extra dollars.
export function mapDelinquencyRow(r, synced_at) {
  const row = r || {};
  return {
    property_name: row.property_name || row.property || "",
    property_id: row.property_id ? String(row.property_id) : "",
    unit: row.unit || "",
    unit_id: row.unit_id ? String(row.unit_id) : "",
    tenant_name: row.name || row.tenant || "",
    tenant_id: row.tenant_id ? String(row.tenant_id) : "",
    tenant_status: row.tenant_status || row.status || "",
    amount_receivable: reportMoney(row.amount_receivable),
    current_amount: reportMoney(row["00_to30"]),
    thirty_plus: reportMoney(row["30_plus"]),
    sixty_plus: 0,
    ninety_plus: 0,
    in_collections: row.in_collections ? parseFloat(row.in_collections) : 0,
    synced_at,
  };
}

export async function syncAll() {
  const start = Date.now();
  const errors = [];
  let totalRecords = 0;
  const now = new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const yearAgoIso = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate()).toISOString().slice(0, 10);
  const currentMonth = todayIso.slice(0, 7);
  const yearAgoMonth = yearAgoIso.slice(0, 7);
  const synced_at = TS();
  let propertyGroupDirectoryOk = false;

  console.log("[sync] Starting AppFolio sync...");

  // ── 1. Rent Roll (occupancy, rent, lease dates, tenant info) ────────────
  try {
    const rows = await appfolio.rentRoll(todayIso);
    clearTable("units");
    const mapped = rows.map((r, i) => ({
      id: r.unit_id ? String(r.unit_id) : `rr-${i}`,
      property_name: r.property_name || r.property || "",
      property_id: r.property_id ? String(r.property_id) : "",
      unit_name: r.unit || r.unit_name || "",
      address: r.property_address || r.property_street || "",
      city: r.property_city || "", state: r.property_state || "", zip: r.property_zip || "",
      bedrooms: r.bedrooms ? Number(r.bedrooms) : null,
      bathrooms: r.bathrooms ? Number(r.bathrooms) : null,
      sqft: r.sqft || r.square_feet ? Number(r.sqft || r.square_feet) : null,
      market_rent: r.market_rent ? parseFloat(r.market_rent) : null,
      current_rent: r.rent || r.current_rent ? parseFloat(r.rent || r.current_rent) : null,
      rent_status: r.rent_status || r.status || "",
      occupancy_status: r.status || r.occupancy_status || "",
      tenant_name: r.tenant || r.tenant_name || "",
      tenant_id: r.tenant_id ? String(r.tenant_id) : "",
      lease_from: r.lease_from || r.lease_start || "",
      lease_to: r.lease_to || r.lease_end || "",
      move_in_date: r.move_in || r.move_in_date || "",
      move_out_date: r.move_out || r.move_out_date || "",
      past_due: r.past_due ? parseFloat(r.past_due) : 0,
      tags: r.tags || "",
      synced_at,
    }));
    const cols = Object.keys(mapped[0] || {});
    if (mapped.length) upsertMany("units", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Rent roll: ${mapped.length} units`);
  } catch (e) { errors.push(`rent_roll: ${e.message}`); console.error("[sync]", e.message); }

  // ── 1b. Unit directory overlay: rentable flag + tags ─────────────────────
  // rent_roll has no non-revenue indicator; unit_directory's `rentable` field
  // (Yes/No) is the closest thing AppFolio exposes. Tags help explain why
  // (e.g. PKG = parking). Used to exclude non-revenue units from vacancy math.
  try {
    const rows = await appfolio.unitDirectory();
    const dbi = getDb();
    const upd = dbi.prepare("UPDATE units SET rentable = ?, tags = COALESCE(NULLIF(?, ''), tags), unit_type = COALESCE(NULLIF(?, ''), unit_type) WHERE id = ?");
    // Non-revenue units often don't appear on the rent roll at all, so insert
    // any directory-only units (they're excluded from occupancy math anyway,
    // but must exist for the Non-Revenue Units card/drilldown).
    const ins = dbi.prepare(
      `INSERT OR IGNORE INTO units (id, property_name, property_id, unit_name, address, city, state, zip,
        market_rent, rent_status, occupancy_status, tags, rentable, unit_type, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`);
    let n = 0, added = 0;
    for (const r of rows) {
      if (!r.unit_id) continue;
      const id = String(r.unit_id);
      const info = upd.run(r.rentable || "", r.unit_tags || "", r.unit_type || "", id);
      if (info.changes === 0) {
        ins.run(id, r.property_name || "", r.property_id ? String(r.property_id) : "",
          r.unit_name || "", r.unit_address || "", r.unit_city || "", r.unit_state || "", r.unit_zip || "",
          r.market_rent ? parseFloat(r.market_rent) : null, r.rent_status || "",
          r.unit_tags || "", r.rentable || "", r.unit_type || "", synced_at);
        added++;
      }
      n++;
    }
    const nr = observeNonRevenue(rows, todayIso);
    run("INSERT OR REPLACE INTO app_state (key, value) VALUES ('non_revenue_dates', ?)",
      [JSON.stringify({ sawDates: nr.sawDates, units: nr.units, at: synced_at })]);
    console.log(`[sync] Unit directory overlay: ${n} units (rentable/tags), ${added} directory-only units added; non-revenue dates ${nr.sawDates ? "present" : "not in directory"}`);
  } catch (e) { errors.push(`unit_directory: ${e.message}`); console.error("[sync]", e.message); }

  // ── 2. Delinquency ──────────────────────────────────────────────────────
  try {
    // Default payload. 30_plus is already returned for this account. 0-30 is
    // column 00_to30 on the same report; no `columns` filter is sent, because
    // an unknown column name rejects the whole request.
    const rows = await appfolio.delinquency();
    clearTable("delinquency");
    const mapped = rows.map((r) => mapDelinquencyRow(r, synced_at));
    const cols = ["property_name","property_id","unit","unit_id","tenant_name","tenant_id",
      "tenant_status","amount_receivable","current_amount","thirty_plus","sixty_plus",
      "ninety_plus","in_collections","synced_at"];
    if (mapped.length) upsertMany("delinquency", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Delinquency: ${mapped.length} rows`);
  } catch (e) { errors.push(`delinquency: ${e.message}`); console.error("[sync]", e.message); }

  // ── 2b. Per-charge receivables (rent vs utilities split) ────────────────
  // aged_receivables_detail has one row per unpaid charge with its GL account
  // name, so balances can be split into Rent / Utilities / Other. "Owner
  // Withdrawal" rows are non-tenant clearing entries. This report nets
  // credits, so its total is not the delinquency amount receivable and its
  // day buckets are not the delinquency aging panel.
  try {
    const raw = await appfolio.agedReceivablesDetail();
    const rows = Array.isArray(raw) ? raw : (raw && raw.results) || [];
    const catFor = (name) => {
      const n = String(name || "").toLowerCase();
      if (n === "owner withdrawal") return null; // excluded
      if (n === "rent" || n === "rent assistance payment") return "Rent";
      if (n.includes("utilit") || n.includes("pass thru")) return "Utilities";
      return "Other";
    };
    clearTable("receivable_charges");
    const pf = (v) => (v ? parseFloat(v) || 0 : 0);
    const mapped = rows
      .map((r) => ({
        property_name: r.property_name || "",
        property_id: r.property_id ? String(r.property_id) : "",
        unit_name: r.unit_name || "",
        unit_id: r.unit_id ? String(r.unit_id) : "",
        payer_name: r.payer_name || "",
        occupancy_id: r.occupancy_id ? String(r.occupancy_id) : "",
        account_name: r.account_name || "",
        charge_category: catFor(r.account_name),
        posting_date: r.posting_date || r.invoice_occurred_on || "",
        amount_receivable: pf(r.amount_receivable),
        thirty_plus: pf(r["30_plus"]),
        sixty_plus: pf(r["60_plus"]),
        ninety_plus: pf(r["90_plus"]),
        synced_at,
      }))
      .filter((r) => r.charge_category);
    const rcCols = ["property_name","property_id","unit_name","unit_id","payer_name",
      "occupancy_id","account_name","charge_category","posting_date","amount_receivable",
      "thirty_plus","sixty_plus","ninety_plus","synced_at"];
    if (mapped.length) upsertMany("receivable_charges", mapped, rcCols);
    totalRecords += mapped.length;
    console.log(`[sync] Receivable charges: ${mapped.length} rows`);
  } catch (e) { errors.push(`receivable_charges: ${e.message}`); console.error("[sync]", e.message); }

  // Charge detail supplies the delinquency denominator (rent charged in the
  // quarter) and the unpaid portion of those same charges.
  try {
    const months = Math.min(120, Math.max(1, Number(setting("rent_charge_lookback_months")) || 24));
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1)).toISOString().slice(0, 10);
    const rows = await appfolio.chargeDetail(from, todayIso, {
      date_type: "Charge Date",
      payment_status: "All",
      tenant_statuses: ["0", "1", "2", "3", "4"],
      property_visibility: "all",
    });
    clearTable("rent_charges");
    const mapped = rows.map((row) => ({ ...mapChargeDetailRow(row), synced_at }));
    const cols = ["property_name", "property_id", "unit_name", "unit_id", "occupancy_id", "tenant_name",
      "tenant_status", "account_name", "charge_date", "charge_amount", "unpaid_amount", "synced_at"];
    if (mapped.length) upsertMany("rent_charges", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Rent charges: ${mapped.length} rows`);
  } catch (e) { errors.push(`rent_charges: ${e.message}`); console.error("[sync]", e.message); }

  // ── 3. Renewals (full history, deduplicated) ─────────────────────────────
  // renewal_summary needs statuses:["all"] to include non-renewed outcomes, but
  // AppFolio then emits the SAME renewal event twice — once "Canceled by User"
  // (a superseded draft) and once "Renewed". Dedupe each event by
  // occupancy + lease period, keeping the "Renewed" row when present so the
  // renewal-rate denominator counts each opportunity exactly once.
  try {
    const futureIso = new Date(now.getFullYear() + 1, now.getMonth(), now.getDate())
      .toISOString().slice(0, 10);
    const rows = await appfolio.renewalSummary("2010-01-01", futureIso, { statuses: ["all"] });
    clearTable("renewals");
    const byEvent = new Map();
    for (const r of rows) {
      const key = `${r.occupancy_id ?? r.lease_uuid ?? ""}|${r.lease_start || ""}|${r.lease_end || ""}`;
      const existing = byEvent.get(key);
      if (!existing || (r.status === "Renewed" && existing.status !== "Renewed")) {
        byEvent.set(key, r);
      }
    }
    const mapped = [...byEvent.values()].map(r => ({
      property_name: r.property_name || r.property || "",
      property_id: r.property_id ? String(r.property_id) : "",
      unit: r.unit_name || r.unit || "", unit_id: r.unit_id ? String(r.unit_id) : "",
      tenant_name: r.tenant_name || r.tenant || "",
      lease_start: r.lease_start || "",
      lease_end: r.lease_end || "",
      renewal_status: r.status || r.renewal_status || "",
      new_lease_start: r.lease_start || "",
      new_lease_end: r.lease_end || "",
      previous_rent: r.previous_rent ? parseFloat(r.previous_rent) : null,
      new_rent: r.rent ? parseFloat(r.rent) : (r.new_rent ? parseFloat(r.new_rent) : null),
      synced_at,
    }));
    const cols = ["property_name","property_id","unit","unit_id","tenant_name",
      "lease_start","lease_end","renewal_status","new_lease_start","new_lease_end",
      "previous_rent","new_rent","synced_at"];
    if (mapped.length) upsertMany("renewals", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Renewals: ${mapped.length} rows (${rows.length} raw, deduped)`);
  } catch (e) { errors.push(`renewals: ${e.message}`); console.error("[sync]", e.message); }

  // ── 4. Showings (trailing 12 months) ────────────────────────────────────
  try {
    const rows = await appfolio.showings(yearAgoIso, todayIso, { statuses: ["all"] });
    clearTable("showings");
    const mapped = rows.map(r => ({
      property_name: r.property_name || r.property || "",
      property_id: r.property_id ? String(r.property_id) : "",
      unit: r.unit || "", unit_id: r.unit_id ? String(r.unit_id) : "",
      showing_date: r.showing_date || r.date || "",
      showing_time: r.showing_time || r.time || "",
      status: r.status || "",
      assigned_user: r.assigned_user || r.agent || "",
      prospect_name: r.prospect_name || r.guest_card_name || "",
      synced_at,
    }));
    const cols = ["property_name","property_id","unit","unit_id","showing_date",
      "showing_time","status","assigned_user","prospect_name","synced_at"];
    if (mapped.length) upsertMany("showings", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Showings: ${mapped.length} rows`);
  } catch (e) { errors.push(`showings: ${e.message}`); console.error("[sync]", e.message); }

  // ── 5. Applications (trailing 12 months) ────────────────────────────────
  try {
    const rows = await appfolio.rentalApplications(yearAgoIso, todayIso, { rental_application_statuses: ["all"] });
    clearTable("applications");
    const mapped = rows.map(r => ({
      property_name: r.property_name || r.property || "",
      property_id: r.property_id ? String(r.property_id) : "",
      unit: r.unit || "", unit_id: r.unit_id ? String(r.unit_id) : "",
      applicant_name: r.applicant_name || r.applicants || r.name || "",
      received_date: reportCalendarDate(r.received || r.received_date || r.received_on),
      status: r.status || r.application_status || "",
      decision_date: r.decision_date || r.decision_made_at || "",
      synced_at,
    }));
    const cols = ["property_name","property_id","unit","unit_id","applicant_name",
      "received_date","status","decision_date","synced_at"];
    if (mapped.length) upsertMany("applications", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Applications: ${mapped.length} rows`);
  } catch (e) { errors.push(`applications: ${e.message}`); console.error("[sync]", e.message); }

  // ── 6. Vacancies ────────────────────────────────────────────────────────
  try {
    const rows = await appfolio.unitVacancyDetail({ level_of_detail: "detail_view" });
    clearTable("vacancies");
    const mapped = rows.map(r => ({
      property_name: r.property_name || r.property || "",
      property_id: r.property_id ? String(r.property_id) : "",
      unit: r.unit || r.unit_name || "",
      unit_id: r.unit_id ? String(r.unit_id) : "",
      available_date: r.available_date || r.available_on || "",
      days_vacant: r.days_vacant ? Number(r.days_vacant) : 0,
      market_rent: (r.market_rent || r.computed_market_rent || r.schd_rent)
        ? parseFloat(r.market_rent || r.computed_market_rent || r.schd_rent)
        : null,
      advertised_rent: r.advertised_rent ? parseFloat(r.advertised_rent) : null,
      status: r.status || r.vacancy_status || r.unit_status || "",
      synced_at,
    }));
    const cols = ["property_name","property_id","unit","unit_id","available_date",
      "days_vacant","market_rent","advertised_rent","status","synced_at"];
    if (mapped.length) upsertMany("vacancies", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Vacancies: ${mapped.length} rows`);
  } catch (e) { errors.push(`vacancies: ${e.message}`); console.error("[sync]", e.message); }

  // ── 7. Work Orders (all open + last 12 months completed) ────────────────
  try {
    const rows = await appfolio.workOrders({
      status_date: "all",
      status_date_range_from: yearAgoIso,
      status_date_range_to: todayIso,
      work_order_statuses: ["0","1","2","9","3","6","8","12","4","7"],
    });
    clearTable("work_orders");
    const mapped = rows.map(r => ({
      id: r.work_order_id ? String(r.work_order_id) : r.work_order_number || `wo-${Math.random()}`,
      property_name: r.property_name || r.property || "",
      property_id: r.property_id ? String(r.property_id) : "",
      unit: r.unit || "", unit_id: r.unit_id ? String(r.unit_id) : "",
      description: r.description || r.summary || "",
      status: r.status || r.work_order_status || "",
      priority: r.priority || "",
      work_order_type: r.work_order_type || r.type || "",
      assigned_user: r.assigned_user || r.assigned_to || "",
      vendor_name: r.vendor_name || r.vendor || "",
      created_date: (r.created_at || r.created_on || r.created_date || "").slice(0, 10),
      scheduled_date: r.scheduled_start || r.scheduled_date || "",
      completed_date: r.completed_on || r.completed_date || "",
      total_cost: r.total_cost ? parseFloat(r.total_cost) : 0,
      synced_at,
    }));
    const cols = ["id","property_name","property_id","unit","unit_id","description",
      "status","priority","work_order_type","assigned_user","vendor_name",
      "created_date","scheduled_date","completed_date","total_cost","synced_at"];
    if (mapped.length) upsertMany("work_orders", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Work orders: ${mapped.length}`);
  } catch (e) { errors.push(`work_orders: ${e.message}`); console.error("[sync]", e.message); }

  // ── 8. Owners ───────────────────────────────────────────────────────────
  try {
    const rows = await appfolio.ownerDirectory();
    clearTable("owners");
    const mapped = rows.map(r => ({
      id: r.owner_id ? String(r.owner_id) : r.name || `own-${Math.random()}`,
      owner_name: r.name || r.owner_name || "",
      email: r.email || "", phone: r.phone || "",
      property_count: r.property_count ? Number(r.property_count) : 0,
      status: r.status || "active",
      synced_at,
    }));
    const cols = ["id","owner_name","email","phone","property_count","status","synced_at"];
    if (mapped.length) upsertMany("owners", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Owners: ${mapped.length}`);
  } catch (e) { errors.push(`owners: ${e.message}`); console.error("[sync]", e.message); }

  // ── 9. Properties ──────────────────────────────────────────────────────
  try {
    const rows = await appfolio.propertyDirectory();
    clearTable("properties");
    // property_directory contributes group ids. Names are applied afterward
    // from property_group_directory when that report succeeds.
    const discoveredGroups = new Map();
    const propertyMemberships = [];
    const mapped = rows.map(r => {
      const groups = propertyGroupValues(r);
      groups.forEach((g) => discoveredGroups.set(`${g.field}:${g.id}`, g));
      const id = r.property_id ? String(r.property_id) : r.property_name || `prop-${Math.random()}`;
      groups.forEach((g) => propertyMemberships.push({ group_id: `${g.field}:${g.id}`, property_id: id }));
      return {
      id,
      property_name: r.property_name || r.name || "",
      address: r.address || r.street || "",
      city: r.city || "", state: r.state || "", zip: r.zip || "",
      unit_count: r.unit_count ? Number(r.unit_count) : (r.units ? Number(r.units) : 0),
      property_type: r.property_type || r.type || "",
      insurance_expiration: r.insurance_expiration || "",
      owners: r.owners || "",
      group_labels: JSON.stringify(groups.map((g) => g.label)),
      synced_at,
    }; });
    const cols = ["id","property_name","address","city","state","zip","unit_count","property_type","insurance_expiration","owners","group_labels","synced_at"];
    if (mapped.length) upsertMany("properties", mapped, cols);
    clearTable("property_group_members");
    clearTable("property_groups");
    const groupRows = [...discoveredGroups.values()].map((g) => ({
      id: `${g.field}:${g.id}`, label: g.label, source_field: g.field, synced_at,
    }));
    if (groupRows.length) upsertMany("property_groups", groupRows, ["id", "label", "source_field", "synced_at"]);
    if (propertyMemberships.length) upsertMany("property_group_members", propertyMemberships, ["group_id", "property_id"]);
    totalRecords += mapped.length;
    console.log(`[sync] Properties: ${mapped.length}`);
  } catch (e) { errors.push(`properties: ${e.message}`); console.error("[sync]", e.message); }

  try {
    const rows = await appfolio.propertyGroupDirectory();
    const named = indexPropertyGroupDirectory(rows);
    writePropertyGroups(mergePropertyGroups(storedPropertyGroups(), named), synced_at);
    propertyGroupDirectoryOk = true;
    run("INSERT OR REPLACE INTO app_state (key, value) VALUES ('property_group_directory', ?)",
      [JSON.stringify({ ok: true, groups: named.length, at: synced_at })]);
    console.log(`[sync] Property group directory: ${named.length} groups`);
  } catch (e) {
    propertyGroupDirectoryOk = false;
    run("INSERT OR REPLACE INTO app_state (key, value) VALUES ('property_group_directory', ?)",
      [JSON.stringify({ ok: false, error: e.message, at: synced_at })]);
    errors.push(`property_group_directory: ${e.message}`);
    console.error("[sync]", e.message);
  }

  // ── 10. Guest card inquiries (full history) ─────────────────────────────
  // Active prospects keep a card whose inquiry is old when its last activity
  // is inside 90 days, so the pull is not limited to the trailing year.
  // Period inquiries are filtered later by received_date.
  try {
    const rows = await loadGuestCardRows(
      (from, to) => fetchGuestCardWindow(
        (start, end, body) => appfolio.guestCardInquiries(start, end, body),
        from,
        to
      ),
      todayIso
    );
    if (!Array.isArray(rows)) throw new Error("guest card inquiries did not return a list");
    clearTable("guest_cards");
    const mapped = rows.map((r) => mapGuestCardRow(r, synced_at));
    const cols = ["property_name","property_id","unit","unit_id","prospect_name",
      "source","status","received_date","last_activity_date","guest_card_id","inquiry_id",
      "assigned_user","synced_at"];
    if (mapped.length) upsertMany("guest_cards", mapped, cols);
    totalRecords += mapped.length;
    const since90 = daysAgoIso(90);
    const blankIds = queryOne("SELECT COUNT(*) c FROM guest_cards WHERE TRIM(COALESCE(guest_card_id,'')) = ''") || {};
    const distinctIds = queryOne("SELECT COUNT(DISTINCT guest_card_id) c FROM guest_cards WHERE TRIM(COALESCE(guest_card_id,'')) != ''") || {};
    console.log(`[sync] Guest cards: ${mapped.length} inquiry rows; blank guest_card_id ${blankIds.c || 0}; distinct guest_card_id ${distinctIds.c || 0}; active prospects ${countActiveProspects(since90)} with an inquiry or activity since ${since90}; all-time unique ${countActiveProspects()}`);
    if (mapped.length && Number(blankIds.c) === mapped.length) {
      console.warn("[sync] guest card inquiries returned no guest_card_id; counts cannot dedupe by guest card");
    }
  } catch (e) { errors.push(`guest_cards: ${e.message}`); console.error("[sync]", e.message); }

  // ── 11. Vendors ─────────────────────────────────────────────────────────
  try {
    const rows = await appfolio.vendorDirectory();
    clearTable("vendors");
    const mapped = rows.map(r => ({
      id: r.vendor_id ? String(r.vendor_id) : r.name || `v-${Math.random()}`,
      vendor_name: r.company_name || r.name || r.vendor_name || "",
      vendor_type: r.vendor_type || r.type || "",
      workers_comp_expires: r.workers_comp_expires || r.workers_comp_expiration || "",
      liability_expires: r.liability_ins_expires || r.liability_insurance_expiration || "",
      auto_ins_expires: r.auto_ins_expires || "",
      epa_cert_expires: r.epa_cert_expires || "",
      state_lic_expires: r.state_lic_expires || "",
      status: r.do_not_use_for_work_order === "Yes" ? "do_not_use" : (r.status || "active"),
      custom_fields: JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => /custom|exempt|non.?applicable/i.test(k)))),
      tags: r.tags || r.vendor_tags || "",
      insurance_exempt: 0,
      exempt_tag: "",
      synced_at,
    }));
    const tag = String(setting("vendor_exempt_tag") || "No Insurance Needed");
    const tagSync = { ok: false, tag, marked: 0, error: "" };
    try {
      const tagged = await appfolio.vendorDirectory({ tags: tag, vendor_visibility: "all" });
      tagSync.marked = applyVendorTagExemption(mapped, tagged, tag);
      tagSync.ok = true;
    } catch (e) {
      tagSync.error = e.message;
      errors.push(`vendor_tags: ${e.message}`);
    }
    run("INSERT OR REPLACE INTO app_state (key, value) VALUES ('vendor_tag_sync', ?)", [JSON.stringify({ ...tagSync, at: synced_at })]);
    const cols = ["id","vendor_name","vendor_type","workers_comp_expires","liability_expires",
      "auto_ins_expires","epa_cert_expires","state_lic_expires","status","custom_fields","tags","insurance_exempt","exempt_tag","synced_at"];
    if (mapped.length) upsertMany("vendors", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Vendors: ${mapped.length}; exempt tag "${tag}" marked ${tagSync.marked}`);
  } catch (e) { errors.push(`vendors: ${e.message}`); console.error("[sync]", e.message); }

  // ── 12. Maintenance labor entries (trailing 12 months) ──────────────────
  try {
    const rows = await appfolio.workOrderLaborSummary(yearAgoIso, todayIso);
    clearTable("labor_entries");
    const mapped = rows.map((r, i) => ({
      id: r.labor_detail_id ? String(r.labor_detail_id) : `le-${i}`,
      work_date: (r.date || "").slice(0, 10),
      tech: r.maintenance_tech || "",
      property_name: r.property_name || "",
      unit: r.unit_name || r.unit || "",
      worked_hours: r.worked_hours != null && r.worked_hours !== "" ? parseFloat(r.worked_hours)
        : (r.hours != null && r.hours !== "" ? parseFloat(r.hours) : 0),
      work_order_number: r.work_order_number ? String(r.work_order_number) : "",
      work_order_status: r.work_order_status || "",
      description: r.description || "",
      work_order_id: r.work_order_id ? String(r.work_order_id) : "",
      synced_at,
    }));
    const cols = ["id","work_date","tech","property_name","unit","worked_hours",
      "work_order_number","work_order_status","description","work_order_id","synced_at"];
    if (mapped.length) upsertMany("labor_entries", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Labor entries: ${mapped.length}`);
  } catch (e) { errors.push(`labor_entries: ${e.message}`); console.error("[sync]", e.message); }

  // ── 13. Tenant insurance (from tenant_directory) ────────────────────────
  try {
    const rows = await appfolio.tenantDirectory();
    clearTable("tenant_insurance");
    const mapped = rows.map(r => ({
      tenant_name: r.tenant || [r.first_name, r.last_name].filter(Boolean).join(" ") || r.company_name || "",
      property_name: r.property_name || r.property || "",
      property_id: r.property_id != null && String(r.property_id).trim() !== "" ? String(r.property_id) : "",
      unit: r.unit || "",
      unit_id: r.unit_id != null && String(r.unit_id).trim() !== "" ? String(r.unit_id) : "",
      occupancy_id: r.occupancy_id != null && String(r.occupancy_id).trim() !== "" ? String(r.occupancy_id) : "",
      tenant_type: r.tenant_type || "",
      commercial_lease_type: r.commercial_lease_type || "",
      status: r.status || "",
      insurance_company: r.insurance_company_name || "",
      policy_number: r.insurance_policy_number || "",
      insurance_expiration: r.insurance_expiration || "",
      unit_type: r.unit_type || "",
      primary_tenant: primaryTenantValue(r),
      synced_at,
    }));
    const cols = ["tenant_name","property_name","property_id","unit","unit_id","occupancy_id","tenant_type","commercial_lease_type",
      "status","insurance_company","policy_number","insurance_expiration","unit_type","primary_tenant","synced_at"];
    if (mapped.length) upsertMany("tenant_insurance", mapped, cols);
    const primaryNote = primaryTenantFieldNote(mapped);
    if (primaryNote) {
      console.warn(`[sync] ${primaryNote}`);
      errors.push(primaryNote);
    }
    totalRecords += mapped.length;
    console.log(`[sync] Tenant insurance: ${mapped.length} tenants`);
  } catch (e) { errors.push(`tenant_insurance: ${e.message}`); console.error("[sync]", e.message); }

  // ── 14. Owner insurance policies (from owner_insurance report) ──────────
  // AppFolio is phasing out the property-page expiration date, so this report
  // is the source of truth for property/owner insurance compliance.
  try {
    const rows = await appfolio.ownerInsurance();
    clearTable("owner_insurance");
    const mapped = rows.map(r => ({
      provider: r.provider || "",
      policy_number: r.policy_number || "",
      properties: r.properties || "",
      owners: r.owners || "",
      start_date: r.start_date || "",
      expiration_date: r.expiration_date || "",
      type: r.type || "",
      additionally_insured: r.additionally_insured || "",
      synced_at,
    }));
    const cols = ["provider","policy_number","properties","owners","start_date",
      "expiration_date","type","additionally_insured","synced_at"];
    if (mapped.length) upsertMany("owner_insurance", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Owner insurance: ${mapped.length} policies`);
  } catch (e) { errors.push(`owner_insurance: ${e.message}`); console.error("[sync]", e.message); }

  // ── 15. Lease history (2-year window, for vacancy-gap KPI) ──────────────
  try {
    const from = new Date(now.getFullYear() - 2, now.getMonth(), 1).toISOString().slice(0, 7);
    const rows = await appfolio.leaseHistory(from, currentMonth);
    clearTable("lease_history");
    const mapped = rows.map(r => ({
      property_name: r.property_name || "",
      property_id: r.property_id ? String(r.property_id) : "",
      unit_name: r.unit_name || "",
      unit_id: r.unit_id ? String(r.unit_id) : "",
      tenant_name: r.tenant_name || "",
      status: r.status || "",
      renewal: r.renewal || "",
      lease_start: r.lease_start || "",
      lease_end: r.lease_end || "",
      move_in: r.move_in || "",
      move_out: r.move_out || "",
      synced_at,
    }));
    const cols = ["property_name","property_id","unit_name","unit_id","tenant_name",
      "status","renewal","lease_start","lease_end","move_in","move_out","synced_at"];
    if (mapped.length) upsertMany("lease_history", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Lease history: ${mapped.length} leases`);
  } catch (e) { errors.push(`lease_history: ${e.message}`); console.error("[sync]", e.message); }

  // ── 16. Inspections (Building Walkthroughs → inspection KPI) ────────────
  try {
    const rows = await appfolio.inspectionDetail();
    clearTable("inspections");
    const mapped = rows.map((r, i) => ({ ...mapInspectionDetailRow(r, i), synced_at }));
    const cols = ["inspection_id","inspection_name","property_name","property_id","unit","unit_id",
      "template_name","template_id","status","inspected_on","marked_done_on","marked_done_by","created_on","synced_at"];
    if (mapped.length) upsertMany("inspections", mapped, cols);
    totalRecords += mapped.length;
    console.log(`[sync] Inspections: ${mapped.length} rows`);
  } catch (e) { errors.push(`inspections: ${e.message}`); console.error("[sync]", e.message); }

  // ── 17. Other billable hours (Google Sheet) ─────────────────────────────
  // Failures are recorded in app_state and shown in the UI; the last good
  // rows stay in place so utilization doesn't silently drop to AppFolio-only.
  try {
    const { syncSheetHours } = await import("./sheets.js");
    const st = await syncSheetHours();
    if (st.ok) totalRecords += st.rows;
    else errors.push(`google_sheet: ${st.error}`);
  } catch (e) { errors.push(`google_sheet: ${e.message}`); console.error("[sync]", e.message); }

  // Only capture fresh occupancy when both source reports succeeded.
  if (!errors.some(e => e.startsWith("rent_roll:") || e.startsWith("unit_directory:"))) {
    recordOccupancyMonth(synced_at);
  }
  if (!errors.some(e => e.startsWith("delinquency:"))) {
    recordDelinquencyMonth(synced_at, buildDelinquencyAging().total);
  }
  try {
    const caught = catchUpEndedQuarter(new Date());
    if (caught.locked) console.log(`[sync] Locked quarter ${caught.quarter}`);
    else if (caught.error) errors.push(`quarter_snapshot: ${caught.error}`);
  } catch (e) {
    errors.push(`quarter_snapshot: ${e.message}`);
    console.error("[sync]", e.message);
  }

  const groupNote = commercialGroupSyncNote(query("SELECT id, label FROM property_groups"), {
    reportAvailable: propertyGroupDirectoryOk,
    configuredGroupId: setting("commercial_property_group_id"),
  });
  if (groupNote) {
    console.warn(`[sync] ${groupNote}`);
    errors.push(groupNote);
  }

  // ── Sync log ────────────────────────────────────────────────────────────
  const duration = Date.now() - start;
  run(`INSERT INTO sync_log (started_at, completed_at, status, records, errors, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
    [new Date(start).toISOString(), TS(), errors.length ? "partial" : "ok", totalRecords,
     errors.length ? errors.join("; ") : null, duration]);

  console.log(`[sync] Done. ${totalRecords} records, ${errors.length} errors, ${Math.round(duration/1000)}s`);
  return { ok: errors.length === 0, errors, totalRecords, durationMs: duration };
}
