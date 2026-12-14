// From the app directory:
//   node scripts/import-commercial-units.js --dry-run
//   node scripts/import-commercial-units.js
// Uses data/rmc.db, or RMC_DB_PATH when that is set.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { query, run } from "../server/lib/db.js";
import { formatCommercialPlan, planCommercialImport } from "../server/lib/commercial-import.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dryRun = process.argv.includes("--dry-run");
const fileArg = process.argv.find((arg) => arg.endsWith(".json"));
const file = fileArg ? path.resolve(fileArg) : path.join(here, "data", "commercial-units.json");

const sheet = JSON.parse(fs.readFileSync(file, "utf8"));
const units = query("SELECT id, property_name, unit_name, tenant_name, address FROM units");
const existing = query("SELECT id, unit_id, property_name, unit_name, tenant_name FROM commercial_units");
const plan = planCommercialImport(sheet, units, existing);

if (!dryRun) {
  const now = new Date().toISOString();
  for (const row of plan) {
    if (row.action === "insert") {
      run(`INSERT INTO commercial_units (unit_id, property_name, unit_name, tenant_name, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        [row.unit_id, row.property_name, row.unit_name, row.tenant_name, now]);
    } else if (row.action === "update") {
      run(`UPDATE commercial_units SET unit_id = ?, property_name = ?, unit_name = ? WHERE id = ?`,
        [row.unit_id, row.property_name, row.unit_name, row.existing_id]);
    }
  }
}

console.log(formatCommercialPlan(plan, { dryRun }));
