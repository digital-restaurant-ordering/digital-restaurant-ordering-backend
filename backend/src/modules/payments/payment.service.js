import pool from "../../config/database.js";
import { getSharedAbaQrConfig } from "../../config/platform-payment.js";
import { createBranchStaffNotifications, notifyOrderCustomer } from "../notifications/notification.service.js";

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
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
    } finally { client.release(releaseError); }
}

async function lockOrder(client, orderId) {
    const { rows } = await client.query(
        `SELECT o.id, o.branch_id, o.user_id, o.order_number, o.status, o.total, o.currency,
                owner.firebase_uid AS order_owner_firebase_uid,
                r.id AS restaurant_id, b.status AS branch_status, r.status AS restaurant_status
         FROM orders o JOIN branches b ON b.id = o.branch_id
         JOIN restaurants r ON r.id = b.restaurant_id
         JOIN users owner ON owner.id = o.user_id
         WHERE o.id = $1 FOR UPDATE OF o, b, r`, [orderId]);
    if (!rows[0]) throw httpError(404, "Order not found.");
    if (rows[0].branch_status !== "active" || rows[0].restaurant_status !== "active") {
        throw httpError(409, "Payments are unavailable for an inactive branch or restaurant.");
    }
    return rows[0];
}

async function paymentNotifications(client, { order, payment, state, reason = null }) {
    const type = `payment.${state}`;
    const title = state === "received" ? "Payment received"
        : state === "rejected" ? "Payment rejected" : "Payment refunded";
    const message = state === "received" ? `Payment for order ${order.order_number} was confirmed.`
        : state === "rejected" ? `Payment for order ${order.order_number} was rejected${reason ? `: ${reason}` : "."}`
            : `Payment for order ${order.order_number} was refunded.`;
    const data = { order_id: order.id, order_number: order.order_number, payment_id: payment.id, payment_status: payment.status };
    const key = `payment:${payment.id}:${state}`;
    const customer = await notifyOrderCustomer(client, {
        userId: order.user_id, restaurantId: order.restaurant_id, branchId: order.branch_id,
        orderId: order.id, orderNumber: order.order_number, type, title, message,
        eventKey: `${key}:customer`, status: order.status
    });
    const staff = await createBranchStaffNotifications(client, {
        restaurantId: order.restaurant_id, branchId: order.branch_id, type, title, message, data,
        eventKey: `${key}:staff`, roles: ["admin", "manager", "cashier"]
    });
    return [...customer, ...staff];
}

async function getActor(client, firebaseUid, order) {
    const { rows } = await client.query(
        `SELECT u.id AS user_id,
                u.id = $2::uuid AS is_customer,
                (SELECT rm.role
                 FROM restaurant_memberships rm
                 WHERE rm.user_id = u.id AND rm.restaurant_id = $3
                   AND rm.status = 'active'
                   AND ((rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = $4))
                     OR (rm.role IN ('manager', 'cashier') AND rm.branch_id = $4))
                 ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END
                 LIMIT 1) AS staff_role
         FROM users u WHERE u.firebase_uid = $1`,
        [firebaseUid, order.user_id, order.restaurant_id ?? null, order.branch_id]);
    return rows[0] ?? null;
}

async function requireActor(client, firebaseUid, order, allowedStaffRoles, allowCustomer = false) {
    const actor = await getActor(client, firebaseUid, order);
    if (!actor || !(allowCustomer && actor.is_customer)
        && !allowedStaffRoles.includes(actor.staff_role)) {
        // TEMPORARY: remove after payment identity diagnosis.
        console.warn("[payment-identity-diagnostic] authorization-denied", {
            orderId: order.id,
            firebaseUid,
            databaseUserId: actor?.user_id ?? null,
            orderUserId: order.user_id,
            orderOwnerFirebaseUid: order.order_owner_firebase_uid,
            ownerMatch: actor?.is_customer === true
        });
        throw httpError(403, "Active order owner or authorized branch payment staff is required.");
    }
    return actor;
}

function paymentRecord(row) {
    return {
        id: row.id,
        order_id: row.order_id,
        amount: row.amount,
        currency: row.currency,
        payment_method: row.payment_method,
        status: row.status,
        transaction_reference: row.transaction_reference,
        verification_method: row.verification_method ?? null,
        verification_note: row.verification_note ?? null,
        verified_by: row.verified_by ?? null,
        paid_at: row.paid_at ?? null,
        refund_reason: row.refund_reason ?? null,
        refunded_by: row.refunded_by ?? null,
        refunded_at: row.refunded_at ?? null,
        refund_amount: row.status === "refunded" ? row.amount : null,
        refund_processing: row.status === "refunded" ? "manual" : null,
        created_at: row.created_at
    };
}

