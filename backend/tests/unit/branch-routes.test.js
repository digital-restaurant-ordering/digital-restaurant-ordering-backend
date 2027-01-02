import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID = "branch-route-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: routes }, { default: apiRoutes }, controller, service, restaurantController, { authenticate }, { default: pool }] = await Promise.all([
    import("../../src/modules/branches/branch.routes.js"),
    import("../../src/routes/index.js"),
    import("../../src/modules/branches/branch.controller.js"),
    import("../../src/modules/branches/branch.service.js"),
    import("../../src/modules/restaurants/restaurant.controller.js"),
    import("../../src/middleware/authenticate.js"),
    import("../../src/config/database.js")
]);

const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
const secondBranchId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
function response() {
    return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

function mockClient(t, query) {
    const client = { query, release: t.mock.fn() };
    client.connectMock = t.mock.method(pool, "connect", async () => client);
    return client;
}

function branchMutationClient(t, { role = "admin", membership = true, result, mutationError } = {}) {
    const statements = [];
    const client = mockClient(t, async (sql, params) => {
        statements.push({ sql, params });
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 0 };
        if (sql.startsWith("SELECT id FROM restaurants WHERE")) return { rows: [{ id: restaurantId }] };
        if (sql.startsWith("SELECT restaurant_id FROM branches WHERE")) {
            return { rows: [{ restaurant_id: restaurantId }] };
        }
        if (sql.includes("FROM branches") && sql.includes("FOR UPDATE")) {
            return { rows: [{ id: branchId, restaurant_id: restaurantId }] };
        }
        if (sql.startsWith("SELECT id FROM users WHERE")) return { rows: [{ id: "database-user-id" }] };
        if (sql.includes("FROM restaurant_memberships rm")) {
            return { rows: membership ? [{ id: "membership-id", role }] : [] };
        }
        if (sql.startsWith("INSERT INTO branches") || sql.startsWith("UPDATE branches SET")) {
            if (mutationError) throw mutationError;
            const mutationResult = typeof result === "function" ? result(sql, params) : result;
            return { rows: mutationResult ? [mutationResult] : [], rowCount: mutationResult ? 1 : 0 };
        }
        throw new Error(`Unexpected branch mutation query: ${sql}`);
    });
    return { client, statements };
}

test("branch, table, and branch-menu routes require authentication", () => {
    for (const [path, method] of [
        ["/restaurants/:restaurantId/branches/manage", "get"], ["/restaurants/:restaurantId/branches", "post"],
        ["/branches/:id", "patch"], ["/branches/:id", "delete"],
        ["/branches/:branchId/tables", "get"], ["/branches/:branchId/tables", "post"],
        ["/branches/:branchId/menu-items", "post"], ["/branches/:branchId/menu-items/:menuItemId", "patch"],
        ["/tables/:id", "patch"], ["/tables/:id", "delete"]
    ]) {
        const route = routes.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
        assert.ok(route, `${method.toUpperCase()} ${path}`);
        assert.equal(route.route.stack[0].handle, authenticate);
    }
});

test("composed branch routes preserve the dashboard contract and isolate management listing", async (t) => {
    const composedRoutes = apiRoutes.stack.flatMap((mount) => mount.handle?.stack ?? []);
    const dashboardRoutes = composedRoutes.filter((layer) =>
        layer.route?.path === "/:id/branches" && layer.route.methods.get);
    const managementRoutes = composedRoutes.filter((layer) =>
        layer.route?.path === "/restaurants/:restaurantId/branches/manage" && layer.route.methods.get);

    assert.equal(dashboardRoutes.length, 1);
    assert.equal(managementRoutes.length, 1);
    const dashboardRoute = dashboardRoutes[0].route.stack;
    const managementRoute = managementRoutes[0].route.stack;
    assert.equal(dashboardRoute[0].handle, authenticate);
    assert.equal(dashboardRoute[1].handle, restaurantController.getDashboardBranches);
    assert.equal(managementRoute[0].handle, authenticate);
    assert.equal(managementRoute[1].handle, controller.getBranches);
    assert.equal(routes.stack.some((layer) =>
        layer.route?.path === "/restaurants/:restaurantId/branches" && layer.route.methods.get), false);

    const dashboardBranches = [{ id: branchId, restaurant_id: restaurantId, name: "Central" }];
    t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /r\.status = 'active'/);
        assert.match(sql, /b\.status = 'active'/);
        assert.match(sql, /em\.role IN \('admin', 'manager', 'cashier'\)/);
        assert.deepEqual(params, ["firebase-cashier", restaurantId]);
        return { rows: [{ authorized: true, branches: dashboardBranches }] };
    });
    const dashboardResponse = response();
    await dashboardRoute[1].handle({
        params: { id: restaurantId }, user: { uid: "firebase-cashier" }
    }, dashboardResponse, assert.fail);
    assert.deepEqual(dashboardResponse.body, { success: true, branches: dashboardBranches });

    const managedBranches = [
        { id: branchId, restaurant_id: restaurantId, name: "Central", address: "Main", status: "active" },
        { id: secondBranchId, restaurant_id: restaurantId, name: "West", address: "West", status: "inactive" }
    ];
    const client = mockClient(t, async (sql) => {
        assert.match(sql, /rm\.role = 'manager' AND rm\.branch_id = b\.id/);
        assert.doesNotMatch(sql, /b\.status = 'active'/);
        return { rows: managedBranches };
    });
    const managementResponse = response();
    await managementRoute[1].handle({
        params: { restaurantId }, user: { uid: "firebase-manager" }
    }, managementResponse, assert.fail);
    assert.deepEqual(managementResponse.body, { success: true, branches: managedBranches });
    assert.equal(client.release.mock.callCount(), 1);
});

