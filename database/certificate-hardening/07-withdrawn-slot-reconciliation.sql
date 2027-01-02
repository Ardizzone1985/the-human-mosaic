-- Candidate only: requires certificate migrations 01-06. No LIVE execution
-- before coordinated release. This migration covers a narrowly provable
-- unpaid, exactly registered, expired single Gallery V2 position.
BEGIN;

DO $preflight$
BEGIN
    IF to_regclass('public.submission_deletion_events') IS NULL
       OR to_regclass('public.submission_deletion_slot_events') IS NULL
       OR to_regprocedure('public.expire_registered_app_checkout(text,uuid,text)') IS NULL
       OR pg_catalog.md5(pg_catalog.replace(pg_catalog.pg_get_functiondef(
           'public.expire_registered_app_checkout(text,uuid,text)'::regprocedure),
           pg_catalog.chr(13),'')) <> '6472516eb6a4a284f45c921185addcd5'
    THEN RAISE EXCEPTION 'STOP: removal migrations or audited expiry function differ'; END IF;
END;
$preflight$;

ALTER TABLE public.submission_deletion_events
    ADD COLUMN expiry_reconciliation_eligible boolean NOT NULL DEFAULT false;
ALTER TABLE public.submission_deletion_slot_events
    ADD COLUMN verified_expiry_checkout_id uuid,
    ADD COLUMN verified_expiry_session_id text,
    ADD COLUMN verified_expiry_at timestamptz,
    ADD COLUMN resolution_request_id uuid,
    ADD COLUMN resolved_at timestamptz,
    ADD CONSTRAINT thm_held_expiry_evidence_check CHECK (
        (verified_expiry_checkout_id IS NULL AND verified_expiry_session_id IS NULL AND verified_expiry_at IS NULL)
        OR (disposition='held' AND verified_expiry_checkout_id IS NOT NULL
            AND verified_expiry_session_id IS NOT NULL AND verified_expiry_at IS NOT NULL)),
    ADD CONSTRAINT thm_held_resolution_check CHECK (
        (resolution_request_id IS NULL AND resolved_at IS NULL)
        OR (disposition='held' AND resolution_request_id IS NOT NULL
            AND resolved_at IS NOT NULL AND verified_expiry_at IS NOT NULL));

-- Keep the original held disposition forever, but exclude resolved holds
-- from the active uniqueness and protection checks. Reuse in a later removal
-- must create a NEW immutable original event and NEW evidence.
DROP INDEX public.submission_deletion_active_hold_idx;
CREATE UNIQUE INDEX submission_deletion_active_hold_idx
    ON public.submission_deletion_slot_events(slot_id)
    WHERE disposition='held' AND resolved_at IS NULL;
CREATE UNIQUE INDEX thm_held_resolution_request_unique
    ON public.submission_deletion_slot_events(resolution_request_id)
    WHERE resolution_request_id IS NOT NULL;

-- Record a conservative eligibility snapshot BEFORE removing the original
-- contribution. Never infer primary ownership/geometry from a stale slot
-- after its photo link has been removed. No participant identity is added
-- to the journal. Historical/multiple/paid/inconsistent cases stay held.
CREATE FUNCTION public.thm_capture_expiry_reconciliation_eligibility()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    NEW.expiry_reconciliation_eligible:=false;
    IF NEW.held_slots<>1 OR NEW.released_slots<>0 OR NOT NEW.slots_need_review THEN RETURN NEW; END IF;
    NEW.expiry_reconciliation_eligible:=EXISTS (
        SELECT 1 FROM public.submissions s
        JOIN public.slots sl ON sl.submission_id=s.submission_id
        JOIN public.app_checkout_sessions c ON c.reservation_id=sl.reservation_id
          AND c.slot_code=sl.slot_code AND c.user_id=sl.reserved_by
        WHERE s.submission_id=NEW.submission_id
          AND s.review_version=NEW.review_version
          AND s.slot_code=sl.slot_code AND s.room=sl.room
          AND s.user_id IS NOT NULL AND sl.reserved_by=s.user_id
          AND (SELECT count(*) FROM public.slots x WHERE x.submission_id=s.submission_id)=1
          AND sl.status IN ('reserved','submitted')
          AND sl.payment_confirmed IS FALSE AND sl.payment_confirmed_at IS NULL
          AND sl.slot_code ~ '^(Identity|Love|Creativity)-[FLR][1-9][0-9]*-R[1-9][0-9]*-C[1-9][0-9]*$'
          AND sl.section ~ '^[FLR][1-9][0-9]*$'
          AND sl.slot_code=pg_catalog.format('%s-%s-R%s-C%s',sl.room,sl.section,sl.row_number,sl.col_number)
          AND sl.wall=(CASE pg_catalog.left(sl.section,1) WHEN 'F' THEN 'Front Wall' WHEN 'L' THEN 'Left Wall' WHEN 'R' THEN 'Right Wall' END)
          AND c.status='open'
          AND c.stripe_session_id ~ '^cs_(live|test)_[A-Za-z0-9]+$'
    );
    RETURN NEW;
