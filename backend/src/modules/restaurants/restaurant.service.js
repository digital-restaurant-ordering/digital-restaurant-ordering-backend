import pool from "../../config/database.js";

const restaurantFields = `
    id, name, description, status, created_at, updated_at
`;

export async function listRestaurants() {
    const { rows } = await pool.query(
        `SELECT ${restaurantFields}
         FROM restaurants
         WHERE status = 'active'
         ORDER BY name, id`
    );
    return rows;
}

export async function getRestaurant(id) {
    const { rows } = await pool.query(
        `SELECT ${restaurantFields}
         FROM restaurants
         WHERE id = $1 AND status = 'active'`,
        [id]
    );
    return rows[0] ?? null;
}

export async function listPublicBranches(restaurantId) {
    const { rows } = await pool.query(
        `SELECT b.id, b.restaurant_id, b.name, b.address,
                b.aba_qr_image_url, b.aba_account_name
         FROM restaurants r
         LEFT JOIN branches b ON b.restaurant_id = r.id AND b.status = 'active'
         WHERE r.id = $1 AND r.status = 'active'
         ORDER BY b.name, b.id`,
        [restaurantId]
    );
    if (rows.length === 0) return null;
    return rows.filter((branch) => branch.id !== null);
}

// Return only branches covered by an active restaurant-wide Admin or an
// active branch-specific Manager membership for this Firebase identity.
export async function listDashboardBranches(restaurantId, firebaseUid) {
    const { rows } = await pool.query(
        `WITH eligible_memberships AS (
             SELECT rm.role, rm.branch_id
             FROM restaurant_memberships rm
             JOIN users u ON u.id = rm.user_id
             JOIN restaurants r ON r.id = rm.restaurant_id AND r.status = 'active'
             WHERE u.firebase_uid = $1 AND rm.restaurant_id = $2
               AND rm.status = 'active'
               AND (
                    (rm.role = 'admin' AND rm.branch_id IS NULL)
                    OR (rm.role = 'manager' AND rm.branch_id IS NOT NULL)
               )
         )
         SELECT EXISTS (
                    SELECT 1 FROM eligible_memberships em
                    WHERE (em.role = 'admin' AND em.branch_id IS NULL)
                       OR (em.role = 'manager' AND EXISTS (
                            SELECT 1 FROM branches assigned_branch
                            WHERE assigned_branch.id = em.branch_id
                              AND assigned_branch.restaurant_id = $2
                              AND assigned_branch.status = 'active'
                       ))
                ) AS authorized,
                COALESCE((
                    SELECT json_agg(json_build_object(
                        'id', b.id,
                        'restaurant_id', b.restaurant_id,
                        'name', b.name
                    ) ORDER BY b.name, b.id)
                    FROM branches b
                    WHERE b.restaurant_id = $2 AND b.status = 'active'
                      AND EXISTS (
                          SELECT 1 FROM eligible_memberships em
                          WHERE (em.role = 'admin' AND em.branch_id IS NULL)
                             OR (em.role = 'manager' AND em.branch_id = b.id)
                      )
                ), '[]'::json) AS branches`,
        [firebaseUid, restaurantId]
    );
    if (!rows[0]?.authorized) return null;
    return rows[0].branches;
}

export async function updateRestaurant(id, changes, firebaseUid) {
    const { rows } = await pool.query(
        `UPDATE restaurants r
         SET name = COALESCE($2, r.name),
             description = CASE WHEN $3 THEN $4 ELSE r.description END,
             status = COALESCE($5, r.status),
             updated_at = NOW()
         WHERE r.id = $1
           AND NOT (r.status = 'suspended' AND $5 = 'active')
           AND EXISTS (
               SELECT 1
               FROM restaurant_memberships rm
               JOIN users u ON u.id = rm.user_id
               WHERE u.firebase_uid = $6
                 AND rm.restaurant_id = r.id
                 AND rm.branch_id IS NULL
                 AND rm.status = 'active'
                 AND rm.role = 'admin'
           )
         RETURNING ${restaurantFields}`,
        [
            id,
            changes.name ?? null,
            changes.description !== undefined,
            changes.description ?? null,
            changes.status ?? null,
            firebaseUid
        ]
    );

    if (rows[0]) return rows[0];

    const existing = await pool.query(
        "SELECT 1 FROM restaurants WHERE id = $1",
        [id]
    );
    if (existing.rowCount) {
        throw Object.assign(new Error("Active restaurant-wide Admin membership required."), { status: 403 });
    }
    return null;
}
