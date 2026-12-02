const test = require('node:test');
const assert = require('node:assert/strict');

const { PERMISSIONS, ROLE_PERMISSIONS } = require('../src/config/permissions');

/**
 * Catalog-integrity tests for the permission definitions.
 *
 * These deliberately import the REAL catalog. No stubs, no hand-injected keys:
 * the whole point is that every other suite mocks the ORM surface, which is how a
 * role referencing a permission that does not exist stayed green in ninety-odd
 * tests while tenant registration was broken in production.
 */

const SEVEN_SYSTEM_ROLES = [
  'Organisation Owner',
  'Organisation Administrator',
  'Manager',
  'Accountant',
  'Staff Member',
  'Auditor',
  'Customer or Client',
];

test('T1: every permission referenced by a role exists in the catalog', function catalogIntegrity() {
  const catalog = new Set(PERMISSIONS.map(function key(entry) { return entry[0]; }));

  for (const [role, keys] of Object.entries(ROLE_PERMISSIONS)) {
    for (const key of keys) {
      assert.ok(
        catalog.has(key),
        `Role "${role}" references permission "${key}", which is not defined in PERMISSIONS. ` +
        'Provisioning will fail at runtime when it tries to connect this permission.',
      );
    }
  }
});

test('T2: Organisation Owner and Administrator follow the documented catalog-derived policy', function derivedPolicy() {
  const derived = PERMISSIONS
    .filter(function adminPolicy(entry) { return entry[0] !== 'billing.manage'; })
    .map(function key(entry) { return entry[0]; });

  assert.deepEqual(ROLE_PERMISSIONS['Organisation Owner'], derived);
  assert.deepEqual(ROLE_PERMISSIONS['Organisation Administrator'], derived);

  // The permission under repair must be inherited by both derived roles.
  assert.ok(derived.includes('organisation.read'));

  // The one documented exclusion still holds.
  assert.ok(!derived.includes('billing.manage'));
});

test('T3: organisation.read is granted to exactly the seven system roles', function grantPolicyMatrix() {
  const holders = Object.entries(ROLE_PERMISSIONS)
    .filter(function holds(entry) { return entry[1].includes('organisation.read'); })
    .map(function name(entry) { return entry[0]; })
    .sort();

  assert.deepEqual(holders, SEVEN_SYSTEM_ROLES.slice().sort());

  // ROLE_PERMISSIONS must describe only system roles: a custom role is never
  // a member of this map, so the migration's name allowlist cannot drift from it.
  assert.deepEqual(Object.keys(ROLE_PERMISSIONS).sort(), SEVEN_SYSTEM_ROLES.slice().sort());
});

test('T3b: the catalog has no duplicate permission keys', function uniqueKeys() {
  const keys = PERMISSIONS.map(function key(entry) { return entry[0]; });
  assert.equal(new Set(keys).size, keys.length, 'PERMISSIONS contains a duplicate key');
});
