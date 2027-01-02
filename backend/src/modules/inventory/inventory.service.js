import pool from "../../config/database.js";
import { createBranchStaffNotifications, createNotification } from "../notifications/notification.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

function requireUuid(value, label) {
    if (!UUID.test(value ?? "")) throw httpError(400, `${label} must be a valid UUID.`);
}

function requirePositiveQuantity(value, label = "quantity", allowZero = false) {
    const text = String(value ?? "");
    if (!/^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/.test(text)
        || (!allowZero && Number(text) <= 0)
        || (allowZero && Number(text) < 0)
        || !Number.isFinite(Number(text))) {
        throw httpError(400, `${label} must be ${allowZero ? "a non-negative" : "a positive"} number with at most 3 decimal places.`);
    }
}


async function requireBranchAccess(client, firebaseUid, branchId, roles) {
    requireUuid(branchId, "branch_id");
    const result = await client.query(
        `SELECT b.id, b.restaurant_id, b.name, u.id AS user_id, rm.role
         FROM branches b
         JOIN restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
         JOIN restaurant_memberships rm
           ON rm.restaurant_id = b.restaurant_id
          AND rm.status = 'active'
          AND (
                (rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
                OR (rm.role = ANY($3::varchar[]) AND rm.role <> 'admin' AND rm.branch_id = b.id)
          )
         JOIN users u ON u.id = rm.user_id AND u.firebase_uid = $1
         WHERE b.id = $2 AND b.status = 'active'
         ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END
         LIMIT 1`,
        [firebaseUid, branchId, roles]
    );
    if (!result.rowCount) {
        throw httpError(403, "Active restaurant-wide Admin or an authorized branch membership is required.");
    }
    return result.rows[0];
}

async function requireRestaurantAccess(client, firebaseUid, restaurantId, roles = ["manager"], adminOnly = false) {
    requireUuid(restaurantId, "restaurant_id");
    const result = await client.query(
        `SELECT r.id, u.id AS user_id, rm.role
         FROM restaurants r
         JOIN restaurant_memberships rm
           ON rm.restaurant_id = r.id AND rm.status = 'active'
          AND (
                (rm.role = 'admin' AND rm.branch_id IS NULL)
                OR (rm.role = ANY($3::varchar[]) AND rm.role <> 'admin'
                    AND $4::boolean = FALSE
                    AND rm.branch_id IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM branches b
                        WHERE b.id = rm.branch_id
                          AND b.restaurant_id = r.id
                          AND b.status = 'active'
                    ))
          )
         JOIN users u ON u.id = rm.user_id AND u.firebase_uid = $1
         WHERE r.id = $2 AND r.status = 'active'
         ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END
         LIMIT 1`,
        [firebaseUid, restaurantId, roles, adminOnly]
    );
    if (!result.rowCount) throw httpError(403, adminOnly
        ? "An active restaurant-wide Admin membership is required to change shared ingredients and recipes."
        : "Active Admin or Manager membership in this restaurant is required.");
    return result.rows[0];
}

async function withTransaction(work) {
    const client = await pool.connect();
    let started = false;
    let releaseError;
    try {
        await client.query("BEGIN");
        started = true;
        const result = await work(client);
        await client.query("COMMIT");
        started = false;
        return result;
    } catch (error) {
        if (started) {
            try { await client.query("ROLLBACK"); }
            catch (rollbackError) { releaseError = rollbackError; }
        }
        throw error;
    } finally {
        client.release(releaseError);
    }
}

export async function listIngredients({ firebaseUid, restaurantId }) {
    return withTransaction(async (client) => {
        await requireRestaurantAccess(client, firebaseUid, restaurantId, ["manager"]);
        const result = await client.query(
            `SELECT g.id, g.restaurant_id, g.name, g.unit, g.is_active, g.created_at
             FROM ingredients g
             WHERE g.restaurant_id = $1
             ORDER BY g.name, g.id`,
            [restaurantId]
        );
        return result.rows;
    });
}

