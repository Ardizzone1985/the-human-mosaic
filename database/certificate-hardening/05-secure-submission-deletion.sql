-- Candidate: transactional removal, durable tombstones, protected slot holds.
-- Apply only with certificate migrations 01-04 in a coordinated release.
BEGIN;

CREATE TABLE public.submission_deletion_events (
    request_id uuid PRIMARY KEY,
    submission_id text NOT NULL UNIQUE,
    review_version integer NOT NULL CHECK (review_version >= 0),
    removal_reason text NOT NULL CHECK (removal_reason IN ('verified_participant_request','authorized_administrative_removal')),
    removed_at timestamptz NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
    released_slots integer NOT NULL CHECK (released_slots >= 0),
    held_slots integer NOT NULL CHECK (held_slots >= 0),
    slots_need_review boolean NOT NULL,
    storage_status text NOT NULL CHECK (storage_status IN ('not_present','pending','shared','needs_review','removed')),
    image_file_name text,
    storage_review_reference jsonb,
    notification_needs_review boolean NOT NULL,
    CHECK (held_slots = 0 OR slots_need_review),
    CHECK (storage_status NOT IN ('pending','shared','removed') OR image_file_name IS NOT NULL),
    CHECK (storage_status<>'not_present' OR image_file_name IS NULL),
    CHECK (storage_review_reference IS NULL OR storage_status='needs_review')
);
CREATE INDEX submission_deletion_image_path_idx ON public.submission_deletion_events(image_file_name)
    WHERE image_file_name IS NOT NULL;

CREATE TABLE public.submission_deletion_slot_events (
    request_id uuid NOT NULL REFERENCES public.submission_deletion_events(request_id),
    slot_id uuid NOT NULL,
    slot_code text NOT NULL,
    old_reservation_id uuid,
    old_status text,
    old_payment_confirmed boolean,
    disposition text NOT NULL CHECK (disposition IN ('released','held')),
    PRIMARY KEY (request_id,slot_id)
);
CREATE UNIQUE INDEX submission_deletion_active_hold_idx
    ON public.submission_deletion_slot_events(slot_id) WHERE disposition='held';

ALTER TABLE public.submission_deletion_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submission_deletion_slot_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.submission_deletion_events, public.submission_deletion_slot_events
    FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.submission_deletion_events, public.submission_deletion_slot_events TO service_role;
-- Direct browser DELETE must never bypass the transactional procedure.
REVOKE DELETE ON public.submissions FROM PUBLIC, anon, authenticated;

-- Permanent certificate identity tombstone: no future contribution may
-- resurrect a removed certificate ID. File names queued for cleanup cannot
-- be attached to a new contribution. Existing shared references remain intact.
CREATE FUNCTION public.guard_removed_submission_identity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    IF TG_OP='INSERT' OR NEW.submission_id IS DISTINCT FROM OLD.submission_id THEN
        IF NEW.submission_id IS NOT NULL THEN
            PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-id:'||pg_catalog.lower(NEW.submission_id),0));
            IF EXISTS (SELECT 1 FROM public.submission_deletion_events e WHERE e.submission_id=pg_catalog.lower(NEW.submission_id)) THEN
                RAISE EXCEPTION 'Removed contribution identity cannot be reused' USING ERRCODE='23514';
            END IF;
        END IF;
    END IF;
    IF TG_OP='INSERT' OR NEW.image_file_name IS DISTINCT FROM OLD.image_file_name THEN
        IF NEW.image_file_name IS NOT NULL THEN
            PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-image:'||NEW.image_file_name,0));
            IF EXISTS (SELECT 1 FROM public.submission_deletion_events e WHERE e.image_file_name=NEW.image_file_name) THEN
                RAISE EXCEPTION 'Retired image path cannot be reused' USING ERRCODE='23514';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$function$;
CREATE TRIGGER thm_guard_removed_submission_identity
BEFORE INSERT OR UPDATE OF submission_id,image_file_name ON public.submissions
FOR EACH ROW EXECUTE FUNCTION public.guard_removed_submission_identity();

-- A withdrawn slot may require settlement of an unresolved checkout.
-- Keep it unavailable even if a legacy RPC tries to update or delete it.
-- Future reconciliation must remove the hold in a reviewed service-only
-- transaction. Do not edit holds directly to override the protection.
CREATE FUNCTION public.guard_submission_deletion_slot()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    IF TG_OP<>'INSERT' THEN
        IF EXISTS (SELECT 1 FROM public.submission_deletion_slot_events h
            WHERE h.slot_id=OLD.id AND h.disposition='held') THEN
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
CREATE TRIGGER thm_guard_submission_deletion_slot
BEFORE INSERT OR UPDATE OR DELETE ON public.slots
FOR EACH ROW EXECUTE FUNCTION public.guard_submission_deletion_slot();