async function orderSnapshot(client, order) {
    const { rows: items } = await client.query(
        `SELECT id, menu_item_id, kitchen_station_id, item_name, unit_price, quantity,
                line_total, preparation_status, special_instructions, created_at
         FROM order_items WHERE order_id = $1 ORDER BY created_at, id`, [order.id]);
    if (items.length) {
        const { rows: modifiers } = await client.query(
            `SELECT oim.order_item_id, oim.modifier_id, oim.modifier_name, oim.additional_price
             FROM order_item_modifiers oim JOIN order_items oi ON oi.id = oim.order_item_id
             WHERE oi.order_id = $1 ORDER BY oim.order_item_id, oim.id`, [order.id]);
        const byItem = new Map();
        for (const modifier of modifiers) {
            const selected = byItem.get(modifier.order_item_id) ?? [];
            selected.push({ id: modifier.modifier_id, name: modifier.modifier_name,
                additional_price: modifier.additional_price });
            byItem.set(modifier.order_item_id, selected);
        }
        for (const item of items) item.modifiers = byItem.get(item.id) ?? [];
    }
    return { ...order, items };
}

export async function recordPayment({ firebaseUid, orderId, paymentMethod, transactionReference = null }) {
    return withTransaction(async (client) => {
        const order = await lockOrder(client, orderId);
        await requireActor(client, firebaseUid, order,
            ["admin", "manager", "cashier"], true);
        if (order.status !== "placed") throw httpError(409, "Payment can only be recorded while an order is awaiting payment.");
        if (["aba_qr", "qr_payment"].includes(paymentMethod) && !getSharedAbaQrConfig()) {
            throw httpError(409, "Shared ABA QR payment is not configured by the platform.");
        }
        const { rows: existing } = await client.query(
            `SELECT * FROM payments WHERE order_id = $1 AND status IN ('pending', 'paid')
             ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`, [orderId]);
        if (existing[0]) {
            if (existing[0].payment_method !== paymentMethod) {
                throw httpError(409, "A payment attempt already exists with a different method.");
            }
            if (existing[0].status === "pending" && transactionReference) {
                const { rows } = await client.query(
                    `UPDATE payments SET transaction_reference = $2
                     WHERE id = $1 AND status = 'pending'
                     RETURNING id, order_id, amount, currency, payment_method, status,
                               transaction_reference, verification_method, verification_note, verified_by,
                               paid_at, refund_reason, refunded_by, refunded_at, created_at`,
                    [existing[0].id, transactionReference]);
                if (rows[0]) return paymentRecord(rows[0]);
                throw httpError(409, "Payment state changed; reload and try again.");
            }
            return paymentRecord(existing[0]);
        }
        const { rows } = await client.query(
            `INSERT INTO payments (order_id, amount, currency, payment_method, status, transaction_reference)
             VALUES ($1, $2, $3, $4, 'pending', $5)
             RETURNING id, order_id, amount, currency, payment_method, status,
                       transaction_reference, verification_method, verification_note, verified_by,
                       paid_at, refund_reason, refunded_by, refunded_at, created_at`,
            [order.id, order.total, order.currency, paymentMethod, transactionReference]);
        return paymentRecord(rows[0]);
    });
}

async function lockPaymentAndOrder(client, paymentId) {
    const { rows: pointerRows } = await client.query(
        "SELECT order_id FROM payments WHERE id = $1", [paymentId]);
    if (!pointerRows[0]) throw httpError(404, "Payment not found.");
    const order = await lockOrder(client, pointerRows[0].order_id);
    const { rows } = await client.query(
        "SELECT * FROM payments WHERE id = $1 AND order_id = $2 FOR UPDATE",
        [paymentId, order.id]);
    if (!rows[0]) throw httpError(404, "Payment not found.");
    return { order, payment: rows[0] };
}