export async function createIngredient({ firebaseUid, restaurantId, name, unit }) {
    return withTransaction(async (client) => {
        await requireRestaurantAccess(client, firebaseUid, restaurantId, ["manager"], true);
        const result = await client.query(
            `INSERT INTO ingredients (restaurant_id, name, unit)
             VALUES ($1, $2, $3)
             RETURNING id, restaurant_id, name, unit, is_active, created_at`,
            [restaurantId, name, unit]
        );
        return result.rows[0];
    });
}

export async function updateIngredient({ firebaseUid, ingredientId, name, unit, isActive }) {
    requireUuid(ingredientId, "ingredient_id");
    return withTransaction(async (client) => {
        const found = await client.query(
            `SELECT g.id, g.restaurant_id FROM ingredients g
             WHERE g.id = $1 FOR UPDATE`,
            [ingredientId]
        );
        if (!found.rowCount) throw httpError(404, "Ingredient not found.");
        await requireRestaurantAccess(client, firebaseUid, found.rows[0].restaurant_id, ["manager"], true);
        const result = await client.query(
            `UPDATE ingredients
             SET name = COALESCE($2, name),
                 unit = COALESCE($3, unit),
                 is_active = COALESCE($4, is_active)
             WHERE id = $1
             RETURNING id, restaurant_id, name, unit, is_active, created_at`,
            [ingredientId, name ?? null, unit ?? null, isActive ?? null]
        );
        return result.rows[0];
    });
}

export async function listBranchInventory({ firebaseUid, branchId }) {
    return withTransaction(async (client) => {
        const branch = await requireBranchAccess(client, firebaseUid, branchId, ["manager", "cook"]);
        const result = await client.query(
            `SELECT i.id, i.branch_id, i.ingredient_id, g.name AS ingredient_name,
                    g.unit, i.quantity, i.low_stock_threshold,
                    (i.quantity <= i.low_stock_threshold) AS is_low_stock,
                    i.updated_at
             FROM inventory i
             JOIN ingredients g ON g.id = i.ingredient_id
             WHERE i.branch_id = $1
             ORDER BY g.name, i.id`,
            [branchId]
        );
        return { branch: { id: branch.id, restaurant_id: branch.restaurant_id, name: branch.name }, inventory: result.rows };
    });
}

export async function createBranchInventory({ firebaseUid, branchId, ingredientId, lowStockThreshold = "0" }) {
    requireUuid(ingredientId, "ingredient_id");
    requirePositiveQuantity(lowStockThreshold, "low_stock_threshold", true);
    return withTransaction(async (client) => {
        const branch = await requireBranchAccess(client, firebaseUid, branchId, ["manager"]);
        const ingredient = await client.query(
            "SELECT id FROM ingredients WHERE id = $1 AND restaurant_id = $2 AND is_active = TRUE FOR SHARE",
            [ingredientId, branch.restaurant_id]
        );
        if (!ingredient.rowCount) throw httpError(400, "Ingredient must be active and belong to the branch's restaurant.");
        try {
            const result = await client.query(
                `INSERT INTO inventory (branch_id, ingredient_id, quantity, low_stock_threshold)
                 VALUES ($1, $2, 0, $3)
                 RETURNING id, branch_id, ingredient_id, quantity, low_stock_threshold, updated_at`,
                [branchId, ingredientId, lowStockThreshold]
            );
            return result.rows[0];
        } catch (error) {
            if (error.code === "23505") throw httpError(409, "Inventory already exists for this branch and ingredient.");
            throw error;
        }
    });
}

export async function updateLowStockThreshold({ firebaseUid, branchId, inventoryId, threshold }) {
    requireUuid(inventoryId, "inventory_id");
    requirePositiveQuantity(threshold, "low_stock_threshold", true);
    return withTransaction(async (client) => {
        await requireBranchAccess(client, firebaseUid, branchId, ["manager"]);
        const result = await client.query(
            `UPDATE inventory
             SET low_stock_threshold = $3, updated_at = NOW()
             WHERE id = $1 AND branch_id = $2
             RETURNING id, branch_id, ingredient_id, quantity, low_stock_threshold, updated_at`,
            [inventoryId, branchId, threshold]
        );
        if (!result.rowCount) throw httpError(404, "Inventory item not found in this branch.");
        return result.rows[0];
    });
}

