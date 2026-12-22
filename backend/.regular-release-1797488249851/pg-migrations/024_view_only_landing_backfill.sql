-- CMS-132 follow-up: the Analytics-as-default-landing change only applies
-- when a Stakeholder (view-only) user is created going forward -- it never
-- touched rows that already existed, so every Stakeholder seeded or created
-- before this feature landed still had default_landing = 'tasks', the old
-- universal default. Since My Tasks is now hidden from their sidebar (they
-- own no stage or transition), landing there is dead weight, not a real
-- choice -- nobody could have deliberately picked it as their landing page
-- back when it was simply everyone's default.
--
-- Backfill: any user whose ONLY role is Stakeholder and who is still sitting
-- on the old 'tasks' default gets moved to 'insights'. Users who hold
-- Stakeholder alongside another role are untouched (they may legitimately
-- use Tasks via that other role), and anyone who already changed their
-- landing page away from 'tasks' via My Profile keeps their choice.
UPDATE users u
   SET default_landing = 'insights'
 WHERE u.default_landing = 'tasks'
   AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id)
   AND NOT EXISTS (
     SELECT 1
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = u.id
        AND r.slug <> 'stakeholder'
   );