test("restaurant-wide Admin can create a branch", async (t) => {
    const created = {
        id: branchId, restaurant_id: restaurantId, name: "Central",
        address: "1 Main Street", phone: null, status: "active"
    };
    const { client, statements } = branchMutationClient(t, { role: "admin", result: created });
    const res = response();
    await controller.postBranch({
        params: { restaurantId }, user: { uid: "firebase-admin" },
        body: { name: " Central ", address: " 1 Main Street " }
    }, res, assert.fail);
    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.body, { success: true, branch: created });
    assert.equal(client.release.mock.callCount(), 1);
    assert.equal(client.connectMock.mock.callCount(), 1);
    assert.equal(statements.length, 6);
    assert.deepEqual(statements.slice(0, 3).map(({ sql }) => sql), [
        "BEGIN",
        "SELECT id FROM restaurants WHERE id = $1 AND status = 'active' FOR SHARE",
        "SELECT id FROM users WHERE firebase_uid = $1 FOR SHARE"
    ]);
    assert.match(statements[3].sql, /FROM restaurant_memberships rm/);
    assert.match(statements[3].sql, /rm\.role = 'admin' AND rm\.branch_id IS NULL/);
    assert.match(statements[3].sql, /FOR SHARE/);
    assert.match(statements[4].sql, /INSERT INTO branches/);
    assert.deepEqual(statements[4].params, [restaurantId, "Central", "1 Main Street", null]);
    assert.equal(statements[5].sql, "COMMIT");
});

test("Manager listing is restricted to their assigned branches, including multi-branch assignments", async (t) => {
    const branches = [
        { id: branchId, restaurant_id: restaurantId, name: "Central", status: "active" },
        { id: secondBranchId, restaurant_id: restaurantId, name: "West", status: "inactive" }
    ];
    const client = mockClient(t, async (sql, params) => {
        assert.match(sql, /u\.firebase_uid = \$1/);
        assert.match(sql, /rm\.restaurant_id = b\.restaurant_id/);
        assert.match(sql, /rm\.status = 'active'/);
        assert.match(sql, /rm\.role = 'manager' AND rm\.branch_id = b\.id/);
        assert.doesNotMatch(sql, /b\.status = 'active'/);
        assert.deepEqual(params, ["firebase-manager", restaurantId]);
        return { rows: branches };
    });
    const res = response();
    await controller.getBranches({
        params: { restaurantId }, user: { uid: "firebase-manager" }
    }, res, assert.fail);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, branches });
    assert.equal(client.release.mock.callCount(), 1);
});

test("unscoped Manager has no branch-list access", async (t) => {
    let call = 0;
    const client = mockClient(t, async (sql) => {
        call += 1;
        assert.match(sql, /rm\.status = 'active'/);
        assert.match(sql, /rm\.role = 'manager'/);
        assert.doesNotMatch(sql, /rm\.role = 'manager' AND rm\.branch_id IS NULL/);
        return call === 1 ? { rows: [] } : { rows: [], rowCount: 0 };
    });
    let error;
    await service.listBranches(restaurantId, "firebase-unscoped-manager")
        .catch((caught) => { error = caught; });
    assert.equal(error?.status, 403);
    assert.equal(client.release.mock.callCount(), 1);
});

