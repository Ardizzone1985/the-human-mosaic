-- THE HUMAN MOSAIC: registered photographic payment completion candidate.
-- OFFLINE QA FIRST. Do not execute against Supabase LIVE until rollout approval.
-- The old eight-argument record_app_slot_payment RPC is intentionally unchanged.
BEGIN;

CREATE FUNCTION public.record_registered_app_slot_payment(
  p_checkout_id uuid,
  p_stripe_session_id text,
  p_reservation_id uuid,
  p_slot_code text,
  p_user_id uuid,
  p_payment_status text,
  p_amount_total integer,
  p_currency text,
  p_expires_at bigint,
  p_livemode boolean
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_slot public.slots%ROWTYPE;
  v_checkout public.app_checkout_sessions%ROWTYPE;
  v_existing public.stripe_payments%ROWTYPE;
  v_slot_found boolean := false;
  v_checkout_found boolean := false;
  v_registered_session boolean := false;
  v_request jsonb;
  v_metadata jsonb;
  v_item jsonb;
  v_request_identity_valid boolean := false;
  v_payment_matches boolean := false;
  v_room text;
  v_email text;
  v_full_name text;
  v_country text;
  v_note text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Backend access required' USING ERRCODE = '42501';
  END IF;

  -- Only structurally sound, paid Stripe events are eligible for recording.
  -- The caller must verify the signed event and Stripe session first.
  IF p_checkout_id IS NULL
     OR p_reservation_id IS NULL
     OR p_user_id IS NULL
     OR p_slot_code IS NULL
     OR pg_catalog.btrim(p_slot_code) = ''
     OR pg_catalog.length(p_slot_code) > 100
     OR p_stripe_session_id IS NULL
     OR p_stripe_session_id !~ '^cs_(live|test)_[A-Za-z0-9]+$'
     OR p_livemode IS NULL
     OR (p_livemode AND p_stripe_session_id !~ '^cs_live_')
     OR (NOT p_livemode AND p_stripe_session_id !~ '^cs_test_')
     OR p_payment_status IS DISTINCT FROM 'paid'
     OR p_amount_total IS NULL
     OR p_amount_total < 0
     OR p_currency IS NULL
     OR p_currency !~ '^[a-z]{3}$'
     OR p_expires_at IS NULL
     OR p_expires_at <= 0
  THEN
    RAISE EXCEPTION 'Invalid registered payment input' USING ERRCODE = '22023';
  END IF;

  -- Same session advisory lock as the legacy recording RPC. Then lock the
  -- actual slot first, registry second, as in claim/finalize/expiry.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_stripe_session_id, 0)
  );

  SELECT s.* INTO v_slot
  FROM public.slots AS s
  WHERE s.slot_code = p_slot_code
  FOR UPDATE;
  v_slot_found := FOUND;

  SELECT c.* INTO v_checkout
  FROM public.app_checkout_sessions AS c
  WHERE c.id = p_checkout_id
    AND c.reservation_id = p_reservation_id
    AND c.slot_code = p_slot_code
    AND c.user_id = p_user_id
  FOR UPDATE;
  v_checkout_found := FOUND;

  IF v_checkout_found THEN
    v_registered_session :=
      v_checkout.stripe_session_id IS NOT DISTINCT FROM p_stripe_session_id;
    v_request := v_checkout.checkout_request;

    -- The prepared request is immutable and is the authoritative price,
    -- currency, identity and expiry contract for the paid Stripe session.
    IF pg_catalog.jsonb_typeof(v_request) = 'object'
       AND pg_catalog.jsonb_typeof(v_request->'metadata') = 'object'
       AND pg_catalog.jsonb_typeof(v_request->'line_items') = 'array'
    THEN
      IF pg_catalog.jsonb_array_length(v_request->'line_items') = 1 THEN
        v_metadata := v_request->'metadata';
        v_item := v_request->'line_items'->0;

        v_request_identity_valid := COALESCE(
          v_registered_session
          AND v_checkout.stripe_idempotency_key =
              ('thm-app-checkout-' || p_checkout_id::text)
          AND v_checkout.creation_started_at IS NOT NULL
          AND v_checkout.creation_started_at <= pg_catalog.now()
          AND v_request->>'mode' = 'payment'
          AND v_request->>'client_reference_id' = p_slot_code
          AND v_metadata->>'source' = 'immersive_app'
          AND v_metadata->>'checkoutId' = p_checkout_id::text
          AND v_metadata->>'reservationId' = p_reservation_id::text
          AND v_metadata->>'userId' = p_user_id::text
          AND v_metadata->>'slotCode' = p_slot_code
          AND v_metadata->>'room' IN ('Identity', 'Love', 'Creativity')
          AND v_metadata->>'checkoutFlow' IN ('wizard', 'gallery')
          AND v_checkout.expires_at IS NOT NULL
          AND EXTRACT(EPOCH FROM v_checkout.expires_at) = p_expires_at
          AND v_request->'expires_at' = pg_catalog.to_jsonb(p_expires_at),
          false
        );

        IF v_request_identity_valid THEN
          v_room := v_metadata->>'room';
          v_email := pg_catalog.left(v_metadata->>'email', 500);
          v_full_name := pg_catalog.left(v_metadata->>'fullName', 500);
          v_country := pg_catalog.left(v_metadata->>'country', 500);

          v_payment_matches := COALESCE(
            p_amount_total > 0
            AND p_currency = 'eur'
            AND v_item->'quantity' = '1'::jsonb
            AND v_item#>>'{price_data,currency}' = p_currency
            AND v_item#>'{price_data,unit_amount}' =
                pg_catalog.to_jsonb(p_amount_total),
            false
          );
        END IF;
      END IF;
    END IF;
  END IF;

  -- Duplicate delivery must never change an existing ledger row. A legacy
  -- or mismatched ledger entry is an anomaly; do not rewrite it silently.
  SELECT p.* INTO v_existing
  FROM public.stripe_payments AS p
  WHERE p.stripe_session_id = p_stripe_session_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.slot_code IS DISTINCT FROM p_slot_code
       OR v_existing.reservation_id IS DISTINCT FROM p_reservation_id
       OR v_existing.payment_status IS DISTINCT FROM 'paid'
       OR v_existing.amount_total IS DISTINCT FROM p_amount_total
       OR v_existing.currency IS DISTINCT FROM p_currency
    THEN
      RAISE EXCEPTION 'Stripe payment ledger identity or amount conflict';
    END IF;

    IF v_existing.note = 'confirmed'
       AND v_registered_session
       AND v_request_identity_valid
       AND v_payment_matches
       AND v_checkout.status = 'completed'
    THEN
      RETURN 'already_processed';
    END IF;

    RETURN 'needs_review';
  END IF;

  -- A paid event that cannot be confirmed is retained as a distinct ledger
  -- entry for manual reconciliation. Never use it to release or reassign a slot.
  IF NOT v_checkout_found THEN
    v_note := 'needs_review: checkout identity not registered';
  ELSIF NOT v_registered_session THEN
    v_note := 'needs_review: Stripe session not registered';
  ELSIF v_checkout.status IS DISTINCT FROM 'open' THEN
    v_note := 'needs_review: checkout is not open';
  ELSIF NOT v_request_identity_valid THEN
    v_note := 'needs_review: checkout contract mismatch';
  ELSIF NOT v_payment_matches THEN
    v_note := 'needs_review: amount or currency mismatch';
  ELSIF NOT v_slot_found THEN
    v_note := 'needs_review: slot not found';
  ELSIF v_slot.reservation_id IS DISTINCT FROM p_reservation_id
     OR v_slot.reserved_by IS DISTINCT FROM p_user_id
     OR v_slot.status IS DISTINCT FROM 'reserved'
     OR v_slot.payment_confirmed IS DISTINCT FROM false
     OR v_slot.submission_id IS NOT NULL
     OR v_slot.room IS DISTINCT FROM v_metadata->>'room'
     OR v_slot.wall IS DISTINCT FROM v_metadata->>'wall'
     OR v_slot.section IS DISTINCT FROM v_metadata->>'section'
  THEN
    v_note := 'needs_review: reservation mismatch or slot unavailable';
  ELSIF EXISTS (
    SELECT 1
    FROM public.stripe_payments AS p
    WHERE p.reservation_id = p_reservation_id
      AND p.stripe_session_id <> p_stripe_session_id
  ) THEN
    v_note := 'needs_review: another payment recorded for reservation';
  ELSE
    v_note := 'confirmed';
  END IF;

  INSERT INTO public.stripe_payments (
    stripe_session_id,
    reservation_id,
    payment_status,
    customer_email,
    room,
    slot_code,
    full_name,
    country,
    note,
    amount_total,
    currency
  )
  VALUES (
    p_stripe_session_id,
    p_reservation_id,
    'paid',
    v_email,
    v_room,
    p_slot_code,
    v_full_name,
    v_country,
    v_note,
    p_amount_total,
    p_currency
  );

  IF v_note = 'confirmed' THEN
    -- All three changes are part of the same PostgreSQL transaction. If an
    -- update unexpectedly affects no row, raise and roll back the ledger too.
    -- Do not require reserved_at to be recent: Stripe may deliver a genuine
    -- payment late, but the original locked reservation must still own the slot.
    UPDATE public.slots AS s
    SET payment_confirmed = true,
        payment_confirmed_at = pg_catalog.now()
    WHERE s.id = v_slot.id
      AND s.reservation_id = p_reservation_id
      AND s.reserved_by = p_user_id
      AND s.status = 'reserved'
      AND s.payment_confirmed = false
      AND s.submission_id IS NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Registered payment slot confirmation failed';
    END IF;

    UPDATE public.app_checkout_sessions AS c
    SET status = 'completed',
        updated_at = pg_catalog.now()
    WHERE c.id = p_checkout_id
      AND c.reservation_id = p_reservation_id
      AND c.slot_code = p_slot_code
      AND c.user_id = p_user_id
      AND c.stripe_session_id = p_stripe_session_id
      AND c.status = 'open';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Registered checkout completion failed';
    END IF;

    RETURN 'confirmed';
  END IF;

  -- Only mark the exact registered session for review. Never mutate another
  -- checkout, a still-unregistered claim, or a previously completed checkout.
  IF v_registered_session AND v_checkout.status IN ('open', 'expired', 'cancelled') THEN
    UPDATE public.app_checkout_sessions AS c
    SET status = 'needs_review',
        updated_at = pg_catalog.now()
    WHERE c.id = p_checkout_id
      AND c.stripe_session_id = p_stripe_session_id
      AND c.status IN ('open', 'expired', 'cancelled');

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Registered checkout review update failed';
    END IF;
  END IF;

  RETURN 'needs_review';
END;
$function$;

REVOKE ALL ON FUNCTION public.record_registered_app_slot_payment(
  uuid, text, uuid, text, uuid, text, integer, text, bigint, boolean
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.record_registered_app_slot_payment(
  uuid, text, uuid, text, uuid, text, integer, text, bigint, boolean
) TO service_role;

COMMIT;
