const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client } = require('pg');
const EmbeddedPostgres = require('embedded-postgres').default || require('embedded-postgres');

const { applyMigrations } = require('../src/lib/migrations');
const { assertLoopbackTarget } = require('../test-support/assert-loopback-target');

/**
 * Migration 005 tests.
 *
 * T9  — runner tracking: names, statuses, bookkeeping. No total count asserted.
 * T10 — migration correctness in three independent scenarios:
 *         A: permission row absent  -> exactly one row created, all seven granted
 *         B: row present, no grants -> seven grants created
 *         C: 3 of 7 pre-granted     -> set completed, nothing duplicated or replaced
 * T11 — no duplicate permission / role-permission records.
 * T12 — custom roles receive nothing.
 * T13 — pre-existing migration files unchanged (Git baseline + recorded checksums).
 *
 * Every database is a disposable embedded cluster on loopback, guarded before use.
 */

const MIGRATIONS_DIR = path.join(__dirname, '..', 'prisma', 'migrations');
const MIGRATION_005 = '202611160005_restore_organisation_read';
const BASELINE = '41580bd8c4bf747f8bfa8c02ff2940d922550757';

const KNOWN_PREDECESSORS = [
  '202611160001_platform_foundation',
  '202611160002_school_foundation',
  '202611160003_permission_invitation_hardening',
  '202611160004_outbox_lease_fencing',
];

const PERM_KEY = 'organisation.read';
const CANONICAL_DESCRIPTION = 'View organisation profile and membership';
const SEVEN = [
  'Organisation Owner', 'Organisation Administrator', 'Manager', 'Accountant',
  'Staff Member', 'Auditor', 'Customer or Client',
];

function freePort() {
  return new Promise(function (resolve, reject) {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', function () {
      const port = server.address().port;
      server.close(function () { resolve(port); });
    });
    server.on('error', reject);
  });
}

/**
 * Starts a disposable cluster with the four PREDECESSOR migrations (001-004) applied,
 * deliberately NOT 005. The predecessors are executed from their real shipped files,
 * in the runner's lexicographic order, so the schema under test is the genuine one.
 */
async function startMigratedDatabase() {
  const port = await freePort();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nexa-mig-'));
  const postgres = new EmbeddedPostgres({
    databaseDir: directory,
    user: 'nexacore_test',
    password: 'local-test-only',
    port,
    persistent: false,
    initdbFlags: ['--encoding=UTF8'],
    onLog: function () {},
    onError: function () {},
  });
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase('nexacore_test');

  const connectionString = 'postgresql://nexacore_test:local-test-only@127.0.0.1:' + port + '/nexacore_test';
  // Never proceed unless the target is provably loopback and not the ambient DATABASE_URL.
  assertLoopbackTarget(connectionString, 'migration-organisation-read');

  const client = new Client({ connectionString });
  await client.connect();

  return { postgres, client, directory, connectionString };
}

/**
 * Like startMigratedDatabase, but applies the four PREDECESSOR migrations (001-004)
 * directly from their shipped files, deliberately NOT 005. Used by the tests that
 * exercise 005's SQL in isolation.
 */
async function startPredecessorSchemaDatabase() {
  const handle = await startMigratedDatabase();
  for (const name of KNOWN_PREDECESSORS) {
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8');
    await handle.client.query(sql);
  }
  return handle;
}

async function stopDatabase(handle) {
  try { if (handle.client) await handle.client.end(); } catch (error) {}
  try { if (handle.postgres) await handle.postgres.stop(); } catch (error) {}
  try { if (handle.directory) await fs.rm(handle.directory, { recursive: true, force: true }); } catch (error) {}
}

async function migration005Sql() {
  return fs.readFile(path.join(MIGRATIONS_DIR, MIGRATION_005, 'migration.sql'), 'utf8');
}

