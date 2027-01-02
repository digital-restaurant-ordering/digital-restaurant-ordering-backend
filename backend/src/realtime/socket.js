import pool from "../config/database.js";
import { auth } from "../config/firebase-admin.js";
import { isLocalTokenRevoked, verifyToken } from "../modules/users/password-auth.js";
import { authorizeBranchJoin, authorizeOrderJoin } from "./room-access.js";
export { authorizeBranchJoin, authorizeOrderJoin, disconnectUserSockets, emitAuthorizedRoom } from "./room-access.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function ackReply(acknowledge) {
    return typeof acknowledge === "function" ? acknowledge : () => { };
}

export function createSocketAuthMiddleware({ authClient = auth, dbPool = pool } = {}) {
    return async (socket, next) => {
        const token = socket.handshake?.auth?.token;
        if (typeof token !== "string" || !token.trim()) {
            return next(new Error("Authentication required."));
        }

        try {
            let decodedToken;
            try {
                decodedToken = verifyToken(token);
                if (await isLocalTokenRevoked(decodedToken.uid, decodedToken.tokenVersion)) {
                    return next(new Error("Invalid or expired authentication token."));
                }
            } catch {
                decodedToken = await authClient.verifyIdToken(token, true);
            }
            const { rows: userRows } = await dbPool.query("SELECT id FROM users WHERE firebase_uid = $1", [decodedToken.uid]);
            socket.data.user = {
                uid: decodedToken.uid,
                databaseUserId: userRows[0]?.id ?? null,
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

export function registerSocketHandlers(io, { dbPool = pool } = {}) {
    io.on("connection", (socket) => {
        console.log(`Realtime client connected: ${socket.id}`);
        if (socket.data?.user?.databaseUserId) socket.join(`user:${socket.data.user.databaseUserId}`);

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

export async function emitUserNotifications(io, notifications) {
    if (!io || !Array.isArray(notifications)) return 0;
    let delivered = 0;
    for (const notification of notifications) {
        if (!notification?.id || !notification?.user_id) continue;
        const { user_id: userId, ...payload } = notification;
        io.to(`user:${userId}`).emit("notification:new", payload);
        delivered += 1;
    }
    return delivered;
}
