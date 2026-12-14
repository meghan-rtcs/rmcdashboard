// Pure Team Performance calculations. Client-specific names, tags, GL
// accounts, and status lists are passed in from team settings.

export const num = (v) => (v == null || v === "" || isNaN(Number(v)) ? 0 : Number(v));

export function round(v, d = 1) {
  const f = Math.pow(10, d);
  return Math.round(num(v) * f) / f;
}

export function isoDate(value) {
  const s = String(value || "").trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : "";
}

export function addDays(iso, days) {
  const d = new Date(isoDate(iso) + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(startIso, endIso) {
  const a = isoDate(startIso);
  const b = isoDate(endIso);
  if (!a || !b) return null;
  return (Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000;
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function completionStat(days, stat) {
  const usable = days.filter((d) => d != null && d >= 0);
  if (!usable.length) return null;
  const value = stat === "median" ? median(usable) : usable.reduce((a, b) => a + b, 0) / usable.length;
  return round(value, 1);
}

export function workOrderDays(row) {
  return daysBetween(row.created_date, row.completed_date);
}

export function assigneeMatches(assignedUser, filter) {
  const tokens = String(filter || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return true;
  const name = String(assignedUser || "").toLowerCase();
  return tokens.some((token) => name.includes(token));
}

const NR_START_KEYS = ["non_revenue_start", "non_revenue_start_date", "nonrevenue_start_date", "nr_start_date", "non_revenue_from", "non_revenue_begin"];
const NR_END_KEYS = ["non_revenue_end", "non_revenue_end_date", "nonrevenue_end_date", "nr_end_date", "non_revenue_to", "non_revenue_until"];

function pickKey(row, keys, pattern) {
  for (const key of keys) {
    if (row[key] != null && String(row[key]).trim() !== "") return row[key];
  }
  const found = Object.keys(row || {}).find((key) => pattern.test(key) && row[key] != null && String(row[key]).trim() !== "");
  return found ? row[found] : "";
}

export function nonRevenueDates(row) {
  const start = isoDate(pickKey(row, NR_START_KEYS, /non.?revenue.*(start|from|begin)/i));
  const end = isoDate(pickKey(row, NR_END_KEYS, /non.?revenue.*(end|to|until|through)/i));
  return { start, end };
}

export function mergeIntervals(intervals) {
  const sorted = intervals
    .map(([start, end]) => [isoDate(start), isoDate(end)])
    .filter(([start, end]) => start && end && end > start)
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const out = [];
  for (const interval of sorted) {
    const last = out[out.length - 1];
    if (!last || interval[0] > last[1]) out.push([...interval]);
    else if (interval[1] > last[1]) last[1] = interval[1];
  }
  return out;
}

// Vacant interval is [moveOut, moveIn). A non-revenue or manual end date is
// inclusive, so the excluded interval runs through the day after end_date.
export function vacancyGap(moveOut, moveIn, periods) {
  const raw = daysBetween(moveOut, moveIn);
  if (raw == null || raw < 0) return { days: null, raw, excludedDays: 0, changed: false };
  const end = isoDate(moveIn);
  const intervals = [];
  for (const period of periods || []) {
    const start = isoDate(period.start_date || period.start);
    if (!start) continue;
    const inclusiveEnd = isoDate(period.end_date || period.end);
    const exclusiveEnd = inclusiveEnd ? addDays(inclusiveEnd, 1) : end;
    if (exclusiveEnd) intervals.push([start, exclusiveEnd]);
  }
  let excludedDays = 0;
  for (const [start, stop] of mergeIntervals(intervals)) {
    const from = start > isoDate(moveOut) ? start : isoDate(moveOut);
    const to = stop < end ? stop : end;
    const span = daysBetween(from, to);
    if (span > 0) excludedDays += span;
  }
  const days = Math.max(0, raw - excludedDays);
  return { days, raw, excludedDays, changed: excludedDays > 0 };
}

export function countableVacancyDays(gap, maxDays = 730) {
  if (!gap || gap.days == null) return null;
  if (gap.days >= maxDays) return null;
  return gap.days;
}

export function average(values) {
  const usable = values.filter((v) => v != null);
  if (!usable.length) return null;
  return round(usable.reduce((a, b) => a + b, 0) / usable.length, 1);
}

// Reports API inspection_detail filter `inspection_status` (AppFolio Reports
// API 2.0.0 catalog): NEW, IN PROGRESS, DONE, OUT FOR SIGNING, SIGNED.
// DONE matches the configured "Done" label after normalization. SIGNED is the
// other terminal status in that enum. Inspected and Closed are accepted when
// a row uses them. An inspected_on date completes a row that is not still
// open, scheduled, or canceled; marked_done_on does the same.
const COMPLETED_INSPECTION_STATUSES = new Set(["done", "completed", "complete", "inspected", "closed", "signed"]);
const OPEN_INSPECTION_STATUSES = new Set(["new", "in progress", "scheduled", "pending"]);

export function normalizeInspectionStatus(value) {
  return String(value || "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

function inspectionStatusBlocked(status, excludedStatuses) {
  if (!status) return false;
  if (status.startsWith("cancel")) return true;
  if (OPEN_INSPECTION_STATUSES.has(status)) return true;
  return (excludedStatuses || []).some((item) => normalizeInspectionStatus(item) === status);
}

export function inspectionIsCompleted(row, completedStatuses, excludedStatuses) {
  const status = normalizeInspectionStatus(row.status);
  if (inspectionStatusBlocked(status, excludedStatuses)) return false;
  const completed = (completedStatuses || []).some((item) => normalizeInspectionStatus(item) === status);
  if (status && (completed || COMPLETED_INSPECTION_STATUSES.has(status))) return true;
  if (isoDate(row.inspected_on)) return true;
  return !!isoDate(row.marked_done_on);
}

function firstText(row, keys) {
  for (const key of keys) {
    if (row[key] == null) continue;
    const value = String(row[key]).trim();
    if (value) return value;
  }
  return "";
}

// `inspection_status` is the documented filter name. The response column list
// for inspection_detail is not published in that catalog (responseColumns is
// empty), so this is a fallback for a row that uses the filter name as its key.
function idText(value) {
  if (value == null) return "";
  const text = String(value).trim();
  return text;
}

export function mapInspectionDetailRow(row, index = 0) {
  const source = row || {};
  const id = source.inspection_id != null ? String(source.inspection_id).trim() : "";
  return {
    inspection_id: id || `ins-${index}`,
    inspection_name: firstText(source, ["inspection_name"]),
    property_name: firstText(source, ["property_name"]),
    property_id: source.property_id != null && String(source.property_id).trim() !== "" ? String(source.property_id) : "",
    unit: firstText(source, ["unit", "unit_name"]),
    unit_id: idText(source.unit_id),
    template_name: firstText(source, ["template_name", "inspection_template_name"]),
    template_id: idText(source.template_id) || firstText(source, ["inspection_template_id"]),
    status: firstText(source, ["status", "inspection_status"]),
    inspected_on: firstText(source, ["inspected_on", "inspection_date"]),
    marked_done_on: firstText(source, ["marked_done_on"]),
    marked_done_by: firstText(source, ["marked_done_by"]),
    created_on: firstText(source, ["created_on"]),
  };
}

export function inspectionPhraseList(value) {
  const raw = Array.isArray(value) ? value : String(value ?? "").split(",");
  return raw.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean);
}

export function inspectionSearchText(row) {
  return [row?.inspection_name, row?.template_name].filter(Boolean).join(" ").toLowerCase();
}

export function inspectionNameExcluded(row, excludeNames) {
  const text = inspectionSearchText(row);
  const compact = text.replace(/[^a-z0-9]+/g, "");
  return inspectionPhraseList(excludeNames).some((phrase) => {
    if (text.includes(phrase)) return true;
    const squashed = phrase.replace(/[^a-z0-9]+/g, "");
    return squashed.length > 3 && compact.includes(squashed);
  });
}

export function inspectionIsPropertyLevel(row) {
  return !String(row?.unit || "").trim() && !String(row?.unit_id || "").trim();
}

// A completed inspection is a building inspection when it is property-level
// (no unit and no unit id) or its name or template matches a configured
// keyword. Move-out, move-in, and turnover names stay out.
export function inspectionCountsAsBuilding(row, options = {}) {
  const keywords = options.keywords ?? "";
  const excludeNames = options.excludeNames ?? [];
  const countPropertyLevel = options.countPropertyLevel !== false;
  if (inspectionNameExcluded(row, excludeNames)) return false;
  const text = inspectionSearchText(row);
  if (inspectionPhraseList(keywords).some((phrase) => text.includes(phrase))) return true;
  return countPropertyLevel && inspectionIsPropertyLevel(row);
}

// Tenant Directory "Primary Tenant" column. Reports API rows in this client
// are snake_case; camelCase is accepted when the payload uses it. Values
// seen for this column are Yes / No.
const PRIMARY_TENANT_KEYS = ["primary_tenant", "primaryTenant", "PrimaryTenant"];

export function primaryTenantValue(record) {
  const row = record || {};
  for (const key of PRIMARY_TENANT_KEYS) {
    if (row[key] == null) continue;
    const text = String(row[key]).trim();
    if (text) return text;
  }
  return "";
}

// Affirmative primary-tenant flag only. Financially Responsible is a
// different column and can include more than the primary leaseholder.
export function isPrimaryTenant(row) {
  const text = String(row?.primary_tenant ?? "").trim().toLowerCase();
  return text === "yes" || text === "y" || text === "true" || text === "1";
}

export function primaryTenantFieldNote(rows) {
  const list = rows || [];
  if (!list.length || list.some((row) => isPrimaryTenant(row))) return "";
  const anyValue = list.some((row) => String(row.primary_tenant || "").trim());
  if (!anyValue) return "Tenant directory rows have no primary_tenant value, so commercial tenants cannot be identified.";
  return "Tenant directory primary_tenant values are present but none mark a primary tenant, so commercial tenants cannot be identified.";
}

export const COMMERCIAL_PROPERTY_GROUP_NAME = "Commercial Properties";

export function isCommercialGroupName(label) {
  return String(label || "").trim().toLowerCase() === COMMERCIAL_PROPERTY_GROUP_NAME.toLowerCase();
}

export function groupIdMatches(group, configured) {
  const want = String(configured || "").trim();
  const id = String(group?.id || "").trim();
  if (!want || !id) return false;
  if (id === want) return true;
  const suffix = id.includes(":") ? id.slice(id.lastIndexOf(":") + 1) : "";
  return suffix === want;
}

// Name match wins whenever a synced group is named Commercial Properties.
// commercial_property_group_id is used only when the group directory report
// did not succeed and no synced group carries that name. There is no default id.
export function resolveCommercialGroup(groups, { reportAvailable = false, configuredGroupId = "" } = {}) {
  const list = groups || [];
  const named = list.filter((group) => isCommercialGroupName(group.label));
  if (named.length === 1) return { found: true, id: named[0].id, label: String(named[0].label || "").trim(), via: "name" };
  if (reportAvailable || named.length > 1) return { found: false, id: "", label: "", via: "name" };
  const configured = String(configuredGroupId || "").trim();
  const matches = configured ? list.filter((group) => groupIdMatches(group, configured)) : [];
  if (matches.length === 1) return { found: true, id: matches[0].id, label: String(matches[0].label || "").trim(), via: "setting" };
  return { found: false, id: "", label: "", via: "setting" };
}

export function commercialGroupSyncNote(groups, options = {}) {
  const resolved = resolveCommercialGroup(groups, options);
  if (resolved.found) return "";
  const named = (groups || []).filter((group) => isCommercialGroupName(group.label));
  if (named.length > 1) return "Commercial Properties group was not found. More than one property group has that name.";
  if (!options.reportAvailable) {
    if (!String(options.configuredGroupId || "").trim()) {
      return "Commercial Properties group was not found. property_group_directory is unavailable and commercial_property_group_id is not set.";
    }
    return "Commercial Properties group was not found. property_group_directory is unavailable and commercial_property_group_id does not match a synced property group.";
  }
  return "Commercial Properties group was not found in property_group_directory.";
}

// Current lease: tenant directory status is in the configured current-status
// list (default Current). Primary tenant: primary_tenant is Yes. Property:
// property_id is a member of the resolved Commercial Properties group.
export function isCommercialTenant(row, group) {
  if (!group?.found) return false;
  if (!statusListed(row?.status, group.statuses || ["Current"])) return false;
  if (!isPrimaryTenant(row)) return false;
  const propertyId = String(row?.property_id || "").trim();
  if (!propertyId || !group.propertyIds) return false;
  return group.propertyIds.has(propertyId);
}

export function inspectionCredit({ inspectedUnitCounts, portfolioUnits }) {
  const credited = inspectedUnitCounts.reduce((sum, n) => sum + num(n), 0);
  const portfolio = num(portfolioUnits);
  return {
    credited,
    portfolio,
    value: portfolio ? round((credited / portfolio) * 100, 1) : null,
  };
}

const STATUS_CODES = { "0": "Current", "1": "Past", "2": "Future", "3": "Evict", "4": "Notice" };

export function normalizeTenantStatus(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return STATUS_CODES[raw] || raw;
}

export function statusListed(status, list) {
  const normalized = normalizeTenantStatus(status).toLowerCase();
  if (!normalized) return false;
  return (list || []).some((item) => String(item || "").trim().toLowerCase() === normalized);
}

const ADDRESS_WORDS = new Set(["avenue", "ave", "street", "st", "road", "rd", "drive", "dr", "lane", "ln", "court", "ct", "place", "pl", "boulevard", "blvd", "unit", "apt", "apartment", "the", "of"]);

export function compactLabel(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function labelTokens(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((token) => token && token.length > 1 && !ADDRESS_WORDS.has(token));
}

export function labelsMatch(row, exclusion) {
  if (exclusion.unit_id && row.unit_id && String(exclusion.unit_id) === String(row.unit_id)) return true;
  const needles = labelTokens([exclusion.property_name, exclusion.unit_name, exclusion.tenant_name].filter(Boolean).join(" "));
  if (!needles.length) return false;
  const hay = compactLabel([row.property_name, row.unit_name, row.unit, row.tenant_name].filter(Boolean).join(" "));
  return needles.every((token) => hay.includes(compactLabel(token)));
}

export function formatMoney(value) {
  return "$" + round(num(value), 2).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function isRentGlAccount(accountName, accounts) {
  const name = String(accountName || "").trim().toLowerCase();
  if (!name) return false;
  return (accounts || []).some((account) => String(account || "").trim().toLowerCase() === name);
}

export function exclusionMatchesCharge(charge, exclusion) {
  const unitId = String(exclusion.unit_id || "");
  const occupancyId = String(exclusion.occupancy_id || "");
  const unit = String(exclusion.unit_name || "").trim().toLowerCase();
  const property = String(exclusion.property_name || "").trim().toLowerCase();
  const chargeUnit = String(charge.unit_name || charge.unit || "").trim().toLowerCase();
  const chargeProperty = String(charge.property_name || "").trim().toLowerCase();
  const tenant = String(exclusion.tenant_name || "").trim().toLowerCase();
  const chargeTenant = String(charge.tenant_name || "").trim().toLowerCase();
  const checks = [];
  if (unitId) checks.push(unitId === String(charge.unit_id || ""));
  if (occupancyId) checks.push(occupancyId === String(charge.occupancy_id || ""));
  if (unit) checks.push(unit === chargeUnit && (!property || property === chargeProperty));
  if (tenant) checks.push(tenant === chargeTenant);
  if (!checks.length || checks.some((ok) => !ok)) return false;
  const start = isoDate(exclusion.start_date);
  const end = isoDate(exclusion.end_date);
  const posted = isoDate(charge.charge_date);
  if (!start && !end) return true;
  if (!posted) return false;
  if (start && posted < start) return false;
  if (end && posted > end) return false;
  return true;
}

export function summarizeRentCharges({ charges, glAccounts, currentStatuses, excludeEvict, exclusions, periodStart, periodEnd }) {
  let charged = 0;
  let unpaid = 0;
  let excludedCharged = 0;
  let excludedUnpaid = 0;
  let missingUnpaid = 0;
  const rows = [];
  for (const charge of charges || []) {
    if (!isRentGlAccount(charge.account_name, glAccounts)) continue;
    const posted = isoDate(charge.charge_date);
    if (!posted || posted < periodStart || posted >= periodEnd) continue;
    const tenantStatus = normalizeTenantStatus(charge.tenant_status);
    const unitStatus = normalizeTenantStatus(charge.unit_occupancy || charge.occupancy_status);
    const evict = /evict/i.test(tenantStatus) || /evict/i.test(unitStatus);
    const current = statusListed(tenantStatus || unitStatus, currentStatuses);
    const manual = (exclusions || []).some((exclusion) => exclusionMatchesCharge(charge, exclusion));
    let reason = "";
    if (manual) reason = "Manual";
    else if (evict && excludeEvict) reason = "Evict";
    else if (!(current || (evict && !excludeEvict))) reason = "Not current";
    const chargeAmount = round(num(charge.charge_amount), 2);
    const unpaidKnown = charge.unpaid_amount != null && charge.unpaid_amount !== "";
    if (!unpaidKnown) {
      missingUnpaid += 1;
      if (!reason) reason = "Unpaid unknown";
    }
    const unpaidAmount = unpaidKnown ? round(num(charge.unpaid_amount), 2) : 0;
    const uncollectible = reason === "Manual" || reason === "Evict";
    if (!reason) {
      charged = round(charged + chargeAmount, 2);
      unpaid = round(unpaid + unpaidAmount, 2);
    } else if (uncollectible) {
      excludedCharged = round(excludedCharged + chargeAmount, 2);
      excludedUnpaid = round(excludedUnpaid + unpaidAmount, 2);
    }
    rows.push({
      property_name: charge.property_name || "",
      unit_name: charge.unit_name || charge.unit || "",
      tenant_name: charge.tenant_name || "",
      charge_date: posted,
      account_name: charge.account_name || "",
      charge_amount: chargeAmount,
      unpaid_amount: unpaidKnown ? unpaidAmount : null,
      excluded: reason || "No",
      excluded_amount: uncollectible ? unpaidAmount : 0,
    });
  }
  return {
    value: charged ? round((unpaid / charged) * 100, 2) : null,
    charged, unpaid, excludedCharged, excludedUnpaid, missingUnpaid, rows,
  };
}

export function insuranceBucket(expiration, asOf) {
  const date = isoDate(expiration);
  if (!date) return "none";
  return date >= isoDate(asOf) ? "current" : "expired";
}

export function insuranceRate(rows, asOf) {
  const buckets = { current: 0, expired: 0, none: 0 };
  for (const row of rows || []) buckets[insuranceBucket(row.insurance_expiration, asOf)] += 1;
  const total = rows.length;
  return {
    ...buckets,
    total,
    value: total ? round((buckets.current / total) * 100, 1) : null,
  };
}

export function splitTags(value) {
  return String(value || "").split(",").map((tag) => tag.trim()).filter(Boolean);
}

export function vendorTaggedExempt(vendor, settings) {
  const tag = String(settings.vendor_exempt_tag || "").trim().toLowerCase();
  if (!tag) return false;
  const tags = splitTags(vendor.tags).map((item) => item.toLowerCase());
  if (tags.includes(tag)) return true;
  const flagged = Number(vendor.insurance_exempt) === 1;
  const applied = String(vendor.exempt_tag || "").trim().toLowerCase();
  return flagged && (!applied || applied === tag);
}

export function vendorCustomExempt(vendor, customKey) {
  if (!customKey) return false;
  try {
    const value = JSON.parse(vendor.custom_fields || "{}")[customKey];
    return value === true || value === 1 || ["yes", "true", "1", "y"].includes(String(value || "").trim().toLowerCase());
  } catch {
    return false;
  }
}

export function vendorLiabilityExempt(vendor, settings, asOf = new Date()) {
  const expires = vendor.liability_expires ? new Date(vendor.liability_expires) : null;
  const tenYear = expires && !Number.isNaN(expires.getTime()) && expires > new Date(asOf.getTime() + 10 * 365.25 * 86400000);
  return !!(tenYear || vendorTaggedExempt(vendor, settings) || vendorCustomExempt(vendor, settings.vendor_exemption_field));
}

export function vendorInsuranceSummary(vendors, settings, asOf = new Date()) {
  const active = (vendors || []).filter((vendor) => vendor.status !== "do_not_use");
  const exempt = active.filter((vendor) => vendorLiabilityExempt(vendor, settings, asOf));
  const counted = active.filter((vendor) => !vendorLiabilityExempt(vendor, settings, asOf));
  const today = isoDate(asOf.toISOString ? asOf.toISOString() : asOf);
  const current = counted.filter((vendor) => isoDate(vendor.liability_expires) && isoDate(vendor.liability_expires) >= today);
  return {
    exempt: exempt.length,
    inScope: counted.length,
    current: current.length,
    value: counted.length ? round((current.length / counted.length) * 100, 1) : null,
    rows: counted,
  };
}

export function mapChargeDetailRow(row) {
  const chargeAmount = firstNumber(row, ["charge_amount", "amount", "total_amount", "charged_amount", "debit"]);
  const paidAmount = firstNumber(row, ["paid_amount", "amount_paid", "receipt_amount", "credit"]);
  let unpaid = firstNumber(row, ["unpaid_amount", "amount_unpaid", "amount_receivable", "balance", "amount_due"]);
  if (unpaid == null && chargeAmount != null && paidAmount != null) unpaid = round(chargeAmount - paidAmount, 2);
  return {
    property_name: row.property_name || row.property || "",
    property_id: row.property_id ? String(row.property_id) : "",
    unit_name: row.unit_name || row.unit || "",
    unit_id: row.unit_id ? String(row.unit_id) : "",
    occupancy_id: row.occupancy_id ? String(row.occupancy_id) : "",
    tenant_name: row.tenant_name || row.payer_name || row.party_name || row.name || "",
    tenant_status: normalizeTenantStatus(row.tenant_status || row.occupancy_status || row.status || ""),
    account_name: row.account_name || row.gl_account_name || row.account || "",
    charge_date: isoDate(row.charge_date || row.posted_on || row.posting_date || row.occurred_on || ""),
    charge_amount: chargeAmount == null ? 0 : round(chargeAmount, 2),
    unpaid_amount: unpaid == null ? null : round(unpaid, 2),
  };
}

function firstNumber(row, keys) {
  for (const key of keys) {
    if (row[key] == null || row[key] === "") continue;
    const value = Number(String(row[key]).replace(/[$,]/g, ""));
    if (!Number.isNaN(value)) return value;
  }
  return null;
}

export function applyVendorTagExemption(vendors, taggedRows, tag) {
  const ids = new Set((taggedRows || []).map((row) => String(row.vendor_id || row.id || "")).filter(Boolean));
  let marked = 0;
  for (const vendor of vendors || []) {
    if (!ids.has(String(vendor.id))) continue;
    vendor.insurance_exempt = 1;
    vendor.exempt_tag = tag;
    const tags = splitTags(vendor.tags);
    if (!tags.some((item) => item.toLowerCase() === String(tag).trim().toLowerCase())) tags.push(tag);
    vendor.tags = tags.join(", ");
    marked += 1;
  }
  return marked;
}
