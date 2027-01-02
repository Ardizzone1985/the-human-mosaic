-- Candidate. Deploy only as part of the coordinated certificate rollout.
BEGIN;

-- Additive, without rewriting the existing approval state or dates.
ALTER TABLE public.submissions
    ADD COLUMN review_version integer NOT NULL DEFAULT 0,
    ADD COLUMN review_rejection_reason text;

-- Review metadata is administrative, not part of the public museum record.
REVOKE SELECT (review_version, review_rejection_reason)
    ON public.submissions FROM PUBLIC, anon, authenticated;
GRANT SELECT (review_version, review_rejection_reason)
    ON public.submissions TO service_role;

-- A review version changes only when fields relevant to a review change.
-- Like/comment/view counters do not invalidate the reviewed snapshot.
CREATE FUNCTION public.track_submission_review_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
    IF NEW.approval_status IS DISTINCT FROM 'rejected' THEN
        NEW.review_rejection_reason := NULL;
    END IF;

    IF ROW(
        NEW.approval_status, NEW.approved_at, NEW.review_rejection_reason,
        NEW.image_file_name, NEW.image_url, NEW.note, NEW.user_id,
        NEW.full_name, NEW.email, NEW.country, NEW.status,
        NEW.room, NEW.wall, NEW.section, NEW.spot, NEW.slot_code,
        NEW.section_number, NEW.view_number,
        NEW.moderation_status, NEW.moderation_reason, NEW.note_flagged,
        NEW.image_moderation_status, NEW.image_moderation_reason, NEW.image_flagged
    ) IS DISTINCT FROM ROW(
        OLD.approval_status, OLD.approved_at, OLD.review_rejection_reason,
        OLD.image_file_name, OLD.image_url, OLD.note, OLD.user_id,
        OLD.full_name, OLD.email, OLD.country, OLD.status,
        OLD.room, OLD.wall, OLD.section, OLD.spot, OLD.slot_code,
        OLD.section_number, OLD.view_number,
        OLD.moderation_status, OLD.moderation_reason, OLD.note_flagged,
        OLD.image_moderation_status, OLD.image_moderation_reason, OLD.image_flagged
    ) THEN
        NEW.review_version := OLD.review_version + 1;
    ELSE
        NEW.review_version := OLD.review_version;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE TRIGGER thm_submission_review_version
BEFORE UPDATE ON public.submissions
FOR EACH ROW EXECUTE FUNCTION public.track_submission_review_version();

