## About
The User Service primarily focuses on user management. As a versatile service supporting multiple features, it incorporates the following key concepts:

## Tenant
A tenant is essentially a high-level grouping of users, similar to a domain. The service allows for creating, updating, and assigning tenants to users.

## Cohort
A cohort is a more granular grouping of users based on common attributes or features. You can create cohorts and assign users to them as needed.

## Roles
Roles are used by the application for various purposes, as the term suggests. Custom roles can be created, and these roles are specific to each tenant.

## Privileges
Privileges are used to implement Role-Based Access Control (RBAC). Custom privileges can be created based on specific requirements, and they are currently mapped to roles.

## Field
There are two types of fields: core/primary and custom. Core fields are directly stored in database columns, while custom fields are created and stored separately based on specific requirements.

For instance, in a Learning Management System (LMS), tenants can be defined as different programs. Cohorts would represent student classes or groups within a particular state. Roles could include Admin, Teacher, and Student. Privileges might encompass actions like creating or deleting users, as well as viewing or updating profiles. Core fields would consist of fundamental information such as username, email, and contact details. Custom fields could include attributes like gender, with a radio button type offering options like male or female.

Refer to the Documentation link for more details - https://tekdi.github.io/docs/user-service/about

## Database setup (`npm run db:setup`)
Sets up a **new, empty** PostgreSQL database from `database/init/init-db.dump`. It never drops or changes anything: if the database already has tables, it skips and makes no changes.

The dump contains the schema and the Aurora default records, with no users or other personal data:
- Programmes (tenants): **Pratham** (parent) and its sub-programme **Second Chance Program**
- Roles, privileges and role permissions
- Custom fields, forms and academic years of these programmes
- Geography lists: location, state, district and block (village is empty)

1. Create an empty database, for example `createdb users`.
2. Set `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DATABASE`, `POSTGRES_USERNAME` and `POSTGRES_PASSWORD` in `.env`.
3. Run `npm run db:setup`.

Expected output: `Database initialization completed successfully (69 tables/views created).`

Requirements: PostgreSQL 15 or newer, and `pg_restore` with the same major version as the server (a newer `pg_restore` can fail with `unrecognized configuration parameter "transaction_timeout"`).

Notes:
- The migration files in `migrations/` are not part of the dump. db:setup lists them as "not recorded" and never runs them. Apply them yourself if needed; for example, `SetAuroraEnrollmentIdPrefix` changes the enrolment ID prefix to ALP.
- Optional settings: `DB_SETUP_DUMP_PATH` (use another dump), `DB_SETUP_DUMP_FORMAT` (`plain`, `custom`, `tar` or `directory`), `DB_SETUP_LOCK_TIMEOUT_SECONDS` (default 300).
- Exit codes: 0 done or skipped, 2 configuration error, 3 cannot connect, 4 dump not found, 5 `pg_restore`/`psql` missing, 6 lock timeout, 7 restore failed, 8 verification failed, 1 unexpected error.
- Tests: `npm run test:db-setup` (integration tests run only when `DB_SETUP_IT_ADMIN_URL` points to a throwaway server).
