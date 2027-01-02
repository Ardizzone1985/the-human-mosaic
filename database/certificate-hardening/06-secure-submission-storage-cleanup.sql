-- Candidate only. Requires the corrected 05 and migration sequence 01-04.
-- No SQL mutation of storage.objects or storage.buckets is permitted.
BEGIN;

ALTER TABLE public.submission_deletion_events
    ADD COLUMN storage_object_id uuid,
    ADD COLUMN storage_object_version text,
    ADD COLUMN storage_cleanup_attempt_id uuid,
    ADD COLUMN storage_cleanup_started_at timestamptz,
    ADD COLUMN storage_cleanup_finished_at timestamptz,
    ADD COLUMN storage_cleanup_detail text,
    ADD COLUMN storage_cleanup_source_url text,
    ADD CONSTRAINT thm_storage_snapshot_pair CHECK (
        (storage_object_id IS NULL) = (storage_object_version IS NULL)),
    ADD CONSTRAINT thm_storage_attempt_pair CHECK (
        (storage_cleanup_attempt_id IS NULL) = (storage_cleanup_started_at IS NULL));
CREATE UNIQUE INDEX thm_storage_cleanup_attempt_unique
    ON public.submission_deletion_events(storage_cleanup_attempt_id)
    WHERE storage_cleanup_attempt_id IS NOT NULL;