export async function recordStockMovement({ firebaseUid, branchId, inventoryId, idempotencyKey,
    transactionType, quantity, note }) {
    requireUuid(inventoryId, "inventory_id");
    requireUuid(idempotencyKey, "idempotency_key");
    requirePositiveQuantity(quantity);
    const allowed = new Set(["stock_in", "stock_out", "adjustment_in", "adjustment_out", "branch_spoilage"]);
    if (!allowed.has(transactionType)) throw httpError(400, "Unsupported inventory movement type.");
    return withTransaction(async (client) => {
        const branch = await requireBranchAccess(client, firebaseUid, branchId, ["manager"]);
        const actorId = branch.user_id;
        const inventoryResult = await client.query(
            "SELECT id FROM inventory WHERE id = $1 AND branch_id = $2 FOR SHARE",
            [inventoryId, branchId]
        );
        if (!inventoryResult.rowCount) throw httpError(404, "Inventory item not found in this branch.");
        const result = await client.query(
            `SELECT public.record_inventory_movement(
                $1::uuid, $2::uuid, $3::varchar, $4::numeric, $5::uuid, $6::text
             ) AS transaction_id`,
            [idempotencyKey, inventoryId, transactionType, quantity, actorId, note ?? null]
        );
        return { transaction_id: result.rows[0].transaction_id };
    });
}

export async function listInventoryTransactions({ firebaseUid, branchId, inventoryId, limit = 50, offset = 0 }) {
    if (inventoryId) requireUuid(inventoryId, "inventory_id");
    return withTransaction(async (client) => {
        await requireBranchAccess(client, firebaseUid, branchId, ["manager", "cook"]);
        const result = await client.query(
            `SELECT t.id, t.inventory_id, i.ingredient_id, g.name AS ingredient_name,
                    t.transaction_type, t.quantity, t.note, t.created_by, t.created_at
             FROM inventory_transactions t
             JOIN inventory i ON i.id = t.inventory_id
             JOIN ingredients g ON g.id = i.ingredient_id
             WHERE i.branch_id = $1
               AND ($2::uuid IS NULL OR t.inventory_id = $2)
             ORDER BY t.created_at DESC, t.id DESC
             LIMIT $3 OFFSET $4`,
            [branchId, inventoryId ?? null, limit, offset]
        );
        return result.rows;
    });
}

export async function listRecipes({ firebaseUid, restaurantId, menuItemId = null }) {
    if (menuItemId) requireUuid(menuItemId, "menu_item_id");
    return withTransaction(async (client) => {
        await requireRestaurantAccess(client, firebaseUid, restaurantId, ["manager"]);
        const result = await client.query(
            `SELECT mii.id, mii.menu_item_id, mi.name AS menu_item_name,
                    mii.ingredient_id, g.name AS ingredient_name, g.unit,
                    mii.quantity_required
             FROM menu_item_ingredients mii
             JOIN menu_items mi ON mi.id = mii.menu_item_id
             JOIN categories c ON c.id = mi.category_id
             JOIN ingredients g ON g.id = mii.ingredient_id
             WHERE c.restaurant_id = $1
               AND ($2::uuid IS NULL OR mii.menu_item_id = $2)
             ORDER BY mi.name, g.name, mii.id`,
            [restaurantId, menuItemId]
        );
        return result.rows;
    });
}

