import test from "node:test";
import assert from "node:assert/strict";

// Supply inert configuration before loading the database and Firebase modules.
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID = "restaurant-module-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, controller, { authenticate }, { default: restaurantRoutes }] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/restaurants/restaurant.controller.js"),
    import("../../src/middleware/authenticate.js"),
    import("../../src/modules/restaurants/restaurant.routes.js")
]);
const { getRestaurantSummary } = await import("../../src/modules/orders/order.controller.js");

const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

test("lists active restaurants successfully", async (t) => {
    const restaurants = [
        { id: restaurantId, name: "Cafe", image_url: "https://cdn.example.test/cafe.jpg", status: "active" },
        { id: branchId, name: "No image", image_url: null, status: "active" }
    ];
    const query = t.mock.method(pool, "query", async (sql) => {
        assert.match(sql, /description,\s*image_url,\s*status/);
        assert.match(sql, /WHERE status = 'active'/);
        return { rows: restaurants };
    });
    const res = response();
    await controller.getRestaurants({}, res, assert.fail);
    assert.deepEqual(res.body, { success: true, restaurants });
    assert.equal(query.mock.callCount(), 1);
});

test("restaurant detail preserves a NULL image_url", async (t) => {
    const restaurant = { id: restaurantId, name: "Cafe", description: null, image_url: null, status: "active" };
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /description,\s*image_url,\s*status/);
        assert.match(sql, /WHERE id = \$1 AND status = 'active'/);
        assert.deepEqual(params, [restaurantId]);
        return { rows: [restaurant] };
    });
    const res = response();
    await controller.getRestaurantById({ params: { id: restaurantId } }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, restaurant });
    assert.equal(query.mock.callCount(), 1);
});

test("authenticated restaurant summary returns image_url without changing summary data", async (t) => {
    let queries = 0;
    t.mock.method(pool, "query", async (sql) => {
        queries += 1;
        if (sql.includes("FROM restaurant_memberships rm")) {
            assert.match(sql, /r\.image_url/);
            return { rows: [{ id: restaurantId, name: "Cafe", image_url: null }] };
        }
        if (sql.includes("GROUP BY o.status")) return { rows: [{ status: "completed", count: 2 }] };
        if (sql.includes("FROM payments p")) return { rows: [] };
        if (sql.includes("LIMIT 5")) return { rows: [] };
        assert.fail(`Unexpected SQL: ${sql}`);
    });
    const res = response();
    await getRestaurantSummary({
        params: { restaurantId }, user: { uid: "firebase-admin" }
    }, res, assert.fail);
    assert.deepEqual(res.body.restaurant, { id: restaurantId, name: "Cafe", image_url: null });
    assert.equal(res.body.summary.total_orders, 2);
    assert.equal(queries, 4);
});

test("rejects an invalid restaurant id without querying the database", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected query"));
    const res = response();
    await controller.getRestaurantById({ params: { id: "bad-id" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("returns 404 for a missing or inactive restaurant", async (t) => {
    t.mock.method(pool, "query", async () => ({ rows: [] }));
    const res = response();
    await controller.getRestaurantById({ params: { id: restaurantId } }, res, assert.fail);
    assert.equal(res.statusCode, 404);
});

test("public branch endpoint returns active branches with only public fields", async (t) => {
    const branches = [{ id: branchId, restaurant_id: restaurantId, name: "Central", address: "1 Main St" }];
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /r\.status = 'active'/);
        assert.match(sql, /b\.status = 'active'/);
        assert.match(sql, /SELECT b\.id, b\.restaurant_id, b\.name, b\.address/);
        assert.deepEqual(params, [restaurantId]);
        return { rows: branches };
    });
    const res = response();
    await controller.getPublicBranches({ params: { id: restaurantId } }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, branches });
    assert.equal(query.mock.callCount(), 1);
});

test("public branch endpoint returns 404 for an inactive restaurant", async (t) => {
    t.mock.method(pool, "query", async (sql) => {
        assert.match(sql, /r\.status = 'active'/);
        return { rows: [] };
    });
    const res = response();
    await controller.getPublicBranches({ params: { id: restaurantId } }, res, assert.fail);
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, { success: false, message: "Restaurant not found." });
});

test("public branch endpoint returns 404 for a nonexistent restaurant", async (t) => {
    t.mock.method(pool, "query", async () => ({ rows: [] }));
    const res = response();
    await controller.getPublicBranches({ params: { id: restaurantId } }, res, assert.fail);
    assert.equal(res.statusCode, 404);
});

