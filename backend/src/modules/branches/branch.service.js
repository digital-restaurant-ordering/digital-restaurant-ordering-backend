import pool from "../../config/database.js";

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

async function withBranchManagementTransaction(work) {
    const client = await pool.connect();
    let transactionStarted = false;
    let releaseError;
    try {
        await client.query("BEGIN");
        transactionStarted = true;
        const result = await work(client);
        await client.query("COMMIT");
        transactionStarted = false;
        return result;
    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                releaseError = rollbackError;
            }
        }
        throw error;
    } finally {
        client.release(releaseError);
    }
}

async function lockActiveRestaurant(client, restaurantId) {
    const { rows } = await client.query(
        "SELECT id FROM restaurants WHERE id = $1 AND status = 'active' FOR SHARE",
        [restaurantId]
    );
    if (!rows[0]) throw httpError(403, "An active restaurant is required.");
}

async function lockUserByFirebaseUid(client, firebaseUid) {
    const { rows } = await client.query(
        "SELECT id FROM users WHERE firebase_uid = $1 FOR SHARE",
        [firebaseUid]
    );
    if (!rows[0]) throw httpError(403, "An active restaurant membership is required.");
    return rows[0].id;
}

async function lockBranchForMutation(client, branchId) {
    const { rows: branchReferences } = await client.query(
        "SELECT restaurant_id FROM branches WHERE id = $1",
        [branchId]
    );
    if (!branchReferences[0]) {
        throw httpError(403, "Active access to this branch is required.");
    }

    const restaurantId = branchReferences[0].restaurant_id;
    await lockActiveRestaurant(client, restaurantId);
    const { rows } = await client.query(
        `SELECT id, restaurant_id FROM branches
         WHERE id = $1 AND restaurant_id = $2
         FOR UPDATE`,
        [branchId, restaurantId]
    );
    if (!rows[0]) throw httpError(403, "Active access to this branch is required.");
    return rows[0];
}

async function lockMembership(client, userId, restaurantId, branchId = null, adminOnly = false) {
    const scope = adminOnly
        ? "rm.role = 'admin' AND rm.branch_id IS NULL"
        : `((rm.role = 'admin' AND rm.branch_id IS NULL)
            OR (rm.role = 'manager' AND rm.branch_id = $3))`;
    const params = adminOnly ? [userId, restaurantId] : [userId, restaurantId, branchId];
    const { rows } = await client.query(
        `SELECT rm.id, rm.role
         FROM restaurant_memberships rm
         WHERE rm.user_id = $1 AND rm.restaurant_id = $2
           AND rm.status = 'active' AND ${scope}
         ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END
         LIMIT 1
         FOR SHARE`,
        params
    );
    return rows[0] ?? null;
}

async function requireRestaurantAdmin(client, firebaseUid, restaurantId) {
    await lockActiveRestaurant(client, restaurantId);
    const userId = await lockUserByFirebaseUid(client, firebaseUid);
    const membership = await lockMembership(client, userId, restaurantId, null, true);
    if (!membership) throw httpError(403, "An active restaurant-wide Admin membership is required.");
}

async function requireBranchManagerOrAdmin(client, firebaseUid, branchId, lock = false) {
    const { rows } = await client.query(
        `SELECT b.id, b.restaurant_id, rm.role
         FROM branches b
         JOIN restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
         JOIN restaurant_memberships rm ON rm.restaurant_id = b.restaurant_id AND rm.status = 'active'
          AND ((rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
            OR (rm.role = 'manager' AND rm.branch_id = b.id))
         JOIN users u ON u.id = rm.user_id AND u.firebase_uid = $1
         WHERE b.id = $2 AND b.status = 'active'
         ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END
         LIMIT 1${lock ? " FOR SHARE OF b, rm" : ""}`,
        [firebaseUid, branchId]
    );
    if (!rows[0]) throw httpError(403, "Active Admin or assigned Manager access to this branch is required.");
    return rows[0];
}

async function requireBranchManagerOrRestaurantAdmin(client, firebaseUid, branchId) {
    const branch = await lockBranchForMutation(client, branchId);
    const userId = await lockUserByFirebaseUid(client, firebaseUid);
    const membership = await lockMembership(client, userId, branch.restaurant_id, branchId);
    if (!membership) {
        throw httpError(403, "Active restaurant-wide Admin or assigned Manager access to this branch is required.");
    }
    return { ...branch, role: membership.role };
}

async function requireBranchRestaurantAdmin(client, firebaseUid, branchId) {
    const branch = await lockBranchForMutation(client, branchId);
    const userId = await lockUserByFirebaseUid(client, firebaseUid);
    const membership = await lockMembership(client, userId, branch.restaurant_id, null, true);
    if (!membership) throw httpError(403, "An active restaurant-wide Admin membership is required.");
    return { ...branch, role: membership.role };
}

