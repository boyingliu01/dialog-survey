-- Dialog Survey 1.x baseline metrics.
--
-- Run with a UTC session so CURRENT_TIMESTAMP and all timestamps are interpreted
-- as UTC:
--   PGTZ=UTC psql -v ON_ERROR_STOP=1 "$DATABASE_URL" -f scripts/measure-v1-baseline.sql
--
-- The three result sets below share one snapshot_at value captured from a
-- temporary table. Every entity query is limited to rows with createdAt <= T.

BEGIN;

CREATE TEMP TABLE v1_baseline_snapshot (
  snapshot_at timestamptz NOT NULL
);

INSERT INTO v1_baseline_snapshot (snapshot_at)
VALUES (CURRENT_TIMESTAMP);

CREATE OR REPLACE FUNCTION pg_temp.try_jsonb(txt text)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
BEGIN
  IF txt IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN txt::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

-- Result set 1: interview_metrics
WITH snapshot AS (
  SELECT snapshot_at FROM v1_baseline_snapshot
),
interviews AS (
  SELECT i.*
  FROM "Interview" i
  CROSS JOIN snapshot s
  WHERE i."createdAt" <= s.snapshot_at
),
dropoff AS (
  SELECT i.id
  FROM interviews i
  CROSS JOIN snapshot s
  WHERE i."startedAt" IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM "Message" m
      WHERE m."interviewId" = i.id
        AND m."role" = 'assistant'
        AND m."createdAt" <= s.snapshot_at
    )
    AND NOT EXISTS (
      SELECT 1
      FROM "Response" r
      WHERE r."interviewId" = i.id
        AND r."createdAt" <= s.snapshot_at
    )
)
SELECT
  (SELECT snapshot_at FROM snapshot) AS snapshot_at,
  COUNT(*) AS total_interviews,
  COUNT(*) FILTER (WHERE "startedAt" IS NOT NULL) AS started_interviews,
  COUNT(*) FILTER (WHERE status = 'COMPLETED' AND "startedAt" IS NOT NULL) AS completed_started_interviews,
  ROUND(
    COUNT(*) FILTER (WHERE status = 'COMPLETED')::numeric
      / NULLIF(COUNT(*), 0),
    4
  ) AS platform_completion_rate,
  ROUND(
    COUNT(*) FILTER (WHERE status = 'COMPLETED' AND "startedAt" IS NOT NULL)::numeric
      / NULLIF(COUNT(*) FILTER (WHERE "startedAt" IS NOT NULL), 0),
    4
  ) AS completion_rate,
  ROUND(
    AVG(EXTRACT(EPOCH FROM ("completedAt" - "startedAt")) / 60) FILTER (
      WHERE status = 'COMPLETED'
        AND "startedAt" IS NOT NULL
        AND "completedAt" IS NOT NULL
        AND "completedAt" >= "startedAt"
    ),
    1
  ) AS average_duration_minutes,
  COUNT(*) FILTER (WHERE status = 'COMPLETED' AND "startedAt" IS NULL)
    + COUNT(*) FILTER (WHERE status = 'COMPLETED' AND "startedAt" IS NOT NULL AND "completedAt" IS NULL)
    + COUNT(*) FILTER (WHERE status = 'COMPLETED' AND "startedAt" IS NOT NULL AND "completedAt" IS NOT NULL AND "completedAt" < "startedAt")
    AS invalid_duration_count,
  COUNT(*) FILTER (WHERE status = 'COMPLETED' AND "startedAt" IS NULL)
    AS invalid_duration_missing_start,
  COUNT(*) FILTER (WHERE status = 'COMPLETED' AND "startedAt" IS NOT NULL AND "completedAt" IS NULL)
    AS invalid_duration_missing_end,
  COUNT(*) FILTER (WHERE status = 'COMPLETED' AND "startedAt" IS NOT NULL AND "completedAt" IS NOT NULL AND "completedAt" < "startedAt")
    AS invalid_duration_negative,
  (SELECT COUNT(*) FROM dropoff) AS first_message_drop_off_count,
  ROUND(
    (SELECT COUNT(*) FROM dropoff)::numeric
      / NULLIF(COUNT(*) FILTER (WHERE "startedAt" IS NOT NULL), 0),
    4
  ) AS first_message_drop_off_rate
FROM interviews;

