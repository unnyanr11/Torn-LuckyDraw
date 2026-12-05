-- Keep trigger-only implementation functions private. Application access is
-- through the trusted server's PostgreSQL connection, not PostgREST RPC.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA torn_lucky_draw
  FROM PUBLIC, anon, authenticated, service_role;

-- Prevent future functions in this schema from inheriting PostgreSQL's
-- default PUBLIC EXECUTE grant.
ALTER DEFAULT PRIVILEGES IN SCHEMA torn_lucky_draw
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA torn_lucky_draw
  REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, service_role;
