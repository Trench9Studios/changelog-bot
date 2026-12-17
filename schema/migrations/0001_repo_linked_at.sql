-- Catch-up cutoff: when a project's current GitHub repo was linked.
-- Existing repo-linked projects fall back to the row creation time.
ALTER TABLE projects ADD COLUMN repo_linked_at TEXT;

UPDATE projects
   SET repo_linked_at = created_at
 WHERE repo IS NOT NULL AND repo_linked_at IS NULL;
