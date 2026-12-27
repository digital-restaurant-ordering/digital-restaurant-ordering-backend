import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as createClient } from "socket.io-client";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "socket-authorization-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const { createSocketAuthMiddleware, registerSocketHandlers } = await import("../../src/realtime/socket.js");

const REST_A = "10000000-0000-4000-8000-000000000001";
const REST_B = "10000000-0000-4000-8000-000000000002";
const BRANCH_A1 = "20000000-0000-4000-8000-000000000001";
const BRANCH_A2 = "20000000-0000-4000-8000-000000000002";
const BRANCH_B1 = "20000000-0000-4000-8000-000000000003";
const ORDER_CUST_1 = "e0000000-0000-4000-8000-000000000001";
const ORDER_CUST_2 = "e0000000-0000-4000-8000-000000000002";

const USERS = new Map([
    ["uid-admin-a", { id: "u-admin-a", firebase_uid: "uid-admin-a" }],
    ["uid-manager-a1", { id: "u-manager-a1", firebase_uid: "uid-manager-a1" }],
    ["uid-manager-multi", { id: "u-manager-multi", firebase_uid: "uid-manager-multi" }],
    ["uid-manager-null", { id: "u-manager-null", firebase_uid: "uid-manager-null" }],
    ["uid-inactive-mgr", { id: "u-inactive-mgr", firebase_uid: "uid-inactive-mgr" }],
    ["uid-cook-a1", { id: "u-cook-a1", firebase_uid: "uid-cook-a1" }],
    ["uid-server-a1", { id: "u-server-a1", firebase_uid: "uid-server-a1" }],
    ["uid-cashier-a1", { id: "u-cashier-a1", firebase_uid: "uid-cashier-a1" }],
    ["uid-driver-a1", { id: "u-driver-a1", firebase_uid: "uid-driver-a1" }],
    ["uid-customer-1", { id: "u-customer-1", firebase_uid: "uid-customer-1" }],
    ["uid-customer-2", { id: "u-customer-2", firebase_uid: "uid-customer-2" }]
]);

const RESTAURANTS = new Map([
    [REST_A, { id: REST_A, status: "active" }],
    [REST_B, { id: REST_B, status: "active" }]
]);

const BRANCHES = new Map([
    [BRANCH_A1, { id: BRANCH_A1, restaurant_id: REST_A, status: "active" }],
    [BRANCH_A2, { id: BRANCH_A2, restaurant_id: REST_A, status: "active" }],
    [BRANCH_B1, { id: BRANCH_B1, restaurant_id: REST_B, status: "active" }]
]);