test("public branch endpoint returns an empty array when an active restaurant has no active branches", async (t) => {
    t.mock.method(pool, "query", async (sql) => {
        assert.match(sql, /LEFT JOIN branches/);
        assert.match(sql, /b\.status = 'active'/);
        return { rows: [{ id: null, restaurant_id: null, name: null, address: null }] };
    });
    const res = response();
    await controller.getPublicBranches({ params: { id: restaurantId } }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, branches: [] });
});

test("public branch endpoint rejects an invalid restaurant UUID without querying", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected query"));
    const res = response();
    await controller.getPublicBranches({ params: { id: "bad-id" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("public branch endpoint forwards database errors to the shared error handler", async (t) => {
    const databaseError = new Error("database unavailable");
    t.mock.method(pool, "query", async () => { throw databaseError; });
    let forwarded;
    await controller.getPublicBranches({ params: { id: restaurantId } }, response(), (error) => { forwarded = error; });
    assert.equal(forwarded, databaseError);
});

test("dashboard branch route remains protected by authentication", () => {
    const layer = restaurantRoutes.stack.find((entry) => entry.route?.path === "/:id/branches");
    assert.ok(layer);
    assert.equal(layer.route.methods.get, true);
    assert.equal(layer.route.stack[0].handle, authenticate);
});

test("dashboard branch endpoint returns only branches allowed by an active restaurant-wide Admin", async (t) => {
    const branch = { id: branchId, restaurant_id: restaurantId, name: "Central" };
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /rm\.role = 'admin'/);
        assert.match(sql, /em\.role IN \('admin', 'manager', 'cashier'\) AND em\.branch_id = b\.id/);
        assert.match(sql, /rm\.status = 'active'/);
        assert.deepEqual(params, ["firebase-admin", restaurantId]);
        return { rows: [{ authorized: true, branches: [branch] }] };
    });
    const res = response();
    await controller.getDashboardBranches({ params: { id: restaurantId }, user: { uid: "firebase-admin" } }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, branches: [branch] });
    assert.equal(query.mock.callCount(), 1);
});

test("dashboard branch endpoint returns only explicitly assigned active Manager branches", async (t) => {
    const branch = { id: branchId, restaurant_id: restaurantId, name: "Central" };
    t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /rm\.status = 'active'/);
        assert.match(sql, /em\.role IN \('admin', 'manager', 'cashier'\) AND EXISTS/);
        assert.match(sql, /em\.role IN \('admin', 'manager', 'cashier'\) AND em\.branch_id = b\.id/);
        assert.deepEqual(params, ["firebase-manager", restaurantId]);
        return { rows: [{ authorized: true, branches: [branch] }] };
    });
    const res = response();
    await controller.getDashboardBranches({ params: { id: restaurantId }, user: { uid: "firebase-manager" } }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, branches: [branch] });
});

test("dashboard branch endpoint denies an unassigned restaurant and does not list branches", async (t) => {
    const query = t.mock.method(pool, "query", async (sql) => {
        assert.match(sql, /rm\.role = 'admin'/);
        assert.match(sql, /rm\.role IN \('manager', 'cashier'\)/);
        return { rows: [{ authorized: false, branches: [] }] };
    });
    const res = response();
    await controller.getDashboardBranches({ params: { id: restaurantId }, user: { uid: "firebase-manager" } }, res, assert.fail);
    assert.equal(res.statusCode, 403);
    assert.equal(query.mock.callCount(), 1);
});

test("dashboard branch endpoint permits an active cashier only on the explicitly assigned active branch", async (t) => {
    const branch = { id: branchId, restaurant_id: restaurantId, name: "Central" };
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /rm\.role IN \('manager', 'cashier'\) AND rm\.branch_id IS NOT NULL/);
        assert.match(sql, /em\.role IN \('admin', 'manager', 'cashier'\) AND em\.branch_id = b\.id/);
        assert.match(sql, /rm\.status = 'active'/);
        assert.match(sql, /r\.status = 'active'/);
        assert.match(sql, /b\.status = 'active'/);
        assert.deepEqual(params, ["firebase-cashier", restaurantId]);
        return { rows: [{ authorized: true, branches: [branch] }] };
    });
    const res = response();
    await controller.getDashboardBranches({ params: { id: restaurantId }, user: { uid: "firebase-cashier" } }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, branches: [branch] });
    assert.equal(query.mock.callCount(), 1);
});

