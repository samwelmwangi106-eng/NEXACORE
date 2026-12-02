const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const request = require('supertest');
const EmbeddedPostgres = require('embedded-postgres').default || require('embedded-postgres');

const { createPrismaClient } = require('../src/lib/prisma');
const { applyMigrations } = require('../src/lib/migrations');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/lib/security');
const { assertLoopbackTarget } = require('../test-support/assert-loopback-target');
const authService = require('../src/modules/auth/auth.service');
const { PERMISSIONS, ROLE_PERMISSIONS } = require('../src/config/permissions');

/**
 * T4-T8: provisioning and endpoint behaviour against real PostgreSQL, using the
 * REAL permission catalog. Nothing here injects permission keys by hand.
 *
 * T4 — registration provisions 7 system roles with the documented grants
 * T5 — GET /organisations/:id returns 200 for Owner and Manager
 * T6 — 404 for a non-member, 403 for a member whose role lacks the key
 * T7 — tenant isolation: user A cannot read tenant B
 */

const testConfig = {
  accessSecret: 'organ-read-tests-secret-value-at-least-32-chars',
  accessTtl: '10m',
  refreshTtlDays: 14,
  webOrigin: 'http://localhost:5173',
  outboxEncryptionKey: Buffer.alloc(32, 29).toString('base64'),
};

const REGISTRATION_PASSWORD = 'NexaCoreStrongPass99';

const SEVEN = [
  'Organisation Owner', 'Organisation Administrator', 'Manager', 'Accountant',
  'Staff Member', 'Auditor', 'Customer or Client',
];

let postgres;
let prisma;
let app;
let connectionString;
let directory;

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

test.before(async function startCluster() {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nexa-orgread-'));
  const port = await freePort();
  postgres = new EmbeddedPostgres({
    databaseDir: directory,
    user: 'nexacore_test',
    password: 'local-test-only',
    port,
    persistent: false,
    autoRehydrateSymlinks: true,
    onLog: function () {},
    onError: function () {},
  });
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase('nexacore_test');

  connectionString = 'postgresql://nexacore_test:local-test-only@127.0.0.1:' + port + '/nexacore_test';
  assertLoopbackTarget(connectionString, 'organisation-read-provisioning');

  const { Client } = require('pg');
  const migrationClient = new Client({ connectionString });
  await migrationClient.connect();
  try {
    await applyMigrations(migrationClient, path.join(__dirname, '..', 'prisma', 'migrations'));
  } finally {
    await migrationClient.end();
  }

  prisma = createPrismaClient(connectionString);
  await prisma.$connect();
  app = createApp({ prisma, config: testConfig });
});