function throwBranchNameConflict(error) {
    if (error?.code === "23505" && error.constraint === "uq_branches_restaurant_name") {
        throw httpError(409, "A branch with this name already exists in this restaurant.");
    }
    throw error;
}

export async function listBranches(restaurantId, firebaseUid) {
    const client = await pool.connect();
    try {
        const { rows } = await client.query(
            `SELECT b.id, b.restaurant_id, b.name, b.address, b.phone, b.status,
                    b.created_at, b.updated_at
             FROM branches b
             JOIN restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
             WHERE b.restaurant_id = $2
               AND EXISTS (
                   SELECT 1 FROM restaurant_memberships rm
                   JOIN users u ON u.id = rm.user_id
                   WHERE u.firebase_uid = $1 AND rm.restaurant_id = b.restaurant_id
                     AND rm.status = 'active'
                     AND ((rm.role = 'admin' AND rm.branch_id IS NULL)
                       OR (rm.role = 'manager' AND rm.branch_id = b.id))
               )
             ORDER BY b.name, b.id`, [firebaseUid, restaurantId]);
        if (!rows.length) {
            const { rowCount } = await client.query(
                `SELECT 1 FROM restaurant_memberships rm JOIN users u ON u.id = rm.user_id
                 JOIN restaurants r ON r.id = rm.restaurant_id AND r.status = 'active'
                 WHERE u.firebase_uid = $1 AND rm.restaurant_id = $2 AND rm.status = 'active'
                   AND ((rm.role = 'admin' AND rm.branch_id IS NULL)
                     OR (rm.role = 'manager' AND EXISTS (
                         SELECT 1 FROM branches b WHERE b.id = rm.branch_id
                           AND b.restaurant_id = rm.restaurant_id)))
                 LIMIT 1`, [firebaseUid, restaurantId]);
            if (!rowCount) throw httpError(403, "Active restaurant-wide Admin or assigned Manager access to this restaurant is required.");
        }
        return rows;
    } finally { client.release(); }
}

export async function createBranch({ firebaseUid, restaurantId, name, address, phone }) {
    return withBranchManagementTransaction(async (client) => {
        await requireRestaurantAdmin(client, firebaseUid, restaurantId);
        try {
            const { rows } = await client.query(
                `INSERT INTO branches (restaurant_id, name, address, phone)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id, restaurant_id, name, address, phone, status,
                           created_at, updated_at`,
                [restaurantId, name, address, phone ?? null]
            );
            if (!rows[0]) throw new Error("Branch creation did not return the created branch.");
            return rows[0];
        } catch (error) {
            throwBranchNameConflict(error);
        }
    });
}

export async function updateBranch({ firebaseUid, branchId, changes }) {
    return withBranchManagementTransaction(async (client) => {
        const branch = changes.status === undefined
            ? await requireBranchManagerOrRestaurantAdmin(client, firebaseUid, branchId)
            : await requireBranchRestaurantAdmin(client, firebaseUid, branchId);
        try {
            const { rows } = await client.query(
                `UPDATE branches SET
                    name = COALESCE($2, name), address = COALESCE($3, address),
                    phone = CASE WHEN $4 THEN $5 ELSE phone END,
                    status = COALESCE($6, status),
                    updated_at = NOW()
                 WHERE id = $1 AND restaurant_id = $7
                 RETURNING id, restaurant_id, name, address, phone, status,
                           created_at, updated_at`,
                [branchId, changes.name ?? null, changes.address ?? null,
                    changes.phone !== undefined, changes.phone ?? null, changes.status ?? null,
                    branch.restaurant_id]
            );
            if (!rows[0]) throw httpError(404, "Branch not found.");
            return rows[0];
        } catch (error) {
            throwBranchNameConflict(error);
        }
    });
}

export async function deactivateBranch(firebaseUid, branchId) {
    return withBranchManagementTransaction(async (client) => {
        const branch = await requireBranchRestaurantAdmin(client, firebaseUid, branchId);
        const { rows } = await client.query(
            `UPDATE branches SET status = 'inactive', updated_at = NOW()
             WHERE id = $1 AND restaurant_id = $2 AND status <> 'inactive'
             RETURNING id, restaurant_id, name, address, phone, status, created_at, updated_at`,
            [branchId, branch.restaurant_id]);
        if (!rows[0]) throw httpError(404, "Branch not found or already inactive.");
        return rows[0];
    });
}