/** Creates a tenant with all seven system roles plus one custom role. */
async function createTenant(client, slug) {
  const org = (await client.query(
    `INSERT INTO "organisations" ("id","name","slug","industry","updated_at")
     VALUES (gen_random_uuid(),$1,$2,'SCHOOL',now()) RETURNING "id"`,
    ['Tenant ' + slug, slug],
  )).rows[0].id;

  for (const name of SEVEN) {
    await client.query(
      'INSERT INTO "roles" ("id","organisation_id","name","is_system_role") VALUES (gen_random_uuid(),$1,$2,true)',
      [org, name],
    );
  }
  const custom = (await client.query(
    `INSERT INTO "roles" ("id","organisation_id","name","is_system_role")
     VALUES (gen_random_uuid(),$1,'Shift Supervisor',false) RETURNING "id"`,
    [org],
  )).rows[0].id;

  return { organisationId: org, customRoleId: custom };
}

async function permissionRows(client) {
  return (await client.query('SELECT "id","description" FROM "permissions" WHERE "key" = $1', [PERM_KEY])).rows;
}

async function grantedRoleNames(client, organisationId) {
  const result = await client.query(
    `SELECT r."name" FROM "roles" r
       JOIN "role_permissions" rp ON rp."role_id" = r."id"
       JOIN "permissions" p ON p."id" = rp."permission_id"
      WHERE p."key" = $1 AND r."organisation_id" = $2 AND r."is_system_role" = true
      ORDER BY r."name"`,
    [PERM_KEY, organisationId],
  );
  return result.rows.map(function name(row) { return row.name; });
}

async function hasGrant(client, roleId) {
  const result = await client.query(
    `SELECT 1 FROM "role_permissions" rp
       JOIN "permissions" p ON p."id" = rp."permission_id"
      WHERE p."key" = $1 AND rp."role_id" = $2`,
    [PERM_KEY, roleId],
  );
  return result.rowCount > 0;
}

// ---------------------------------------------------------------------------
// T9 — runner tracking
// ---------------------------------------------------------------------------

test('T9: the runner tracks migration names and statuses without a hardcoded total', async function runnerTracking() {
  const handle = await startMigratedDatabase();
  try {
    // Expected set comes from disk - the same source the runner reads.
    const expected = (await fs.readdir(MIGRATIONS_DIR, { withFileTypes: true }))
      .filter(function isDir(entry) { return entry.isDirectory(); })
      .map(function name(entry) { return entry.name; })
      .sort();

    // 005 must exist and sort after each known predecessor - NOT "must be last".
    assert.ok(expected.includes(MIGRATION_005), 'migration 005 is missing');
    const index005 = expected.indexOf(MIGRATION_005);
    for (const predecessor of KNOWN_PREDECESSORS) {
      assert.ok(expected.includes(predecessor), 'predecessor missing: ' + predecessor);
      assert.ok(index005 > expected.indexOf(predecessor), MIGRATION_005 + ' must sort after ' + predecessor);
    }

    const first = await applyMigrations(handle.client, MIGRATIONS_DIR);
    assert.deepEqual(first.map(function n(r) { return r.migrationName; }), expected);
    assert.ok(first.every(function applied(r) { return r.status === 'applied'; }));

    const second = await applyMigrations(handle.client, MIGRATIONS_DIR);
    assert.deepEqual(second.map(function n(r) { return r.migrationName; }), expected);
    assert.ok(second.every(function skipped(r) { return r.status === 'already-applied'; }));

    const rows = await handle.client.query(
      'SELECT "migration_name","finished_at","rolled_back_at","applied_steps_count" FROM "_prisma_migrations"',
    );
    const byName = new Map(rows.rows.map(function row(r) { return [r.migration_name, r]; }));
    for (const name of expected) {
      const row = byName.get(name);
      assert.ok(row, 'no bookkeeping row for ' + name);
      assert.ok(row.finished_at, name + ' has no finished_at');
      assert.equal(row.rolled_back_at, null);
      assert.equal(row.applied_steps_count, 1);
    }
    assert.equal(rows.rowCount, expected.length, 'one bookkeeping row per migration name');
  } finally {
    await stopDatabase(handle);
  }
});

