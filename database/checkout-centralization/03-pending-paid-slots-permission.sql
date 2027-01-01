-- THE HUMAN MOSAIC: narrow pending-paid-slot RPC permission correction.
-- Manual rollout only. Do not execute against Supabase LIVE without approval.
-- The function body, owner and existing authenticated/service_role access
-- must remain unchanged.
BEGIN;

DO $preflight$
DECLARE
  v_oid oid := pg_catalog.to_regprocedure(
    'public.get_my_pending_paid_slots()'
  )::oid;
BEGIN
  IF v_oid IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_oid AND p.prosecdef
     )
     OR NOT pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE')
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_proc AS p
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
       ) AS a
       WHERE p.oid = v_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
     )
  THEN
    RAISE EXCEPTION 'STOP: pending paid slots RPC permissions differ from audited baseline';
  END IF;
END;
$preflight$;

REVOKE EXECUTE ON FUNCTION public.get_my_pending_paid_slots() FROM anon;

DO $postflight$
DECLARE
  v_oid oid := pg_catalog.to_regprocedure(
    'public.get_my_pending_paid_slots()'
  )::oid;
BEGIN
  IF v_oid IS NULL
     OR pg_catalog.has_function_privilege('anon', v_oid, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'STOP: effective permission check failed; roll back the revoke';
  END IF;
END;
$postflight$;

COMMIT;