test.after(async function stopCluster() {
  if (prisma) await prisma.$disconnect();
  if (postgres) {
    const dir = postgres.databaseDir;
    await postgres.stop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

/** Registration through the real service, returning the created organisation id. */
async function registerTenant(email, organisationName, industry) {
  const result = await authService.register(prisma, {
    email,
    password: REGISTRATION_PASSWORD,
    firstName: 'Owner',
    lastName: 'Person',
    organisationName,
    industry: industry || 'SCHOOL',
  }, testConfig, { requestId: 'req-' + email });
  return result.organisation.id;
}

/**
 * Obtains a real access token by signing in through authService.login, so a genuine
 * refreshSession row exists. Forging a token would skip that row and the middleware
 * would (correctly) answer 401 SESSION_REVOKED.
 */
async function loginToken(email) {
  const session = await authService.login(prisma, { email, password: REGISTRATION_PASSWORD }, testConfig);
  return session.accessToken;
}

// ---------------------------------------------------------------------------
// T4 - registration provisioning
// ---------------------------------------------------------------------------

test('T4: registration provisions seven system roles with the documented grants', async function provisioning() {
  const orgId = await registerTenant('t4-owner@provisioning.test', 'Provisioning School', 'SCHOOL');

  const roles = await prisma.role.findMany({
    where: { organisationId: orgId },
    include: { permissions: { include: { permission: true } } },
  });

  assert.equal(roles.length, 7, 'expected exactly seven system roles');
  assert.deepEqual(roles.map(function n(r) { return r.name; }).sort(), SEVEN.slice().sort());
  assert.ok(roles.every(function system(r) { return r.isSystemRole; }));

  // Every role's grants must equal what the catalog says it should have.
  for (const role of roles) {
    const actual = role.permissions.map(function key(p) { return p.permission.key; }).sort();
    const expected = ROLE_PERMISSIONS[role.name].slice().sort();
    assert.deepEqual(actual, expected, role.name + ' grants do not match ROLE_PERMISSIONS');
  }

  // The permission under repair is held by all seven, including the derived two.
  for (const role of roles) {
    assert.ok(
      role.permissions.some(function held(p) { return p.permission.key === 'organisation.read'; }),
      role.name + ' is missing organisation.read',
    );
  }

  // Owner holds the whole catalog minus billing.manage.
  const owner = roles.find(function find(r) { return r.name === 'Organisation Owner'; });
  const ownerKeys = owner.permissions.map(function key(p) { return p.permission.key; }).sort();
  const expectedOwner = PERMISSIONS
    .filter(function notBilling(entry) { return entry[0] !== 'billing.manage'; })
    .map(function key(entry) { return entry[0]; })
    .sort();
  assert.deepEqual(ownerKeys, expectedOwner);
});

// ---------------------------------------------------------------------------
// T5 - positive endpoint access
// ---------------------------------------------------------------------------

test('T5: GET /organisations/:id returns 200 for Owner and Manager', async function positiveAccess() {
  const orgId = await registerTenant('t5-owner@access.test', 'Access School', 'SCHOOL');

  // Owner: the member created at registration. Registered accounts are
  // PENDING_VERIFICATION, so activate before signing in.
  const ownerMember = await prisma.organisationMember.findFirst({ where: { organisationId: orgId } });
  await prisma.user.update({
    where: { id: ownerMember.userId },
    data: { status: 'ACTIVE', emailVerifiedAt: new Date() },
  });
  const ownerToken = await loginToken('t5-owner@access.test');
  const ownerResponse = await request(app)
    .get('/api/v1/organisations/' + orgId)
    .set('Authorization', 'Bearer ' + ownerToken);
  assert.equal(ownerResponse.status, 200, 'Owner must receive 200');
  assert.equal(ownerResponse.body.organisation.id, orgId);

  // Manager: assign the system Manager role to a new member.
  const managerPasswordHash = await hashPassword(REGISTRATION_PASSWORD);
  const managerUser = await prisma.user.create({
    data: {
      email: 't5-manager@access.test', passwordHash: managerPasswordHash,
      firstName: 'Man', lastName: 'Ager', status: 'ACTIVE', emailVerifiedAt: new Date(),
    },
  });
  const managerMember = await prisma.organisationMember.create({
    data: { organisationId: orgId, userId: managerUser.id, status: 'ACTIVE' },
  });
  const managerRole = await prisma.role.findFirst({ where: { organisationId: orgId, name: 'Manager' } });
  await prisma.memberRole.create({
    data: { organisationId: orgId, memberId: managerMember.id, roleId: managerRole.id },
  });

  const managerToken = await loginToken('t5-manager@access.test');
  const managerResponse = await request(app)
    .get('/api/v1/organisations/' + orgId)
    .set('Authorization', 'Bearer ' + managerToken);
  assert.equal(managerResponse.status, 200, 'Manager must receive 200');
  assert.equal(managerResponse.body.organisation.id, orgId);
});

// ---------------------------------------------------------------------------
// T6 - negative access
// ---------------------------------------------------------------------------

test('T6: non-members receive 404 and members lacking the key receive 403', async function negativeAccess() {
  const orgId = await registerTenant('t6-owner@negative.test', 'Negative School', 'SCHOOL');

  // (a) A user who is not a member of this organisation.
  const outsiderPasswordHash = await hashPassword(REGISTRATION_PASSWORD);
  await prisma.user.create({
    data: {
      email: 't6-outsider@negative.test', passwordHash: outsiderPasswordHash,
      firstName: 'Out', lastName: 'Sider', status: 'ACTIVE', emailVerifiedAt: new Date(),
    },
  });
  const outsiderResponse = await request(app)
    .get('/api/v1/organisations/' + orgId)
    .set('Authorization', 'Bearer ' + await loginToken('t6-outsider@negative.test'));
  assert.equal(outsiderResponse.status, 404);
  assert.equal(outsiderResponse.body.error.code, 'ORGANISATION_NOT_FOUND');

  // (b) An ACTIVE member whose role does not carry organisation.read, built from the
  // real catalog: a custom role holding only members.read.
  const limitedPasswordHash = await hashPassword(REGISTRATION_PASSWORD);
  const limitedUser = await prisma.user.create({
    data: {
      email: 't6-limited@negative.test', passwordHash: limitedPasswordHash,
      firstName: 'Lim', lastName: 'Ited', status: 'ACTIVE', emailVerifiedAt: new Date(),
    },
  });
  const limitedMember = await prisma.organisationMember.create({
    data: { organisationId: orgId, userId: limitedUser.id, status: 'ACTIVE' },
  });
  const customRole = await prisma.role.create({
    data: {
      organisationId: orgId,
      name: 'Read Members Only',
      isSystemRole: false,
      permissions: { create: [{ permission: { connect: { key: 'members.read' } } }] },
    },
  });
  await prisma.memberRole.create({
    data: { organisationId: orgId, memberId: limitedMember.id, roleId: customRole.id },
  });

  const limitedResponse = await request(app)
    .get('/api/v1/organisations/' + orgId)
    .set('Authorization', 'Bearer ' + await loginToken('t6-limited@negative.test'));
  assert.equal(limitedResponse.status, 403, 'a member without organisation.read must receive 403');
  assert.equal(limitedResponse.body.error.code, 'FORBIDDEN');
});

// ---------------------------------------------------------------------------
// T7 - tenant isolation
// ---------------------------------------------------------------------------

test('T7: a member of tenant A cannot read tenant B', async function isolation() {
  const orgA = await registerTenant('t7-a@isolation.test', 'Isolation A', 'SCHOOL');
  const orgB = await registerTenant('t7-b@isolation.test', 'Isolation B', 'CLINIC');

  const memberA = await prisma.organisationMember.findFirst({ where: { organisationId: orgA } });
  await prisma.user.update({
    where: { id: memberA.userId },
    data: { status: 'ACTIVE', emailVerifiedAt: new Date() },
  });
  const tokenA = await loginToken('t7-a@isolation.test');

  const crossResponse = await request(app)
    .get('/api/v1/organisations/' + orgB)
    .set('Authorization', 'Bearer ' + tokenA);

  assert.equal(crossResponse.status, 404, 'cross-tenant read must be a 404, not a leak');
  assert.equal(crossResponse.body.error.code, 'ORGANISATION_NOT_FOUND');
  assert.equal(crossResponse.body.organisation, undefined, 'no organisation payload may be returned');

  // Sanity: the same token CAN read its own tenant.
  const ownResponse = await request(app)
    .get('/api/v1/organisations/' + orgA)
    .set('Authorization', 'Bearer ' + tokenA);
  assert.equal(ownResponse.status, 200);
});