test('T9b: the runner rejects an applied migration whose SQL changed', async function checksumGuard() {
  const handle = await startMigratedDatabase();
  try {
    await applyMigrations(handle.client, MIGRATIONS_DIR);

    // Simulate an edited historical file by corrupting the recorded checksum.
    await handle.client.query(
      'UPDATE "_prisma_migrations" SET "checksum" = $1 WHERE "migration_name" = $2',
      ['0'.repeat(64), KNOWN_PREDECESSORS[0]],
    );

    await assert.rejects(
      function run() { return applyMigrations(handle.client, MIGRATIONS_DIR); },
      /has changed/,
      'runner must refuse a migration whose recorded SQL no longer matches',
    );
  } finally {
    await stopDatabase(handle);
  }
});

// ---------------------------------------------------------------------------
// T10-A — permission row created when absent
// ---------------------------------------------------------------------------

test('T10-A: 005 creates exactly one permission row where none existed, and grants all seven', async function rowCreation() {
  const handle = await startPredecessorSchemaDatabase();
  try {
    // Precondition: the row is genuinely absent on a freshly migrated database.
    assert.equal((await permissionRows(handle.client)).length, 0,
      'precondition failed: organisation.read already exists');

    const tenant = await createTenant(handle.client, 't10a-' + crypto.randomUUID().slice(0, 8));

    await handle.client.query(await migration005Sql());

    const rows = await permissionRows(handle.client);
    assert.equal(rows.length, 1, '005 must create exactly one permission row');
    assert.equal(rows[0].description, CANONICAL_DESCRIPTION);

    assert.deepEqual(await grantedRoleNames(handle.client, tenant.organisationId), SEVEN.slice().sort());
    assert.equal(await hasGrant(handle.client, tenant.customRoleId), false, 'custom role must stay ungranted');
  } finally {
    await stopDatabase(handle);
  }
});

// ---------------------------------------------------------------------------
// T10-B — zero-grant backfill
// ---------------------------------------------------------------------------

test('T10-B: 005 backfills all seven missing grants when the permission row exists', async function zeroGrantBackfill() {
  const handle = await startPredecessorSchemaDatabase();
  try {
    await handle.client.query(
      'INSERT INTO "permissions" ("id","key","description") VALUES (gen_random_uuid(),$1,$2)',
      [PERM_KEY, CANONICAL_DESCRIPTION],
    );
    const tenant = await createTenant(handle.client, 't10b-' + crypto.randomUUID().slice(0, 8));

    // Precondition: no grant exists for this organisation.
    assert.deepEqual(await grantedRoleNames(handle.client, tenant.organisationId), [],
      'precondition failed: grants already present');

    await handle.client.query(await migration005Sql());

    assert.deepEqual(await grantedRoleNames(handle.client, tenant.organisationId), SEVEN.slice().sort());

    // Blast radius: exactly seven grants exist for this permission, across all tenants.
    const total = await handle.client.query(
      'SELECT count(*)::int AS n FROM "role_permissions" rp JOIN "permissions" p ON p."id" = rp."permission_id" WHERE p."key" = $1',
      [PERM_KEY],
    );
    assert.equal(total.rows[0].n, 7);

    assert.equal(await hasGrant(handle.client, tenant.customRoleId), false);
  } finally {
    await stopDatabase(handle);
  }
});

// ---------------------------------------------------------------------------
// T10-C — partial-existing-grant repair
// ---------------------------------------------------------------------------