test("dashboard branch endpoint rejects malformed restaurant IDs before querying", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected query"));
    const res = response();
    await controller.getDashboardBranches({ params: { id: "not-a-uuid" }, user: { uid: "firebase-manager" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("rejects invalid update fields before querying the database", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected query"));
    const res = response();
    await controller.patchRestaurant({
        params: { id: restaurantId },
        body: { status: "deleted" },
        user: { uid: "firebase-user" }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("rejects unsafe restaurant image_url schemes before querying", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected query"));
    const res = response();
    await controller.patchRestaurant({
        params: { id: restaurantId }, body: { image_url: "javascript:alert(1)" },
        user: { uid: "firebase-user" }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("accepts a relative restaurant image path", async (t) => {
    const imagePath = "/assets/restaurants/cafe.png";
    const updated = { id: restaurantId, name: "Cafe", image_url: imagePath, status: "active" };
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.ok(sql.startsWith("UPDATE"));
        assert.equal(params[5], true);
        assert.equal(params[6], imagePath);
        return { rows: [updated] };
    });
    const res = response();
    await controller.patchRestaurant({
        params: { id: restaurantId }, body: { image_url: imagePath },
        user: { uid: "firebase-admin" }
    }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, restaurant: updated });
    assert.equal(query.mock.callCount(), 1);
});

test("requires authentication for restaurant updates", async () => {
    const res = response();
    let called = false;
    await authenticate({ headers: {} }, res, () => { called = true; });
    assert.equal(res.statusCode, 401);
    assert.equal(called, false);
});

test("denies updates without an active restaurant-wide Admin membership", async (t) => {
    let calls = 0;
    t.mock.method(pool, "query", async (sql) => {
        calls += 1;
        return sql.startsWith("UPDATE") ? { rows: [] } : { rowCount: 1, rows: [{}] };
    });
    const res = response();
    let forwarded;
    await controller.patchRestaurant({
        params: { id: restaurantId },
        body: { name: "Updated" },
        user: { uid: "firebase-user" }
    }, res, (error) => { forwarded = error; });
    assert.equal(forwarded.status, 403);
    assert.equal(calls, 2);
});

test("updates a restaurant for an authorized restaurant-wide Admin", async (t) => {
    const imageUrl = "https://cdn.example.test/updated-cafe.jpg";
    const updated = { id: restaurantId, name: "Updated Cafe", image_url: imageUrl, status: "active" };
    t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /rm\.branch_id IS NULL/);
        assert.match(sql, /rm\.status = 'active'/);
        assert.match(sql, /rm\.role = 'admin'/);
        assert.match(sql, /image_url = CASE WHEN \$6 THEN \$7 ELSE r\.image_url END/);
        assert.match(sql, /u\.firebase_uid = \$8/);
        assert.equal(params[0], restaurantId);
        assert.equal(params[5], true);
        assert.equal(params[6], imageUrl);
        assert.equal(params[7], "firebase-admin");
        return { rows: [updated] };
    });
    const res = response();
    await controller.patchRestaurant({
        params: { id: restaurantId },
        body: { name: "Updated Cafe", image_url: imageUrl },
        user: { uid: "firebase-admin" }
    }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, restaurant: updated });
});

test("restaurant Admin can clear image_url with null", async (t) => {
    const updated = { id: restaurantId, name: "Cafe", image_url: null, status: "active" };
    const query = t.mock.method(pool, "query", async (sql, params) => {
        if (sql.startsWith("UPDATE")) {
            assert.equal(params[5], true);
            assert.equal(params[6], null);
            assert.equal(params[7], "firebase-admin");
            return { rows: [updated] };
        }
        assert.fail("unexpected existence query");
    });
    const res = response();
    await controller.patchRestaurant({
        params: { id: restaurantId }, body: { image_url: null }, user: { uid: "firebase-admin" }
    }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, restaurant: updated });
    assert.equal(query.mock.callCount(), 1);
});

test("prevents a restaurant Admin from lifting a suspension", async (t) => {
    const query = t.mock.method(pool, "query", async (sql) => {
        if (sql.startsWith("UPDATE")) {
            assert.match(sql, /NOT \(r\.status = 'suspended' AND \$5 = 'active'\)/);
            return { rows: [] };
        }
        return { rowCount: 1, rows: [{}] };
    });
    let forwarded;
    await controller.patchRestaurant({
        params: { id: restaurantId }, body: { status: "active" },
        user: { uid: "firebase-admin" }
    }, response(), (error) => { forwarded = error; });
    assert.equal(forwarded.status, 403);
    assert.equal(query.mock.callCount(), 2);
});

test("passes database constraint errors to the shared error handler", async (t) => {
    const constraintError = Object.assign(new Error("unique violation"), { code: "23505" });
    t.mock.method(pool, "query", async () => { throw constraintError; });
    let forwarded;
    await controller.patchRestaurant({
        params: { id: restaurantId },
        body: { name: "Updated" },
        user: { uid: "firebase-user" }
    }, response(), (error) => { forwarded = error; });
    assert.equal(forwarded, constraintError);
});
