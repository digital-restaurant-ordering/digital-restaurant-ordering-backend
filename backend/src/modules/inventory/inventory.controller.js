import {
    createBranchInventory,
    createIngredient,
    createRecipeItem,
    deleteRecipeItem,
    listBranchInventory,
    listIngredients,
    listInventoryTransactions,
    listRecipes,
    recordConsumptionBatch,
    recordStockMovement,
    startOrderItemCooking,
    updateIngredient,
    updateLowStockThreshold,
    updateRecipeItem
} from "./inventory.service.js";
import { emitUserNotifications } from "../../realtime/socket.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hasOnlyKeys = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));
const validQuantity = (value, allowZero = false) => {
    const text = String(value ?? "");
    return /^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/.test(text)
        && Number.isFinite(Number(text))
        && (allowZero ? Number(text) >= 0 : Number(text) > 0);
};

function handle(next, work) {
    return Promise.resolve().then(work).catch(next);
}

export function getIngredients(req, res, next) {
    const { restaurantId } = req.params;
    if (!UUID.test(restaurantId ?? "")) return fail(res, 400, "A valid restaurantId is required.");
    return handle(next, async () => res.json({
        success: true,
        ingredients: await listIngredients({ firebaseUid: req.user.uid, restaurantId })
    }));
}