export async function listTables(firebaseUid, branchId) {
    const client = await pool.connect();
    try {
        await requireBranchManagerOrAdmin(client, firebaseUid, branchId);
        const { rows } = await client.query(
            `SELECT id, branch_id, table_number, capacity, status, qr_code_token, created_at
             FROM restaurant_tables WHERE branch_id = $1 ORDER BY table_number, id`, [branchId]);
        return rows;
    } finally { client.release(); }
}

export async function getTableQrContext(token) {
    const { rows } = await pool.query(
        `SELECT r.id AS restaurant_id, r.name AS restaurant_name,
                r.image_url,
                b.id AS branch_id, b.name AS branch_name, b.address AS branch_address,
                t.id AS table_id, t.table_number, t.capacity
         FROM restaurant_tables t
         JOIN branches b ON b.id = t.branch_id AND b.status = 'active'
         JOIN restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
         WHERE t.qr_code_token = $1 AND t.status <> 'inactive'
         LIMIT 1`, [token]);
    const row = rows[0];
    if (!row) return null;
    return {
        restaurant: { id: row.restaurant_id, name: row.restaurant_name, image_url: row.image_url },
        branch: { id: row.branch_id, name: row.branch_name, address: row.branch_address },
        table: { id: row.table_id, table_number: row.table_number, capacity: row.capacity },
        order_context: { restaurant_id: row.restaurant_id, branch_id: row.branch_id,
            table_id: row.table_id, order_type: "dine_in" }
    };
}

export async function createTable({ firebaseUid, branchId, tableNumber, capacity }) {
    const client = await pool.connect();
    try {
        await requireBranchManagerOrAdmin(client, firebaseUid, branchId, true);
        const { rows } = await client.query(
            `INSERT INTO restaurant_tables (branch_id, table_number, capacity)
             VALUES ($1, $2, $3)
             RETURNING id, branch_id, table_number, capacity, status, qr_code_token, created_at`,
            [branchId, tableNumber, capacity ?? 2]);
        return rows[0];
    } finally { client.release(); }
}

export async function updateTable({ firebaseUid, tableId, changes, deactivate = false }) {
    const client = await pool.connect();
    try {
        const { rows: tableRows } = await client.query(
            "SELECT id, branch_id FROM restaurant_tables WHERE id = $1", [tableId]);
        if (!tableRows[0]) return null;
        await requireBranchManagerOrAdmin(client, firebaseUid, tableRows[0].branch_id, true);
        const { rows } = await client.query(
            `UPDATE restaurant_tables SET
                table_number = COALESCE($2, table_number), capacity = COALESCE($3, capacity),
                status = COALESCE($4, status)
             WHERE id = $1
             RETURNING id, branch_id, table_number, capacity, status, qr_code_token, created_at`,
            [tableId, changes.tableNumber ?? null, changes.capacity ?? null,
                deactivate ? "inactive" : changes.status ?? null]);
        return rows[0] ?? null;
    } finally { client.release(); }
}

export async function addMenuItemToBranch({ firebaseUid, branchId, menuItemId, price, currency, isAvailable }) {
    const client = await pool.connect();
    try {
        const branch = await requireBranchManagerOrAdmin(client, firebaseUid, branchId, true);
        const item = await client.query(
            `SELECT mi.id FROM menu_items mi JOIN categories c ON c.id = mi.category_id
             WHERE mi.id = $1 AND mi.is_active = TRUE AND c.is_active = TRUE AND c.restaurant_id = $2`,
            [menuItemId, branch.restaurant_id]);
        if (!item.rowCount) throw httpError(404, "Active menu item not found in this restaurant.");
        const { rows } = await client.query(
            `INSERT INTO branch_menu_items (branch_id, menu_item_id, price, currency, is_available)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (branch_id, menu_item_id) DO NOTHING
             RETURNING id, branch_id, menu_item_id, price, currency, is_available, updated_at`,
            [branchId, menuItemId, price, currency, isAvailable]);
        if (!rows[0]) throw httpError(409, "Menu item is already assigned to this branch.");
        return rows[0];
    } finally { client.release(); }
}

export async function updateBranchMenuItem({ firebaseUid, branchId, menuItemId, changes }) {
    const client = await pool.connect();
    try {
        await requireBranchManagerOrAdmin(client, firebaseUid, branchId, true);
        const { rows } = await client.query(
            `UPDATE branch_menu_items SET
                price = COALESCE($3, price), is_available = COALESCE($4, is_available),
                currency = COALESCE($5, currency), updated_at = NOW()
             WHERE branch_id = $1 AND menu_item_id = $2
             RETURNING id, branch_id, menu_item_id, price, currency, is_available, updated_at`,
            [branchId, menuItemId, changes.price ?? null, changes.isAvailable ?? null, changes.currency ?? null]);
        return rows[0] ?? null;
    } finally { client.release(); }
}
