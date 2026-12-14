// Shared commercial-tenant population for Operations and Team Performance.
import { query, queryOne } from "./db.js";
import { DEFAULT_TEAM_SETTINGS } from "./team-settings.js";
import { isCommercialTenant, resolveCommercialGroup } from "./team-metrics.js";

function readSettings(settings) {
  if (settings) return { ...DEFAULT_TEAM_SETTINGS, ...settings };
  const stored = { ...DEFAULT_TEAM_SETTINGS };
  for (const row of query("SELECT key, value FROM team_settings")) {
    try { stored[row.key] = JSON.parse(row.value); } catch { stored[row.key] = row.value; }
  }
  return stored;
}

export function commercialGroupState(settings) {
  const resolvedSettings = readSettings(settings);
  const groups = query("SELECT id, label FROM property_groups");
  const memberRows = query("SELECT group_id, property_id FROM property_group_members");
  const members = new Map();
  for (const row of memberRows) {
    if (!members.has(row.group_id)) members.set(row.group_id, new Set());
    if (row.property_id) members.get(row.group_id).add(String(row.property_id));
  }
  let reportAvailable = false;
  const state = queryOne("SELECT value FROM app_state WHERE key = 'property_group_directory'");
  if (state?.value) {
    try { reportAvailable = JSON.parse(state.value).ok === true; } catch { reportAvailable = false; }
  }
  const resolved = resolveCommercialGroup(groups, {
    reportAvailable,
    configuredGroupId: resolvedSettings.commercial_property_group_id,
  });
  return {
    ...resolved,
    propertyIds: resolved.found ? (members.get(resolved.id) || new Set()) : new Set(),
    statuses: resolvedSettings.commercial_tenant_statuses || ["Current"],
  };
}

export function insuranceTenantRows(scopeId = "") {
  const scopeSql = scopeId
    ? " AND EXISTS (SELECT 1 FROM property_group_members pgm WHERE pgm.group_id = ? AND pgm.property_id = p.id)"
    : "";
  return query(
    `SELECT ti.tenant_name, ti.property_name, ti.unit, ti.tenant_type, ti.commercial_lease_type, ti.status,
            ti.insurance_company, ti.policy_number, ti.insurance_expiration, ti.primary_tenant,
            COALESCE(NULLIF(TRIM(ti.property_id), ''), p.id, '') AS property_id,
            u.unit_type AS unit_directory_type, u.id AS unit_id
     FROM tenant_insurance ti
     LEFT JOIN properties p ON p.id = CASE
       WHEN TRIM(COALESCE(ti.property_id, '')) != '' THEN ti.property_id
       ELSE (SELECT p2.id FROM properties p2 WHERE lower(trim(p2.property_name)) = lower(trim(ti.property_name)) LIMIT 1)
     END
     LEFT JOIN units u ON lower(trim(u.unit_name)) = lower(trim(ti.unit))
       AND lower(trim(u.property_name)) = lower(trim(ti.property_name))
     WHERE 1=1${scopeSql}`,
    scopeId ? [scopeId] : []
  );
}

export function commercialTenantRows(scopeId = "", settings) {
  const group = commercialGroupState(settings);
  const rows = insuranceTenantRows(scopeId).filter((row) => isCommercialTenant(row, group));
  return { group, rows };
}