export async function createRecipeItem({ firebaseUid, restaurantId, menuItemId, ingredientId, quantityRequired }) {
    requireUuid(menuItemId, "menu_item_id");
    requireUuid(ingredientId, "ingredient_id");
    requirePositiveQuantity(quantityRequired, "quantity_required");
    return withTransaction(async (client) => {
        await requireRestaurantAccess(client, firebaseUid, restaurantId, ["manager"]);
        const relationship = await client.query(
            `SELECT mi.id
             FROM menu_items mi
             JOIN categories c ON c.id = mi.category_id
             JOIN ingredients g ON g.restaurant_id = c.restaurant_id
             WHERE mi.id = $1 AND g.id = $2 AND g.is_active = TRUE AND c.restaurant_id = $3
             FOR SHARE OF mi, c, g`,
            [menuItemId, ingredientId, restaurantId]
        );
        if (!relationship.rowCount) throw httpError(400, "Menu item and ingredient must belong to the specified restaurant.");
        try {
            const result = await client.query(
                `INSERT INTO menu_item_ingredients (menu_item_id, ingredient_id, quantity_required)
                 VALUES ($1, $2, $3)
                 RETURNING id, menu_item_id, ingredient_id, quantity_required`,
                [menuItemId, ingredientId, quantityRequired]
            );
            return result.rows[0];
        } catch (error) {
            if (error.code === "23505") throw httpError(409, "This ingredient is already in the menu item's recipe.");
            throw error;
        }
    });
}

async function authorizeRecipe(client, firebaseUid, recipeId) {
    requireUuid(recipeId, "recipe_id");
    const found = await client.query(
        `SELECT mii.id, c.restaurant_id
         FROM menu_item_ingredients mii
         JOIN menu_items mi ON mi.id = mii.menu_item_id
         JOIN categories c ON c.id = mi.category_id
         WHERE mii.id = $1
         FOR UPDATE OF mii`,
        [recipeId]
    );
    if (!found.rowCount) throw httpError(404, "Recipe item not found.");
    await requireRestaurantAccess(client, firebaseUid, found.rows[0].restaurant_id, ["manager"], true);
    return found.rows[0];
}

export async function updateRecipeItem({ firebaseUid, recipeId, quantityRequired }) {
    requirePositiveQuantity(quantityRequired, "quantity_required");
    return withTransaction(async (client) => {
        await authorizeRecipe(client, firebaseUid, recipeId);
        const result = await client.query(
            `UPDATE menu_item_ingredients SET quantity_required = $2
             WHERE id = $1
             RETURNING id, menu_item_id, ingredient_id, quantity_required`,
            [recipeId, quantityRequired]
        );
        return result.rows[0];
    });
}

export async function deleteRecipeItem({ firebaseUid, recipeId }) {
    return withTransaction(async (client) => {
        await authorizeRecipe(client, firebaseUid, recipeId);
        const result = await client.query(
            "DELETE FROM menu_item_ingredients WHERE id = $1 RETURNING id",
            [recipeId]
        );
        return result.rows[0];
    });
}