-- Result set 2: template_inventory
WITH snapshot AS (
  SELECT snapshot_at FROM v1_baseline_snapshot
),
templates AS (
  SELECT t.*, s.snapshot_at
  FROM "Template" t
  CROSS JOIN snapshot s
  WHERE t."createdAt" <= s.snapshot_at
),
parsed AS (
  SELECT
    id,
    name,
    status::text AS status,
    snapshot_at,
    pg_temp.try_jsonb(content) AS doc
  FROM templates
)
SELECT
  snapshot_at,
  id,
  name,
  status,
  (doc IS NULL OR jsonb_typeof(doc) <> 'object') AS invalid_json,
  CASE
    WHEN doc IS NOT NULL
      AND jsonb_typeof(doc) = 'object'
      AND jsonb_typeof(doc -> 'respondentValue') = 'object'
      AND jsonb_typeof(doc -> 'respondentValue' -> 'headline') = 'string'
      AND btrim(doc -> 'respondentValue' ->> 'headline', E' \t\n\r\f' || chr(11)) <> ''
    THEN true
    ELSE false
  END AS has_respondent_value,
  CASE
    WHEN doc IS NOT NULL
      AND jsonb_typeof(doc) = 'object'
      AND jsonb_typeof(doc -> 'hostStyle') = 'object'
      AND jsonb_typeof(doc -> 'hostStyle' -> 'id') = 'string'
      AND btrim(doc -> 'hostStyle' ->> 'id', E' \t\n\r\f' || chr(11)) <> ''
    THEN true
    ELSE false
  END AS has_host_style,
  CASE
    WHEN doc IS NOT NULL
      AND jsonb_typeof(doc) = 'object'
      AND jsonb_typeof(doc -> 'consent') = 'object'
      AND jsonb_typeof(doc -> 'consent' -> 'text') = 'string'
      AND btrim(doc -> 'consent' ->> 'text', E' \t\n\r\f' || chr(11)) <> ''
    THEN true
    ELSE false
  END AS has_consent
FROM parsed
ORDER BY id ASC;

-- Result set 3: template_summary
WITH snapshot AS (
  SELECT snapshot_at FROM v1_baseline_snapshot
),
templates AS (
  SELECT t.*, s.snapshot_at
  FROM "Template" t
  CROSS JOIN snapshot s
  WHERE t."createdAt" <= s.snapshot_at
),
parsed AS (
  SELECT
    id,
    snapshot_at,
    pg_temp.try_jsonb(content) AS doc
  FROM templates
),
flags AS (
  SELECT
    (doc IS NULL OR jsonb_typeof(doc) <> 'object') AS invalid_json,
    CASE
      WHEN doc IS NOT NULL
        AND jsonb_typeof(doc) = 'object'
        AND jsonb_typeof(doc -> 'respondentValue') = 'object'
        AND jsonb_typeof(doc -> 'respondentValue' -> 'headline') = 'string'
        AND btrim(doc -> 'respondentValue' ->> 'headline', E' \t\n\r\f' || chr(11)) <> ''
      THEN true
      ELSE false
    END AS has_respondent_value,
    CASE
      WHEN doc IS NOT NULL
        AND jsonb_typeof(doc) = 'object'
        AND jsonb_typeof(doc -> 'hostStyle') = 'object'
        AND jsonb_typeof(doc -> 'hostStyle' -> 'id') = 'string'
        AND btrim(doc -> 'hostStyle' ->> 'id', E' \t\n\r\f' || chr(11)) <> ''
      THEN true
      ELSE false
    END AS has_host_style,
    CASE
      WHEN doc IS NOT NULL
        AND jsonb_typeof(doc) = 'object'
        AND jsonb_typeof(doc -> 'consent') = 'object'
        AND jsonb_typeof(doc -> 'consent' -> 'text') = 'string'
        AND btrim(doc -> 'consent' ->> 'text', E' \t\n\r\f' || chr(11)) <> ''
      THEN true
      ELSE false
    END AS has_consent
  FROM parsed
)
SELECT
  (SELECT snapshot_at FROM snapshot) AS snapshot_at,
  COUNT(*) AS total_templates,
  COUNT(*) FILTER (WHERE invalid_json) AS invalid_json_count,
  COUNT(*) FILTER (WHERE NOT has_respondent_value) AS missing_respondent_value_count,
  COUNT(*) FILTER (WHERE NOT has_host_style) AS missing_host_style_count,
  COUNT(*) FILTER (WHERE NOT has_consent) AS missing_consent_count
FROM flags;

COMMIT;
