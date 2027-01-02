-- Candidate only. Test in an isolated database before any LIVE application.
-- Keeps the existing signature, return columns, owner and existing grants.
-- Historical primary slot links keep their legacy verification semantics.
-- A V2 primary slot link is accepted only with consistent V2 coordinates.
BEGIN;
SET TRANSACTION ISOLATION LEVEL REPEATABLE READ;

-- Guard against accidentally changing a previously valid certificate record.
CREATE TEMP TABLE thm_certificate_verify_before ON COMMIT DROP AS
SELECT v.*
FROM public.submissions AS s
CROSS JOIN LATERAL public.verify_public_certificate(s.submission_id) AS v
WHERE s.approval_status = 'approved';

CREATE OR REPLACE FUNCTION public.verify_public_certificate(p_certificate_id text)
 RETURNS TABLE(certificate_id text, verification_status text, room text, wall text, section_number integer, view_number integer, row_number integer, col_number integer, slot_code text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_certificate_id text;
BEGIN
    IF p_certificate_id IS NULL
       OR pg_catalog.length(p_certificate_id) <> 36
    THEN
        RETURN;
    END IF;

    v_certificate_id := pg_catalog.lower(p_certificate_id);
    IF v_certificate_id !~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT
        s.submission_id,
        'valid'::text,
        sl.room,
        sl.wall,
        sl.section_number,
        sl.view_number,
        sl.row_number,
        sl.col_number,
        sl.slot_code
    FROM public.submissions AS s
    INNER JOIN public.slots AS sl
        ON sl.slot_code = s.slot_code
        AND sl.submission_id = s.submission_id
    WHERE s.submission_id = v_certificate_id
        AND s.approval_status = 'approved'
        AND sl.status = 'submitted'
        AND sl.payment_confirmed IS TRUE
        AND sl.room = s.room
        AND (
            -- Existing legacy behavior: no changes to historical coordinates.
            (
                sl.section_number IS NOT NULL
                AND sl.view_number IS NOT NULL
                AND sl.slot_code !~
                    '^(Identity|Love|Creativity)-[FLR][0-9]+-R[0-9]+-C[0-9]+$'
            )
            OR
            (
                -- V2 using the canonical submission/slot link.
                sl.room IN ('Identity', 'Love', 'Creativity')
                AND sl.section ~ '^[FLR][1-9][0-9]*$'
                AND sl.wall = CASE pg_catalog.left(sl.section, 1)
                    WHEN 'F' THEN 'Front Wall'
                    WHEN 'L' THEN 'Left Wall'
                    WHEN 'R' THEN 'Right Wall'
                END
                AND sl.row_number > 0
                AND sl.col_number > 0
                AND sl.slot_code = pg_catalog.format(
                    '%s-%s-R%s-C%s',
                    sl.room, sl.section, sl.row_number, sl.col_number
                )
                AND s.wall = sl.wall
                AND s.section = sl.section
                AND s.spot = pg_catalog.format(
                    'R%s-C%s', sl.row_number, sl.col_number
                )
            )
        );
END;
$function$;

DO $postflight$
BEGIN
    IF EXISTS (
        SELECT * FROM pg_temp.thm_certificate_verify_before
        EXCEPT ALL
        SELECT v.*
        FROM public.submissions AS s
        CROSS JOIN LATERAL public.verify_public_certificate(s.submission_id) AS v
        WHERE s.approval_status = 'approved'
    ) THEN
        RAISE EXCEPTION 'STOP: previously valid certificate verification changed';
    END IF;
END;
$postflight$;
COMMIT;