export async function confirmPayment({ firebaseUid, paymentId, verificationMethod, note = null, transactionReference = null }) {
    return withTransaction(async (client) => {
        const { order, payment } = await lockPaymentAndOrder(client, paymentId);
        const actor = await requireActor(client, firebaseUid, order, ["admin", "manager", "cashier"]);
        if (payment.status === "paid") {
            if (order.status === "placed") {
                const accepted = await client.query(
                    `UPDATE orders SET status = 'accepted', updated_at = NOW()
                     WHERE id = $1 AND status = 'placed'
                     RETURNING id, branch_id, order_number, order_type, status, currency, total, updated_at`,
                    [order.id]);
                if (accepted.rowCount) {
                    await client.query(
                        "INSERT INTO order_history (order_id, changed_by, status, note) VALUES ($1, $2, 'accepted', $3)",
                        [order.id, actor.user_id, "Previously verified payment; order accepted"]);
                    return { payment: paymentRecord(payment), order: await orderSnapshot(client, accepted.rows[0]), already_confirmed: false };
                }
            }
            return { payment: paymentRecord(payment), order: { ...order, status: order.status }, already_confirmed: true };
        }
        if (payment.status !== "pending") throw httpError(409, "Only a pending payment can be confirmed.");
        if (order.status !== "placed") throw httpError(409, "Only an order awaiting payment can be accepted.");
        const expectedMethod = payment.payment_method === "cash" ? "cash_received" : "merchant_app";
        if (verificationMethod !== expectedMethod) {
            throw httpError(400, payment.payment_method === "cash"
                ? "Cash confirmation requires an explicit cash_received verification."
                : "ABA QR confirmation requires merchant_app verification; a customer screenshot is not proof of payment.");
        }
        const { rows: paidRows } = await client.query(
            `UPDATE payments SET status = 'paid', verified_by = $2, verification_method = $3,
                    verification_note = $4,
                    transaction_reference = COALESCE($5, transaction_reference), paid_at = NOW()
             WHERE id = $1 AND status = 'pending'
             RETURNING id, order_id, amount, currency, payment_method, status,
                       transaction_reference, verification_method, verification_note, verified_by,
                       paid_at, refund_reason, refunded_by, refunded_at, created_at`,
            [paymentId, actor.user_id, verificationMethod, note, transactionReference]);
        if (!paidRows[0]) throw httpError(409, "Payment state changed; reload and try again.");
        const { rows: acceptedRows } = await client.query(
            `UPDATE orders SET status = 'accepted', updated_at = NOW()
             WHERE id = $1 AND status = 'placed'
             RETURNING id, branch_id, order_number, order_type, status, currency, total, updated_at`,
            [order.id]);
        if (!acceptedRows[0]) throw httpError(409, "Order state changed; reload and try again.");
        await client.query(
            "INSERT INTO order_history (order_id, changed_by, status, note) VALUES ($1, $2, 'accepted', $3)",
            [order.id, actor.user_id, `Payment ${paymentId} verified; order accepted`]);
        const confirmedPayment = paymentRecord(paidRows[0]);
        const snapshot = await orderSnapshot(client, acceptedRows[0]);
        const notifications = await paymentNotifications(client, { order: { ...order, ...snapshot }, payment: confirmedPayment, state: "received" });
        return { payment: confirmedPayment, order: snapshot, already_confirmed: false, notifications };
    });
}

export async function rejectPayment({ firebaseUid, paymentId, reason }) {
    return withTransaction(async (client) => {
        const { order, payment } = await lockPaymentAndOrder(client, paymentId);
        const actor = await requireActor(client, firebaseUid, order, ["admin", "manager", "cashier"]);
        if (payment.status === "failed") return paymentRecord(payment);
        if (payment.status !== "pending") throw httpError(409, "Only a pending payment can be rejected.");
        const { rows } = await client.query(
            `UPDATE payments SET status = 'failed', verified_by = $2, verification_note = $3
             WHERE id = $1 AND status = 'pending'
             RETURNING id, order_id, amount, currency, payment_method, status,
                       transaction_reference, verification_method, verification_note, verified_by,
                       paid_at, refund_reason, refunded_by, refunded_at, created_at`,
            [paymentId, actor.user_id, reason]);
        if (!rows[0]) throw httpError(409, "Payment state changed; reload and try again.");
        const result = paymentRecord(rows[0]);
        const notifications = await paymentNotifications(client, { order, payment: result, state: "rejected", reason });
        return { ...result, notifications };
    });
}

