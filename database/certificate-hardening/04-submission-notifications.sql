-- Candidate. Requires certificate migrations 01-03.
BEGIN;
CREATE TABLE public.submission_notification_events (
    event_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    event_key text NOT NULL UNIQUE,
    submission_id text NOT NULL,
    review_version integer NOT NULL CHECK (review_version >= 0),
    kind text NOT NULL CHECK (kind IN ('submitted','replacement_submitted','approved','rejected')),
    mode text NOT NULL CHECK (mode IN ('automatic','manual')),
    state text NOT NULL CHECK (state IN ('sending','accepted','failed','uncertain')),
    provider_message_id text,
    created_at timestamptz NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
    completed_at timestamptz,
    CHECK ((state = 'accepted') = (provider_message_id IS NOT NULL))
);
CREATE INDEX submission_notification_pending_idx
ON public.submission_notification_events(submission_id,kind,review_version)
WHERE state IN ('sending','uncertain');
ALTER TABLE public.submission_notification_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.submission_notification_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.submission_notification_events TO service_role;

CREATE FUNCTION public.claim_submission_notification(
    p_submission_id text, p_review_version integer, p_kind text,
    p_mode text, p_request_id text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
    v_status text;
    v_key text;
    v_existing public.submission_notification_events%ROWTYPE;
    v_id uuid;
BEGIN
    IF p_submission_id IS NULL OR p_submission_id !~
       '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR p_review_version IS NULL OR p_review_version < 0
       OR p_kind IS NULL OR p_kind NOT IN ('submitted','replacement_submitted','approved','rejected')
       OR p_mode IS NULL OR p_mode NOT IN ('automatic','manual')
    THEN RETURN pg_catalog.jsonb_build_object('outcome','invalid'); END IF;

    IF p_mode='automatic' THEN
        IF p_request_id IS NOT NULL THEN RETURN pg_catalog.jsonb_build_object('outcome','invalid'); END IF;
        v_key := pg_catalog.format('auto/%s/%s/%s',p_kind,p_submission_id,p_review_version);
    ELSE
        IF p_kind NOT IN ('approved','rejected') OR p_request_id IS NULL OR p_request_id !~
           '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN RETURN pg_catalog.jsonb_build_object('outcome','invalid'); END IF;
        v_key := 'manual/' || p_request_id;
    END IF;
    v_status := CASE WHEN p_kind IN ('submitted','replacement_submitted') THEN 'pending' ELSE p_kind END;

    -- Serialize notification claims against changes to the submission and other claims.
    PERFORM 1 FROM public.submissions s
      WHERE s.submission_id=p_submission_id FOR UPDATE;
    IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('outcome','ineligible'); END IF;

    SELECT e.* INTO v_existing FROM public.submission_notification_events e WHERE e.event_key=v_key;
    IF FOUND THEN
        IF v_existing.submission_id IS DISTINCT FROM p_submission_id
           OR v_existing.review_version IS DISTINCT FROM p_review_version
           OR v_existing.kind IS DISTINCT FROM p_kind
           OR v_existing.mode IS DISTINCT FROM p_mode
        THEN RETURN pg_catalog.jsonb_build_object('outcome','invalid'); END IF;
        RETURN pg_catalog.jsonb_build_object('outcome',CASE v_existing.state
            WHEN 'accepted' THEN 'already_accepted' WHEN 'failed' THEN 'failed'
            ELSE 'needs_review' END);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.get_submission_delivery_record(p_submission_id,v_status) r
        WHERE r.review_version=p_review_version
    ) THEN RETURN pg_catalog.jsonb_build_object('outcome','ineligible'); END IF;

    -- A new explicit resend cannot bypass an ambiguous earlier attempt.
    IF EXISTS (
        SELECT 1 FROM public.submission_notification_events e
        WHERE e.submission_id=p_submission_id AND e.kind=p_kind
          AND e.review_version=p_review_version AND e.state IN ('sending','uncertain')
    ) THEN RETURN pg_catalog.jsonb_build_object('outcome','needs_review'); END IF;

    INSERT INTO public.submission_notification_events(
        event_key,submission_id,review_version,kind,mode,state
    ) VALUES(v_key,p_submission_id,p_review_version,p_kind,p_mode,'sending')
    ON CONFLICT(event_key) DO NOTHING
    RETURNING event_id INTO v_id;

    IF v_id IS NULL THEN RETURN pg_catalog.jsonb_build_object('outcome','needs_review'); END IF;
    RETURN pg_catalog.jsonb_build_object('outcome','claimed','event_id',v_id);
