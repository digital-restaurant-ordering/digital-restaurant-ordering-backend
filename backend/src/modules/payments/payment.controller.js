import {
    confirmPayment, listBranchPaymentOrders, recordPayment, refundPayment, rejectPayment
} from "./payment.service.js";
import { emitAuthorizedRoom } from "../../realtime/room-access.js";
import { emitUserNotifications } from "../../realtime/socket.js";
import { getSharedAbaQrConfig } from "../../config/platform-payment.js";
import pool from "../../config/database.js";

export function getSharedAbaQr(req, res) {
    return res.json({ success: true, aba_qr: getSharedAbaQrConfig() });
}

async function emitSafely(req, room, event, payload) {
    try {
        const io = req.app?.get("io");
        if (io) await emitAuthorizedRoom(io, room, event, payload);
    } catch (error) {
        console.error(`Socket.IO ${event} emit failed for ${room}:`, error?.message ?? error);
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const bodyObject = (body) => body && typeof body === "object" && !Array.isArray(body);

function optionalText(value, field, max) {
    if (value !== undefined && value !== null && (typeof value !== "string" || value.length > max)) {
        return `${field} must be a string of at most ${max} characters or null.`;
    }
    return null;
}

export async function postPayment(req, res, next) {
    const { orderId } = req.params;
    if (!UUID.test(orderId ?? "")) return fail(res, 400, "A valid order id is required.");
    const body = req.body ?? {};
    if (!bodyObject(body)) return fail(res, 400, "Request body must be a JSON object.");
    if (!["aba_qr", "qr_payment", "cash"].includes(body.payment_method)) {
        return fail(res, 400, "payment_method must be aba_qr, qr_payment, or cash.");
    }
    if (body.transaction_reference !== undefined
        && (typeof body.transaction_reference !== "string" || body.transaction_reference.trim().length > 150)) {
        return fail(res, 400, "transaction_reference must be a string of at most 150 characters.");
    }
    if (body.payment_method === "cash" && body.transaction_reference?.trim()) {
        return fail(res, 400, "Cash payments do not use an ABA transaction reference.");
    }
    try {
        const payment = await recordPayment({ firebaseUid: req.user.uid, orderId, paymentMethod: body.payment_method,
            transactionReference: body.transaction_reference?.trim() || null });
        return res.status(201).json({ success: true, payment });
    } catch (error) { return next(error); }
}

async function getBranchPaymentOrders(req, res, next, pendingOnly) {
    const { branchId } = req.params;
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branch id is required.");
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(res, 400, "limit must be an integer between 1 and 100.");
    if (!Number.isInteger(offset) || offset < 0) return fail(res, 400, "offset must be a non-negative integer.");
    try {
        const result = await listBranchPaymentOrders({ firebaseUid: req.user.uid, branchId, limit, offset, pendingOnly });
        return res.json({ success: true, branch: result.branch, orders: result.orders,
            pagination: { limit, offset, total: result.total } });
    } catch (error) { return next(error); }
}

export const getPendingPaymentOrders = (req, res, next) => getBranchPaymentOrders(req, res, next, true);
export const getAllBranchPaymentOrders = (req, res, next) => {
    res.set("X-Debug-Handler", "payment-list-v1");
    return getBranchPaymentOrders(req, res, next, false);
};

export async function postConfirmPayment(req, res, next) {
    const { paymentId } = req.params;
    if (!UUID.test(paymentId ?? "")) return fail(res, 400, "A valid payment id is required.");
    const body = req.body ?? {};
    if (!bodyObject(body)) return fail(res, 400, "Request body must be a JSON object.");
    if (!["merchant_app", "cash_received"].includes(body.verification_method)) {
        return fail(res, 400, "verification_method must be merchant_app or cash_received.");
    }
    const noteError = optionalText(body.note, "note", 1000);
    const referenceError = optionalText(body.transaction_reference, "transaction_reference", 150);
    if (noteError) return fail(res, 400, noteError);
    if (referenceError) return fail(res, 400, referenceError);
    try {
        const result = await confirmPayment({ firebaseUid: req.user.uid, paymentId,
            verificationMethod: body.verification_method, note: body.note?.trim() ?? null,
            transactionReference: body.transaction_reference?.trim() || null });
        if (!result.already_confirmed) {
            const payload = { order_id: result.order.id, branch_id: result.order.branch_id,
                order_number: result.order.order_number, status: result.order.status,
                updated_at: result.order.updated_at };
            await emitSafely(req, `order:${result.order.id}`, "order:status_updated", payload);
            await emitSafely(req, `branch:${result.order.branch_id}`, "order:status_updated", payload);
            await emitSafely(req, `branch:${result.order.branch_id}`, "order:new", { order: result.order });
        }
        await emitNotificationsSafely(req, result.notifications);
        const { notifications, ...publicResult } = result;
        return res.json({ success: true, ...publicResult });
    } catch (error) { return next(error); }
}

export async function postRejectPayment(req, res, next) {
    const { paymentId } = req.params;
    if (!UUID.test(paymentId ?? "")) return fail(res, 400, "A valid payment id is required.");
    const body = req.body ?? {};
    if (!bodyObject(body) || typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 1000) {
        return fail(res, 400, "A non-empty rejection reason of at most 1000 characters is required.");
    }
    try {
        const result = await rejectPayment({ firebaseUid: req.user.uid, paymentId, reason: body.reason.trim() });
        const { notifications = [], ...payment } = result;
        const { rows: branchRows } = await pool.query(
            `SELECT o.branch_id FROM payments p JOIN orders o ON o.id = p.order_id
             WHERE p.id = $1`,
            [payment.id]);
        const branchId = branchRows[0]?.branch_id ?? null;
        const payload = {
            order_id: payment.order_id,
            branch_id: branchId,
            payment_id: payment.id,
            payment_status: payment.status
        };
        await emitSafely(req, `order:${payment.order_id}`, "payment:status_updated", payload);
        if (branchId) {
            await emitSafely(req, `branch:${branchId}`, "payment:status_updated", payload);
        }
        await emitNotificationsSafely(req, notifications);
        return res.json({ success: true, payment });
    } catch (error) { return next(error); }
}

export async function postRefundPayment(req, res, next) {
    const { paymentId } = req.params;
    if (!UUID.test(paymentId ?? "")) return fail(res, 400, "A valid payment id is required.");
    const body = req.body ?? {};
    if (!bodyObject(body) || typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 1000) {
        return fail(res, 400, "A non-empty refund reason of at most 1000 characters is required.");
    }
    try {
        const result = await refundPayment({ firebaseUid: req.user.uid, paymentId, reason: body.reason.trim() });
        if (!result.already_refunded && result.order?.status === "refunded") {
            const payload = { order_id: result.order.id, branch_id: result.order.branch_id,
                order_number: result.order.order_number, status: "refunded", updated_at: result.order.updated_at };
            await emitSafely(req, `order:${result.order.id}`, "order:status_updated", payload);
            await emitSafely(req, `branch:${result.order.branch_id}`, "order:status_updated", payload);
        }
        await emitNotificationsSafely(req, result.notifications);
        const { notifications, ...publicResult } = result;
        return res.json({ success: true, ...publicResult });
    } catch (error) { return next(error); }
}