test("restaurant-wide Admin branch listing includes inactive branches", async (t) => {
    const branches = [
        { id: branchId, restaurant_id: restaurantId, name: "Central", status: "active" },
        { id: secondBranchId, restaurant_id: restaurantId, name: "West", status: "inactive" }
    ];
    mockClient(t, async (sql) => {
        assert.match(sql, /rm\.role = 'admin' AND rm\.branch_id IS NULL/);
        assert.doesNotMatch(sql, /b\.status = 'active'/);
        return { rows: branches };
    });
    const res = response();
    await controller.getBranches({
        params: { restaurantId }, user: { uid: "firebase-admin" }
    }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, branches });
});

test("Manager can update details of an assigned branch", async (t) => {
    const updated = {
        id: branchId, restaurant_id: restaurantId, name: "Central Cafe",
        address: "2 Main Street", phone: null, status: "active"
    };
    const { client, statements } = branchMutationClient(t, { role: "manager", result: updated });
    const res = response();
    await controller.patchBranch({
        params: { id: branchId }, user: { uid: "firebase-manager" },
        body: { name: " Central Cafe " }
    }, res, assert.fail);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, branch: updated });
    assert.equal(client.release.mock.callCount(), 1);
    assert.deepEqual(statements.map(({ sql }) => sql.slice(0, 5)), [
        "BEGIN", "SELEC", "SELEC", "SELEC", "SELEC", "SELEC", "UPDAT", "COMMI"
    ]);
    assert.match(statements[1].sql, /SELECT restaurant_id FROM branches/);
    assert.match(statements[2].sql, /FROM restaurants WHERE id = \$1 AND status = 'active' FOR SHARE/);
    assert.match(statements[3].sql, /FROM branches[\s\S]+FOR UPDATE/);
    assert.match(statements[4].sql, /FROM users WHERE firebase_uid = \$1 FOR SHARE/);
    assert.match(statements[5].sql, /rm\.role = 'manager' AND rm\.branch_id = \$3/);
    assert.match(statements[5].sql, /rm\.status = 'active'/);
    assert.match(statements[5].sql, /FOR SHARE/);
    assert.deepEqual(statements[6].params, [branchId, "Central Cafe", null, false, null, null, restaurantId]);
    assert.equal(client.connectMock.mock.callCount(), 1);
    assert.equal(statements[statements.length - 1].sql, "COMMIT");
});

test("restaurant-wide Admin can update branch details", async (t) => {
    const updated = {
        id: branchId, restaurant_id: restaurantId, name: "Central",
        address: "2 Main Street", phone: null, status: "active"
    };
    const { statements } = branchMutationClient(t, { role: "admin", result: updated });
    const res = response();
    await controller.patchBranch({
        params: { id: branchId }, user: { uid: "firebase-admin" },
        body: { address: "2 Main Street" }
    }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, branch: updated });
    assert.match(statements[5].sql, /rm\.role = 'admin' AND rm\.branch_id IS NULL/);
});

test("Manager cannot create a branch or change branch status", async (t) => {
    const { client, statements } = branchMutationClient(t, { role: "manager", membership: false });
    let createError;
    await controller.postBranch({
        params: { restaurantId }, user: { uid: "firebase-manager" },
        body: { name: "New", address: "New address" }
    }, response(), (error) => { createError = error; });
    assert.equal(createError?.status, 403);

    let statusError;
    await controller.patchBranch({
        params: { id: branchId }, user: { uid: "firebase-manager" },
        body: { status: "inactive" }
    }, response(), (error) => { statusError = error; });
    assert.equal(statusError?.status, 403);

    let deleteError;
    await controller.deleteBranch({
        params: { id: branchId }, user: { uid: "firebase-manager" }
    }, response(), (error) => { deleteError = error; });
    assert.equal(deleteError?.status, 403);
    assert.equal(client.release.mock.callCount(), 3);
    assert.equal(statements.filter(({ sql }) => sql === "ROLLBACK").length, 3);
    assert.equal(statements.some(({ sql }) => sql.startsWith("INSERT INTO branches") || sql.startsWith("UPDATE branches SET")), false);
});

test("Manager cannot update an unassigned branch", async (t) => {
    const { client, statements } = branchMutationClient(t, { role: "manager", membership: false });
    let error;
    await service.updateBranch({
        firebaseUid: "firebase-manager", branchId: secondBranchId, changes: { name: "Other branch" }
    }).catch((caught) => { error = caught; });
    assert.equal(error?.status, 403);
    assert.equal(client.release.mock.callCount(), 1);
    assert.equal(statements[statements.length - 1].sql, "ROLLBACK");
});

