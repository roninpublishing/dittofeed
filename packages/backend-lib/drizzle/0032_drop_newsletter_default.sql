-- refuse unmigrated defaults
DO $$
DECLARE
	unmigrated integer;
BEGIN
	LOCK TABLE "NewsletterDefault" IN ACCESS EXCLUSIVE MODE;
	SELECT count(*) INTO unmigrated
	FROM "NewsletterDefault" d
	WHERE jsonb_typeof(d."selection") = 'object' AND NOT EXISTS (
		SELECT 1
		FROM "RoutingPolicy" p
		JOIN "RoutingEntry" e ON e."policyId" = p."id"
		WHERE p."scope" = 'newsletter'
			AND p."newsletterId" = d."newsletterId"
			AND e."state" = 'include'
			AND e."accountId"::text = lower(d."selection"->>'accountId')
			AND e."laneKey" = CASE d."selection"->>'mode'
				WHEN 'automatic' THEN 'automatic'
				WHEN 'pool' THEN 'pool:' || lower(d."selection"->>'poolId')
				WHEN 'ip' THEN 'ip:' || lower(d."selection"->>'ipId')
			END
	);
	IF unmigrated > 0 THEN
		RAISE EXCEPTION 'Newsletter default cutover refused: % default(s) have no equivalent newsletter routing entry; recreate them as routing policies or clear them before retrying', unmigrated;
	END IF;
END $$;
--> statement-breakpoint
DROP TABLE "NewsletterDefault";
