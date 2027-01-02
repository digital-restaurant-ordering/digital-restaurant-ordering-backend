import {
    createOrder,
    getBranchDashboardSummary,
    getBranchOrderDetails,
    getMyOrder,
    getRestaurantDashboardSummary,
    listKitchenOrders,
    listBranchOrders,
    listMyOrders,
    transitionOrder
} from "./order.service.js";
import { emitAuthorizedRoom } from "../../realtime/room-access.js";
import { emitUserNotifications } from "../../realtime/socket.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ORDER_STATUSES = new Set(["accepted", "preparing", "ready", "completed", "canceled"]);
const ALL_ORDER_STATUSES = new Set(["placed", "accepted", "preparing", "ready", "completed", "canceled", "refunded"]);
const fail = (res, status, message) => res.status(status).json({ success: false, message });

export async function getKitchenOrders(req, res, next) {
    const { branchId } = req.params;
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branchId is required.");
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(res, 400, "limit must be an integer between 1 and 100.");
    if (!Number.isInteger(offset) || offset < 0) return fail(res, 400, "offset must be a non-negative integer.");
    try {
        const result = await listKitchenOrders({ firebaseUid: req.user.uid, branchId, limit, offset });
        return res.json({ success: true, branch: result.branch, orders: result.orders,
            pagination: { limit, offset } });
    } catch (error) {
        return next(error);
    }
}

async function emitSafely(req, room, event, payload) {
    try {
        const io = req.app?.get("io");
        if (io) await emitAuthorizedRoom(io, room, event, payload);
    } catch (error) {
        // The database transaction is already committed; realtime delivery must
        // never turn a successful order write into an apparent API failure.
        console.error(`Socket.IO ${event} emit failed for ${room}:`, error?.message ?? error);
    }
}

export async function getBranchOrders(req, res, next) {
    const { branchId } = req.params;
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branchId is required.");

    const rawRestaurantId = req.query.restaurant_id;
    const restaurantId = rawRestaurantId === undefined ? null : rawRestaurantId;
    if (restaurantId !== null && !UUID.test(restaurantId)) {
        return fail(res, 400, "restaurant_id must be a valid UUID.");
    }

    const rawStatus = req.query.status;
    const status = rawStatus === undefined ? null : rawStatus;
    if (status !== null && !ALL_ORDER_STATUSES.has(status)) {
        return fail(res, 400, "status must be placed, accepted, preparing, ready, completed, canceled, or refunded.");
    }

    const rawLimit = req.query.limit;
    const rawOffset = req.query.offset;
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return fail(res, 400, "limit must be an integer between 1 and 100.");
    }
    if (!Number.isInteger(offset) || offset < 0) {
        return fail(res, 400, "offset must be a non-negative integer.");
    }

    try {
        const result = await listBranchOrders({
            firebaseUid: req.user.uid,
            branchId,
            restaurantId,
            status,
            limit,
            offset
        });
        return res.json({
            success: true,
            branch: result.branch,
            orders: result.orders,
            pagination: { limit, offset, total: result.total }
        });
    } catch (error) {
        return next(error);
    }
}


export async function getRestaurantSummary(req, res, next) {
    const { restaurantId } = req.params;

    if (!UUID.test(restaurantId ?? "")) {
        return fail(res, 400, "A valid restaurantId is required.");
    }

    try {
        const result = await getRestaurantDashboardSummary({
            firebaseUid: req.user.uid,
            restaurantId
        });

        return res.json({
            success: true,
            restaurant: result.restaurant,
            summary: result.summary
        });
    } catch (error) {
        return next(error);
    }
}

export async function getBranchOrderById(req, res, next) {
    const { branchId, orderId } = req.params;
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branchId is required.");
    if (!UUID.test(orderId ?? "")) return fail(res, 400, "A valid orderId is required.");

    const rawRestaurantId = req.query.restaurant_id;
    const restaurantId = rawRestaurantId === undefined ? null : rawRestaurantId;
    if (restaurantId !== null && !UUID.test(restaurantId)) {
        return fail(res, 400, "restaurant_id must be a valid UUID.");
    }

    try {
        const result = await getBranchOrderDetails({
            firebaseUid: req.user.uid,
            branchId,
            orderId,
            restaurantId
        });
        return result
            ? res.json({
                success: true,
                branch: result.branch,
                order: result.order,
                customer: result.customer,
                items: result.items
            })
            : fail(res, 404, "Order not found.");
    } catch (error) {
        return next(error);
    }
}

export async function getBranchSummary(req, res, next) {
    const { branchId } = req.params;

    if (!UUID.test(branchId ?? "")) {
        return fail(res, 400, "A valid branchId is required.");
    }

    const rawRestaurantId = req.query.restaurant_id;
    const restaurantId = rawRestaurantId === undefined ? null : rawRestaurantId;

    if (restaurantId !== null && !UUID.test(restaurantId)) {
        return fail(res, 400, "restaurant_id must be a valid UUID.");
    }

    try {
        const result = await getBranchDashboardSummary({
            firebaseUid: req.user.uid,
            branchId,
            restaurantId
        });

        return res.json({
            success: true,
            branch: result.branch,
            summary: result.summary
        });
    } catch (error) {
        return next(error);
    }
}

export async function getMyOrderById(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid order id is required.");
    try {
        const order = await getMyOrder(req.user.uid, id);
        return order ? res.json({ success: true, order }) : fail(res, 404, "Order not found.");
    } catch (error) {
        return next(error);
    }
}

