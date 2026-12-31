import pool from "../../config/database.js";

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

async function requireRestaurantAdmin(client, firebaseUid, restaurantId) {
    const { rows } = await client.query(
        `SELECT r.id
         FROM restaurants r
         JOIN restaurant_memberships rm ON rm.restaurant_id = r.id
          AND rm.branch_id IS NULL AND rm.role = 'admin' AND rm.status = 'active'
         JOIN users u ON u.id = rm.user_id AND u.firebase_uid = $1
         WHERE r.id = $2 AND r.status = 'active'
         LIMIT 1`,
        [firebaseUid, restaurantId]
    );
    if (!rows[0]) throw httpError(403, "An active restaurant-wide Admin membership is required.");
}

async function requireBranchManagerOrAdmin(client, firebaseUid, branchId, lock = false) {
    const { rows } = await client.query(
        `SELECT b.id, b.restaurant_id, rm.role
         FROM branches b
         JOIN restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
         JOIN restaurant_memberships rm ON rm.restaurant_id = b.restaurant_id AND rm.status = 'active'
          AND ((rm.role = 'admin' AND rm.branch_id IS NULL)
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

export async function listBranches(restaurantId, firebaseUid) {
    const client = await pool.connect();
    try {
        const access = await client.query(
            `SELECT rm.role, rm.branch_id FROM restaurant_memberships rm
             JOIN users u ON u.id = rm.user_id
             JOIN restaurants r ON r.id = rm.restaurant_id AND r.status = 'active'
             WHERE u.firebase_uid = $1 AND rm.restaurant_id = $2 AND rm.status = 'active'
               AND ((rm.role = 'admin' AND rm.branch_id IS NULL)
                 OR (rm.role = 'manager' AND EXISTS (
                     SELECT 1 FROM branches b WHERE b.id = rm.branch_id
                       AND b.restaurant_id = rm.restaurant_id AND b.status = 'active')))
             ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END
             LIMIT 1`, [firebaseUid, restaurantId]);
        if (!access.rowCount) throw httpError(403, "Active Admin or Manager access to this restaurant is required.");
        const membership = access.rows[0];
        const { rows } = await client.query(
            `SELECT id, restaurant_id, name, address, phone, status,
                    aba_qr_image_url, aba_account_name, created_at, updated_at
             FROM branches WHERE restaurant_id = $1
               AND ($2::varchar = 'admin' OR id = $3::uuid)
             ORDER BY name, id`, [restaurantId, membership.role, membership.branch_id]);
        return rows;
    } finally { client.release(); }
}

export async function createBranch({ firebaseUid, restaurantId, name, address, phone, abaQrImageUrl, abaAccountName }) {
    const client = await pool.connect();
    try {
        await requireRestaurantAdmin(client, firebaseUid, restaurantId);
        const { rows } = await client.query(
            `INSERT INTO branches (restaurant_id, name, address, phone, aba_qr_image_url, aba_account_name)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, restaurant_id, name, address, phone, status,
                       aba_qr_image_url, aba_account_name, created_at, updated_at`,
            [restaurantId, name, address, phone ?? null, abaQrImageUrl ?? null, abaAccountName ?? null]
        );
        return rows[0];
    } finally { client.release(); }
}

export async function updateBranch({ firebaseUid, branchId, changes }) {
    const client = await pool.connect();
    try {
        const branch = await requireBranchManagerOrAdmin(client, firebaseUid, branchId, true);
        const { rows } = await client.query(
            `UPDATE branches SET
                name = COALESCE($2, name), address = COALESCE($3, address),
                phone = CASE WHEN $4 THEN $5 ELSE phone END,
                status = COALESCE($6, status),
                aba_qr_image_url = CASE WHEN $7 THEN $8 ELSE aba_qr_image_url END,
                aba_account_name = CASE WHEN $9 THEN $10 ELSE aba_account_name END,
                updated_at = NOW()
             WHERE id = $1 AND restaurant_id = $11
             RETURNING id, restaurant_id, name, address, phone, status,
                       aba_qr_image_url, aba_account_name, created_at, updated_at`,
            [branchId, changes.name ?? null, changes.address ?? null,
                changes.phone !== undefined, changes.phone ?? null, changes.status ?? null,
                changes.abaQrImageUrl !== undefined, changes.abaQrImageUrl ?? null,
                changes.abaAccountName !== undefined, changes.abaAccountName ?? null,
                branch.restaurant_id]
        );
        return rows[0] ?? null;
    } finally { client.release(); }
}

export async function deactivateBranch(firebaseUid, branchId) {
    const client = await pool.connect();
    try {
        await requireBranchManagerOrAdmin(client, firebaseUid, branchId, true);
        const { rows } = await client.query(
            `UPDATE branches SET status = 'inactive', updated_at = NOW()
             WHERE id = $1 AND status <> 'inactive'
             RETURNING id, restaurant_id, name, address, phone, status,
                       aba_qr_image_url, aba_account_name, created_at, updated_at`, [branchId]);
        return rows[0] ?? null;
    } finally { client.release(); }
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
                b.id AS branch_id, b.name AS branch_name, b.address AS branch_address,
                b.aba_qr_image_url, b.aba_account_name,
                t.id AS table_id, t.table_number, t.capacity
         FROM restaurant_tables t
         JOIN branches b ON b.id = t.branch_id AND b.status = 'active'
         JOIN restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
         WHERE t.qr_code_token = $1 AND t.status <> 'inactive'
         LIMIT 1`, [token]);
    const row = rows[0];
    if (!row) return null;
    return {
        restaurant: { id: row.restaurant_id, name: row.restaurant_name },
        branch: { id: row.branch_id, name: row.branch_name, address: row.branch_address,
            aba_qr_image_url: row.aba_qr_image_url, aba_account_name: row.aba_account_name },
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
