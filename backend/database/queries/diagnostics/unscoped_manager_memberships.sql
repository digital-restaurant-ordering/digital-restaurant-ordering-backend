-- Read-only report of Manager memberships that cannot authorize a branch.
-- Run against the intended database to review active legacy rows; no migration is required.
SELECT
    rm.id AS membership_id,
    rm.user_id,
    rm.restaurant_id,
    rm.status,
    rm.created_at
FROM restaurant_memberships rm
WHERE LOWER(rm.role) = 'manager'
  AND rm.branch_id IS NULL
ORDER BY rm.status, rm.created_at, rm.id;
