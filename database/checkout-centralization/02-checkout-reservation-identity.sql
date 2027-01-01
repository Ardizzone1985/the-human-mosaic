-- THE HUMAN MOSAIC: checkout reservation identity adapters.
-- OFFLINE QA FIRST. Do not execute against Supabase LIVE before approval.
-- Existing reserve_app_slot and release_my_app_slot remain unchanged.
BEGIN;

CREATE FUNCTION public.reserve_checkout_slot(p_slot_code text)
RETURNS TABLE(
  reservation_status text,
  id uuid,
  room text,
  wall text,
  section text,
  row_number integer,
  col_number integer,
  spot text,
  slot_code text,
  status text,
  reserved_at timestamptz,
  reserved_by uuid,
  reservation_id uuid,
  view_number integer,
  section_number integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_slot public.slots%ROWTYPE;
  v_slot_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_reservation_status text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' OR v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  IF p_slot_code IS NULL OR pg_catalog.btrim(p_slot_code) = ''
     OR pg_catalog.length(p_slot_code) > 100 THEN
    RAISE EXCEPTION 'Invalid slot code' USING ERRCODE = '22023';
  END IF;

  -- Serialize all reservation decisions with claim/finalize/expiry/payment.
  -- The subsequent registry checks run after obtaining the actual slot lock.
  SELECT s.* INTO v_slot
  FROM public.slots AS s
  WHERE s.slot_code = p_slot_code
  FOR UPDATE;
  IF NOT FOUND
     OR v_slot.payment_confirmed IS DISTINCT FROM false
     OR v_slot.payment_confirmed_at IS NOT NULL
     OR v_slot.submission_id IS NOT NULL THEN
    RETURN;
  END IF;

  -- A paid ledger entry must never be treated as merely an expired hold.
  IF v_slot.reservation_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.stripe_payments AS p
    WHERE p.reservation_id = v_slot.reservation_id
  ) THEN
    RETURN;
  END IF;

  -- Idempotent retry by the same participant: return the original UUID
  -- and timestamp without invoking the legacy reserve function again.
  IF v_slot.status = 'reserved'
     AND v_slot.reserved_by = v_user_id
     AND v_slot.reservation_id IS NOT NULL
     AND v_slot.reserved_at IS NOT NULL
     AND v_slot.reserved_at > v_now - interval '35 minutes'
     AND v_slot.reserved_at <= v_now THEN

    IF EXISTS (
      SELECT 1 FROM public.app_checkout_sessions AS c
      WHERE c.reservation_id = v_slot.reservation_id
        AND (
          c.slot_code IS DISTINCT FROM p_slot_code
          OR c.user_id IS DISTINCT FROM v_user_id
          OR c.status NOT IN ('creating', 'open')
        )
    ) THEN
      RETURN;
    END IF;
    v_reservation_status := 'existing';
  ELSE
    -- Never reclaim a slot with a registered checkout, even if its local
    -- reservation timestamp is old. Expiry/reconciliation owns that decision.
    IF v_slot.reservation_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.app_checkout_sessions AS c
      WHERE c.reservation_id = v_slot.reservation_id
    ) THEN
      RETURN;
    END IF;

    IF NOT COALESCE(
      (v_slot.status = 'available'
       AND v_slot.reserved_by IS NULL
       AND v_slot.reserved_at IS NULL
       AND v_slot.reservation_id IS NULL)
      OR
      (v_slot.status = 'reserved'
       AND v_slot.reserved_by IS NOT NULL
       AND v_slot.reservation_id IS NOT NULL
       AND v_slot.reserved_at < v_now - interval '35 minutes'),
      false
    ) THEN
      RETURN;
    END IF;

    -- Reuse the previously audited reservation RPC inside this transaction.
    -- The row is still locked, so no other checkout/release can intervene.
    v_slot_id := v_slot.id;
    PERFORM r.id
    FROM public.reserve_app_slot(p_slot_code) AS r;
    IF NOT FOUND THEN
      RETURN;
    END IF;

    SELECT s.* INTO v_slot
    FROM public.slots AS s
    WHERE s.id = v_slot_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_slot.status IS DISTINCT FROM 'reserved'
       OR v_slot.slot_code IS DISTINCT FROM p_slot_code
       OR v_slot.reserved_by IS DISTINCT FROM v_user_id
       OR v_slot.reservation_id IS NULL
       OR v_slot.reserved_at IS NULL
       OR v_slot.reserved_at <= v_now - interval '35 minutes'
       OR v_slot.reserved_at > v_now
       OR v_slot.payment_confirmed IS DISTINCT FROM false
       OR v_slot.submission_id IS NOT NULL THEN
      RAISE EXCEPTION 'Reservation identity could not be established';
    END IF;
    v_reservation_status := 'reserved';
  END IF;

  RETURN QUERY SELECT
    v_reservation_status,
    v_slot.id,
    v_slot.room,
    v_slot.wall,
    v_slot.section,
    v_slot.row_number,
    v_slot.col_number,
    ('R' || v_slot.row_number::text || '-C' || v_slot.col_number::text),
    v_slot.slot_code,
    v_slot.status,
    v_slot.reserved_at,
    v_slot.reserved_by,
    v_slot.reservation_id,
    v_slot.view_number,
    v_slot.section_number;
END;
$function$;

CREATE FUNCTION public.release_unregistered_checkout_slot(
  p_slot_code text,
  p_reservation_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_slot public.slots%ROWTYPE;
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' OR v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  IF p_slot_code IS NULL OR pg_catalog.btrim(p_slot_code) = ''
     OR pg_catalog.length(p_slot_code) > 100
     OR p_reservation_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT s.* INTO v_slot
  FROM public.slots AS s
  WHERE s.slot_code = p_slot_code
  FOR UPDATE;

  IF NOT FOUND
     OR v_slot.status IS DISTINCT FROM 'reserved'
     OR v_slot.reserved_by IS DISTINCT FROM v_user_id
     OR v_slot.reservation_id IS DISTINCT FROM p_reservation_id
     OR v_slot.payment_confirmed IS DISTINCT FROM false
     OR v_slot.payment_confirmed_at IS NOT NULL
     OR v_slot.submission_id IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM public.app_checkout_sessions AS c
       WHERE c.reservation_id = p_reservation_id
     )
     OR EXISTS (
       SELECT 1 FROM public.stripe_payments AS p
       WHERE p.reservation_id = p_reservation_id
     ) THEN
    RETURN false;
  END IF;

  -- Exact reservation identity was checked under lock. Reuse the audited
  -- release RPC only before a checkout was registered, never after Stripe.
  RETURN public.release_my_app_slot(p_slot_code);
END;
$function$;

REVOKE ALL ON FUNCTION public.reserve_checkout_slot(text)
  FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.release_unregistered_checkout_slot(text, uuid)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.reserve_checkout_slot(text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.release_unregistered_checkout_slot(text, uuid)
  TO authenticated;

COMMIT;