export function postIngredient(req, res, next) {
    const body = req.body;
    if (!isObject(body) || !hasOnlyKeys(body, ["name", "unit"])) {
        return fail(res, 400, "Request body must contain only name and unit.");
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const unit = typeof body.unit === "string" ? body.unit.trim() : "";
    if (!name || name.length > 150) return fail(res, 400, "name is required and must be at most 150 characters.");
    if (!unit || unit.length > 30) return fail(res, 400, "unit is required and must be at most 30 characters.");
    const { restaurantId } = req.params;
    if (!UUID.test(restaurantId ?? "")) return fail(res, 400, "A valid restaurantId is required.");
    return handle(next, async () => res.status(201).json({
        success: true,
        ingredient: await createIngredient({ firebaseUid: req.user.uid, restaurantId, name, unit })
    }));
}

export function patchIngredient(req, res, next) {
    const body = req.body;
    if (!isObject(body) || !hasOnlyKeys(body, ["name", "unit", "is_active"])) {
        return fail(res, 400, "Request body may contain only name, unit, and is_active.");
    }
    if (!Object.keys(body).length) return fail(res, 400, "At least one field is required.");
    const name = body.name === undefined ? undefined : typeof body.name === "string" ? body.name.trim() : null;
    const unit = body.unit === undefined ? undefined : typeof body.unit === "string" ? body.unit.trim() : null;
    if (name === null || (name !== undefined && (!name || name.length > 150))) return fail(res, 400, "name must be a non-empty string of at most 150 characters.");
    if (unit === null || (unit !== undefined && (!unit || unit.length > 30))) return fail(res, 400, "unit must be a non-empty string of at most 30 characters.");
    if (body.is_active !== undefined && typeof body.is_active !== "boolean") return fail(res, 400, "is_active must be a boolean.");
    return handle(next, async () => res.json({
        success: true,
        ingredient: await updateIngredient({
            firebaseUid: req.user.uid, ingredientId: req.params.ingredientId,
            name, unit, isActive: body.is_active
        })
    }));
}

export function getBranchInventory(req, res, next) {
    const { branchId } = req.params;
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branchId is required.");
    return handle(next, async () => {
        const result = await listBranchInventory({ firebaseUid: req.user.uid, branchId });
        return res.json({ success: true, branch: result.branch, inventory: result.inventory });
    });
}

export function postBranchInventory(req, res, next) {
    const body = req.body;
    if (!isObject(body) || !hasOnlyKeys(body, ["ingredient_id", "low_stock_threshold"])) {
        return fail(res, 400, "Request body may contain only ingredient_id and low_stock_threshold.");
    }
    if (!UUID.test(body.ingredient_id ?? "")) return fail(res, 400, "ingredient_id must be a valid UUID.");
    const threshold = body.low_stock_threshold ?? "0";
    if (!validQuantity(threshold, true)) return fail(res, 400, "low_stock_threshold must be non-negative with at most 3 decimal places.");
    return handle(next, async () => res.status(201).json({
        success: true,
        inventory: await createBranchInventory({
            firebaseUid: req.user.uid, branchId: req.params.branchId,
            ingredientId: body.ingredient_id, lowStockThreshold: threshold
        })
    }));
}

export function patchInventoryThreshold(req, res, next) {
    const body = req.body;
    if (!isObject(body) || !hasOnlyKeys(body, ["low_stock_threshold"]) || !validQuantity(body.low_stock_threshold, true)) {
        return fail(res, 400, "low_stock_threshold must be a non-negative number with at most 3 decimal places.");
    }
    return handle(next, async () => res.json({
        success: true,
        inventory: await updateLowStockThreshold({
            firebaseUid: req.user.uid, branchId: req.params.branchId,
            inventoryId: req.params.inventoryId, threshold: body.low_stock_threshold
        })
    }));
}

export function postStockMovement(req, res, next) {
    const body = req.body;
    const allowedTypes = ["stock_in", "stock_out", "adjustment_in", "adjustment_out", "branch_spoilage"];
    if (!isObject(body) || !hasOnlyKeys(body, ["idempotency_key", "transaction_type", "quantity", "note"])) {
        return fail(res, 400, "Request body contains unsupported fields.");
    }
    if (!UUID.test(body.idempotency_key ?? "")) return fail(res, 400, "idempotency_key must be a valid UUID.");
    if (!allowedTypes.includes(body.transaction_type)) return fail(res, 400, "Unsupported transaction_type.");
    if (!validQuantity(body.quantity)) return fail(res, 400, "quantity must be positive with at most 3 decimal places.");
    if (body.note !== undefined && body.note !== null && (typeof body.note !== "string" || body.note.length > 1000)) {
        return fail(res, 400, "note must be a string of at most 1000 characters or null.");
    }
    return handle(next, async () => res.status(201).json({
        success: true,
        movement: await recordStockMovement({
            firebaseUid: req.user.uid, branchId: req.params.branchId,
            inventoryId: req.params.inventoryId, idempotencyKey: body.idempotency_key,
            transactionType: body.transaction_type, quantity: body.quantity,
            note: body.note?.trim() || null
        })
    }));
}

export function getInventoryTransactions(req, res, next) {
    const { branchId } = req.params;
    const inventoryId = req.query.inventory_id ?? null;
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branchId is required.");
    if (inventoryId !== null && !UUID.test(inventoryId)) return fail(res, 400, "inventory_id must be a valid UUID.");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(res, 400, "limit must be between 1 and 100.");
    if (!Number.isInteger(offset) || offset < 0 || offset > 1000000) return fail(res, 400, "offset must be between 0 and 1000000.");
    return handle(next, async () => res.json({
        success: true,
        transactions: await listInventoryTransactions({ firebaseUid: req.user.uid, branchId, inventoryId, limit, offset }),
        pagination: { limit, offset }
    }));
}

export function getRecipes(req, res, next) {
    const { restaurantId } = req.params;
    const menuItemId = req.query.menu_item_id ?? null;
    if (!UUID.test(restaurantId ?? "")) return fail(res, 400, "A valid restaurantId is required.");
    if (menuItemId !== null && !UUID.test(menuItemId)) return fail(res, 400, "menu_item_id must be a valid UUID.");
    return handle(next, async () => res.json({
        success: true,
        recipes: await listRecipes({ firebaseUid: req.user.uid, restaurantId, menuItemId })
    }));
}

export function postRecipeItem(req, res, next) {
    const body = req.body;
    if (!isObject(body) || !hasOnlyKeys(body, ["menu_item_id", "ingredient_id", "quantity_required"])) {
        return fail(res, 400, "Request body contains unsupported fields.");
    }
    if (!UUID.test(body.menu_item_id ?? "") || !UUID.test(body.ingredient_id ?? "")) {
        return fail(res, 400, "menu_item_id and ingredient_id must be valid UUIDs.");
    }
    if (!validQuantity(body.quantity_required)) return fail(res, 400, "quantity_required must be positive with at most 3 decimal places.");
    const { restaurantId } = req.params;
    if (!UUID.test(restaurantId ?? "")) return fail(res, 400, "A valid restaurantId is required.");
    return handle(next, async () => res.status(201).json({
        success: true,
        recipe: await createRecipeItem({
            firebaseUid: req.user.uid, restaurantId,
            menuItemId: body.menu_item_id, ingredientId: body.ingredient_id,
            quantityRequired: body.quantity_required
        })
    }));
}

export function patchRecipeItem(req, res, next) {
    const body = req.body;
    if (!isObject(body) || !hasOnlyKeys(body, ["quantity_required"])
        || !validQuantity(body.quantity_required)) {
        return fail(res, 400, "quantity_required must be positive with at most 3 decimal places.");
    }
    return handle(next, async () => res.json({
        success: true,
        recipe: await updateRecipeItem({
            firebaseUid: req.user.uid, recipeId: req.params.recipeId,
            quantityRequired: body.quantity_required
        })
    }));
}

export function deleteRecipe(req, res, next) {
    return handle(next, async () => res.json({
        success: true,
        recipe: await deleteRecipeItem({ firebaseUid: req.user.uid, recipeId: req.params.recipeId })
    }));
}

export function postStartCooking(req, res, next) {
    return handle(next, async () => {
        const result = await startOrderItemCooking({
            firebaseUid: req.user.uid, branchId: req.params.branchId,
            orderId: req.params.orderId, orderItemId: req.params.orderItemId
        });
        const { notifications = [], ...orderItem } = result;
        try {
            const io = req.app?.get("io");
            if (io) await emitUserNotifications(io, notifications);
        } catch (error) { console.error("Socket.IO notification emit failed:", error?.message ?? error); }
        return res.json({ success: true, order_item: orderItem });
    });
}

export function postConsumptionBatch(req, res, next) {
    const body = req.body;
    if (!isObject(body) || !hasOnlyKeys(body, ["idempotency_key", "events"])) {
        return fail(res, 400, "Request body may contain only idempotency_key and events.");
    }
    if (!UUID.test(body.idempotency_key ?? "")) return fail(res, 400, "idempotency_key must be a valid UUID.");
    if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > 200) {
        return fail(res, 400, "events must contain between 1 and 200 entries.");
    }
    const seen = new Set();
    for (const event of body.events) {
        if (!isObject(event) || !hasOnlyKeys(event, ["order_item_id", "inventory_id", "ingredient_id", "quantity_used", "event_type"])) {
            return fail(res, 400, "Each event must contain only order_item_id, inventory_id, ingredient_id, quantity_used, and event_type.");
        }
        if (![event.order_item_id, event.inventory_id, event.ingredient_id].every((id) => UUID.test(id ?? ""))) {
            return fail(res, 400, "Each event requires valid order_item_id, inventory_id, and ingredient_id UUIDs.");
        }
        if (!validQuantity(event.quantity_used)) return fail(res, 400, "quantity_used must be positive with at most 3 decimal places.");
        if (!["cooking_consumption", "cooking_waste"].includes(event.event_type)) return fail(res, 400, "event_type must be cooking_consumption or cooking_waste.");
        const pair = `${event.order_item_id}:${event.inventory_id}`;
        if (seen.has(pair)) return fail(res, 400, "A batch may contain only one event per order item and inventory row; combine duplicate quantities.");
        seen.add(pair);
    }
    return handle(next, async () => {
        const batch = await recordConsumptionBatch({
            firebaseUid: req.user.uid, branchId: req.params.branchId,
            idempotencyKey: body.idempotency_key, events: body.events
        });
        return res.status(batch.replayed ? 200 : 201).json({ success: true, batch });
    });
}