export async function refundPayment({ firebaseUid, paymentId, reason }) {
    return withTransaction(async (client) => {
        const { order, payment } = await lockPaymentAndOrder(client, paymentId);
        const actor = await requireActor(client, firebaseUid, order, ["admin", "manager"]);
        if (payment.status === "refunded") return { payment: paymentRecord(payment), order, already_refunded: true };
        if (payment.status !== "paid") throw httpError(409, "Only a paid payment can be refunded.");
        if (order.status === "placed" || order.status === "refunded") {
            throw httpError(409, "The order is not in a refundable state.");
        }
        const { rows: priorRefunds } = await client.query(
            "SELECT id FROM payments WHERE order_id = $1 AND status = 'refunded' FOR UPDATE",
            [order.id]);
        if (priorRefunds.length) throw httpError(409, "This order already has a refunded payment.");
        // Refunds are processed outside this API through ABA Mobile or the cash-handling process.
        // This transaction records the manual refund; it never calls a payment provider.
        const { rows } = await client.query(
            `UPDATE payments SET status = 'refunded', refund_reason = $2,
                    refunded_by = $3, refunded_at = NOW()
             WHERE id = $1 AND status = 'paid'
             RETURNING id, order_id, amount, currency, payment_method, status,
                       transaction_reference, verification_note, verified_by,
                       paid_at, refund_reason, refunded_by, refunded_at, created_at`,
            [paymentId, reason, actor.user_id]);
        if (!rows[0]) throw httpError(409, "Payment state changed; reload and try again.");
        const { rows: orderRows } = await client.query(
            `UPDATE orders SET status = 'refunded', updated_at = NOW()
             WHERE id = $1 AND status IN ('accepted', 'preparing', 'ready', 'completed', 'canceled')
             RETURNING id, branch_id, order_number, order_type, status, currency, total, updated_at`, [order.id]);
        if (!orderRows[0]) throw httpError(409, "Order state changed; reload and try again.");
        await client.query(
            "INSERT INTO order_history (order_id, changed_by, status, note) VALUES ($1, $2, 'refunded', $3)",
            [order.id, actor.user_id, `Manual refund recorded; processed outside the backend. Reason: ${reason}`]);
        const refundedPayment = paymentRecord(rows[0]);
        const notifications = await paymentNotifications(client, { order: { ...order, ...orderRows[0] }, payment: refundedPayment, state: "refunded", reason });
        return { payment: refundedPayment, order: orderRows[0], already_refunded: false, notifications };
    });
}

export async function listBranchPaymentOrders({ firebaseUid, branchId, limit, offset, pendingOnly = false }) {
    const { rows: accessRows } = await pool.query(
        `SELECT b.id, b.restaurant_id, b.name, u.id AS user_id, rm.role
         FROM branches b JOIN restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
         JOIN restaurant_memberships rm ON rm.restaurant_id = r.id AND rm.status = 'active'
          AND ((rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
            OR (rm.role IN ('manager', 'cashier') AND rm.branch_id = b.id))
         JOIN users u ON u.id = rm.user_id AND u.firebase_uid = $1
         WHERE b.id = $2 AND b.status = 'active'
         ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END LIMIT 1`,
        [firebaseUid, branchId]);
    if (!accessRows[0]) throw httpError(403, "Active Admin, assigned Manager, or branch Cashier access is required.");
    const branch = accessRows[0];
    const [ordersResult, countResult] = await Promise.all([
        pool.query(
            `SELECT o.id, o.branch_id, o.order_number, o.order_type, o.status,
                    o.currency, o.total, o.created_at, u.full_name AS customer_name,
                    p.id AS payment_id, p.payment_method, p.status AS payment_status,
                    p.amount AS payment_amount, p.currency AS payment_currency,
                    p.transaction_reference, p.created_at AS payment_created_at
             FROM orders o JOIN users u ON u.id = o.user_id
             LEFT JOIN LATERAL (
                 SELECT p.id, p.payment_method, p.status, p.amount, p.currency,
                        p.transaction_reference, p.created_at
                 FROM payments p WHERE p.order_id = o.id
                 ORDER BY p.created_at DESC, p.id DESC LIMIT 1
             ) p ON TRUE
             WHERE o.branch_id = $1
               AND ($4::boolean = FALSE OR (o.status = 'placed' AND p.status = 'pending'))
             ORDER BY o.created_at DESC, o.id DESC LIMIT $2 OFFSET $3`,
            [branchId, limit, offset, pendingOnly]),
        pool.query(
            `SELECT COUNT(*)::int AS total FROM orders o
             LEFT JOIN LATERAL (
                 SELECT p.status FROM payments p WHERE p.order_id = o.id
                 ORDER BY p.created_at DESC, p.id DESC LIMIT 1
             ) p ON TRUE
             WHERE o.branch_id = $1
               AND ($2::boolean = FALSE OR (o.status = 'placed' AND p.status = 'pending'))`,
            [branchId, pendingOnly])
    ]);
    return { branch: { id: branch.id, restaurant_id: branch.restaurant_id, name: branch.name },
        orders: ordersResult.rows, total: countResult.rows[0]?.total ?? 0 };
}
