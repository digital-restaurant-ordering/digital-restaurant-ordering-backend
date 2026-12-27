import pool from "../config/database.js";
import { auth } from "../config/firebase-admin.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BRANCH_STREAM_ROLES = ["admin", "manager", "cook", "server", "cashier"];

function ackReply(acknowledge) {
    return typeof acknowledge === "function" ? acknowledge : () => { };
}

export function createSocketAuthMiddleware({ authClient = auth } = {}) {
    return async (socket, next) => {
        const token = socket.handshake?.auth?.token;
        if (typeof token !== "string" || !token.trim()) {
            return next(new Error("Authentication required."));
        }

        try {
            const decodedToken = await authClient.verifyIdToken(token, true);
            socket.data.user = {
                uid: decodedToken.uid,
                email: decodedToken.email || null,
                emailVerified: decodedToken.email_verified || false,
                name: decodedToken.name || null,
                role: decodedToken.role || null
            };
            return next();
        } catch {
            return next(new Error("Invalid or expired authentication token."));
        }
    };
}

export async function authorizeBranchJoin(firebaseUid, branchId, restaurantId = null, dbPool = pool) {
    const { rows } = await dbPool.query(
        `SELECT rm.id, rm.role, rm.restaurant_id, b.id AS branch_id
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
                (rm.role = 'admin' AND rm.branch_id IS NULL)
                OR (rm.role = ANY($4::varchar[]) AND rm.branch_id = b.id)
           )
         LIMIT 1`,
        [firebaseUid, branchId, restaurantId, BRANCH_STREAM_ROLES.filter((role) => role !== "admin")]
    );
    return rows[0] ?? null;
}

export async function authorizeOrderJoin(firebaseUid, orderId, dbPool = pool) {
    const { rows } = await dbPool.query(
        `SELECT o.id
         FROM orders o
         JOIN users u ON u.id = o.user_id
         WHERE o.id = $1 AND u.firebase_uid = $2
         LIMIT 1`,
        [orderId, firebaseUid]
    );
    return rows[0] ?? null;
}

export function registerSocketHandlers(io, { dbPool = pool } = {}) {
    io.on("connection", (socket) => {
        console.log(`Realtime client connected: ${socket.id}`);

        socket.on("branch:join", async (data, acknowledge) => {
            const reply = ackReply(acknowledge);
            try {
                const firebaseUid = socket.data?.user?.uid;
                if (typeof firebaseUid !== "string" || !firebaseUid.trim()) {
                    return reply({ success: false, message: "Authentication required." });
                }

                const branchId = data?.branchId;
                const restaurantId = data?.restaurantId ?? null;
                if (typeof branchId !== "string" || !UUID.test(branchId)) {
                    return reply({ success: false, message: "A valid branchId is required." });
                }
                if (restaurantId !== null && (typeof restaurantId !== "string" || !UUID.test(restaurantId))) {
                    return reply({ success: false, message: "restaurantId must be a valid UUID." });
                }

                const membership = await authorizeBranchJoin(firebaseUid, branchId, restaurantId, dbPool);
                if (!membership) {
                    return reply({ success: false, message: "You are not authorized to access this branch." });
                }

                const room = `branch:${branchId}`;
                if (!socket.rooms?.has(room)) {
                    await socket.join(room);
                }
                return reply({ success: true, message: "Joined branch room successfully." });
            } catch (error) {
                console.error("Branch room authorization failed:", error.message);
                return reply({ success: false, message: "Unable to join branch room." });
            }
        });

        socket.on("branch:leave", async (data, acknowledge) => {
            const reply = ackReply(acknowledge);
            try {
                const branchId = data?.branchId;
                if (typeof branchId !== "string" || !UUID.test(branchId)) {
                    return reply({ success: false, message: "A valid branchId is required." });
                }

                await socket.leave(`branch:${branchId}`);
                return reply({ success: true, message: "Left branch room successfully." });
            } catch (error) {
                console.error("Branch room leave failed:", error.message);
                return reply({ success: false, message: "Unable to leave branch room." });
            }
        });

        socket.on("order:join", async (data, acknowledge) => {
            const reply = ackReply(acknowledge);
            try {
                const firebaseUid = socket.data?.user?.uid;
                if (typeof firebaseUid !== "string" || !firebaseUid.trim()) {
                    return reply({ success: false, message: "Authentication required." });
                }

                const orderId = data?.orderId;
                if (typeof orderId !== "string" || !UUID.test(orderId)) {
                    return reply({ success: false, message: "A valid orderId is required." });
                }

                const order = await authorizeOrderJoin(firebaseUid, orderId, dbPool);
                if (!order) {
                    return reply({ success: false, message: "Order not found or access denied." });
                }

                const room = `order:${orderId}`;
                if (!socket.rooms?.has(room)) {
                    await socket.join(room);
                }
                return reply({ success: true, message: "Joined order room successfully." });
            } catch (error) {
                console.error("Order room authorization failed:", error.message);
                return reply({ success: false, message: "Unable to join order room." });
            }
        });

        socket.on("order:leave", async (data, acknowledge) => {
            const reply = ackReply(acknowledge);
            try {
                const orderId = data?.orderId;
                if (typeof orderId !== "string" || !UUID.test(orderId)) {
                    return reply({ success: false, message: "A valid orderId is required." });
                }

                await socket.leave(`order:${orderId}`);
                return reply({ success: true, message: "Left order room successfully." });
            } catch (error) {
                console.error("Order room leave failed:", error.message);
                return reply({ success: false, message: "Unable to leave order room." });
            }
        });

        socket.on("disconnect", () => {
            console.log(`Realtime client disconnected: ${socket.id}`);
        });
    });
}
