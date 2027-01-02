-- The requester's manager was written "manager" in workflows up to 0.9.0 and is now "direct_manager".
-- Every saved version is rewritten, in approvals, hand-overs and "Tell people" steps alike. The pattern is how
-- PostgreSQL prints exactly this object; inside a text value its quotes are escaped, so no text is changed.
UPDATE "workflow_versions"
SET "definition" = replace("definition"::text, '{"manager": true, "otherwise": "', '{"direct_manager": true, "otherwise": "')::jsonb
WHERE "definition"::text LIKE '%{"manager": true, "otherwise": "%';