END;
$function$;
CREATE TRIGGER thm_capture_expiry_reconciliation_eligibility
BEFORE INSERT ON public.submission_deletion_events
FOR EACH ROW EXECUTE FUNCTION public.thm_capture_expiry_reconciliation_eligibility();

CREATE OR REPLACE FUNCTION public.guard_submission_deletion_slot()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    IF TG_OP<>'INSERT' THEN
        IF EXISTS (SELECT 1 FROM public.submission_deletion_slot_events h
            WHERE h.slot_id=OLD.id AND h.disposition='held' AND h.resolved_at IS NULL) THEN
            RAISE EXCEPTION 'Withdrawn position requires reconciliation' USING ERRCODE='23514';
        END IF;
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    IF TG_OP='INSERT' OR NEW.submission_id IS DISTINCT FROM OLD.submission_id THEN
        IF NEW.submission_id IS NOT NULL THEN
            PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-id:'||pg_catalog.lower(NEW.submission_id),0));
            IF EXISTS (SELECT 1 FROM public.submission_deletion_events e WHERE e.submission_id=pg_catalog.lower(NEW.submission_id)) THEN
                RAISE EXCEPTION 'Removed contribution cannot be relinked' USING ERRCODE='23514';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.expire_registered_app_checkout(p_stripe_session_id text, p_reservation_id uuid, p_slot_code text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_slot public.slots%ROWTYPE;
  v_checkout public.app_checkout_sessions%ROWTYPE;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  IF p_stripe_session_id IS NULL
     OR left(p_stripe_session_id, 3) <> 'cs_'
     OR p_reservation_id IS NULL
     OR nullif(btrim(p_slot_code), '') IS NULL
  THEN
    RETURN 'invalid_input';
  END IF;

  -- Lock order: slot first, checkout second.
  SELECT *
  INTO v_slot
  FROM public.slots
  WHERE slot_code = p_slot_code
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'needs_review';
  END IF;

  SELECT *
  INTO v_checkout
  FROM public.app_checkout_sessions
  WHERE reservation_id = p_reservation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'needs_review';
  END IF;

  IF v_checkout.stripe_session_id IS DISTINCT FROM p_stripe_session_id
     OR v_checkout.slot_code IS DISTINCT FROM p_slot_code
     OR v_checkout.status IS DISTINCT FROM 'open'
  THEN
    IF v_checkout.status = 'expired'
       AND v_checkout.stripe_session_id = p_stripe_session_id
       AND v_checkout.slot_code = p_slot_code
    THEN
      RETURN 'already_expired';
    END IF;

    RETURN 'needs_review';
  END IF;

  -- Any recorded payment for this session or reservation
  -- prevents automatic release.
  IF EXISTS (
    SELECT 1
    FROM public.stripe_payments
    WHERE stripe_session_id = p_stripe_session_id
       OR reservation_id = p_reservation_id
  ) THEN
    RETURN 'needs_review';
  END IF;

  -- A signed unpaid expiry for the EXACT held reservation records the
  -- terminal checkout state, but NEVER releases a withdrawn position.
  -- Evidence is attached only to a currently active hold; rejected,
  -- mismatched or paid reservations remain unchanged.
  IF v_slot.status = 'withdrawn' THEN
    IF v_slot.reservation_id IS DISTINCT FROM p_reservation_id
       OR v_slot.reserved_by IS NULL
       OR v_slot.reserved_by IS DISTINCT FROM v_checkout.user_id
       OR v_slot.payment_confirmed IS DISTINCT FROM false
       OR v_slot.payment_confirmed_at IS NOT NULL
       OR v_slot.submission_id IS NOT NULL
       OR p_stripe_session_id !~ '^cs_(live|test)_[A-Za-z0-9]+$'
    THEN RETURN 'needs_review'; END IF;

    UPDATE public.submission_deletion_slot_events h
    SET verified_expiry_checkout_id=v_checkout.id,
        verified_expiry_session_id=p_stripe_session_id,
        verified_expiry_at=pg_catalog.clock_timestamp()
    WHERE h.slot_id=v_slot.id AND h.slot_code=p_slot_code
      AND h.disposition='held' AND h.resolved_at IS NULL
      AND h.old_reservation_id=p_reservation_id
      AND h.old_payment_confirmed IS FALSE
      AND h.old_status IN ('submitted','reserved')
      AND h.verified_expiry_at IS NULL;

    IF NOT FOUND THEN RETURN 'needs_review'; END IF;

    UPDATE public.app_checkout_sessions c
    SET status='expired', updated_at=pg_catalog.now()
    WHERE c.id=v_checkout.id AND c.status='open'
      AND c.reservation_id=p_reservation_id AND c.stripe_session_id=p_stripe_session_id
      AND c.slot_code=p_slot_code AND c.user_id=v_slot.reserved_by;
    IF NOT FOUND THEN RAISE EXCEPTION 'Held checkout expiry not confirmed'; END IF;

    -- Preserve the existing webhook's successful response contract.
    -- The checkout is expired; the actual position is still withdrawn.
    RETURN 'expired';
  END IF;

  IF v_slot.reservation_id IS DISTINCT FROM p_reservation_id
     OR v_slot.status IS DISTINCT FROM 'reserved'
     OR v_slot.reserved_by IS DISTINCT FROM v_checkout.user_id
     OR coalesce(v_slot.payment_confirmed, false)
     OR v_slot.submission_id IS NOT NULL
  THEN
    RETURN 'needs_review';
  END IF;

  UPDATE public.slots
  SET status = 'available',
      reserved_at = NULL,
      reserved_by = NULL,
      reservation_id = NULL
  WHERE id = v_slot.id
    AND reservation_id = p_reservation_id
    AND status = 'reserved'
    AND coalesce(payment_confirmed, false) = false
    AND submission_id IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Slot release failed';
  END IF;

  UPDATE public.app_checkout_sessions
  SET status = 'expired',
      updated_at = pg_catalog.now()
  WHERE id = v_checkout.id;

  RETURN 'expired';
END;
$function$;

-- A separate explicit SERVICE-ONLY reconciliation, only for the provable
-- single unpaid V2 case. Other cases are not silently reclassified:
-- including historical payments, multiple checkout rows, legacy pairs,
-- missing/mismatched owner or position, and any uncertain Stripe history.
-- Original payment/checkout/removal history is never modified here.
CREATE FUNCTION public.reconcile_expired_withdrawn_slot(
    p_submission_id text,
    p_request_id uuid,
    p_reconciliation_id uuid,
    p_confirm_release boolean
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
    v_e public.submission_deletion_events%ROWTYPE;
    v_h public.submission_deletion_slot_events%ROWTYPE;
    v_sl public.slots%ROWTYPE;
    v_c public.app_checkout_sessions%ROWTYPE;
    v_affected integer;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'Backend access required' USING ERRCODE='42501';
    END IF;
    IF p_submission_id IS NULL OR p_submission_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR p_request_id IS NULL OR p_reconciliation_id IS NULL
       OR p_confirm_release IS DISTINCT FROM true
    THEN RETURN pg_catalog.jsonb_build_object('outcome','invalid'); END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:held-resolution:'||p_reconciliation_id::text,0));
    SELECT e.* INTO v_e FROM public.submission_deletion_events e
      WHERE e.request_id=p_request_id FOR UPDATE;
    IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('outcome','not_found'); END IF;
    IF v_e.submission_id IS DISTINCT FROM p_submission_id
       OR EXISTS(SELECT 1 FROM public.submission_deletion_slot_events h
          WHERE h.resolution_request_id=p_reconciliation_id AND h.request_id<>p_request_id)
    THEN RETURN pg_catalog.jsonb_build_object('outcome','conflict'); END IF;
    IF NOT v_e.expiry_reconciliation_eligible OR v_e.held_slots<>1
       OR v_e.released_slots<>0 OR NOT v_e.slots_need_review
       OR (SELECT count(*) FROM public.submission_deletion_slot_events h WHERE h.request_id=p_request_id)<>1
    THEN RETURN pg_catalog.jsonb_build_object('outcome','blocked','reason','manual_review_required'); END IF;

    SELECT h.* INTO v_h FROM public.submission_deletion_slot_events h
      WHERE h.request_id=p_request_id AND h.disposition='held';
    IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('outcome','blocked','reason','hold_missing'); END IF;
    IF v_h.resolved_at IS NOT NULL THEN
        IF v_h.resolution_request_id IS DISTINCT FROM p_reconciliation_id THEN
            RETURN pg_catalog.jsonb_build_object('outcome','conflict');
        END IF;
        RETURN pg_catalog.jsonb_build_object('outcome','already_released','submission_id',p_submission_id,
            'request_id',p_request_id,'reconciliation_id',p_reconciliation_id,'resolved_held_slots',1);
    END IF;

    -- Match checkout writer order: lock the actual slot, then the checkout.
    -- No slot or checkout identifier is supplied by the caller.
    SELECT sl.* INTO v_sl FROM public.slots sl WHERE sl.id=v_h.slot_id FOR UPDATE;
    IF NOT FOUND OR v_sl.slot_code IS DISTINCT FROM v_h.slot_code
       OR v_sl.status IS DISTINCT FROM 'withdrawn' OR v_sl.submission_id IS NOT NULL
       OR v_h.old_status IS NULL OR v_h.old_status NOT IN ('submitted','reserved')
       OR v_h.old_reservation_id IS NULL OR v_sl.reservation_id IS DISTINCT FROM v_h.old_reservation_id
       OR v_sl.reserved_by IS NULL OR v_h.old_payment_confirmed IS DISTINCT FROM false
       OR v_sl.payment_confirmed IS DISTINCT FROM false OR v_sl.payment_confirmed_at IS NOT NULL
       OR v_sl.slot_code IS NULL OR v_sl.slot_code !~ '^(Identity|Love|Creativity)-[FLR][1-9][0-9]*-R[1-9][0-9]*-C[1-9][0-9]*$'
       OR v_sl.section IS NULL OR v_sl.section !~ '^[FLR][1-9][0-9]*$'
       OR v_sl.row_number IS NULL OR v_sl.col_number IS NULL
       OR v_sl.row_number<=0 OR v_sl.col_number<=0
       OR v_sl.slot_code IS DISTINCT FROM pg_catalog.format('%s-%s-R%s-C%s',v_sl.room,v_sl.section,v_sl.row_number,v_sl.col_number)
       OR v_sl.wall IS DISTINCT FROM (CASE pg_catalog.left(v_sl.section,1) WHEN 'F' THEN 'Front Wall' WHEN 'L' THEN 'Left Wall' WHEN 'R' THEN 'Right Wall' END)
    THEN RETURN pg_catalog.jsonb_build_object('outcome','blocked','reason','slot_identity_changed'); END IF;

    -- Re-read evidence after the slot lock: a signed expiry might have
    -- committed while this reconciliation was waiting for that row.
    SELECT h.* INTO v_h FROM public.submission_deletion_slot_events h
      WHERE h.request_id=p_request_id AND h.slot_id=v_sl.id FOR UPDATE;
    IF NOT FOUND OR v_h.resolved_at IS NOT NULL
       OR v_h.verified_expiry_at IS NULL OR v_h.verified_expiry_checkout_id IS NULL
       OR v_h.verified_expiry_session_id IS NULL
    THEN RETURN pg_catalog.jsonb_build_object('outcome','blocked','reason','awaiting_verified_expiry'); END IF;
    SELECT c.* INTO v_c FROM public.app_checkout_sessions c
      WHERE c.id=v_h.verified_expiry_checkout_id FOR UPDATE;
    IF NOT FOUND OR v_c.status IS DISTINCT FROM 'expired'
       OR v_c.reservation_id IS DISTINCT FROM v_sl.reservation_id
       OR v_c.slot_code IS DISTINCT FROM v_sl.slot_code
       OR v_c.user_id IS DISTINCT FROM v_sl.reserved_by
       OR v_c.stripe_session_id IS DISTINCT FROM v_h.verified_expiry_session_id
       OR v_c.stripe_session_id !~ '^cs_(live|test)_[A-Za-z0-9]+$'
    THEN RETURN pg_catalog.jsonb_build_object('outcome','blocked','reason','checkout_identity_changed'); END IF;

    -- Intentionally narrow: ANY competing checkout or recorded payment
    -- requires individual review. No fabricated refund/ledger resolution.
    IF EXISTS(SELECT 1 FROM public.app_checkout_sessions c
        WHERE c.id<>v_c.id AND (c.slot_code=v_sl.slot_code OR c.reservation_id=v_sl.reservation_id
            OR c.stripe_session_id=v_c.stripe_session_id))
    THEN RETURN pg_catalog.jsonb_build_object('outcome','blocked','reason','other_checkout_history'); END IF;
    IF EXISTS(SELECT 1 FROM public.stripe_payments p
        WHERE p.slot_code=v_sl.slot_code OR p.reservation_id=v_sl.reservation_id OR p.stripe_session_id=v_c.stripe_session_id)
    THEN RETURN pg_catalog.jsonb_build_object('outcome','blocked','reason','payment_history_exists'); END IF;
    IF EXISTS(SELECT 1 FROM public.submissions s
        WHERE s.slot_code=v_sl.slot_code OR s.submission_id=p_submission_id)
    THEN RETURN pg_catalog.jsonb_build_object('outcome','blocked','reason','submission_reference_exists'); END IF;

    -- Mark only this original hold resolved before resetting the slot;
    -- the guard then permits the precise update. Everything rolls back if
    -- that update fails. The original held disposition is never rewritten.
    UPDATE public.submission_deletion_slot_events h SET
        resolution_request_id=p_reconciliation_id,resolved_at=pg_catalog.clock_timestamp()
      WHERE h.request_id=p_request_id AND h.slot_id=v_sl.id AND h.disposition='held'
        AND h.resolved_at IS NULL AND h.verified_expiry_checkout_id=v_c.id;
    GET DIAGNOSTICS v_affected=ROW_COUNT;
    IF v_affected<>1 THEN RAISE EXCEPTION 'Hold resolution not confirmed'; END IF;

    UPDATE public.slots sl SET status='available',submission_id=NULL,
        reserved_at=NULL,reserved_by=NULL,reservation_id=NULL,
        payment_confirmed=false,payment_confirmed_at=NULL
      WHERE sl.id=v_sl.id AND sl.slot_code=v_sl.slot_code AND sl.status='withdrawn'
        AND sl.reservation_id=v_h.old_reservation_id AND sl.reserved_by=v_c.user_id
        AND sl.submission_id IS NULL AND sl.payment_confirmed IS FALSE
        AND sl.payment_confirmed_at IS NULL;
    GET DIAGNOSTICS v_affected=ROW_COUNT;
    IF v_affected<>1 THEN RAISE EXCEPTION 'Reconciled slot release not confirmed'; END IF;

    RETURN pg_catalog.jsonb_build_object('outcome','released','submission_id',p_submission_id,
        'request_id',p_request_id,'reconciliation_id',p_reconciliation_id,'resolved_held_slots',1);
END;
$function$;

REVOKE ALL ON FUNCTION public.thm_capture_expiry_reconciliation_eligibility()
    FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.expire_registered_app_checkout(text,uuid,text),
    public.reconcile_expired_withdrawn_slot(text,uuid,uuid,boolean)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.expire_registered_app_checkout(text,uuid,text),
    public.reconcile_expired_withdrawn_slot(text,uuid,uuid,boolean) TO service_role;

DO $postflight$
BEGIN
    IF pg_catalog.has_function_privilege('anon','public.reconcile_expired_withdrawn_slot(text,uuid,uuid,boolean)','EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated','public.reconcile_expired_withdrawn_slot(text,uuid,uuid,boolean)','EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role','public.reconcile_expired_withdrawn_slot(text,uuid,uuid,boolean)','EXECUTE')
       OR pg_catalog.has_function_privilege('anon','public.expire_registered_app_checkout(text,uuid,text)','EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated','public.expire_registered_app_checkout(text,uuid,text)','EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role','public.expire_registered_app_checkout(text,uuid,text)','EXECUTE')
       OR pg_catalog.has_table_privilege('service_role','public.submission_deletion_slot_events','UPDATE')
       OR pg_catalog.has_table_privilege('service_role','public.submission_deletion_events','UPDATE')
    THEN RAISE EXCEPTION 'STOP: reconciliation permission postflight failed'; END IF;
END;
$postflight$;
COMMIT;