test('T10-C: 005 completes a partially granted tenant without duplicating or replacing', async function partialGrantRepair() {
  const handle = await startPredecessorSchemaDatabase();
  try {
    await handle.client.query(
      'INSERT INTO "permissions" ("id","key","description") VALUES (gen_random_uuid(),$1,$2)',
      [PERM_KEY, CANONICAL_DESCRIPTION],
    );
    const tenant = await createTenant(handle.client, 't10c-' + crypto.randomUUID().slice(0, 8));

    const preGrant = ['Manager', 'Auditor', 'Customer or Client'];
    for (const name of preGrant) {
      await handle.client.query(
        `INSERT INTO "role_permissions" ("role_id","permission_id")
         SELECT r."id", p."id" FROM "roles" r CROSS JOIN "permissions" p
          WHERE r."organisation_id" = $1 AND r."name" = $2 AND p."key" = $3`,
        [tenant.organisationId, name, PERM_KEY],
      );
    }

    const beforeIds = (await handle.client.query(
      `SELECT rp."role_id" FROM "role_permissions" rp
         JOIN "permissions" p ON p."id" = rp."permission_id"
         JOIN "roles" r ON r."id" = rp."role_id"
        WHERE p."key" = $1 AND r."organisation_id" = $2`,
      [PERM_KEY, tenant.organisationId],
    )).rows.map(function id(row) { return row.role_id; });
    assert.equal(beforeIds.length, 3, 'precondition failed: expected exactly three pre-granted roles');

    await handle.client.query(await migration005Sql());

    const afterIds = (await handle.client.query(
      `SELECT rp."role_id" FROM "role_permissions" rp
         JOIN "permissions" p ON p."id" = rp."permission_id"
         JOIN "roles" r ON r."id" = rp."role_id"
        WHERE p."key" = $1 AND r."organisation_id" = $2`,
      [PERM_KEY, tenant.organisationId],
    )).rows.map(function id(row) { return row.role_id; });

    assert.equal(afterIds.length, 7, 'partial tenant must end with all seven grants');
    assert.equal(new Set(afterIds).size, 7, 'no duplicated grant rows');

    // Pre-existing grants are the same rows, not delete-and-recreate.
    for (const id of beforeIds) assert.ok(afterIds.includes(id), 'pre-existing grant disappeared: ' + id);

    assert.deepEqual(await grantedRoleNames(handle.client, tenant.organisationId), SEVEN.slice().sort());
    assert.equal(await hasGrant(handle.client, tenant.customRoleId), false);
  } finally {
    await stopDatabase(handle);
  }
});

// ---------------------------------------------------------------------------
// T11 — no duplicate records
// ---------------------------------------------------------------------------

test('T11: no duplicate permission keys or role-permission rows after repeated execution', async function noDuplicates() {
  const handle = await startPredecessorSchemaDatabase();
  try {
    const tenant = await createTenant(handle.client, 't11-' + crypto.randomUUID().slice(0, 8));

    const sql = await migration005Sql();
    await handle.client.query(sql);
    await handle.client.query(sql); // execute the SQL body twice, bypassing the runner

    const duplicatePermissions = await handle.client.query(
      'SELECT "key" FROM "permissions" GROUP BY "key" HAVING count(*) > 1',
    );
    assert.equal(duplicatePermissions.rowCount, 0, 'duplicate permission keys present');

    const duplicateGrants = await handle.client.query(
      'SELECT 1 FROM "role_permissions" GROUP BY "role_id","permission_id" HAVING count(*) > 1',
    );
    assert.equal(duplicateGrants.rowCount, 0, 'duplicate role_permission rows present');

    assert.equal((await permissionRows(handle.client)).length, 1, 'exactly one permission row');
    assert.equal((await grantedRoleNames(handle.client, tenant.organisationId)).length, 7);
  } finally {
    await stopDatabase(handle);
  }
});

// ---------------------------------------------------------------------------
// T12 — custom roles unaffected
// ---------------------------------------------------------------------------

