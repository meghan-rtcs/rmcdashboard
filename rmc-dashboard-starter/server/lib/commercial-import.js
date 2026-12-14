import { compactLabel, labelTokens } from "./team-metrics.js";

export function listedPropertyName(header) {
  const raw = String(header || "").trim();
  if (!raw) return "";
  return raw.includes(" - ") ? raw.split(" - ")[0].trim() : raw;
}

function withinOneEdit(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  if (Math.min(a.length, b.length) < 5) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length === b.length) {
      i += 1;
      j += 1;
    } else if (a.length > b.length) i += 1;
    else j += 1;
  }
  if (i < a.length || j < b.length) edits += 1;
  return edits <= 1;
}

function rowHay(row) {
  const text = [row.property_name, row.unit_name, row.unit, row.tenant_name, row.address].filter(Boolean).join(" ");
  return { tokens: labelTokens(text), compact: compactLabel(text) };
}

function tokenFuzzyIncludes(needle, hay) {
  const compact = compactLabel(needle);
  if (!compact) return false;
  if (hay.compact.includes(compact)) return true;
  return hay.tokens.some((token) => withinOneEdit(compact, compactLabel(token)));
}

export function fuzzyLabelsMatch(row, mark) {
  const markId = mark.unit_id && String(mark.unit_id);
  const rowId = row.unit_id || row.id;
  if (markId && rowId && markId === String(rowId)) return true;
  const needles = labelTokens([mark.property_name, mark.unit_name, mark.tenant_name].filter(Boolean).join(" "));
  if (!needles.length) return false;
  const hay = rowHay(row);
  return needles.every((token) => tokenFuzzyIncludes(token, hay));
}

export function matchCommercialUnit(sheetRow, units) {
  const property = listedPropertyName(sheetRow.property);
  const unitName = String(sheetRow.unit || "").trim();
  const unitNeedles = labelTokens(unitName);
  const propertyNeedles = labelTokens(property);
  if (!unitNeedles.length) return { matched: false, ambiguous: [] };
  const hits = [];
  for (const unit of units || []) {
    const hay = rowHay(unit);
    if (!unitNeedles.every((token) => tokenFuzzyIncludes(token, hay))) continue;
    const nameHay = rowHay({ unit_name: unit.unit_name });
    const nameCovered = unitNeedles.every((token) => tokenFuzzyIncludes(token, nameHay));
    const propertyCovered = propertyNeedles.length > 0 && propertyNeedles.every((token) => tokenFuzzyIncludes(token, hay));
    const propertyOverlap = propertyNeedles.filter((token) => tokenFuzzyIncludes(token, hay)).length;
    hits.push({ unit, nameCovered, propertyCovered, propertyOverlap });
  }
  const named = hits.filter((hit) => hit.nameCovered);
  let pool = named.length ? named : hits;
  const propertyPool = pool.filter((hit) => hit.propertyCovered);
  if (propertyPool.length) pool = propertyPool;
  if (!pool.length) return { matched: false, ambiguous: [] };
  pool.sort((a, b) => b.propertyOverlap - a.propertyOverlap || Number(b.nameCovered) - Number(a.nameCovered));
  const best = pool[0];
  const tied = pool.filter((hit) => hit.propertyOverlap === best.propertyOverlap && hit.nameCovered === best.nameCovered);
  if (tied.length > 1) return { matched: false, ambiguous: tied.map((hit) => String(hit.unit.id || "")) };
  return { matched: true, unit: best.unit, ambiguous: [] };
}

function sameCommercialRow(existing, planned) {
  if (existing.unit_id && planned.unit_id && String(existing.unit_id) === String(planned.unit_id)) return true;
  if (compactLabel(existing.tenant_name) !== compactLabel(planned.tenant_name)) return false;
  return fuzzyLabelsMatch(
    { property_name: existing.property_name, unit_name: existing.unit_name, tenant_name: existing.tenant_name },
    { property_name: planned.sheet_property, unit_name: planned.sheet_unit, tenant_name: planned.sheet_tenant }
  ) || fuzzyLabelsMatch(
    { property_name: existing.property_name, unit_name: existing.unit_name, tenant_name: existing.tenant_name },
    { property_name: planned.property_name, unit_name: planned.unit_name, tenant_name: planned.tenant_name }
  );
}

export function planCommercialImport(sheet, units, existing = []) {
  const rows = Array.isArray(sheet) ? sheet : (sheet?.units || []);
  return rows.map((row) => {
    const sheetProperty = String(row.property || "");
    const sheetUnit = String(row.unit || "").trim();
    const sheetTenant = String(row.tenant || "").trim();
    const found = matchCommercialUnit(row, units);
    const planned = {
      unit_id: found.matched ? String(found.unit.id || "") : "",
      property_name: found.matched ? (found.unit.property_name || listedPropertyName(sheetProperty)) : listedPropertyName(sheetProperty),
      unit_name: found.matched ? (found.unit.unit_name || sheetUnit) : sheetUnit,
      tenant_name: sheetTenant,
      sheet_property: sheetProperty,
      sheet_unit: sheetUnit,
      sheet_tenant: sheetTenant,
      matched: !!found.matched,
      ambiguous: found.ambiguous || [],
      db_property: found.matched ? (found.unit.property_name || "") : "",
      db_unit: found.matched ? (found.unit.unit_name || "") : "",
    };
    const prior = (existing || []).find((mark) => sameCommercialRow(mark, planned));
    planned.existing_id = prior?.id ?? null;
    if (!prior) planned.action = "insert";
    else if (planned.matched && planned.unit_id && !String(prior.unit_id || "").trim()) planned.action = "update";
    else planned.action = "skip";
    return planned;
  });
}

export function formatCommercialPlan(plan, { dryRun = false } = {}) {
  const matched = plan.filter((row) => row.matched);
  const unmatched = plan.filter((row) => !row.matched);
  const lines = [
    `properties ${new Set(plan.map((row) => row.sheet_property)).size}`,
    `rows ${plan.length}`,
    `matched ${matched.length}`,
    `unmatched ${unmatched.length}`,
    "MATCHED",
  ];
  for (const row of matched) {
    lines.push(`${row.sheet_property} | ${row.sheet_unit} | ${row.sheet_tenant} -> ${row.unit_id} | ${row.db_property} | ${row.db_unit} | ${row.action}`);
  }
  lines.push("UNMATCHED");
  for (const row of unmatched) {
    const note = row.ambiguous.length ? ` ambiguous ${row.ambiguous.join(",")}` : "";
    lines.push(`${row.sheet_property} | ${row.sheet_unit} | ${row.sheet_tenant} | ${row.action}${note}`);
  }
  const inserted = plan.filter((row) => row.action === "insert").length;
  const updated = plan.filter((row) => row.action === "update").length;
  const skipped = plan.filter((row) => row.action === "skip").length;
  lines.push(dryRun ? "dry-run" : `inserted ${inserted} updated ${updated} skipped ${skipped}`);
  return lines.join("\n");
}
