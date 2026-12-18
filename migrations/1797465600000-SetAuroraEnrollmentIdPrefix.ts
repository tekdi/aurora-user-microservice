import { MigrationInterface, QueryRunner } from "typeorm";

// Builds the trigger function that fills "Users"."enrollmentId" on insert
// (trigger tr_generate_enrollment_id) for the given prefix. Only the prefix
// differs between up and down; the numbering logic is kept as it was.
const enrollmentIdFunction = (prefix: string) => `
CREATE OR REPLACE FUNCTION public.generate_enrollment_id() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    prefix VARCHAR := '${prefix}';
    last_id INTEGER;
    new_id VARCHAR;
BEGIN
    -- Find the highest current number for this prefix
    SELECT COALESCE(
        MAX(
            CAST(
                SUBSTRING("enrollmentId" FROM LENGTH(prefix) + 2) AS INTEGER
            )
        ),
        0
    ) INTO last_id
    FROM "Users"
    WHERE "enrollmentId" LIKE prefix || '-%';
    -- Increment the ID
    last_id := last_id + 1;
    -- Format the new ID
    IF last_id < 10 THEN
        new_id := prefix || '-0' || last_id;
    ELSE
        new_id := prefix || '-0' || last_id;
    END IF;
    -- Set the new enrollmentId
    NEW."enrollmentId" := new_id;
    RETURN NEW;
END;
$$;
`;

export class SetAuroraEnrollmentIdPrefix1797465600000
  implements MigrationInterface
{
  // Aurora enrolment IDs use ALP (e.g. ALP-01) instead of Pratham's PLP
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(enrollmentIdFunction("ALP"));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(enrollmentIdFunction("PLP"));
  }
}
