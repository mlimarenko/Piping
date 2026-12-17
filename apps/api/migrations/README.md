# Public database migrations

Piping 1.0.3 preserves the 29 migrations shipped in 1.0.2 and adds
`0030_release_1_0_3.sql`. A fresh database runs all 30 in order. Upgrades
from 1.0.1 and 1.0.2 run only the new migration. From 1.0.0, review the
[1.0.1 migration notes](https://github.com/mlimarenko/Piping/blob/1.0.1/apps/api/migrations/README.md)
as well. Public and internal RC databases have different SQLx histories.
Never switch channels on an existing database.

## Before upgrading

Follow [Release with database migrations](../../../README.md#release-with-database-migrations).
Take an online backup, restore it in isolation and test the upgrade there.
Keep the previous images and configuration. If migration fails, keep writers
stopped until you fix the cause or restore the verified backup. Do not edit
`_sqlx_migrations` or start the old application on a changed database.

- Resolve any mapping rule whose active and draft versions refer to different
  source providers. The migration refuses to select an owner. It retires
  superseded active versions, preserving a later retirement.
- Check that each project credential binding points to its own project and
  that the project has a nonempty Git URL. Existing credentials retain their
  delegation requirements. A change of repository cannot silently transfer
  the old authorization.
- Existing schedules keep their runner route. Previously attempted outbound
  creates with uncertain outcomes retain a hold by native row. Reconcile
  the remote object before attempting another create.

## Existing installations: explicit offline transition

For pre-1.0 databases, complete the [offline transition](https://github.com/mlimarenko/Piping/blob/1.0.0/apps/api/migrations/README.md#existing-installations-explicit-offline-transition)
first. Follow the [FHRP conversion procedure](https://github.com/mlimarenko/Piping/blob/1.0.0/apps/api/migrations/README.md#fhrp-auth-key-retirement-0004)
for legacy plaintext keys. Startup does not convert those keys.
