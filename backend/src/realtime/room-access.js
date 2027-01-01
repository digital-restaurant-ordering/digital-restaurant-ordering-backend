import pool from "../config/database.js";

const BRANCH_STREAM_ROLES = ["admin", "manager", "cook", "server", "cashier"];

export async function authorizeBranchJoin(firebaseUid, branchId, restaurantId = null, dbPool = pool) {
    const { rows } = await dbPool.query(
        `SELECT rm.id, rm.role, rm.restaurant_id, b.id AS branch_id
         FROM restaurant_memberships rm
         JOIN users u ON u.id = rm.user_id
         JOIN branches b ON b.restaurant_id = rm.restaurant_id
         JOIN restaurants r ON r.id = b.restaurant_id
         WHERE u.firebase_uid = $1
           AND b.id = $2 AND b.status = 'active' AND r.status = 'active'
           AND rm.status = 'active'
           AND ($3::uuid IS NULL OR b.restaurant_id = $3)
           AND ((rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
                OR (rm.role = ANY($4::varchar[]) AND rm.branch_id = b.id))
         LIMIT 1`,
        [firebaseUid, branchId, restaurantId, BRANCH_STREAM_ROLES.filter((role) => role !== "admin")]
    );
    return rows[0] ?? null;
}

export async function authorizeOrderJoin(firebaseUid, orderId, dbPool = pool) {
    const { rows } = await dbPool.query(
        `SELECT o.id FROM orders o JOIN users u ON u.id = o.user_id
         WHERE o.id = $1 AND u.firebase_uid = $2 LIMIT 1`,
        [orderId, firebaseUid]
    );
    return rows[0] ?? null;
}

export async function disconnectUserSockets(io, firebaseUid) {
    if (!io) return 0;
    if (typeof firebaseUid !== "string" || !firebaseUid) {
        throw new TypeError("A Firebase UID is required to revoke realtime sessions.");
    }

    const sockets = await io.of("/").fetchSockets();
    const userSockets = sockets.filter((socket) => socket.data?.user?.uid === firebaseUid);
    for (const socket of userSockets) socket.disconnect(true);
    return userSockets.length;
}

export async function emitAuthorizedRoom(io, room, event, payload, dbPool = pool) {
    const branchMatch = /^branch:([0-9a-f-]{36})$/i.exec(room);
    const orderMatch = /^order:([0-9a-f-]{36})$/i.exec(room);
    if (!branchMatch && !orderMatch) return 0;
    const sockets = await io.in(room).fetchSockets();
    const uids = [...new Set(sockets.map((socket) => socket.data?.user?.uid).filter((uid) => typeof uid === "string"))];
    if (uids.length === 0) return 0;
    const query = branchMatch
        ? `SELECT DISTINCT u.firebase_uid AS uid
           FROM restaurant_memberships rm JOIN users u ON u.id = rm.user_id
           JOIN branches b ON b.restaurant_id = rm.restaurant_id
           JOIN restaurants r ON r.id = b.restaurant_id
           WHERE u.firebase_uid = ANY($1::text[]) AND b.id = $2
             AND b.status = 'active' AND r.status = 'active' AND rm.status = 'active'
             AND ((rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
                  OR (rm.role = ANY($3::varchar[]) AND rm.branch_id = b.id))`
        : `SELECT DISTINCT u.firebase_uid AS uid FROM orders o JOIN users u ON u.id = o.user_id
           WHERE u.firebase_uid = ANY($1::text[]) AND o.id = $2`;
    const params = branchMatch
        ? [uids, branchMatch[1], BRANCH_STREAM_ROLES.filter((role) => role !== "admin")]
        : [uids, orderMatch[1]];
    const { rows } = await dbPool.query(query, params);
    const allowedUids = new Set(rows.map((row) => row.uid));
    let delivered = 0;
    for (const socket of sockets) {
        const uid = socket.data?.user?.uid;
        if (!allowedUids.has(uid)) await socket.leave(room);
        else { socket.emit(event, payload); delivered += 1; }
    }
    return delivered;
}