export async function patchOrderStatus(req, res, next) {
    const { id } = req.params;
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)) {
        return fail(res, 400, "Request body must be a JSON object.");
    }
    const { status, note = null } = body;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid order id is required.");
    if (!ORDER_STATUSES.has(status)) return fail(res, 400, "status must be accepted, preparing, ready, completed, or canceled.");
    if (note !== null && (typeof note !== "string" || note.length > 1000)) {
        return fail(res, 400, "note must be a string of at most 1000 characters or null.");
    }
    try {
        const order = await transitionOrder({ orderId: id, firebaseUid: req.user.uid, nextStatus: status, note: note?.trim() ?? null });
        const { notifications = [], ...publicOrder } = order;
        const statusPayload = {
            order_id: order.id,
            branch_id: order.branch_id,
            order_number: order.order_number,
            status: order.status,
            updated_at: order.updated_at
        };
        await emitSafely(req, `order:${order.id}`, "order:status_updated", statusPayload);
        await emitSafely(req, `branch:${order.branch_id}`, "order:status_updated", statusPayload);
        await emitNotificationsSafely(req, notifications);
        return res.json({ success: true, order: publicOrder });
    } catch (error) {
        return next(error);
    }
}

export async function getMyOrders(req, res, next) {
    const rawLimit = req.query.limit;
    const rawOffset = req.query.offset;
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return fail(res, 400, "limit must be an integer between 1 and 100.");
    }
    if (!Number.isInteger(offset) || offset < 0) {
        return fail(res, 400, "offset must be a non-negative integer.");
    }
    try {
        const orders = await listMyOrders(req.user.uid, limit, offset);
        return res.json({ success: true, orders, pagination: { limit, offset } });
    } catch (error) {
        return next(error);
    }
}

export async function postOrder(req, res, next) {
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)) {
        return fail(res, 400, "Request body must be a JSON object.");
    }
    const { branch_id: branchId = null, order_type: orderType, table_id: tableId = null,
        table_qr_token: tableQrToken = null,
        delivery_address: deliveryAddress = null, customer_note: customerNote = null,
        items } = body;

    if (!["dine_in", "pickup", "delivery"].includes(orderType)) return fail(res, 400, "order_type must be dine_in, pickup, or delivery.");
    if (branchId !== null && !UUID.test(branchId)) return fail(res, 400, "branch_id must be a valid UUID.");
    if (tableQrToken !== null && !UUID.test(tableQrToken)) return fail(res, 400, "table_qr_token must be a valid UUID.");
    if (tableQrToken !== null && orderType !== "dine_in") return fail(res, 400, "table_qr_token is only valid for dine_in orders.");
    if (tableQrToken !== null && tableId !== null) return fail(res, 400, "Provide table_qr_token or table_id, not both.");
    if (orderType === "dine_in") {
        if (tableQrToken === null && !UUID.test(tableId ?? "")) return fail(res, 400, "A valid table_id or table_qr_token is required for dine_in orders.");
        if (tableQrToken === null && branchId === null) return fail(res, 400, "branch_id is required when table_id is provided.");
    } else if (tableId !== null) {
        return fail(res, 400, "table_id is only valid for dine_in orders.");
    }
    if (orderType !== "dine_in" && branchId === null) return fail(res, 400, "A valid branch_id is required.");
    if (orderType === "delivery"
        ? typeof deliveryAddress !== "string" || !deliveryAddress.trim()
        : deliveryAddress !== null) {
        return fail(res, 400, "delivery_address is required only for delivery orders.");
    }
    if (customerNote !== null && (typeof customerNote !== "string" || customerNote.length > 2000)) {
        return fail(res, 400, "customer_note must be a string of at most 2000 characters or null.");
    }
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
        return fail(res, 400, "items must contain between 1 and 50 entries.");
    }
    const seen = new Set();
    for (const item of items) {
        if (!item || !UUID.test(item.menu_item_id ?? "")) return fail(res, 400, "Every item requires a valid menu_item_id.");
        if (seen.has(item.menu_item_id)) return fail(res, 400, "Each menu_item_id may appear only once.");
        seen.add(item.menu_item_id);
        if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100) {
            return fail(res, 400, "Item quantity must be an integer between 1 and 100.");
        }
        if (item.modifier_ids !== undefined && (!Array.isArray(item.modifier_ids)
            || item.modifier_ids.some((id) => !UUID.test(id))
            || new Set(item.modifier_ids).size !== item.modifier_ids.length)) {
            return fail(res, 400, "modifier_ids must be an array of unique valid UUIDs.");
        }
        if (item.special_instructions !== undefined && item.special_instructions !== null
            && (typeof item.special_instructions !== "string" || item.special_instructions.length > 1000)) {
            return fail(res, 400, "special_instructions must be a string of at most 1000 characters or null.");
        }
    }

    try {
        const order = await createOrder({ firebaseUid: req.user.uid, branchId, orderType,
            tableId, tableQrToken, deliveryAddress: deliveryAddress?.trim() ?? null,
            customerNote: customerNote?.trim() ?? null, items });
        const { notifications = [], ...publicOrder } = order;
        await emitNotificationsSafely(req, notifications);
        return res.status(201).json({ success: true, order: publicOrder });
    } catch (error) {
        return next(error);
    }
}

async function emitNotificationsSafely(req, notifications) {
    try {
        const io = req.app?.get("io");
        if (io) await emitUserNotifications(io, notifications);
    } catch (error) {
        console.error("Socket.IO notification emit failed:", error?.message ?? error);
    }
}