test("inactive memberships and cross-restaurant branch access are denied", async (t) => {
    const { statements } = branchMutationClient(t, { role: "manager", membership: false });
    let inactiveMembershipError;
    await service.updateBranch({
        firebaseUid: "firebase-manager", branchId, changes: { name: "New name" }
    }).catch((error) => { inactiveMembershipError = error; });
    assert.equal(inactiveMembershipError?.status, 403);

    let crossRestaurantError;
    await service.updateBranch({
        firebaseUid: "firebase-manager", branchId, changes: { name: "Other restaurant" }
    }).catch((error) => { crossRestaurantError = error; });
    assert.equal(crossRestaurantError?.status, 403);
    assert.equal(statements.filter(({ sql }) => sql === "ROLLBACK").length, 2);
});

test("only a restaurant-wide Admin can activate or deactivate a branch", async (t) => {
    for (const status of ["active", "inactive"]) {
        await t.test(status, async (subtest) => {
            const updated = { id: branchId, restaurant_id: restaurantId, status };
            const { client, statements } = branchMutationClient(subtest, { role: "admin", result: updated });
            const res = response();
            await controller.patchBranch({
                params: { id: branchId }, user: { uid: "firebase-admin" },
                body: { status }
            }, res, assert.fail);
            assert.deepEqual(res.body, { success: true, branch: updated });
            assert.equal(client.release.mock.callCount(), 1);
            assert.match(statements[3].sql, /FOR UPDATE/);
            assert.match(statements[5].sql, /rm\.role = 'admin' AND rm\.branch_id IS NULL/);
            assert.deepEqual(statements[6].params, [branchId, null, null, false, null, status, restaurantId]);
            assert.equal(statements[statements.length - 1].sql, "COMMIT");
        });
    }
});

test("successive Admin status writes leave the last requested status", async (t) => {
    let finalStatus = "active";
    const writtenStatuses = [];
    const { statements } = branchMutationClient(t, {
        role: "admin",
        result: (_sql, params) => {
            finalStatus = params[5];
            writtenStatuses.push(finalStatus);
            return { id: branchId, restaurant_id: restaurantId, status: finalStatus };
        }
    });
    const deactivate = await service.updateBranch({
        firebaseUid: "firebase-admin", branchId, changes: { status: "inactive" }
    });
    const reactivate = await service.updateBranch({
        firebaseUid: "firebase-admin", branchId, changes: { status: "active" }
    });

    assert.deepEqual(writtenStatuses, ["inactive", "active"]);
    assert.equal(deactivate.status, "inactive");
    assert.equal(reactivate.status, "active");
    assert.equal(finalStatus, "active");
    assert.equal(statements.filter(({ sql }) => sql === "BEGIN").length, 2);
    assert.equal(statements.filter(({ sql }) => sql === "COMMIT").length, 2);
    assert.equal(statements.filter(({ sql }) => sql.includes("FROM branches") && sql.includes("FOR UPDATE")).length, 2);
});

test("legacy DELETE deactivates only the branch and preserves historical relationships", async (t) => {
    const deactivated = { id: branchId, restaurant_id: restaurantId, status: "inactive" };
    const { client, statements } = branchMutationClient(t, { role: "admin", result: deactivated });
    const res = response();
    await controller.deleteBranch({
        params: { id: branchId }, user: { uid: "firebase-admin" }
    }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, branch: deactivated });
    const sql = statements.map(({ sql: statement }) => statement);
    assert.match(sql[6], /^UPDATE branches SET status = 'inactive'/);
    assert.doesNotMatch(sql.join("\n"), /DELETE FROM|UPDATE (orders|kitchen_stations|inventory|restaurant_memberships)/i);
    assert.equal(sql[sql.length - 1], "COMMIT");
    assert.equal(client.connectMock.mock.callCount(), 1);
});

test("DELETE reports an already-inactive branch without committing a no-op mutation", async (t) => {
    const { statements } = branchMutationClient(t, { role: "admin" });
    let forwardedError;
    await controller.deleteBranch({
        params: { id: branchId }, user: { uid: "firebase-admin" }
    }, response(), (error) => { forwardedError = error; });
    assert.equal(forwardedError?.status, 404);
    assert.equal(statements[statements.length - 1].sql, "ROLLBACK");
    assert.equal(statements.some(({ sql }) => sql === "COMMIT"), false);
});

