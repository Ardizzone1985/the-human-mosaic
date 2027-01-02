-- Service-only authoritative read for certificate and notification delivery.
-- Requires certificate migrations 01 and 02. Does not mutate application data.
BEGIN;
CREATE FUNCTION public.get_submission_delivery_record(
    p_submission_id text,
    p_expected_status text
)
RETURNS TABLE(
    submission_id text,
    approval_status text,
    review_version integer,
    review_rejection_reason text,
    full_name text,
    email text,
    country text,
    user_id uuid,
    image_file_name text,
    room text,
    wall text,
    section text,
    section_number integer,
    view_number integer,
    row_number integer,
    col_number integer,
    slot_code text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
    SELECT s.submission_id, s.approval_status, s.review_version,
        s.review_rejection_reason, s.full_name, s.email, s.country,
        s.user_id, s.image_file_name,
        sl.room, sl.wall, sl.section, sl.section_number,
        sl.view_number, sl.row_number, sl.col_number, sl.slot_code
    FROM public.submissions s
    JOIN public.slots sl ON sl.slot_code = s.slot_code
        AND sl.submission_id = s.submission_id
    WHERE p_submission_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND p_expected_status IN ('pending', 'approved', 'rejected')
        AND s.submission_id = p_submission_id
        AND s.approval_status = p_expected_status
        AND sl.status = 'submitted'
        AND sl.payment_confirmed IS TRUE
        AND sl.room = s.room
        AND sl.room IN ('Identity', 'Love', 'Creativity')
        AND sl.wall IN ('Front Wall', 'Left Wall', 'Right Wall')
        AND sl.row_number > 0
        AND sl.col_number > 0
        AND s.image_file_name IS NOT NULL
        AND pg_catalog.btrim(s.image_file_name) <> ''
        AND (
            (sl.slot_code !~ '^(Identity|Love|Creativity)-[FLR][0-9]+-R[0-9]+-C[0-9]+$'
                AND sl.section_number > 0 AND sl.view_number > 0 AND sl.col_number <= 10)
            OR
            (sl.section ~ '^[FLR][1-9][0-9]*$'
                AND sl.wall = CASE pg_catalog.left(sl.section, 1)
                    WHEN 'F' THEN 'Front Wall' WHEN 'L' THEN 'Left Wall'
                    WHEN 'R' THEN 'Right Wall' END
                AND sl.slot_code = pg_catalog.format(
                    '%s-%s-R%s-C%s', sl.room, sl.section, sl.row_number, sl.col_number
                )
                AND s.wall = sl.wall AND s.section = sl.section
                AND s.spot = pg_catalog.format('R%s-C%s', sl.row_number, sl.col_number)
                AND s.user_id IS NOT NULL AND sl.reserved_by = s.user_id)
        );
$function$;
REVOKE ALL ON FUNCTION public.get_submission_delivery_record(text,text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_submission_delivery_record(text,text)
    TO service_role;
DO $postflight$
DECLARE
    v_oid oid := 'public.get_submission_delivery_record(text,text)'::regprocedure;
BEGIN
    IF pg_catalog.has_function_privilege('anon', v_oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE')
    THEN
        RAISE EXCEPTION 'STOP: delivery record RPC permission check failed';
    END IF;
END;
$postflight$;
COMMIT;