const MEMBERSHIPS = [
    { id: "m1", user_id: "u-admin-a", restaurant_id: REST_A, branch_id: null, role: "admin", status: "active" },
    { id: "m2", user_id: "u-manager-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "manager", status: "active" },
    { id: "m3", user_id: "u-manager-multi", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "manager", status: "active" },
    { id: "m4", user_id: "u-manager-multi", restaurant_id: REST_A, branch_id: BRANCH_A2, role: "manager", status: "active" },
    { id: "m5", user_id: "u-manager-null", restaurant_id: REST_A, branch_id: null, role: "manager", status: "active" },
    { id: "m6", user_id: "u-inactive-mgr", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "manager", status: "inactive" },
    { id: "m7", user_id: "u-cook-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "cook", status: "active" },
    { id: "m8", user_id: "u-server-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "server", status: "active" },
    { id: "m9", user_id: "u-cashier-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "cashier", status: "active" },
    { id: "m10", user_id: "u-driver-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "driver", status: "active" },
    { id: "m11", user_id: "u-customer-1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "customer", status: "active" }
];

const ORDERS = new Map([
    [ORDER_CUST_1, { id: ORDER_CUST_1, user_id: "u-customer-1", branch_id: BRANCH_A1 }],
    [ORDER_CUST_2, { id: ORDER_CUST_2, user_id: "u-customer-2", branch_id: BRANCH_A1 }]
]);

const mockDbPool = {
    async query(sql, params) {
        if (sql.includes("FROM restaurant_memberships rm")) {
            assert.match(sql, /rm\.role = 'admin' AND rm\.branch_id IS NULL/);
            assert.match(sql, /rm\.role = ANY\(\$4::varchar\[\]\) AND rm\.branch_id = b\.id/);
            assert.match(sql, /rm\.status = 'active'/);
            assert.match(sql, /b\.status = 'active'/);
            assert.match(sql, /r\.status = 'active'/);

            const [firebaseUid, branchId, restaurantId, staffRoles] = params;
            const user = USERS.get(firebaseUid);
            const branch = BRANCHES.get(branchId);
            const restaurant = branch ? RESTAURANTS.get(branch.restaurant_id) : null;
            if (!user || !branch || branch.status !== "active" || !restaurant || restaurant.status !== "active") {
                return { rowCount: 0, rows: [] };
            }
            if (restaurantId && branch.restaurant_id !== restaurantId) {
                return { rowCount: 0, rows: [] };
            }

            const match = MEMBERSHIPS.find((rm) =>
                rm.user_id === user.id
                && rm.restaurant_id === branch.restaurant_id
                && rm.status === "active"
                && (
                    (rm.role === "admin" && rm.branch_id === null)
                    || (staffRoles.includes(rm.role) && rm.branch_id === branch.id)
                )
            );
            return match
                ? { rowCount: 1, rows: [{ id: match.id, role: match.role, restaurant_id: match.restaurant_id, branch_id: branch.id }] }
                : { rowCount: 0, rows: [] };
        }

        if (sql.includes("FROM orders o")) {
            const [orderId, firebaseUid] = params;
            const user = USERS.get(firebaseUid);
            const order = ORDERS.get(orderId);
            if (!user || !order || order.user_id !== user.id) {
                return { rowCount: 0, rows: [] };
            }
            return { rowCount: 1, rows: [{ id: order.id }] };
        }

        throw new Error(`Unexpected SQL query in test: ${sql}`);
    }
};

const mockAuthClient = {
    async verifyIdToken(token, checkRevoked) {
        assert.equal(checkRevoked, true);
        if (!token || token === "invalid-token") {
            throw new Error("Invalid token");
        }
        return { uid: token, email: `${token}@example.test`, email_verified: true };
    }
};

async function startTestServer() {
    const httpServer = createServer();
    const io = new Server(httpServer);
    io.use(createSocketAuthMiddleware({ authClient: mockAuthClient }));
    registerSocketHandlers(io, { dbPool: mockDbPool });

    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address();
    return {
        io,
        url: `http://127.0.0.1:${port}`,
        async close() {
            await new Promise((resolve) => io.close(resolve));
        }
    };
}

async function connectClient(url, token) {
    const client = createClient(url, {
        auth: token ? { token } : {},
        reconnection: false,
        transports: ["websocket"]
    });
    await new Promise((resolve, reject) => {
        client.on("connect", resolve);
        client.on("connect_error", reject);
    });
    return client;
}

function emitAck(client, event, payload) {
    return new Promise((resolve) => {
        client.emit(event, payload, resolve);
    });
}

test("unauthenticated or invalid-token socket connections are rejected", async () => {
    const server = await startTestServer();
    try {
        await assert.rejects(() => connectClient(server.url, null), /Authentication required/);
        await assert.rejects(() => connectClient(server.url, "invalid-token"), /Invalid or expired authentication token/);
    } finally {
        await server.close();
    }
});

test("1. Admin joins an authorized restaurant branch", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-admin-a");
    try {
        const res = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        assert.equal(res.success, true);
        assert.equal(server.io.sockets.adapter.rooms.get(`branch:${BRANCH_A1}`)?.has(client.id), true);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("2. Admin cannot join another restaurant's branch", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-admin-a");
    try {
        const res = await emitAck(client, "branch:join", { branchId: BRANCH_B1 });
        assert.equal(res.success, false);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_B1}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("3. Manager joins an assigned branch", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-manager-a1");
    try {
        const res = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        assert.equal(res.success, true);
        assert.equal(server.io.sockets.adapter.rooms.get(`branch:${BRANCH_A1}`)?.has(client.id), true);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("4. Manager cannot join an unassigned branch", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-manager-a1");
    try {
        const res = await emitAck(client, "branch:join", { branchId: BRANCH_A2 });
        assert.equal(res.success, false);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A2}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("5. Manager with multiple memberships can join each assigned branch", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-manager-multi");
    try {
        const res1 = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        const res2 = await emitAck(client, "branch:join", { branchId: BRANCH_A2 });
        assert.equal(res1.success, true);
        assert.equal(res2.success, true);
        assert.equal(server.io.sockets.adapter.rooms.get(`branch:${BRANCH_A1}`)?.has(client.id), true);
        assert.equal(server.io.sockets.adapter.rooms.get(`branch:${BRANCH_A2}`)?.has(client.id), true);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("6. Null-branch Manager cannot join arbitrary branches", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-manager-null");
    try {
        const res = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        assert.equal(res.success, false);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A1}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("7. Inactive membership cannot join", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-inactive-mgr");
    try {
        const res = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        assert.equal(res.success, false);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A1}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("8. Cook access follows verified kitchen event requirements (assigned branch only)", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-cook-a1");
    try {
        const allowed = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        const denied = await emitAck(client, "branch:join", { branchId: BRANCH_A2 });
        assert.equal(allowed.success, true);
        assert.equal(denied.success, false);
        assert.equal(server.io.sockets.adapter.rooms.get(`branch:${BRANCH_A1}`)?.has(client.id), true);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A2}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("9. Server access follows verified service event requirements (assigned branch only)", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-server-a1");
    try {
        const allowed = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        const denied = await emitAck(client, "branch:join", { branchId: BRANCH_A2 });
        assert.equal(allowed.success, true);
        assert.equal(denied.success, false);
        assert.equal(server.io.sockets.adapter.rooms.get(`branch:${BRANCH_A1}`)?.has(client.id), true);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A2}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("10. Cashier access follows verified cashier event requirements (assigned branch only)", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-cashier-a1");
    try {
        const allowed = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        const denied = await emitAck(client, "branch:join", { branchId: BRANCH_A2 });
        assert.equal(allowed.success, true);
        assert.equal(denied.success, false);
        assert.equal(server.io.sockets.adapter.rooms.get(`branch:${BRANCH_A1}`)?.has(client.id), true);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A2}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("11. Customer can access their own order room", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-customer-1");
    try {
        const res = await emitAck(client, "order:join", { orderId: ORDER_CUST_1 });
        assert.equal(res.success, true);
        assert.equal(server.io.sockets.adapter.rooms.get(`order:${ORDER_CUST_1}`)?.has(client.id), true);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("12. Customer cannot access another customer's order room", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-customer-1");
    try {
        const res = await emitAck(client, "order:join", { orderId: ORDER_CUST_2 });
        assert.equal(res.success, false);
        assert.equal(server.io.sockets.adapter.rooms.has(`order:${ORDER_CUST_2}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("13. Customer cannot access staff-only branch streams", async () => {
    const server = await startTestServer();
    const client = await connectClient(server.url, "uid-customer-1");
    try {
        const res = await emitAck(client, "branch:join", { branchId: BRANCH_A1 });
        assert.equal(res.success, false);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A1}`), false);
    } finally {
        client.disconnect();
        await server.close();
    }
});

test("14. Unauthorized joins (including driver, mismatched restaurantId, malformed IDs) do not create room membership", async () => {
    const server = await startTestServer();
    const driverClient = await connectClient(server.url, "uid-driver-a1");
    const adminClient = await connectClient(server.url, "uid-admin-a");
    try {
        const driverRes = await emitAck(driverClient, "branch:join", { branchId: BRANCH_A1 });
        assert.equal(driverRes.success, false);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A1}`), false);

        const mismatchRes = await emitAck(adminClient, "branch:join", { branchId: BRANCH_A1, restaurantId: REST_B });
        assert.equal(mismatchRes.success, false);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A1}`), false);

        const malformedBranchRes = await emitAck(adminClient, "branch:join", { branchId: "not-a-uuid" });
        assert.equal(malformedBranchRes.success, false);

        const malformedOrderRes = await emitAck(adminClient, "order:join", { orderId: "not-a-uuid" });
        assert.equal(malformedOrderRes.success, false);
    } finally {
        driverClient.disconnect();
        adminClient.disconnect();
        await server.close();
    }
});

test("branch:leave and order:leave remove room membership cleanly", async () => {
    const server = await startTestServer();
    const adminClient = await connectClient(server.url, "uid-admin-a");
    const custClient = await connectClient(server.url, "uid-customer-1");
    try {
        await emitAck(adminClient, "branch:join", { branchId: BRANCH_A1 });
        assert.equal(server.io.sockets.adapter.rooms.get(`branch:${BRANCH_A1}`)?.has(adminClient.id), true);
        const leaveBranchRes = await emitAck(adminClient, "branch:leave", { branchId: BRANCH_A1 });
        assert.equal(leaveBranchRes.success, true);
        assert.equal(server.io.sockets.adapter.rooms.has(`branch:${BRANCH_A1}`), false);

        await emitAck(custClient, "order:join", { orderId: ORDER_CUST_1 });
        assert.equal(server.io.sockets.adapter.rooms.get(`order:${ORDER_CUST_1}`)?.has(custClient.id), true);
        const leaveOrderRes = await emitAck(custClient, "order:leave", { orderId: ORDER_CUST_1 });
        assert.equal(leaveOrderRes.success, true);
        assert.equal(server.io.sockets.adapter.rooms.has(`order:${ORDER_CUST_1}`), false);
    } finally {
        adminClient.disconnect();
        custClient.disconnect();
        await server.close();
    }
});
