--- Restore the organisation.read permission definition dropped from PERMISSIONS
--- in commit 5926380 (which removed the catalog entry but kept every role reference).
--- Idempotent: the global permission row is created once, and an existing row has its
--- description re-asserted to the canonical value.
INSERT INTO "permissions" ("id", "key", "description")
VALUES (gen_random_uuid(), 'organisation.read', 'View organisation profile and membership')
ON CONFLICT ("key") DO UPDATE SET "description" = EXCLUDED."description";

--- Backfill existing tenants. The grant policy for organisation.read is exactly:
---   (a) the two catalog-derived roles, and
---   (b) the five roles that name it explicitly in ROLE_PERMISSIONS.
--- Both sets are encoded literally below so the migration states the policy
--- instead of inferring it. Custom roles (is_system_role = false) are excluded,
--- as are system roles absent from the policy.
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT "roles"."id", "permissions"."id"
FROM "roles"
CROSS JOIN "permissions"
WHERE "permissions"."key" = 'organisation.read'
  AND "roles"."is_system_role" = true
  AND "roles"."name" IN (
        --- catalog-derived roles: PERMISSIONS minus billing.manage (auth.service.js:18-23)
        'Organisation Owner',
        'Organisation Administrator',
        --- roles naming organisation.read explicitly (config/permissions.js:24-28)
        'Manager',
        'Accountant',
        'Staff Member',
        'Auditor',
        'Customer or Client'
      )
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