REVOKE ALL ON FUNCTION public.guard_removed_submission_identity() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.guard_submission_deletion_slot() FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.admin_delete_app_submission(
    p_submission_id text,
    p_expected_review_version integer,
    p_request_id uuid,
    p_removal_reason text,
    p_confirm_permanent_removal boolean
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
    v_submission public.submissions%ROWTYPE;
    v_previous public.submission_deletion_events%ROWTYPE;
    v_slot public.slots%ROWTYPE;
    v_slot_ids uuid[] := ARRAY[]::uuid[];
    v_count integer := 0;
    v_v2_count integer := 0;
    v_legacy_count integer := 0;
    v_primary_linked boolean := false;
    v_review boolean := false;
    v_path text;
    v_storage text;
    v_notification_review boolean;
    v_affected integer;
    v_released integer := 0;
    v_held integer := 0;
BEGIN
    IF p_submission_id IS NULL OR p_submission_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR p_expected_review_version IS NULL OR p_expected_review_version<0
        OR p_request_id IS NULL OR p_confirm_permanent_removal IS DISTINCT FROM TRUE
        OR p_removal_reason IS NULL OR p_removal_reason NOT IN ('verified_participant_request','authorized_administrative_removal')
    THEN RETURN pg_catalog.jsonb_build_object('outcome','invalid'); END IF;

    -- Serialize request identity; after a lost response the same request
    -- returns the committed result, without deleting or releasing again.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-request:'||p_request_id::text,0));
    -- Lock the submission before linked slots, consistently with review/replacement.
    SELECT s.* INTO v_submission FROM public.submissions s
      WHERE s.submission_id=p_submission_id FOR UPDATE;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-id:'||p_submission_id,0));
    SELECT e.* INTO v_previous FROM public.submission_deletion_events e
      WHERE e.request_id=p_request_id;
    IF FOUND THEN
        IF v_previous.submission_id IS DISTINCT FROM p_submission_id
           OR v_previous.review_version IS DISTINCT FROM p_expected_review_version
           OR v_previous.removal_reason IS DISTINCT FROM p_removal_reason
        THEN RETURN pg_catalog.jsonb_build_object('outcome','conflict'); END IF;
        RETURN pg_catalog.jsonb_build_object(
            'outcome','already_removed','submission_id',v_previous.submission_id,
            'review_version',v_previous.review_version,'request_id',v_previous.request_id,
            'released_slots',v_previous.released_slots,'held_slots',v_previous.held_slots,
            'slots_need_review',v_previous.slots_need_review,'storage_status',v_previous.storage_status,
            'notification_needs_review',v_previous.notification_needs_review);
    END IF;
    IF EXISTS (SELECT 1 FROM public.submission_deletion_events e WHERE e.submission_id=p_submission_id) THEN
        RETURN pg_catalog.jsonb_build_object('outcome','conflict');
    END IF;
    IF v_submission.submission_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object('outcome','not_found');
    END IF;
    IF v_submission.review_version IS DISTINCT FROM p_expected_review_version
       OR v_submission.approval_status IS NULL
       OR v_submission.approval_status NOT IN ('pending','approved','rejected') THEN
        RETURN pg_catalog.jsonb_build_object('outcome','conflict');
    END IF;

    -- Only slots actually linked to this submission may be released or held.
    -- In particular, never clear a stale primary slot occupied by someone else.
    FOR v_slot IN
        SELECT sl.* FROM public.slots sl WHERE sl.submission_id=p_submission_id
        ORDER BY sl.id FOR UPDATE
    LOOP
        v_slot_ids := pg_catalog.array_append(v_slot_ids,v_slot.id);
        v_count := v_count+1;
        IF v_slot.slot_code=v_submission.slot_code THEN v_primary_linked:=true; END IF;
        IF v_slot.room IS DISTINCT FROM v_submission.room
            OR v_slot.status IS DISTINCT FROM 'submitted'
            OR v_slot.payment_confirmed IS DISTINCT FROM TRUE
            OR (v_slot.reserved_by IS NOT NULL AND v_slot.reserved_by IS DISTINCT FROM v_submission.user_id)
        THEN v_review:=true; END IF;
        IF v_slot.slot_code ~ '^(Identity|Love|Creativity)-[FLR][1-9][0-9]*-R[1-9][0-9]*-C[1-9][0-9]*$'
            AND v_slot.section ~ '^[FLR][1-9][0-9]*$'
            AND v_slot.slot_code=pg_catalog.format('%s-%s-R%s-C%s',v_slot.room,v_slot.section,v_slot.row_number,v_slot.col_number)
            AND v_slot.wall=(CASE pg_catalog.left(v_slot.section,1) WHEN 'F' THEN 'Front Wall' WHEN 'L' THEN 'Left Wall' WHEN 'R' THEN 'Right Wall' END)
        THEN v_v2_count:=v_v2_count+1;
        ELSIF v_slot.section_number IS NOT NULL AND v_slot.view_number IS NOT NULL
            AND v_slot.row_number>0 AND v_slot.col_number>0
            AND v_slot.slot_code !~ '^(Identity|Love|Creativity)-[FLR][0-9]+-R[0-9]+-C[0-9]+$'
        THEN v_legacy_count:=v_legacy_count+1;
        ELSE v_review:=true;
        END IF;
    END LOOP;

    IF v_count=0 THEN
        -- A historical rejected record may have no position. A missing
        -- approved/pending link needs investigation, but removal can proceed.
        v_review:=v_submission.approval_status<>'rejected';
    ELSE
        IF NOT v_primary_linked OR v_count>2
            OR (v_count=2 AND (v_v2_count<>1 OR v_legacy_count<>1))
        THEN v_review:=true; END IF;
        -- Payment/checkout writers use the same slot row lock. History is
        -- preserved; unresolved or mismatched identities require a hold.
        IF EXISTS (
            SELECT 1 FROM public.app_checkout_sessions c
            JOIN public.slots sl ON sl.id=ANY(v_slot_ids)
               AND (c.slot_code=sl.slot_code OR (sl.reservation_id IS NOT NULL AND c.reservation_id=sl.reservation_id))
            WHERE c.status IN ('creating','open','needs_review')
               OR (sl.reservation_id IS NOT NULL AND c.reservation_id=sl.reservation_id
                   AND (c.slot_code IS DISTINCT FROM sl.slot_code OR c.user_id IS DISTINCT FROM sl.reserved_by))
        ) OR EXISTS (
            SELECT 1 FROM public.stripe_payments p
            JOIN public.slots sl ON sl.id=ANY(v_slot_ids)
               AND (p.slot_code=sl.slot_code OR (sl.reservation_id IS NOT NULL AND p.reservation_id=sl.reservation_id))
            WHERE pg_catalog.lower(coalesce(p.note,'')) LIKE 'needs_review%'
               OR p.payment_status IS NULL
               OR p.payment_status NOT IN ('paid','refunded','failed','canceled','cancelled')
               OR (sl.reservation_id IS NOT NULL AND p.reservation_id=sl.reservation_id AND p.slot_code IS DISTINCT FROM sl.slot_code)
        ) THEN v_review:=true; END IF;
    END IF;

    -- No file is deleted inside PostgreSQL. Record the exact authoritative
    -- path, distinguish shared or suspicious files and retire it for reuse.
    v_path:=v_submission.image_file_name;
    IF v_path IS NULL OR pg_catalog.btrim(v_path)='' THEN
        v_path:=NULL;
        v_storage:=CASE WHEN v_submission.image_url IS NULL OR pg_catalog.btrim(v_submission.image_url)='' THEN 'not_present' ELSE 'needs_review' END;
    ELSIF pg_catalog.length(v_path)>500 OR pg_catalog.left(v_path,1)='/'
        OR pg_catalog.strpos(v_path,pg_catalog.chr(92))>0 OR v_path ~ '[[:cntrl:]]'
        OR v_path ~ '^[A-Za-z][A-Za-z0-9+.-]*:'
        OR ''=ANY(pg_catalog.string_to_array(v_path,'/'))
        OR '.'=ANY(pg_catalog.string_to_array(v_path,'/'))
        OR '..'=ANY(pg_catalog.string_to_array(v_path,'/'))
    THEN v_path:=NULL; v_storage:='needs_review';
    ELSE
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-image:'||v_path,0));
        IF EXISTS (SELECT 1 FROM public.submissions s WHERE s.id<>v_submission.id
          AND (s.image_file_name=v_path OR (v_submission.image_url IS NOT NULL AND v_submission.image_url<>'' AND s.image_url=v_submission.image_url)))
        THEN v_storage:='shared';
        ELSE v_storage:='pending';
        END IF;
    END IF;

    v_notification_review:=EXISTS (
        SELECT 1 FROM public.submission_notification_events e
        WHERE e.submission_id=p_submission_id AND e.state IN ('sending','uncertain')
    );
    IF v_review THEN v_held:=v_count; ELSE v_released:=v_count; END IF;

    -- Journal and tombstone are committed together with deletion. No names,
    -- emails, notes, image bytes, price or payment credentials are retained.
    INSERT INTO public.submission_deletion_events(
        request_id,submission_id,review_version,removal_reason,released_slots,held_slots,slots_need_review,
        storage_status,image_file_name,storage_review_reference,notification_needs_review
    ) VALUES(p_request_id,p_submission_id,p_expected_review_version,p_removal_reason,v_released,v_held,v_review,
        v_storage,v_path,CASE WHEN v_storage='needs_review' THEN
            pg_catalog.jsonb_build_object('image_file_name',v_submission.image_file_name,'image_url',v_submission.image_url)
            ELSE NULL END,v_notification_review);

    FOR v_slot IN SELECT sl.* FROM public.slots sl WHERE sl.id=ANY(v_slot_ids) ORDER BY sl.id LOOP
        IF v_review THEN
            -- Do not make a financially ambiguous position purchasable.
            -- It loses its old photo link, preserves reservation/payment
            -- evidence, and is protected against subsequent writes.
            UPDATE public.slots SET status='withdrawn',submission_id=NULL
              WHERE id=v_slot.id AND submission_id=p_submission_id;
        ELSE
            UPDATE public.slots SET status='available',submission_id=NULL,
                reserved_at=NULL,reserved_by=NULL,reservation_id=NULL,
                payment_confirmed=false,payment_confirmed_at=NULL
              WHERE id=v_slot.id AND submission_id=p_submission_id;
        END IF;
        GET DIAGNOSTICS v_affected=ROW_COUNT;
        IF v_affected<>1 THEN RAISE EXCEPTION 'Slot removal transition not confirmed'; END IF;
        INSERT INTO public.submission_deletion_slot_events(
            request_id,slot_id,slot_code,old_reservation_id,old_status,old_payment_confirmed,disposition
        ) VALUES(p_request_id,v_slot.id,v_slot.slot_code,v_slot.reservation_id,v_slot.status,v_slot.payment_confirmed,
            CASE WHEN v_review THEN 'held' ELSE 'released' END);
    END LOOP;

    DELETE FROM public.submissions s
      WHERE s.id=v_submission.id AND s.submission_id=p_submission_id AND s.review_version=p_expected_review_version;
    GET DIAGNOSTICS v_affected=ROW_COUNT;
    IF v_affected<>1 THEN RAISE EXCEPTION 'Submission removal not confirmed'; END IF;

    -- FK cascades remove photo likes/comments/views. Stripe and checkout
    -- histories, notification ledger and other contributions remain unchanged.
    RETURN pg_catalog.jsonb_build_object(
        'outcome','removed','submission_id',p_submission_id,'review_version',p_expected_review_version,
        'request_id',p_request_id,'released_slots',v_released,'held_slots',v_held,'slots_need_review',v_review,
        'storage_status',v_storage,'notification_needs_review',v_notification_review);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_delete_app_submission(text,integer,uuid,text,boolean)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.admin_delete_app_submission(text,integer,uuid,text,boolean) TO service_role;

DO $check$
BEGIN
    IF pg_catalog.has_function_privilege('anon','public.admin_delete_app_submission(text,integer,uuid,text,boolean)','EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated','public.admin_delete_app_submission(text,integer,uuid,text,boolean)','EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role','public.admin_delete_app_submission(text,integer,uuid,text,boolean)','EXECUTE')
       OR pg_catalog.has_table_privilege('anon','public.submission_deletion_events','SELECT')
       OR pg_catalog.has_table_privilege('authenticated','public.submission_deletion_events','SELECT')
       OR pg_catalog.has_table_privilege('anon','public.submission_deletion_events','INSERT')
       OR pg_catalog.has_table_privilege('authenticated','public.submission_deletion_events','INSERT')
       OR pg_catalog.has_table_privilege('anon','public.submission_deletion_slot_events','SELECT')
       OR pg_catalog.has_table_privilege('authenticated','public.submission_deletion_slot_events','SELECT')
       OR pg_catalog.has_table_privilege('anon','public.submissions','DELETE')
       OR pg_catalog.has_table_privilege('authenticated','public.submissions','DELETE')
    THEN RAISE EXCEPTION 'STOP: deletion permission postflight failed'; END IF;
END;
$check$;
COMMIT;