REVOKE ALL ON FUNCTION public.track_submission_review_version()
    FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.admin_review_app_submission(
    p_submission_id text,
    p_expected_review_version integer,
    p_decision text,
    p_rejection_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_submission public.submissions%ROWTYPE;
    v_slot public.slots%ROWTYPE;
    v_updated public.submissions%ROWTYPE;
    v_target text;
    v_v2 boolean;
BEGIN
    IF p_submission_id IS NULL OR p_submission_id !~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR p_expected_review_version IS NULL OR p_expected_review_version < 0
       OR p_decision IS NULL OR p_decision NOT IN ('approve', 'reject')
    THEN
        RETURN pg_catalog.jsonb_build_object('outcome', 'invalid');
    END IF;

    IF p_decision = 'approve' THEN
        IF p_rejection_reason IS NOT NULL THEN
            RETURN pg_catalog.jsonb_build_object('outcome', 'invalid');
        END IF;
        v_target := 'approved';
    ELSE
        IF p_rejection_reason IS NULL OR p_rejection_reason NOT IN (
            'The image does not comply with The Human Mosaic Community Guidelines.',
            'The image does not match the selected room or theme.',
            'The image quality is too low, blurry, or unsuitable for display.',
            'The image contains content that cannot be accepted for publication.'
        ) THEN
            RETURN pg_catalog.jsonb_build_object('outcome', 'invalid');
        END IF;
        v_target := 'rejected';
    END IF;

    -- Same lock order as replacement: submission first, linked slot second.
    SELECT s.* INTO v_submission
    FROM public.submissions s
    WHERE s.submission_id = p_submission_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('outcome', 'not_found');
    END IF;

    IF v_submission.review_version IS DISTINCT FROM p_expected_review_version
       OR v_submission.approval_status IS NULL
       OR v_submission.approval_status NOT IN ('pending', 'approved', 'rejected')
       OR v_submission.approval_status = v_target
       OR v_submission.image_file_name IS NULL
       OR pg_catalog.btrim(v_submission.image_file_name) = ''
    THEN
        RETURN pg_catalog.jsonb_build_object('outcome', 'conflict');
    END IF;

    SELECT sl.* INTO v_slot
    FROM public.slots sl
    WHERE sl.slot_code = v_submission.slot_code
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('outcome', 'conflict');
    END IF;

    IF v_slot.submission_id IS DISTINCT FROM v_submission.submission_id
       OR v_slot.status IS DISTINCT FROM 'submitted'
       OR v_slot.payment_confirmed IS DISTINCT FROM TRUE
       OR v_slot.room IS DISTINCT FROM v_submission.room
       OR v_slot.room NOT IN ('Identity', 'Love', 'Creativity')
    THEN
        RETURN pg_catalog.jsonb_build_object('outcome', 'conflict');
    END IF;

    v_v2 := v_slot.slot_code ~
        '^(Identity|Love|Creativity)-[FLR][0-9]+-R[0-9]+-C[0-9]+$';
    IF v_v2 THEN
        IF v_slot.section IS NULL OR v_slot.section !~ '^[FLR][1-9][0-9]*$'
           OR v_slot.wall IS DISTINCT FROM (CASE pg_catalog.left(v_slot.section, 1)
               WHEN 'F' THEN 'Front Wall' WHEN 'L' THEN 'Left Wall'
               WHEN 'R' THEN 'Right Wall' END)
           OR v_slot.row_number IS NULL OR v_slot.row_number <= 0
           OR v_slot.col_number IS NULL OR v_slot.col_number <= 0
           OR v_slot.slot_code IS DISTINCT FROM pg_catalog.format(
               '%s-%s-R%s-C%s', v_slot.room, v_slot.section,
               v_slot.row_number, v_slot.col_number
           )
           OR v_submission.wall IS DISTINCT FROM v_slot.wall
           OR v_submission.section IS DISTINCT FROM v_slot.section
           OR v_submission.spot IS DISTINCT FROM pg_catalog.format(
               'R%s-C%s', v_slot.row_number, v_slot.col_number
           )
           OR v_submission.user_id IS NULL
           OR v_slot.reserved_by IS DISTINCT FROM v_submission.user_id
        THEN
            RETURN pg_catalog.jsonb_build_object('outcome', 'conflict');
        END IF;
    ELSE
        -- Preserve the legacy primary-link layout without requiring a new
        -- registered user for historical/manual contributions.
        IF v_slot.section_number IS NULL OR v_slot.section_number < 1
           OR v_slot.view_number IS NULL OR v_slot.view_number < 1
           OR v_slot.wall NOT IN ('Front Wall', 'Left Wall', 'Right Wall')
           OR v_slot.row_number IS NULL OR v_slot.row_number < 1
           OR v_slot.col_number IS NULL OR v_slot.col_number NOT BETWEEN 1 AND 10
        THEN
            RETURN pg_catalog.jsonb_build_object('outcome', 'conflict');
        END IF;
    END IF;

    UPDATE public.submissions s
    SET approval_status = v_target,
        approved_at = CASE WHEN v_target = 'approved'
            THEN pg_catalog.transaction_timestamp() ELSE s.approved_at END,
        review_rejection_reason = CASE WHEN v_target = 'rejected'
            THEN p_rejection_reason ELSE NULL END
    WHERE s.submission_id = p_submission_id
      AND s.review_version = p_expected_review_version
    RETURNING s.* INTO v_updated;

    IF NOT FOUND OR v_updated.approval_status IS DISTINCT FROM v_target
       OR v_updated.review_version IS DISTINCT FROM p_expected_review_version + 1
       OR v_updated.image_file_name IS DISTINCT FROM v_submission.image_file_name
       OR v_updated.slot_code IS DISTINCT FROM v_submission.slot_code
    THEN
        RAISE EXCEPTION 'Review transition could not be verified';
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'outcome', 'updated',
        'submission_id', v_updated.submission_id,
        'approval_status', v_updated.approval_status,
        'review_version', v_updated.review_version,
        'approved_at', v_updated.approved_at,
        'slot_code', v_updated.slot_code
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_review_app_submission(text, integer, text, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_review_app_submission(text, integer, text, text)
    TO service_role;

DO $postflight$
DECLARE
    v_oid oid := 'public.admin_review_app_submission(text,integer,text,text)'::regprocedure;
BEGIN
    IF pg_catalog.has_function_privilege('anon', v_oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE')
    THEN
        RAISE EXCEPTION 'STOP: review RPC permission check failed';
    END IF;
    IF pg_catalog.has_column_privilege('anon', 'public.submissions', 'review_rejection_reason', 'SELECT')
       OR pg_catalog.has_column_privilege('authenticated', 'public.submissions', 'review_rejection_reason', 'SELECT')
       OR pg_catalog.has_column_privilege('anon', 'public.submissions', 'review_version', 'SELECT')
       OR pg_catalog.has_column_privilege('authenticated', 'public.submissions', 'review_version', 'SELECT')
    THEN
        RAISE EXCEPTION 'STOP: administrative review metadata is publicly selectable';
    END IF;
END;
$postflight$;
COMMIT;