CREATE FUNCTION public.thm_cleanup_safe_image_path(p_path text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path TO ''
AS $function$
    SELECT coalesce(
        pg_catalog.length(p_path) BETWEEN 1 AND 500
        AND p_path ~ '^[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$'
        AND pg_catalog.strpos(p_path,'..')=0, false);
$function$;

-- Strict recognition: no arbitrary URL fetch, URL decoding, alternate host,
-- userinfo, version selector or path guessing. Query/fragment do not change
-- the path for an unversioned object. Unknown nonempty URLs require review.
CREATE FUNCTION public.thm_cleanup_url_path(p_url text)
RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path TO ''
AS $function$
DECLARE
    v_base text;
    v_path text;
    v_public constant text := 'https://cqpujmwfiqbwdsmuwkmb.supabase.co/storage/v1/object/public/images/';
    v_render constant text := 'https://cqpujmwfiqbwdsmuwkmb.supabase.co/storage/v1/render/image/public/images/';
BEGIN
    IF p_url IS NULL OR pg_catalog.btrim(p_url)='' THEN RETURN NULL; END IF;
    v_base:=pg_catalog.split_part(pg_catalog.split_part(p_url,'#',1),'?',1);
    IF pg_catalog.left(v_base,pg_catalog.length(v_public))=v_public THEN
        v_path:=pg_catalog.substr(v_base,pg_catalog.length(v_public)+1);
    ELSIF pg_catalog.left(v_base,pg_catalog.length(v_render))=v_render THEN
        v_path:=pg_catalog.substr(v_base,pg_catalog.length(v_render)+1);
    ELSE RETURN NULL;
    END IF;
    IF NOT public.thm_cleanup_safe_image_path(v_path) THEN RETURN NULL; END IF;
    RETURN v_path;
END;
$function$;

-- Preserve existing legacy rows; any newly written nonempty URL must agree
-- with the exact canonical filename used by the app validator.
CREATE FUNCTION public.thm_guard_new_image_reference()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
    IF TG_OP='UPDATE' AND NEW.image_url IS NOT DISTINCT FROM OLD.image_url
        AND NEW.image_file_name IS NOT DISTINCT FROM OLD.image_file_name THEN
        RETURN NEW;
    END IF;
    IF NEW.image_url IS NOT NULL AND pg_catalog.btrim(NEW.image_url)<>'' THEN
        IF NOT public.thm_cleanup_safe_image_path(NEW.image_file_name)
            OR NEW.image_url IS DISTINCT FROM
                ('https://cqpujmwfiqbwdsmuwkmb.supabase.co/storage/v1/object/public/images/'||NEW.image_file_name)
        THEN RAISE EXCEPTION 'Invalid new image reference' USING ERRCODE='23514'; END IF;
    END IF;
    RETURN NEW;
END;
$function$;
CREATE TRIGGER thm_guard_new_image_reference
BEFORE INSERT OR UPDATE OF image_url,image_file_name ON public.submissions
FOR EACH ROW EXECUTE FUNCTION public.thm_guard_new_image_reference();

-- Independent restrictive policy: existing sponsor/avatar rules remain.
-- Volatile and serialized with 05's image tombstone. Only the authenticated
-- caller's own safe app path can pass. No broad retired-path enumeration.
CREATE FUNCTION public.thm_can_upload_unretired_memory(p_path text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_user uuid:=auth.uid();
BEGIN
    IF v_user IS NULL OR NOT public.thm_cleanup_safe_image_path(p_path)
       OR p_path !~ ('^app/'||v_user::text||'/[A-Za-z0-9_-][A-Za-z0-9_.-]*$')
    THEN RETURN false; END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-image:'||p_path,0));
    RETURN NOT EXISTS(SELECT 1 FROM public.submission_deletion_events e WHERE e.image_file_name=p_path);
END;
$function$;
CREATE POLICY thm_images_no_retired_uploads ON storage.objects AS RESTRICTIVE
    FOR INSERT TO anon,authenticated WITH CHECK (
        bucket_id IS DISTINCT FROM 'images' OR public.thm_can_upload_unretired_memory(name));
CREATE POLICY thm_images_no_client_updates ON storage.objects AS RESTRICTIVE
    FOR UPDATE TO anon,authenticated
    USING (bucket_id IS DISTINCT FROM 'images')
    WITH CHECK (bucket_id IS DISTINCT FROM 'images');
CREATE POLICY thm_images_no_client_deletes ON storage.objects AS RESTRICTIVE
    FOR DELETE TO anon,authenticated USING (bucket_id IS DISTINCT FROM 'images');

-- Capture exact object identity during the deletion transaction, while
-- the original submission still exists. Do not invent identity for old
-- events, absent objects, unexpected versions or ambiguous URLs.
CREATE FUNCTION public.thm_capture_removed_image()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
    v_s public.submissions%ROWTYPE;
    v_o storage.objects%ROWTYPE;
BEGIN
    IF NEW.storage_status<>'pending' THEN RETURN NEW; END IF;
    NEW.storage_cleanup_detail:='snapshot_unconfirmed';
    SELECT s.* INTO v_s FROM public.submissions s WHERE s.submission_id=NEW.submission_id;
    IF NOT FOUND OR NOT public.thm_cleanup_safe_image_path(NEW.image_file_name)
        OR v_s.image_file_name IS DISTINCT FROM NEW.image_file_name THEN
        RETURN NEW;
    END IF;
    IF v_s.image_url IS NOT NULL AND pg_catalog.btrim(v_s.image_url)<>''
        AND public.thm_cleanup_url_path(v_s.image_url) IS DISTINCT FROM NEW.image_file_name
    THEN
        NEW.storage_cleanup_detail:='original_url_needs_review';
        NEW.storage_cleanup_source_url:=v_s.image_url;
        RETURN NEW;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM storage.buckets b
        WHERE b.id='images' AND b.versioning_status::text='DISABLED')
    THEN NEW.storage_cleanup_detail:='versioning_needs_review'; RETURN NEW; END IF;
    IF (SELECT count(*) FROM storage.objects o
        WHERE o.bucket_id='images' AND o.name=NEW.image_file_name)<>1
    THEN NEW.storage_cleanup_detail:='object_count_needs_review'; RETURN NEW; END IF;
    SELECT o.* INTO v_o FROM storage.objects o
      WHERE o.bucket_id='images' AND o.name=NEW.image_file_name
        AND o.archived_at IS NULL AND NOT o.is_delete_marker AND NOT o.is_versioned;
    IF NOT FOUND OR v_o.id IS NULL OR v_o.version IS NULL
        OR v_o.version !~ '^[A-Za-z0-9._-]{1,200}$'
    THEN NEW.storage_cleanup_detail:='object_identity_needs_review'; RETURN NEW; END IF;
    IF NEW.image_file_name LIKE 'app/%'
        AND (v_s.user_id IS NULL OR v_o.owner_id IS DISTINCT FROM v_s.user_id::text
          OR NEW.image_file_name !~ ('^app/'||v_s.user_id::text||'/[A-Za-z0-9_-][A-Za-z0-9_.-]*$'))
    THEN NEW.storage_cleanup_detail:='owner_needs_review'; RETURN NEW; END IF;
    NEW.storage_object_id:=v_o.id;
    NEW.storage_object_version:=v_o.version;
    NEW.storage_cleanup_detail:='snapshot_ready';
    RETURN NEW;
END;
$function$;
CREATE TRIGGER thm_capture_removed_image
BEFORE INSERT ON public.submission_deletion_events
FOR EACH ROW EXECUTE FUNCTION public.thm_capture_removed_image();

-- Never permit an uncertain provider attempt to run again automatically.
-- A successful claim returns path/version only to the trusted server, once.
CREATE FUNCTION public.claim_removed_image_cleanup(
    p_submission_id text,p_request_id uuid,p_attempt_id uuid
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
    v_e public.submission_deletion_events%ROWTYPE;
    v_detail text;
    v_state text;
    v_outcome text;
BEGIN
    IF p_submission_id IS NULL OR p_submission_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR p_request_id IS NULL OR p_attempt_id IS NULL
    THEN RETURN pg_catalog.jsonb_build_object('outcome','invalid'); END IF;
    SELECT e.* INTO v_e FROM public.submission_deletion_events e
      WHERE e.request_id=p_request_id FOR UPDATE;
    IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('outcome','not_found'); END IF;
    IF v_e.submission_id IS DISTINCT FROM p_submission_id
    THEN RETURN pg_catalog.jsonb_build_object('outcome','conflict'); END IF;
    IF v_e.storage_status<>'pending' THEN
        RETURN pg_catalog.jsonb_build_object('outcome',v_e.storage_status,'request_id',p_request_id,
            'submission_id',p_submission_id,'storage_status',v_e.storage_status);
    END IF;
    IF v_e.storage_cleanup_attempt_id IS NOT NULL THEN
        IF v_e.storage_cleanup_started_at < pg_catalog.clock_timestamp()-interval '10 minutes' THEN
            UPDATE public.submission_deletion_events SET storage_status='needs_review',
                storage_cleanup_detail='attempt_unconfirmed',storage_cleanup_finished_at=pg_catalog.clock_timestamp()
              WHERE request_id=p_request_id;
            v_outcome:='needs_review';
        ELSE v_outcome:='in_progress'; END IF;
        RETURN pg_catalog.jsonb_build_object('outcome',v_outcome,'request_id',p_request_id,
            'submission_id',p_submission_id,'storage_status',
            CASE WHEN v_outcome='in_progress' THEN 'pending' ELSE 'needs_review' END);
    END IF;

    v_state:='needs_review';
    IF v_e.storage_cleanup_detail IS DISTINCT FROM 'snapshot_ready'
        OR v_e.storage_object_id IS NULL OR v_e.storage_object_version IS NULL
        OR NOT public.thm_cleanup_safe_image_path(v_e.image_file_name)
    THEN v_detail:=coalesce(v_e.storage_cleanup_detail,'no_original_snapshot');
    ELSE
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-image:'||v_e.image_file_name,0));
        IF EXISTS(SELECT 1 FROM public.submissions s WHERE
           s.image_file_name=v_e.image_file_name OR public.thm_cleanup_url_path(s.image_url)=v_e.image_file_name)
        THEN v_state:='shared'; v_detail:='live_reference';
        ELSIF EXISTS(SELECT 1 FROM public.submissions s
            WHERE s.image_url IS NOT NULL AND pg_catalog.btrim(s.image_url)<>''
            AND (public.thm_cleanup_url_path(s.image_url) IS NULL
                OR public.thm_cleanup_url_path(s.image_url) IS DISTINCT FROM s.image_file_name))
        THEN v_detail:='unreconciled_legacy_url';
        ELSIF NOT EXISTS(SELECT 1 FROM storage.buckets b WHERE b.id='images' AND b.versioning_status::text='DISABLED')
        THEN v_detail:='versioning_needs_review';
        ELSIF (SELECT count(*) FROM storage.objects o WHERE o.bucket_id='images' AND o.name=v_e.image_file_name)<>1
           OR NOT EXISTS(SELECT 1 FROM storage.objects o
            WHERE o.bucket_id='images' AND o.name=v_e.image_file_name
              AND o.id=v_e.storage_object_id AND o.version=v_e.storage_object_version
              AND o.archived_at IS NULL AND NOT o.is_delete_marker AND NOT o.is_versioned)
        THEN v_detail:='object_changed_or_missing';
        ELSE
            IF EXISTS (SELECT 1 FROM public.submission_deletion_events e
              WHERE e.storage_cleanup_attempt_id=p_attempt_id)
            THEN RETURN pg_catalog.jsonb_build_object('outcome','conflict'); END IF;
            UPDATE public.submission_deletion_events SET storage_cleanup_attempt_id=p_attempt_id,
              storage_cleanup_started_at=pg_catalog.clock_timestamp(),storage_cleanup_detail='claimed'
              WHERE request_id=p_request_id;
            RETURN pg_catalog.jsonb_build_object('outcome','claimed','request_id',p_request_id,
              'submission_id',p_submission_id,'storage_status','pending','attempt_id',p_attempt_id,
              'object_id',v_e.storage_object_id,'object_version',v_e.storage_object_version,
              'image_file_name',v_e.image_file_name);
        END IF;
    END IF;
    UPDATE public.submission_deletion_events SET storage_status=v_state,storage_cleanup_detail=v_detail,
        storage_cleanup_finished_at=pg_catalog.clock_timestamp() WHERE request_id=p_request_id;
    RETURN pg_catalog.jsonb_build_object('outcome',v_state,'request_id',p_request_id,
        'submission_id',p_submission_id,'storage_status',v_state);
END;
$function$;

-- Provider confirmation AND absence of every metadata row at the retired
-- path are required. No claim is made about client/CDN caches, backups or
-- pre-existing copies. Failure/ambiguity is not proof of erasure.
CREATE FUNCTION public.finish_removed_image_cleanup(
    p_submission_id text,p_request_id uuid,p_attempt_id uuid,p_provider_confirmed boolean
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
    v_e public.submission_deletion_events%ROWTYPE;
    v_state text:='needs_review';
    v_detail text:='provider_unconfirmed';
BEGIN
    IF p_submission_id IS NULL OR p_request_id IS NULL OR p_attempt_id IS NULL OR p_provider_confirmed IS NULL
    THEN RETURN pg_catalog.jsonb_build_object('outcome','invalid'); END IF;
    SELECT e.* INTO v_e FROM public.submission_deletion_events e
      WHERE e.request_id=p_request_id FOR UPDATE;
    IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('outcome','not_found'); END IF;
    IF v_e.submission_id IS DISTINCT FROM p_submission_id
       OR v_e.storage_cleanup_attempt_id IS DISTINCT FROM p_attempt_id
    THEN RETURN pg_catalog.jsonb_build_object('outcome','conflict'); END IF;
    IF v_e.storage_status<>'pending' THEN
        RETURN pg_catalog.jsonb_build_object('outcome',v_e.storage_status,'request_id',p_request_id,
            'submission_id',p_submission_id,'storage_status',v_e.storage_status);
    END IF;
    IF v_e.storage_cleanup_detail IS DISTINCT FROM 'claimed'
       OR v_e.storage_object_id IS NULL OR v_e.storage_object_version IS NULL
       OR NOT public.thm_cleanup_safe_image_path(v_e.image_file_name)
    THEN RETURN pg_catalog.jsonb_build_object('outcome','conflict'); END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('THM:removed-image:'||v_e.image_file_name,0));
    IF p_provider_confirmed THEN
        IF EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id='images' AND o.name=v_e.image_file_name)
          OR EXISTS (SELECT 1 FROM public.submissions s WHERE s.image_file_name=v_e.image_file_name
            OR public.thm_cleanup_url_path(s.image_url)=v_e.image_file_name)
        THEN v_detail:='object_or_reference_still_present';
        ELSE v_state:='removed'; v_detail:='provider_confirmed_metadata_absent';
        END IF;
    END IF;
    UPDATE public.submission_deletion_events SET storage_status=v_state,
        storage_cleanup_detail=v_detail,storage_cleanup_finished_at=pg_catalog.clock_timestamp()
      WHERE request_id=p_request_id;
    RETURN pg_catalog.jsonb_build_object('outcome',v_state,'request_id',p_request_id,
        'submission_id',p_submission_id,'storage_status',v_state);
END;
$function$;

REVOKE ALL ON FUNCTION public.thm_cleanup_safe_image_path(text),
    public.thm_cleanup_url_path(text),public.thm_guard_new_image_reference(),
    public.thm_capture_removed_image(),public.thm_can_upload_unretired_memory(text),
    public.claim_removed_image_cleanup(text,uuid,uuid),
    public.finish_removed_image_cleanup(text,uuid,uuid,boolean)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.thm_can_upload_unretired_memory(text) TO anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_removed_image_cleanup(text,uuid,uuid),
    public.finish_removed_image_cleanup(text,uuid,uuid,boolean) TO service_role;
DO $check$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='storage' AND c.relname='objects' AND c.relrowsecurity)
       OR pg_catalog.has_function_privilege('anon','public.claim_removed_image_cleanup(text,uuid,uuid)','EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated','public.claim_removed_image_cleanup(text,uuid,uuid)','EXECUTE')
       OR pg_catalog.has_function_privilege('anon','public.finish_removed_image_cleanup(text,uuid,uuid,boolean)','EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated','public.finish_removed_image_cleanup(text,uuid,uuid,boolean)','EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role','public.claim_removed_image_cleanup(text,uuid,uuid)','EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role','public.finish_removed_image_cleanup(text,uuid,uuid,boolean)','EXECUTE')
    THEN RAISE EXCEPTION 'STOP: cleanup RPC permission postflight failed'; END IF;
END;
$check$;
COMMIT;
