import "dotenv/config";
import { createServer } from "node:http";
import { Server } from "socket.io";
import app from "./app.js";
import { isAllowedOrigin } from "./config/cors.js";
import { auth } from "./config/firebase-admin.js";
import pool from "./config/database.js";

const PORT = process.env.PORT || 5000;
const httpServer = createServer(app);
const io = new Server(httpServer, {
    cors: {
        origin(origin, callback) {
            callback(null, isAllowedOrigin(origin));
        },
        methods: ["GET", "POST"],
        allowedHeaders: ["Content-Type", "Authorization"]
    }
});
app.set("io", io);

io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== "string" || !token.trim()) {
        return next(new Error("Authentication required."));
    }

    try {
        const decodedToken = await auth.verifyIdToken(token, true);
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
});

io.on("connection", (socket) => {
    const user = socket.data.user;

    console.log(`Realtime client connected: ${socket.id}`);

    socket.on("branch:join", async (data, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        try {
            const branchId = data?.branchId;
            if (typeof branchId !== "string") {
                return reply({ success: false, message: "A valid branchId is required." });
            }

            const result = await pool.query(
                `SELECT rm.id
                 FROM restaurant_memberships rm
                 JOIN users u ON u.id = rm.user_id
                 JOIN branches b ON b.restaurant_id = rm.restaurant_id
                 JOIN restaurants r ON r.id = b.restaurant_id
                 WHERE u.firebase_uid = $1
                   AND b.id = $2
                   AND b.status = 'active'
                   AND r.status = 'active'
                   AND rm.status = 'active'
                   AND (rm.branch_id IS NULL OR rm.branch_id = b.id)
                 LIMIT 1`,
                [user.uid, branchId]
            );
            if (!result.rowCount) {
                return reply({ success: false, message: "You are not authorized to access this branch." });
            }

            await socket.join(`branch:${branchId}`);
            return reply({ success: true, message: "Joined branch room successfully." });
        } catch (error) {
            console.error("Branch room authorization failed:", error.message);
            return reply({ success: false, message: "Unable to join branch room." });
        }
    });

    socket.on("order:join", async (data, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        try {
            const orderId = data?.orderId;
            if (typeof orderId !== "string") {
                return reply({ success: false, message: "A valid orderId is required." });
            }

            const result = await pool.query(
                `SELECT o.id
                 FROM orders o
                 JOIN users u ON u.id = o.user_id
                 WHERE o.id = $1 AND u.firebase_uid = $2
                 LIMIT 1`,
                [orderId, user.uid]
            );
            if (!result.rowCount) {
                return reply({ success: false, message: "Order not found or access denied." });
            }

            await socket.join(`order:${orderId}`);
            return reply({ success: true, message: "Joined order room successfully." });
        } catch (error) {
            console.error("Order room authorization failed:", error.message);
            return reply({ success: false, message: "Unable to join order room." });
        }
    });

    socket.on("disconnect", () => {
        console.log(`Realtime client disconnected: ${socket.id}`);
    });
});

httpServer.on("error", (error) => {
    console.error("HTTP server failed:", error.message);
    process.exitCode = 1;
});

httpServer.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});

export { httpServer, io };