test("invalid branch IDs, payloads, and status values fail before database access", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const invalidId = response();
    await controller.getBranches({ params: { restaurantId: "bad" }, user: { uid: "admin" } }, invalidId, assert.fail);
    assert.equal(invalidId.statusCode, 400);

    const invalidCreateStatus = response();
    await controller.postBranch({
        params: { restaurantId }, user: { uid: "admin" },
        body: { name: "Central", address: "1 Main Street", status: "inactive" }
    }, invalidCreateStatus, assert.fail);
    assert.equal(invalidCreateStatus.statusCode, 400);

    const invalidStatus = response();
    await controller.patchBranch({
        params: { id: branchId }, user: { uid: "admin" }, body: { status: "paused" }
    }, invalidStatus, assert.fail);
    assert.equal(invalidStatus.statusCode, 400);

    const mixedStatusAndDetails = response();
    await controller.patchBranch({
        params: { id: branchId }, user: { uid: "admin" },
        body: { status: "inactive", name: "Renamed" }
    }, mixedStatusAndDetails, assert.fail);
    assert.equal(mixedStatusAndDetails.statusCode, 400);

    const invalidDetails = response();
    await controller.patchBranch({
        params: { id: branchId }, user: { uid: "admin" }, body: { name: " " }
    }, invalidDetails, assert.fail);
    assert.equal(invalidDetails.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("duplicate branch names return HTTP 409 for create and update", async (t) => {
    const duplicate = Object.assign(new Error("duplicate key"), {
        code: "23505", constraint: "uq_branches_restaurant_name"
    });
    const { statements } = branchMutationClient(t, { role: "admin", mutationError: duplicate });
    let createError;
    await service.createBranch({
        firebaseUid: "firebase-admin", restaurantId, name: "Central", address: "1 Main Street"
    }).catch((error) => { createError = error; });
    assert.equal(createError?.status, 409);

    let updateError;
    await service.updateBranch({
        firebaseUid: "firebase-manager", branchId, changes: { name: "West" }
    }).catch((error) => { updateError = error; });
    assert.equal(updateError?.status, 409);
    assert.equal(statements.filter(({ sql }) => sql === "BEGIN").length, 2);
    assert.equal(statements.filter(({ sql }) => sql === "ROLLBACK").length, 2);
    assert.equal(statements.filter(({ sql }) => sql === "COMMIT").length, 0);
});

test("unexpected branch mutation errors roll back the transaction", async (t) => {
    const databaseError = Object.assign(new Error("database failure"), { code: "XX000" });
    const { statements } = branchMutationClient(t, { role: "admin", mutationError: databaseError });
    await assert.rejects(
        service.createBranch({
            firebaseUid: "firebase-admin", restaurantId, name: "Central", address: "1 Main Street"
        }),
        (error) => error === databaseError
    );
    assert.equal(statements[0].sql, "BEGIN");
    assert.equal(statements[statements.length - 1].sql, "ROLLBACK");
    assert.equal(statements.some(({ sql }) => sql === "COMMIT"), false);
});

test("rejects malformed table input before acquiring a database connection", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const res = response();
    await controller.postTable({ params: { branchId }, body: { table_number: "  ", capacity: 2 } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("branch creation validates ABA metadata and creates no malformed payload", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const res = response();
    await controller.postBranch({
        params: { restaurantId }, user: { uid: "admin" },
        body: { name: "Central", address: "1 Main Street", aba_qr_image_url: "x".repeat(2049) }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("restaurant Admin branch APIs cannot set or update the platform shared ABA QR", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const createResponse = response();
    await controller.postBranch({
        params: { restaurantId }, user: { uid: "admin" },
        body: { name: "Central", address: "1 Main Street", aba_qr_image_url: "https://example.test/qr.png", aba_account_name: "Cafe" }
    }, createResponse, assert.fail);
    assert.equal(createResponse.statusCode, 400);
    assert.match(createResponse.body.message, /platform-managed/i);

    const updateResponse = response();
    await controller.patchBranch({ params: { id: branchId }, user: { uid: "admin" }, body: { aba_account_name: "Another account" } }, updateResponse, assert.fail);
    assert.equal(updateResponse.statusCode, 400);
    assert.match(updateResponse.body.message, /platform-managed/i);
    assert.equal(connect.mock.callCount(), 0);
});

test("branch menu assignment validates prices and availability before database access", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const res = response();
    await controller.postBranchMenuItem({
        params: { branchId }, user: { uid: "manager" },
        body: { menu_item_id: restaurantId, price: -1 }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});