test('T12: custom roles receive nothing, including a same-name role in another organisation', async function customRoleImmunity() {
  const handle = await startPredecessorSchemaDatabase();
  try {
    const tenantA = await createTenant(handle.client, 't12a-' + crypto.randomUUID().slice(0, 8));
    const tenantB = await createTenant(handle.client, 't12b-' + crypto.randomUUID().slice(0, 8));

    // A custom role named "Manager" cannot coexist with the system "Manager" in the
    // same organisation (UNIQUE (organisation_id, name) ignores is_system_role), so
    // it can only exist in an organisation with no system roles. That is a valid
    // state, and it is the only way the name predicate can be exercised against a
    // collision - proving the is_system_role filter does the work, not the name list.
    const bareOrg = (await handle.client.query(
      `INSERT INTO "organisations" ("id","name","slug","industry","updated_at")
       VALUES (gen_random_uuid(),'Bare Org',$1,'SCHOOL',now()) RETURNING "id"`,
      ['t12-bare-' + crypto.randomUUID().slice(0, 8)],
    )).rows[0].id;
    const customManager = (await handle.client.query(
      `INSERT INTO "roles" ("id","organisation_id","name","is_system_role")
       VALUES (gen_random_uuid(),$1,'Manager',false) RETURNING "id"`,
      [bareOrg],
    )).rows[0].id;

    await handle.client.query(await migration005Sql());

    assert.equal(await hasGrant(handle.client, tenantA.customRoleId), false, 'custom role in org A granted');
    assert.equal(await hasGrant(handle.client, customManager), false,
      'custom "Manager" in a role-less organisation was granted');

    // The system roles in both organisations still got their grants.
    assert.equal((await grantedRoleNames(handle.client, tenantA.organisationId)).length, 7);
    assert.equal((await grantedRoleNames(handle.client, tenantB.organisationId)).length, 7);
  } finally {
    await stopDatabase(handle);
  }
});

// ---------------------------------------------------------------------------
// T13 — pre-existing migrations untouched
// ---------------------------------------------------------------------------

test('T13a: pre-existing migration files are byte-identical to the Git baseline', function gitBaseline() {
  let head;
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(__dirname, '..') }).toString().trim();
  } catch (error) {
    // Not a git checkout (e.g. a packaged artifact): skip rather than fail misleadingly.
    test.skip('git unavailable');
    return;
  }

  for (const name of KNOWN_PREDECESSORS) {
    const atBaseline = execFileSync(
      'git',
      ['show', BASELINE + ':backend/prisma/migrations/' + name + '/migration.sql'],
      { cwd: path.join(__dirname, '..') },
    );
    const onDisk = require('node:fs').readFileSync(
      path.join(MIGRATIONS_DIR, name, 'migration.sql'),
    );
    assert.equal(
      crypto.createHash('sha256').update(onDisk).digest('hex'),
      crypto.createHash('sha256').update(atBaseline).digest('hex'),
      name + ' differs from its version at baseline ' + BASELINE,
    );
  }
});

test('T13b: recorded migration checksums still match the files on disk', async function recordedChecksums() {
  const handle = await startMigratedDatabase();
  try {
    await applyMigrations(handle.client, MIGRATIONS_DIR);

    const recorded = await handle.client.query('SELECT "migration_name","checksum" FROM "_prisma_migrations"');
    const byName = new Map(recorded.rows.map(function row(r) { return [r.migration_name, r.checksum]; }));

    for (const name of KNOWN_PREDECESSORS) {
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, name, 'migration.sql'));
      const expected = crypto.createHash('sha256').update(sql).digest('hex');
      assert.equal(byName.get(name), expected, name + ' checksum mismatch');
    }

    // 005 itself is recorded too.
    const sql005 = await fs.readFile(path.join(MIGRATIONS_DIR, MIGRATION_005, 'migration.sql'));
    assert.equal(byName.get(MIGRATION_005), crypto.createHash('sha256').update(sql005).digest('hex'));
  } finally {
    await stopDatabase(handle);
  }
});
