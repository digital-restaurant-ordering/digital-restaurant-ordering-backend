import { randomUUID } from "node:crypto";
import pool from "../../config/database.js";
import { createBranchStaffNotifications, notifyOrderCustomer } from "../notifications/notification.service.js";

function toCents(value) {
    const [whole, fraction = ""] = String(value).split(".");
    return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
}

function fromCents(value) {
    return (Number(value) / 100).toFixed(2);
}

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

const NEXT_STATUSES = {
    placed: new Set(["accepted", "canceled"]),
    accepted: new Set(["preparing", "canceled"]),
    preparing: new Set(["ready", "canceled"]),
    ready: new Set(["completed", "canceled"]),
    completed: new Set(),
    canceled: new Set(),
    refunded: new Set()
};

const STATUS_ROLES = {
    accepted: new Set(["admin", "manager", "cashier", "server"]),
    preparing: new Set(["admin", "manager", "cook"]),
    ready: new Set(["admin", "manager", "cook"]),
    completed: new Set(["admin", "manager", "cashier", "server"]),
    canceled: new Set(["admin", "manager", "cashier"])
};

export async function transitionOrder({ orderId, firebaseUid, nextStatus, note }) {
    const client = await pool.connect();
    let transactionStarted = false;
    let releaseError;
    try {
        await client.query("BEGIN");
        transactionStarted = true;

        const orderResult = await client.query(
            "SELECT id, branch_id, user_id, status FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
        if (!orderResult.rowCount) throw httpError(404, "Order not found.");
        const order = orderResult.rows[0];
        if (!NEXT_STATUSES[order.status]?.has(nextStatus)) {
            throw httpError(409, `Order cannot move from ${order.status} to ${nextStatus}.`);
        }
        if (nextStatus === "accepted") {
            const paymentResult = await client.query(
                "SELECT 1 FROM payments WHERE order_id = $1 AND status = 'paid' LIMIT 1",
                [orderId]);
            if (!paymentResult.rowCount) {
                throw httpError(409, "An order can be accepted only after a payment has been confirmed.");
            }
        }

        let membership;
        if (nextStatus === "canceled" && order.status === "placed") {
            const ownerResult = await client.query(
                `SELECT u.id AS user_id
                 FROM users u
                 WHERE u.firebase_uid = $1 AND u.id = $2
                 FOR SHARE`,
                [firebaseUid, order.user_id]
            );
            if (ownerResult.rows[0]) membership = { user_id: ownerResult.rows[0].user_id, role: "customer" };
        }

        const membershipResult = membership ? { rows: [] } : await client.query(
            `SELECT u.id AS user_id, rm.role
             FROM restaurant_memberships rm
             JOIN users u ON u.id = rm.user_id
             JOIN branches b ON b.restaurant_id = rm.restaurant_id
             JOIN restaurants r ON r.id = b.restaurant_id
             WHERE u.firebase_uid = $1 AND b.id = $2
               AND b.status = 'active'
               AND r.status = 'active'
               AND rm.status = 'active'
               AND (
                    (rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
                    OR (rm.role IN ('manager', 'cook', 'server', 'cashier') AND rm.branch_id = b.id)
               )
             FOR SHARE OF rm`,
            [firebaseUid, order.branch_id]
        );
        membership ??= membershipResult.rows.find(({ role }) => STATUS_ROLES[nextStatus]?.has(role));
        if (!membership) throw httpError(403, "Active staff membership with permission to change this order is required.");

        const updateResult = await client.query(
            `UPDATE orders SET status = $2, updated_at = NOW()
             WHERE id = $1 AND status = $3
             RETURNING id, branch_id, order_number, order_type, status, currency, total, updated_at`,
            [orderId, nextStatus, order.status]
        );
        if (!updateResult.rowCount) throw httpError(409, "Order status changed; reload and try again.");
        await client.query(
            "INSERT INTO order_history (order_id, changed_by, status, note) VALUES ($1, $2, $3, $4)",
            [orderId, membership.user_id, nextStatus, note]
        );
        const notifications = order.user_id ? await notifyOrderCustomer(client, {
            userId: order.user_id, restaurantId: null, branchId: null,
            orderId: order.id, orderNumber: updateResult.rows[0].order_number, status: nextStatus,
            extraData: { branch_id: order.branch_id },
            type: `order.${nextStatus}`, title: `Order ${updateResult.rows[0].order_number} ${nextStatus}`,
            message: `Your order is now ${nextStatus}.`, eventKey: `order:${order.id}:status:${nextStatus}`
        }) : [];
        await client.query("COMMIT");
        transactionStarted = false;
        return { ...updateResult.rows[0], notifications };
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

export async function authorizeBranchDashboard(firebaseUid, branchId, restaurantId = null) {
    const { rows } = await pool.query(
        `SELECT b.id, b.restaurant_id, b.name
         FROM restaurant_memberships rm
         JOIN users u ON u.id = rm.user_id
         JOIN branches b ON b.restaurant_id = rm.restaurant_id
         JOIN restaurants r ON r.id = b.restaurant_id
         WHERE u.firebase_uid = $1
           AND b.id = $2
           AND b.status = 'active'
           AND r.status = 'active'
           AND rm.status = 'active'
           AND ($3::uuid IS NULL OR b.restaurant_id = $3)
           AND (
                (rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
                OR (rm.role = 'manager' AND rm.branch_id = b.id)
           )
         LIMIT 1`,
        [firebaseUid, branchId, restaurantId]
    );
    return rows[0] ?? null;
}


export async function getBranchDashboardSummary({
    firebaseUid,
    branchId,
    restaurantId = null
}) {
    // Verify Admin or assigned Manager access to this branch.
    const branch = await authorizeBranchDashboard(
        firebaseUid,
        branchId,
        restaurantId
    );

    if (!branch) {
        throw httpError(
            403,
            "An active Admin or assigned Manager membership is required for this branch."
        );
    }

    // Load branch-specific dashboard metrics.
    const [statusResult, salesResult, recentResult] = await Promise.all([
        pool.query(
            `SELECT o.status, COUNT(*)::int AS count
             FROM orders o
             WHERE o.branch_id = $1
             GROUP BY o.status
             ORDER BY o.status`,
            [branch.id]
        ),

        pool.query(
            `SELECT p.currency,
                    COUNT(*)::int AS paid_payment_count,
                    COALESCE(SUM(p.amount), 0)::text AS gross_paid_revenue
             FROM payments p
             JOIN orders o ON o.id = p.order_id
             WHERE o.branch_id = $1
               AND p.status = 'paid'
             GROUP BY p.currency
             ORDER BY p.currency`,
            [branch.id]
        ),

        pool.query(
            `SELECT o.id, o.branch_id, o.order_number,
                    o.order_type, o.status, o.currency, o.total,
                    u.full_name AS customer_name, o.created_at
             FROM orders o
             JOIN users u ON u.id = o.user_id
             WHERE o.branch_id = $1
             ORDER BY o.created_at DESC, o.id DESC
             LIMIT 5`,
            [branch.id]
        )
    ]);

    const ordersByStatus = statusResult.rows;

    const totalOrders = ordersByStatus.reduce(
        (sum, row) => sum + Number(row.count),
        0
    );

    return {
        branch,
        summary: {
            period: {
                scope: "all_time",
                from: null,
                to: null
            },
            total_orders: totalOrders,
            orders_by_status: ordersByStatus,
            sales_by_currency: salesResult.rows,
            recent_orders: recentResult.rows
        }
    };
}

export async function listBranchOrders({ firebaseUid, branchId, restaurantId = null, status = null, limit = 20, offset = 0 }) {
    const branch = await authorizeBranchDashboard(firebaseUid, branchId, restaurantId);
    if (!branch) {
        throw httpError(403, "An active Admin or assigned Manager membership is required for this branch.");
    }

    const [ordersResult, countResult] = await Promise.all([
        pool.query(
            `SELECT o.id, o.branch_id, o.table_id, o.order_number, o.order_type,
                    o.status, o.currency, o.subtotal, o.tax_amount, o.service_charge,
                    o.discount_amount, o.total, u.full_name AS customer_name,
                    o.created_at, o.updated_at
             FROM orders o
             JOIN users u ON u.id = o.user_id
             WHERE o.branch_id = $1
               AND ($2::varchar IS NULL OR o.status = $2)
             ORDER BY o.created_at DESC, o.id DESC
             LIMIT $3 OFFSET $4`,
            [branch.id, status, limit, offset]
        ),
        pool.query(
            `SELECT COUNT(*)::int AS total
             FROM orders o
             WHERE o.branch_id = $1
               AND ($2::varchar IS NULL OR o.status = $2)`,
            [branch.id, status]
        )
    ]);

    return {
        branch,
        orders: ordersResult.rows,
        total: countResult.rows[0]?.total ?? 0
    };
}

// Kitchen users need a live, branch-scoped view of orders that are currently
// actionable. Keep this authorization separate from the manager dashboard.
export async function listKitchenOrders({ firebaseUid, branchId, limit = 100, offset = 0 }) {
    const { rows: branchRows } = await pool.query(
        `SELECT b.id, b.restaurant_id, b.name
         FROM restaurant_memberships rm
         JOIN users u ON u.id = rm.user_id
         JOIN branches b ON b.restaurant_id = rm.restaurant_id
         JOIN restaurants r ON r.id = b.restaurant_id
         WHERE u.firebase_uid = $1 AND b.id = $2
           AND b.status = 'active' AND r.status = 'active'
           AND rm.status = 'active'
           AND ((rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
                OR (rm.role IN ('manager', 'cook') AND rm.branch_id = b.id))
         LIMIT 1`,
        [firebaseUid, branchId]
    );
    const branch = branchRows[0];
    if (!branch) throw httpError(403, "Active cook, branch manager, or restaurant Admin access is required for this branch.");

    const { rows } = await pool.query(
        `SELECT o.id, o.branch_id, o.order_number, o.order_type, o.status,
                o.customer_note, o.created_at, o.updated_at,
                t.table_number,
                GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - o.created_at))))::int AS waiting_seconds,
                COALESCE(json_agg(json_build_object(
                    'id', oi.id, 'menu_item_id', oi.menu_item_id,
                    'item_name', oi.item_name, 'quantity', oi.quantity,
                    'preparation_status', oi.preparation_status,
                    'special_instructions', oi.special_instructions,
                    'kitchen_station_id', oi.kitchen_station_id
                ) ORDER BY oi.created_at, oi.id) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
         FROM orders o
         LEFT JOIN restaurant_tables t ON t.id = o.table_id
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE o.branch_id = $1 AND o.status IN ('accepted', 'preparing', 'ready')
         GROUP BY o.id, t.table_number
         ORDER BY o.created_at ASC, o.id ASC
         LIMIT $2 OFFSET $3`,
        [branch.id, limit, offset]
    );
    return { branch, orders: rows };
}


export async function getRestaurantDashboardSummary({ firebaseUid, restaurantId }) {
    // Only an active restaurant-wide Admin can access this summary.
    const authorizationResult = await pool.query(
        `SELECT r.id, r.name, r.image_url
         FROM restaurant_memberships rm
         JOIN users u ON u.id = rm.user_id
         JOIN restaurants r ON r.id = rm.restaurant_id
         WHERE u.firebase_uid = $1
           AND r.id = $2
           AND r.status = 'active'
           AND rm.status = 'active'
           AND rm.role = 'admin'
           AND rm.branch_id IS NULL
         LIMIT 1`,
        [firebaseUid, restaurantId]
    );

    const restaurant = authorizationResult.rows[0];

    if (!restaurant) {
        throw httpError(
            403,
            "An active restaurant-wide Admin membership is required for this restaurant."
        );
    }

    // Aggregate orders across every branch belonging to this restaurant.
    const [statusResult, salesResult, recentResult] = await Promise.all([
        pool.query(
            `SELECT o.status, COUNT(*)::int AS count
             FROM orders o
             JOIN branches b ON b.id = o.branch_id
             WHERE b.restaurant_id = $1
               AND b.status = 'active'
             GROUP BY o.status
             ORDER BY o.status`,
            [restaurant.id]
        ),

        pool.query(
            `SELECT p.currency,
                    COUNT(*)::int AS paid_payment_count,
                    COALESCE(SUM(p.amount), 0)::text AS gross_paid_revenue
             FROM payments p
             JOIN orders o ON o.id = p.order_id
             JOIN branches b ON b.id = o.branch_id
             WHERE b.restaurant_id = $1
               AND b.status = 'active'
               AND p.status = 'paid'
             GROUP BY p.currency
             ORDER BY p.currency`,
            [restaurant.id]
        ),

        pool.query(
            `SELECT o.id, o.branch_id, b.name AS branch_name,
                    o.order_number, o.order_type, o.status,
                    o.currency, o.total,
                    u.full_name AS customer_name, o.created_at
             FROM orders o
             JOIN branches b ON b.id = o.branch_id
             JOIN users u ON u.id = o.user_id
             WHERE b.restaurant_id = $1
               AND b.status = 'active'
             ORDER BY o.created_at DESC, o.id DESC
             LIMIT 5`,
            [restaurant.id]
        )
    ]);

    const ordersByStatus = statusResult.rows;
    const totalOrders = ordersByStatus.reduce(
        (sum, row) => sum + Number(row.count),
        0
    );

    return {
        restaurant,
        summary: {
            period: { scope: "all_time", from: null, to: null },
            total_orders: totalOrders,
            orders_by_status: ordersByStatus,
            sales_by_currency: salesResult.rows,
            recent_orders: recentResult.rows
        }
    };
}


export async function getBranchOrderDetails({ firebaseUid, branchId, orderId, restaurantId = null }) {
    const branch = await authorizeBranchDashboard(firebaseUid, branchId, restaurantId);
    if (!branch) {
        throw httpError(403, "An active Admin or assigned Manager membership is required for this branch.");
    }

    const { rows } = await pool.query(
        `SELECT o.id, o.branch_id, o.table_id, o.order_number, o.order_type,
                o.status, o.currency, o.subtotal, o.tax_amount, o.service_charge,
                o.discount_amount, o.total, o.customer_note, o.created_at, o.updated_at,
                u.id AS customer_id, u.full_name AS customer_full_name
         FROM orders o
         JOIN users u ON u.id = o.user_id
         WHERE o.id = $1 AND o.branch_id = $2
         LIMIT 1`,
        [orderId, branch.id]
    );
    if (!rows[0]) return null;

    const row = rows[0];
    const itemsResult = await pool.query(
        `SELECT id, menu_item_id, kitchen_station_id, item_name, unit_price,
                quantity, line_total, preparation_status, special_instructions, created_at
         FROM order_items
         WHERE order_id = $1
         ORDER BY created_at, id`,
        [orderId]
    );
    const items = itemsResult.rows;

    if (items.length) {
        const modifiersResult = await pool.query(
            `SELECT oim.order_item_id, oim.modifier_id, oim.modifier_name,
                    oim.additional_price
             FROM order_item_modifiers oim
             JOIN order_items oi ON oi.id = oim.order_item_id
             WHERE oi.order_id = $1
             ORDER BY oim.order_item_id, oim.id`,
            [orderId]
        );
        const modifiersByItem = new Map();
        for (const modifier of modifiersResult.rows) {
            const selected = modifiersByItem.get(modifier.order_item_id) ?? [];
            selected.push({
                id: modifier.modifier_id,
                name: modifier.modifier_name,
                additional_price: modifier.additional_price
            });
            modifiersByItem.set(modifier.order_item_id, selected);
        }
        for (const item of items) {
            item.modifiers = modifiersByItem.get(item.id) ?? [];
        }
    }

    return {
        branch,
        order: {
            id: row.id,
            branch_id: row.branch_id,
            table_id: row.table_id,
            order_number: row.order_number,
            order_type: row.order_type,
            status: row.status,
            currency: row.currency,
            subtotal: row.subtotal,
            tax_amount: row.tax_amount,
            service_charge: row.service_charge,
            discount_amount: row.discount_amount,
            total: row.total,
            customer_note: row.customer_note,
            created_at: row.created_at,
            updated_at: row.updated_at
        },
        customer: {
            id: row.customer_id,
            full_name: row.customer_full_name
        },
        items
    };
}

export async function listMyOrders(firebaseUid, limit, offset) {
    const { rows } = await pool.query(
        `SELECT o.id, o.branch_id, b.name AS branch_name, o.order_number,
                o.order_type, o.status, o.currency, o.subtotal, o.tax_amount,
                o.service_charge, o.discount_amount, o.total, o.created_at
         FROM orders o
         JOIN users u ON u.id = o.user_id
         JOIN branches b ON b.id = o.branch_id
         WHERE u.firebase_uid = $1
         ORDER BY o.created_at DESC, o.id DESC
         LIMIT $2 OFFSET $3`,
        [firebaseUid, limit, offset]
    );
    return rows;
}

export async function getMyOrder(firebaseUid, orderId) {
    const { rows } = await pool.query(
        `SELECT o.id, o.branch_id, b.name AS branch_name, o.order_number,
                o.order_type, o.status, o.currency, o.subtotal, o.tax_amount,
                o.service_charge, o.discount_amount, o.total, o.delivery_address,
                o.customer_note, o.created_at, o.updated_at
         FROM orders o
         JOIN users u ON u.id = o.user_id
         JOIN branches b ON b.id = o.branch_id
         WHERE u.firebase_uid = $1 AND o.id = $2`,
        [firebaseUid, orderId]
    );
    if (!rows[0]) return null;

    const order = rows[0];
    const paymentResult = await pool.query(
        `SELECT id, amount, currency, payment_method, status, transaction_reference,
                verification_method, verification_note, paid_at, refund_reason,
                refunded_by, refunded_at, created_at
         FROM payments WHERE order_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [orderId]
    );
    const itemsResult = await pool.query(
        `SELECT id, menu_item_id, kitchen_station_id, item_name, unit_price,
                quantity, line_total, preparation_status, special_instructions, created_at
         FROM order_items
         WHERE order_id = $1
         ORDER BY created_at, id`,
        [orderId]
    );
    const items = itemsResult.rows;
    if (items.length) {
        const modifiersResult = await pool.query(
            `SELECT oim.order_item_id, oim.modifier_id, oim.modifier_name,
                    oim.additional_price
             FROM order_item_modifiers oim
             JOIN order_items oi ON oi.id = oim.order_item_id
             WHERE oi.order_id = $1
             ORDER BY oim.order_item_id, oim.id`,
            [orderId]
        );
        const modifiersByItem = new Map();
        for (const modifier of modifiersResult.rows) {
            const selected = modifiersByItem.get(modifier.order_item_id) ?? [];
            selected.push({ id: modifier.modifier_id, name: modifier.modifier_name,
                additional_price: modifier.additional_price });
            modifiersByItem.set(modifier.order_item_id, selected);
        }
        for (const item of items) item.modifiers = modifiersByItem.get(item.id) ?? [];
    }
    return { ...order, items, payment: paymentResult.rows[0] ?? null,
        payment_status: paymentResult.rows[0]?.status ?? null };
}

export async function createOrder({ firebaseUid, branchId, orderType, tableId, tableQrToken = null,
    deliveryAddress, customerNote, items }) {
    const client = await pool.connect();
    let transactionStarted = false;
    let releaseError;
    try {
        await client.query("BEGIN");
        transactionStarted = true;

        const userResult = await client.query(
            "SELECT id FROM users WHERE firebase_uid = $1 FOR SHARE", [firebaseUid]);
        if (!userResult.rowCount) throw httpError(404, "User profile not found. Synchronize your profile before ordering.");
        const userId = userResult.rows[0].id;

        let effectiveBranchId = branchId;
        let effectiveTableId = tableId;
        if (tableQrToken) {
            const tableResult = await client.query(
                `SELECT t.id, t.branch_id
                 FROM restaurant_tables t
                 JOIN branches b ON b.id = t.branch_id AND b.status = 'active'
                 JOIN restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
                 WHERE t.qr_code_token = $1 AND t.status <> 'inactive'
                 FOR SHARE OF t, b, r`,
                [tableQrToken]);
            if (!tableResult.rowCount) throw httpError(400, "Table QR code is invalid or inactive.");
            const qrTable = tableResult.rows[0];
            if (effectiveBranchId && effectiveBranchId !== qrTable.branch_id) {
                throw httpError(400, "branch_id does not match the scanned table QR code.");
            }
            effectiveBranchId = qrTable.branch_id;
            effectiveTableId = qrTable.id;
        }

        const branchResult = await client.query(
            `SELECT b.id, b.restaurant_id FROM branches b
             JOIN restaurants r ON r.id = b.restaurant_id
             WHERE b.id = $1 AND b.status = 'active' AND r.status = 'active'
            FOR SHARE OF b, r`, [effectiveBranchId]);
        if (!branchResult.rowCount) throw httpError(404, "Active branch not found.");

        if (effectiveTableId && !tableQrToken) {
            const tableResult = await client.query(
                "SELECT id FROM restaurant_tables WHERE id = $1 AND branch_id = $2 AND status <> 'inactive' FOR SHARE",
                [effectiveTableId, effectiveBranchId]);
            if (!tableResult.rowCount) throw httpError(400, "Table is unavailable or does not belong to this branch.");
        }

        const menuResult = await client.query(
            `SELECT mi.id AS menu_item_id, mi.name AS item_name, bmi.price AS unit_price,
                    bmi.currency, bmi.is_available
             FROM menu_items mi
             JOIN categories c ON c.id = mi.category_id AND c.is_active = TRUE
             JOIN branches b ON b.id = $1 AND b.restaurant_id = c.restaurant_id AND b.status = 'active'
             JOIN branch_menu_items bmi ON bmi.menu_item_id = mi.id AND bmi.branch_id = $1
             WHERE mi.id = ANY($2::uuid[]) AND mi.is_active = TRUE
             FOR SHARE OF mi, c, bmi`, [effectiveBranchId, items.map((item) => item.menu_item_id)]);
        if (menuResult.rowCount !== items.length || menuResult.rows.some((row) => !row.is_available)) {
            throw httpError(400, "One or more menu items are unavailable at this branch.");
        }

        const itemsById = new Map(menuResult.rows.map((row) => [row.menu_item_id, row]));
        const currency = menuResult.rows[0].currency.trim();
        if (menuResult.rows.some((row) => row.currency.trim() !== currency)) {
            throw httpError(400, "All items in an order must use the same currency.");
        }

        const modifierIds = items.flatMap((item) => item.modifier_ids ?? []);
        const modifiersByItem = new Map();
        if (modifierIds.length) {
            const modifierResult = await client.query(
                `SELECT m.id, m.menu_item_id, m.name, m.additional_price, m.currency
                 FROM modifiers m
                 WHERE m.id = ANY($1::uuid[]) AND m.is_available = TRUE
                 FOR SHARE OF m`, [modifierIds]);
            if (modifierResult.rowCount !== modifierIds.length) {
                throw httpError(400, "One or more selected modifiers are unavailable.");
            }
            for (const modifier of modifierResult.rows) {
                if (modifier.currency.trim() !== currency) throw httpError(400, "Modifier currency must match the order currency.");
                const list = modifiersByItem.get(modifier.menu_item_id) ?? [];
                list.push(modifier);
                modifiersByItem.set(modifier.menu_item_id, list);
            }
            for (const item of items) {
                const selected = modifiersByItem.get(item.menu_item_id) ?? [];
                if (selected.length !== (item.modifier_ids ?? []).length) {
                    throw httpError(400, "A selected modifier does not belong to its menu item.");
                }
            }
        }

        const orderIdNumber = randomUUID().replaceAll("-", "").toUpperCase();
        const orderResult = await client.query(
            `INSERT INTO orders (branch_id, user_id, table_id, order_number, order_type, currency,
                subtotal, tax_amount, service_charge, discount_amount, total, delivery_address, customer_note)
             VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, 0, 0, $7, $8)
             RETURNING id, branch_id, order_number, status, order_type, currency`,
            [effectiveBranchId, userId, effectiveTableId, `ORD-${orderIdNumber}`, orderType, currency, deliveryAddress, customerNote]);
        const order = orderResult.rows[0];
        let subtotalCents = 0n;
        const createdItems = [];

        for (const requested of items) {
            const catalogItem = itemsById.get(requested.menu_item_id);
            const selectedModifiers = modifiersByItem.get(requested.menu_item_id) ?? [];
            const unitCents = toCents(catalogItem.unit_price);
            const modifierCents = selectedModifiers.reduce((sum, modifier) => sum + toCents(modifier.additional_price), 0n);
            const lineCents = (unitCents + modifierCents) * BigInt(requested.quantity);
            subtotalCents += lineCents;
            const insertedItem = await client.query(
                `INSERT INTO order_items (order_id, menu_item_id, item_name, unit_price, quantity, line_total, special_instructions)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING id, item_name, unit_price, quantity, line_total`,
                [order.id, catalogItem.menu_item_id, catalogItem.item_name, catalogItem.unit_price,
                    requested.quantity, fromCents(lineCents), requested.special_instructions ?? null]);
            const createdItem = insertedItem.rows[0];
            createdItems.push(createdItem);
            for (const modifier of selectedModifiers) {
                await client.query(
                    `INSERT INTO order_item_modifiers (order_item_id, modifier_id, modifier_name, additional_price)
                     VALUES ($1, $2, $3, $4)`,
                    [createdItem.id, modifier.id, modifier.name, modifier.additional_price]);
            }
        }

        const total = fromCents(subtotalCents);
        const totalsResult = await client.query(
            `UPDATE orders SET subtotal = $2, total = $2, updated_at = NOW()
             WHERE id = $1
             RETURNING subtotal, tax_amount, service_charge, discount_amount, total`,
            [order.id, total]);
        await client.query(
            "INSERT INTO order_history (order_id, changed_by, status, note) VALUES ($1, $2, 'placed', $3)",
            [order.id, userId, "Customer placed order"]);
        const notifications = await createBranchStaffNotifications(client, {
            restaurantId: branchResult.rows[0].restaurant_id, branchId: effectiveBranchId,
            type: "order.created", title: `New order ${order.order_number}`,
            message: `A new ${orderType.replaceAll("_", " ")} order was placed.`,
            data: { order_id: order.id, order_number: order.order_number, status: "placed" },
            eventKey: `order:${order.id}:created`, roles: ["admin", "manager", "cook", "server", "cashier"]
        });
        await client.query("COMMIT");
        transactionStarted = false;

        // TEMPORARY: remove after payment identity diagnosis.
        console.info("[payment-identity-diagnostic] order-created", {
            orderId: order.id,
            firebaseUid,
            databaseUserId: userId
        });

        return { ...order, ...totalsResult.rows[0], items: createdItems, notifications };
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
