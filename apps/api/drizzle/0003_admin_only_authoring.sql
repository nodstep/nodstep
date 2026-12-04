-- Writing, testing and putting workflows into use, and adding and approving rules,
-- are for system admins only. Groups lose those rights ("edit", "draft" and
-- "publish" under workflows, and "rules"); they keep "may start" and "may approve
-- steps". Each group that actually loses a right gets an entry in the audit log.
WITH old AS (
	SELECT "id", "name", "permissions" AS p, "permissions" -> 'workflows' AS w
	FROM "roles"
	WHERE "permissions" ? 'rules'
		OR (jsonb_typeof("permissions" -> 'workflows') = 'object' AND ("permissions" -> 'workflows') ?| array['edit', 'draft', 'publish'])
),
changed AS (
	SELECT "id", "name",
		CASE WHEN jsonb_typeof(w) = 'object' THEN jsonb_set(p - 'rules', '{workflows}', w - 'edit' - 'draft' - 'publish') ELSE p - 'rules' END AS "after",
		array_remove(ARRAY[
			CASE WHEN w -> 'edit' = 'true'::jsonb OR coalesce(w -> 'draft', '[]'::jsonb) <> '[]'::jsonb THEN 'May draft and test' END,
			CASE WHEN w -> 'edit' = 'true'::jsonb OR coalesce(w -> 'publish', '[]'::jsonb) <> '[]'::jsonb THEN 'May put into use' END,
			CASE WHEN coalesce(p -> 'rules' -> 'approve', '[]'::jsonb) <> '[]'::jsonb THEN 'Add, change and approve rules' END
		], NULL) AS "removed"
	FROM old
),
updated AS (
	UPDATE "roles" SET "permissions" = changed."after" FROM changed WHERE "roles"."id" = changed."id" RETURNING "roles"."id"
)
INSERT INTO "audit_log" ("actor", "action", "object", "detail")
SELECT 'system', 'role.permissions_changed', 'role:' || changed."id",
	jsonb_build_object(
		'name', changed."name",
		'removed', to_jsonb(changed."removed"),
		'reason', 'From this version on, only system admins write workflows, test them, put them into use, and add and approve rules.'
	)
FROM changed JOIN updated ON updated."id" = changed."id"
WHERE cardinality(changed."removed") > 0;