export async function startOrderItemCooking({ firebaseUid, branchId, orderId, orderItemId }) {
    requireUuid(orderId, "order_id");
    requireUuid(orderItemId, "order_item_id");
    return withTransaction(async (client) => {
        const branch = await requireBranchAccess(client, firebaseUid, branchId, ["manager", "cook"]);
        const order = await client.query(
            `SELECT o.id, o.status, o.user_id, o.order_number, b.restaurant_id
             FROM orders o JOIN branches b ON b.id = o.branch_id
             WHERE o.id = $1 AND o.branch_id = $2
             FOR UPDATE`,
            [orderId, branchId]
        );
        if (!order.rowCount) throw httpError(404, "Order not found in this branch.");
        if (order.rows[0].status !== "preparing") {
            throw httpError(409, "The order must be in preparing status before kitchen work can start.");
        }
        const item = await client.query(
            `SELECT id, preparation_status
             FROM order_items
             WHERE id = $1 AND order_id = $2
             FOR UPDATE`,
            [orderItemId, orderId]
        );
        if (!item.rowCount) throw httpError(404, "Order item not found.");
        if (item.rows[0].preparation_status === "preparing") return item.rows[0];
        if (item.rows[0].preparation_status !== "pending") {
            throw httpError(409, `Order item cannot start cooking from ${item.rows[0].preparation_status}.`);
        }
        const updated = await client.query(
            `UPDATE order_items SET preparation_status = 'preparing'
             WHERE id = $1 AND preparation_status = 'pending'
             RETURNING id, preparation_status`,
            [orderItemId]
        );
        if (!updated.rowCount) throw httpError(409, "Order item preparation state changed; reload and try again.");
        const notifications = [];
        const customerNotice = await createNotification(client, {
            userId: order.rows[0].user_id, restaurantId: order.rows[0].restaurant_id, branchId,
            type: "order.item_preparing", title: `Order ${order.rows[0].order_number} is being prepared`,
            message: "The kitchen has started preparing an item in your order.",
            data: { order_id: orderId, order_number: order.rows[0].order_number, order_item_id: orderItemId },
            eventKey: `order:${orderId}:item:${orderItemId}:preparing`
        });
        if (customerNotice) notifications.push(customerNotice);
        notifications.push(...await createBranchStaffNotifications(client, {
            restaurantId: order.rows[0].restaurant_id, branchId, type: "order.item_preparing",
            title: `Kitchen update for ${order.rows[0].order_number}`,
            message: "An order item has started preparation.",
            data: { order_id: orderId, order_number: order.rows[0].order_number, order_item_id: orderItemId },
            eventKey: `order:${orderId}:item:${orderItemId}:preparing:staff`, roles: ["admin", "manager", "server"]
        }));
        return { ...updated.rows[0], notifications };
    });
}

export async function recordConsumptionBatch({ firebaseUid, branchId, idempotencyKey, events }) {
    requireUuid(idempotencyKey, "idempotency_key");
    const orderItemIds = [...new Set(events.map((event) => event.order_item_id))];
    const inventoryIds = [...new Set(events.map((event) => event.inventory_id))];
    return withTransaction(async (client) => {
        const branch = await requireBranchAccess(client, firebaseUid, branchId, ["manager", "cook"]);
        // Lock parent orders before their items, matching the kitchen start
        // workflow and avoiding an order/item lock-order deadlock.
        const orderResult = await client.query(
            `SELECT o.id, o.status
             FROM orders o
             WHERE o.branch_id = $2
               AND o.id IN (SELECT oi.order_id FROM order_items oi WHERE oi.id = ANY($1::uuid[]))
             ORDER BY o.id
             FOR SHARE OF o`,
            [orderItemIds, branchId]
        );
        const orderIds = orderResult.rows.map((order) => order.id);
        const itemResult = await client.query(
            `SELECT id, order_id, preparation_status
             FROM order_items
             WHERE id = ANY($1::uuid[]) AND order_id = ANY($2::uuid[])
             ORDER BY id
             FOR SHARE`,
            [orderItemIds, orderIds]
        );
        if (itemResult.rowCount !== orderItemIds.length) {
            throw httpError(400, "Every consumed order item must belong to an order in this branch.");
        }
        if (orderResult.rows.some((order) => order.status !== "preparing")
            || itemResult.rows.some((item) => item.preparation_status !== "preparing")) {
            throw httpError(409, "Ingredient consumption is allowed only after that order item has started cooking.");
        }
        const inventoryResult = await client.query(
            `SELECT id FROM inventory
             WHERE id = ANY($1::uuid[]) AND branch_id = $2
             ORDER BY id
             FOR SHARE`,
            [inventoryIds, branchId]
        );
        if (inventoryResult.rowCount !== inventoryIds.length) {
            throw httpError(400, "Every inventory row must belong to this branch.");
        }
        const actorId = branch.user_id;
        const result = await client.query(
            `SELECT public.record_inventory_consumption_batch(
                $1::uuid, $2::uuid, $3::uuid, $4::jsonb
             ) AS result`,
            [idempotencyKey, branchId, actorId, JSON.stringify(events)]
        );
        return result.rows[0].result;
    });
}