END;
$function$;

CREATE FUNCTION public.finish_submission_notification(
    p_event_id uuid, p_state text, p_provider_message_id text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    IF p_event_id IS NULL OR p_state IS NULL OR p_state NOT IN ('accepted','failed','uncertain')
       OR (p_state='accepted' AND (p_provider_message_id IS NULL
           OR pg_catalog.length(p_provider_message_id) NOT BETWEEN 1 AND 200
           OR p_provider_message_id ~ '[[:cntrl:]]'))
       OR (p_state<>'accepted' AND p_provider_message_id IS NOT NULL)
    THEN RETURN false; END IF;
    UPDATE public.submission_notification_events e
    SET state=p_state,provider_message_id=p_provider_message_id,
        completed_at=pg_catalog.transaction_timestamp()
    WHERE e.event_id=p_event_id AND e.state='sending';
    RETURN FOUND;
END;
$function$;

-- Owner/service-only reconciliation after independently checking the provider.
-- Never call automatically after a timeout; a failed outcome means confirmed not sent.
CREATE FUNCTION public.resolve_submission_notification(
    p_event_id uuid, p_state text, p_provider_message_id text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    IF p_event_id IS NULL OR p_state IS NULL OR p_state NOT IN ('accepted','failed')
       OR (p_state='accepted' AND (p_provider_message_id IS NULL
           OR pg_catalog.length(p_provider_message_id) NOT BETWEEN 1 AND 200
           OR p_provider_message_id ~ '[[:cntrl:]]'))
       OR (p_state='failed' AND p_provider_message_id IS NOT NULL)
    THEN RETURN false; END IF;
    UPDATE public.submission_notification_events e
    SET state=p_state,provider_message_id=p_provider_message_id,
        completed_at=pg_catalog.transaction_timestamp()
    WHERE e.event_id=p_event_id AND e.state IN ('sending','uncertain');
    RETURN FOUND;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_submission_notification(text,integer,text,text,text)
    FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.finish_submission_notification(uuid,text,text)
    FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.resolve_submission_notification(uuid,text,text)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_submission_notification(text,integer,text,text,text)
    TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_submission_notification(uuid,text,text)
    TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_submission_notification(uuid,text,text)
    TO service_role;

-- The public sharing page returns just its required public fields.
CREATE FUNCTION public.get_public_share_card(p_submission_id text)
RETURNS TABLE(submission_id text,room text,image_file_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
    SELECT s.submission_id,s.room,s.image_file_name
    FROM public.submissions s
    CROSS JOIN LATERAL public.verify_public_certificate(s.submission_id) v
    WHERE p_submission_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND s.submission_id=p_submission_id AND s.approval_status='approved'
      AND s.image_file_name IS NOT NULL AND pg_catalog.btrim(s.image_file_name)<>''
      AND v.certificate_id=s.submission_id AND v.verification_status='valid';
$function$;
REVOKE ALL ON FUNCTION public.get_public_share_card(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_share_card(text) TO anon,authenticated,service_role;

DO $check$
DECLARE v_function text;
BEGIN
    FOREACH v_function IN ARRAY ARRAY[
        'public.claim_submission_notification(text,integer,text,text,text)',
        'public.finish_submission_notification(uuid,text,text)',
        'public.resolve_submission_notification(uuid,text,text)'
    ] LOOP
        IF pg_catalog.has_function_privilege('anon',v_function,'EXECUTE')
           OR pg_catalog.has_function_privilege('authenticated',v_function,'EXECUTE')
           OR NOT pg_catalog.has_function_privilege('service_role',v_function,'EXECUTE')
        THEN RAISE EXCEPTION 'STOP: notification permission check failed'; END IF;
    END LOOP;
    IF pg_catalog.has_table_privilege('anon','public.submission_notification_events','SELECT')
       OR pg_catalog.has_table_privilege('authenticated','public.submission_notification_events','SELECT')
       OR pg_catalog.has_table_privilege('anon','public.submission_notification_events','INSERT')
       OR pg_catalog.has_table_privilege('authenticated','public.submission_notification_events','INSERT')
    THEN RAISE EXCEPTION 'STOP: notification ledger permission check failed'; END IF;
END;
$check$;
COMMIT;
