-- Annotations / claim collaboration: roles with view on a stage should also
-- be able to add_comment. The seed historically only granted `view`, so
-- annotation create fell through to stage-owner / canEdit only — tenant-admin
-- and other viewers got 403 no_add_comment_permission on Draft docs.
INSERT INTO stage_permissions (tenant_id, stage_id, role_id, action, allowed)
SELECT sp.tenant_id, sp.stage_id, sp.role_id, 'add_comment', 1
  FROM stage_permissions sp
 WHERE sp.action = 'view'
   AND sp.allowed = 1
   AND NOT EXISTS (
     SELECT 1 FROM stage_permissions x
      WHERE x.stage_id = sp.stage_id
        AND x.role_id = sp.role_id
        AND x.action = 'add_comment'
   );
