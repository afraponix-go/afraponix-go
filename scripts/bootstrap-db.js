#!/usr/bin/env node
/**
 * Bring a database up to a complete, ready-to-run schema.
 *
 * The server's own startup only creates the core tables (init-mariadb.js). The
 * reference data — crops, nutrients, the knowledge base, seed varieties — plus
 * every schema migration lives in separate scripts that were historically run by
 * hand, so a fresh database ended up missing tables the app writes to. This runs
 * all of it, in dependency order, in one command:
 *
 *     npm run db:bootstrap
 *
 * Each step is applied once and recorded in a schema_migrations ledger, so a
 * redeploy re-applies only new steps (and is otherwise a near-instant no-op).
 * The core schema still runs every time (idempotent). Steps should still be
 * written idempotently as a safety net. BOOTSTRAP_FORCE=1 re-runs every step.
 *
 * Deliberately excluded: demo/sample data and diagnostics (create-demo-data.js,
 * simple-demo-creator.js, *-diagnostic.js, populate-sample-*). Demo content is
 * created per-user through the app's "create demo system" feature.
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..');

// Load .env directly (like server.js does). In production this runs via a plain
// `npm run db:bootstrap`, without the `dotenv -e` CLI wrapper the dev/staging
// npm scripts use, so read it here. Non-overriding: an explicit `dotenv -e`
// (dev/staging) still takes precedence over these values.
require('dotenv').config({ path: path.join(ROOT, '.env') });

// Ordered on purpose — not globbed. Later steps depend on tables created by
// earlier ones (crops/nutrients before anything with a foreign key to them).
const STEPS = [
  // Reference schema: crops, crop_categories, nutrients, knowledge base.
  { type: 'node', file: 'database/create-crop-knowledge-table.js', label: 'Crop + nutrient reference tables' },
  // The base crop list itself (INSERT IGNORE). Must run before the migrations
  // below, which update and extend these rows.
  { type: 'node', file: 'database/migrate-crop-knowledge-data.js', label: 'Crop knowledge data' },
  // Deficiency images (FK -> nutrients, users).
  { type: 'node', file: 'database/create-nutrient-info-tables.js', label: 'Nutrient info tables' },
  // Calculator tables (FK -> crops, nutrients).
  { type: 'node', file: 'database/create-nutrient-calculator-tables.js', label: 'Nutrient calculator tables' },
  // Seed variety list: the table plus the lettuce cultivars, then the remaining
  // varieties (kale, spinach, basil, celery, leeks, spring onion).
  { type: 'sql', file: 'database/seed-varieties.sql', label: 'Seed varieties table' },
  { type: 'node', file: 'database/migrate-seed-varieties.js', label: 'Seed variety data' },
  // Column additions (need crops + systems to exist for their foreign keys).
  { type: 'node', file: 'database/add-plant-id-to-deficiency-images.js', label: 'Deficiency image links' },
  { type: 'node', file: 'database/add-nutrient-type-flag.js', label: 'Nutrient type flag' },
  { type: 'node', file: 'database/add-verification-code-column.js', label: 'Email verification column' },

  // Migrations, oldest first. Explicit rather than sorted so the order is
  // reviewable — filename sorting would run add_custom_crops_* last, after the
  // migrations that build on custom_crops.
  { type: 'sql', file: 'database/migrations/add_custom_crops_enhanced_fields.sql', label: 'Custom crop fields' },
  { type: 'sql', file: 'database/migrations/2026-07-crop-reference-data.sql', label: 'Crop reference data' },
  { type: 'sql', file: 'database/migrations/2026-07-crop-extras-and-variety-merge.sql', label: 'Extra crops + variety merge' },
  { type: 'sql', file: 'database/migrations/2026-07-per-user-default-crops.sql', label: 'Per-user default crops' },
  { type: 'sql', file: 'database/migrations/2026-07-per-user-seed-varieties.sql', label: 'Per-user seed varieties' },
  { type: 'sql', file: 'database/migrations/2026-07-system-id-cascade-fks.sql', label: 'Cascading system foreign keys' },
  { type: 'sql', file: 'database/migrations/2026-07-widen-plant-growth-batch-id.sql', label: 'Widen plant_growth batch_id' },
  { type: 'sql', file: 'database/migrations/2026-07-system-tracked-metrics.sql', label: 'Per-system tracked metrics' },
  { type: 'sql', file: 'database/migrations/2026-07-plant-growth-plants-per-m2.sql', label: 'Planting density (plants/m²)' },
  { type: 'sql', file: 'database/migrations/2026-08-fish-tanks-current-fish-count.sql', label: 'fish_tanks.current_fish_count column' },
  { type: 'sql', file: 'database/migrations/2026-08-reconcile-schema-drift.sql', label: 'Reconcile schema drift (missing columns)' },
  { type: 'sql', file: 'database/migrations/2026-08-import-columns.sql', label: 'Import source/session columns' },
  { type: 'sql', file: 'database/migrations/2026-08-user-terms.sql', label: 'User terms acceptance columns' },
  { type: 'sql', file: 'database/migrations/2026-08-user-dosing-products.sql', label: 'Per-user dosing products table' },
  { type: 'node', file: 'database/migrations/2026-08-crop-target-ratios.js', label: 'Aquaponic crop nutrient targets (ratio model, veg/fruiting stages)' },
  { type: 'node', file: 'database/migrations/2026-08-crop-target-cherry-tomatoes.js', label: 'Cherry tomatoes crop targets (tomato anchors)' },
  { type: 'sql', file: 'database/migrations/2026-08-system-crop-targets.sql', label: 'Per-system crop target overrides table' },
  { type: 'node', file: 'database/migrations/2026-08-cherry-tomatoes-crop.js', label: 'Ensure cherry_tomatoes crop + targets' },
  { type: 'node', file: 'database/migrations/2026-08-crop-target-floors-refresh.js', label: 'Crop targets: re-derive after Ca/Mg floor update' },
  { type: 'sql', file: 'database/migrations/2026-08-system-target-crop.sql', label: 'Per-system dashboard reference crop table' },
  { type: 'sql', file: 'database/migrations/2026-08-spray-tables.sql', label: 'Spray programmes v2 tables (catalog, plans, log)' },
  { type: 'node', file: 'database/migrations/2026-08-spray-catalog-seed.js', label: 'Spray product catalog (BCF, fish-safety)' },
  { type: 'sql', file: 'database/migrations/2026-08-spray-log-numeric.sql', label: 'Spray log: bed scope + numeric quantity/dilution' },
  { type: 'sql', file: 'database/migrations/2026-08-spray-log-targets.sql', label: 'Spray log targets (multi-bed + batches)' },
  { type: 'sql', file: 'database/migrations/2026-08-spray-log-phi.sql', label: 'Spray log: PHI snapshot column' },
  { type: 'node', file: 'database/migrations/2026-08-spray-catalog-compliance.js', label: 'Spray catalogue: PHI + resistance group backfill' },
  { type: 'sql', file: 'database/migrations/2026-08-spray-operators.sql', label: 'Per-user spray operators' },
  // Operations module Phase 1a: unified programme core + fold spray in (must run
  // after every spray table exists; behaviour-neutral until Phase 1b).
  { type: 'sql', file: 'database/migrations/2026-08-programme-core.sql', label: 'Operations: unified programme core tables' },
  { type: 'node', file: 'database/migrations/2026-08-programme-backfill-spray.js', label: 'Operations: fold spray programmes into the unified core' },
  // Phase 1b: spray-specific convenience columns on the unified log (faithful port).
  { type: 'sql', file: 'database/migrations/2026-08-programme-log-spray-cols.sql', label: 'Operations: spray columns on programme_log' },
  // Phase 2 Slice A: structured product rate (amount + unit per volume).
  { type: 'sql', file: 'database/migrations/2026-08-product-structured-rate.sql', label: 'Products: structured rate columns' },
  // Phase 2 Slice B: normalise the fertiliser catalogue + fold the JSON in.
  { type: 'sql', file: 'database/migrations/2026-08-dosing-products.sql', label: 'Dosing: fertiliser catalogue table' },
  { type: 'node', file: 'database/migrations/2026-08-dosing-products-backfill.js', label: 'Dosing: fold fertiliser JSON into the catalogue' },
  // Phase 2 Slice D: dosing log — the nutrient a dose targeted.
  { type: 'sql', file: 'database/migrations/2026-08-programme-log-dosing-nutrient.sql', label: 'Dosing: target_nutrient on programme_log' },
  { type: 'sql', file: 'database/migrations/2026-08-dosing-target-amount.sql', label: 'Dosing: dose amount on programme targets' },
  { type: 'sql', file: 'database/migrations/2026-08-dosing-ph-buffers.sql', label: 'Dosing: pH buffer columns on the catalogue' },
  { type: 'node', file: 'database/migrations/2026-08-dosing-buffer-strength-refresh.js', label: 'Dosing: bump pH-buffer strengths off old seed defaults' },
  { type: 'sql', file: 'database/migrations/2026-08-seedlings.sql', label: 'Seedling (nursery) batches + crop germ/transplant days' },
  { type: 'sql', file: 'database/migrations/2026-08-seedling-tray-groups.sql', label: 'Seedling mixed tray sizes (tray_groups)' },
  { type: 'node', file: 'database/migrations/2026-07-backfill-nutrient-readings.js', label: 'Backfill nutrient readings' },
  // One-time cleanup of NULL-user seed variety rows that accumulated when the
  // reference-data step re-ran on every deploy (before migration tracking).
  { type: 'sql', file: 'database/migrations/2026-08-dedupe-seed-variety-template.sql', label: 'Dedupe seed variety template' },
  // Farm layer (Phase 1): farms table + systems.farm_id, then one default farm
  // per owner with their systems assigned.
  { type: 'sql', file: 'database/migrations/2026-08-farms.sql', label: 'Farms table + systems.farm_id' },
  { type: 'node', file: 'database/migrations/2026-08-farms-backfill.js', label: 'Backfill: one farm per owner, assign systems' },
  { type: 'sql', file: 'database/migrations/2026-08-stock-transfers.sql', label: 'Stock transfers audit (move fish/plants between systems)' },
  { type: 'sql', file: 'database/migrations/2026-08-farm-display-metrics.sql', label: 'Farm overview: selectable display metrics' },
  { type: 'sql', file: 'database/migrations/2026-08-farm-shares.sql', label: 'Farm sharing (share a whole farm with a user)' },
  { type: 'sql', file: 'database/migrations/2026-08-seedlings-farm.sql', label: 'Seedlings become farm-level (one nursery per farm)' },
  { type: 'sql', file: 'database/migrations/2026-08-dosing-doses.sql', label: 'Dosing: finite dose count (spread correction then end)' },
  { type: 'node', file: 'database/migrations/2026-08-shiman-hydroponic-seed.js', label: 'Fertiliser: seed Shiman Hydroponic default' },
  { type: 'sql', file: 'database/migrations/2026-08-google-auth.sql', label: 'Auth: google_id column + nullable password_hash (Sign in with Google)' },
  { type: 'sql', file: 'database/migrations/2026-08-farm-archive.sql', label: 'Farms: archived_at (soft-delete / recovery)' },
  { type: 'sql', file: 'database/migrations/2026-09-seedling-batch-number.sql', label: 'Seedlings: batch_number (WW/YY · Label, inherited by plantings)' },
  { type: 'sql', file: 'database/migrations/2026-09-batch-photos.sql', label: 'Batch photos (crop photo timeline per batch)' },
  { type: 'sql', file: 'database/migrations/2026-09-batch-photo-analysis.sql', label: 'Batch photo deficiency analysis + label loop' },
  { type: 'sql', file: 'database/migrations/2026-09-ai-usage.sql', label: 'AI usage ledger (per-user weekly analysis cap)' },
  { type: 'sql', file: 'database/migrations/2026-09-seedling-photos.sql', label: 'Batch photos: also key by seedling (nursery photos)' },
  { type: 'sql', file: 'database/migrations/2026-09-share-invite-by-email.sql', label: 'System shares: invite by email (no account yet)' },
  { type: 'sql', file: 'database/migrations/2026-09-operator-access.sql', label: 'Operator access Phase 0: recorded_by attribution columns' },
  { type: 'sql', file: 'database/migrations/2026-09-farm-share-invite-by-email.sql', label: 'Farm shares: invite by email (no account yet)' },
  { type: 'sql', file: 'database/migrations/2026-09-crop-reharvest-days.sql', label: 'Crops: re-harvest interval (cut-and-come-again)' },
  { type: 'sql', file: 'database/migrations/2026-11-access-requests.sql', label: 'Access requests (scan a foreign QR → ask the farm admins for access)' },
  { type: 'sql', file: 'database/migrations/2026-11-farm-share-systems.sql', label: 'Farm shares: limit a share to chosen systems' },
  { type: 'sql', file: 'database/migrations/2026-12-user-token-version.sql', label: 'Users: token_version (end all sessions on password change)' },
];

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'aquaponics',
    password: process.env.DB_PASSWORD || 'dev123',
    database: process.env.DB_NAME || 'aquaponics_dev',
  };
}

// Wait for the database to accept connections — on a fresh deploy the server can
// come up before the database container is ready.
async function waitForDatabase(attempts = 20, delayMs = 1500) {
  const cfg = dbConfig();
  for (let i = 1; i <= attempts; i++) {
    try {
      const c = await mysql.createConnection(cfg);
      await c.end();
      return;
    } catch (error) {
      if (i === attempts) {
        throw new Error(`Database not reachable at ${cfg.host}:${cfg.port} (${cfg.database}): ${error.message}`);
      }
      process.stdout.write(`   …waiting for database (${i}/${attempts})\r`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

// Run a .sql file. multipleStatements lets a migration file run as a whole.
async function runSqlFile(absPath) {
  const sql = fs.readFileSync(absPath, 'utf8');
  const connection = await mysql.createConnection({ ...dbConfig(), multipleStatements: true });
  try {
    await connection.query(sql);
  } finally {
    await connection.end();
  }
}

// Run a .js script as a child process: these scripts call process.exit() when
// executed directly, which would otherwise kill this runner.
function runNodeScript(absPath) {
  const result = spawnSync(process.execPath, [absPath], {
    cwd: ROOT,
    env: process.env,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
    throw new Error(`exited with code ${result.status}\n${output}`);
  }
  return result.stdout || '';
}

// The steps below are applied once and recorded in this table, so a redeploy is
// a near-instant no-op instead of re-running (and re-seeding) everything.
async function ensureMigrationsTable(conn) {
  await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name VARCHAR(255) NOT NULL PRIMARY KEY,
    applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

async function main() {
  const cfg = dbConfig();
  console.log(`\n🌱 Bootstrapping ${cfg.database} at ${cfg.host}:${cfg.port}\n`);

  await waitForDatabase();

  // 1. Core schema — the same routine the server runs at startup. Always run:
  //    it is idempotent (CREATE TABLE IF NOT EXISTS) and cheap, and guarantees
  //    the base tables exist regardless of the migration ledger's state.
  console.log('→ Core schema (init-mariadb)');
  const { initializeDatabase } = require(path.join(ROOT, 'database/init-mariadb'));
  await initializeDatabase();

  // 2. Everything the server does not create on its own — each step applied once
  //    and recorded in schema_migrations. Set BOOTSTRAP_FORCE=1 to re-run every
  //    step (e.g. to re-seed reference data after editing a seed script).
  const force = !!process.env.BOOTSTRAP_FORCE;
  const tracker = await mysql.createConnection(dbConfig());
  try {
    await ensureMigrationsTable(tracker);
    const [rows] = await tracker.query('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.name));

    let step = 1;
    for (const { type, file, label } of STEPS) {
      const absPath = path.join(ROOT, file);
      const tag = `[${String(step).padStart(2, '0')}/${STEPS.length}]`;
      step++;

      if (!force && applied.has(file)) {
        console.log(`${tag} ⏭  ${label} — already applied`);
        continue;
      }
      if (!fs.existsSync(absPath)) {
        console.log(`${tag} ⏭  ${label} — skipped, ${file} not found`);
        continue;
      }

      try {
        if (type === 'sql') {
          await runSqlFile(absPath);
        } else {
          runNodeScript(absPath);
        }
        await tracker.query('INSERT IGNORE INTO schema_migrations (name) VALUES (?)', [file]);
        console.log(`${tag} ✅ ${label}`);
      } catch (error) {
        console.error(`${tag} ❌ ${label} (${file})`);
        console.error(`      ${error.message}`);
        throw new Error(`Bootstrap failed at: ${file}`);
      }
    }
  } finally {
    await tracker.end();
  }

  console.log('\n✅ Database ready.\n');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(`\n❌ ${error.message}\n`);
    process.exit(1);
  });
