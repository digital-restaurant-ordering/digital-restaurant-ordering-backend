import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import express from "express";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "category-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [
    { default: pool },
    { default: categoryRoutes },
    { errorHandler },
    { getCategories, patchCategory, postCategory }
] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/categories/category.routes.js"),
    import("../../src/middleware/errorHandler.js"),
    import("../../src/modules/categories/category.controller.js")
]);

const ACTIVE_RESTAURANT = "10000000-0000-4000-8000-000000000001";
const INACTIVE_RESTAURANT = "10000000-0000-4000-8000-000000000002";
const SUSPENDED_RESTAURANT = "10000000-0000-4000-8000-000000000003";
const CATEGORY_ID = "50000000-0000-4000-8000-000000000001";

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

test("GET /categories route allows unauthenticated public browsing while POST and PATCH require auth", async (t) => {
    t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /FROM restaurants r/);
        assert.match(sql, /r\.status = 'active'/);
        assert.match(sql, /c\.is_active = TRUE/);
        assert.deepEqual(params, [ACTIVE_RESTAURANT]);
        return {
            rows: [{
                id: CATEGORY_ID,
                restaurant_id: ACTIVE_RESTAURANT,
                name: "Khmer Favorites",
                description: null,
                sort_order: 1,
                is_active: true
            }]
        };
    });

    const app = express();
    app.use(express.json());
    app.use("/api/v1/categories", categoryRoutes);
    app.use(errorHandler);

    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
        const publicRes = await fetch(`http://127.0.0.1:${port}/api/v1/categories?restaurant_id=${ACTIVE_RESTAURANT}`);
        assert.equal(publicRes.status, 200);
        const publicBody = await publicRes.json();
        assert.equal(publicBody.success, true);
        assert.equal(publicBody.categories.length, 1);

        const postUnauth = await fetch(`http://127.0.0.1:${port}/api/v1/categories`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ restaurant_id: ACTIVE_RESTAURANT, name: "New" })
        });
        assert.equal(postUnauth.status, 401);

        const patchUnauth = await fetch(`http://127.0.0.1:${port}/api/v1/categories/${CATEGORY_ID}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Updated" })
        });
        assert.equal(patchUnauth.status, 401);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test("getCategories returns active categories for an active restaurant and empty array when none exist", async (t) => {
    let call = 0;
    t.mock.method(pool, "query", async (sql) => {
        call += 1;
        assert.match(sql, /r\.status = 'active'/);
        assert.match(sql, /c\.is_active = TRUE/);
        if (call === 1) {
            return { rows: [{ id: CATEGORY_ID, restaurant_id: ACTIVE_RESTAURANT, name: "Drinks", is_active: true }] };
        }
        return { rows: [{ id: null, restaurant_id: null, name: null }] };
    });

    const res1 = response();
    await getCategories({ query: { restaurant_id: ACTIVE_RESTAURANT } }, res1, assert.fail);
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.categories.length, 1);

    const res2 = response();
    await getCategories({ query: { restaurant_id: ACTIVE_RESTAURANT } }, res2, assert.fail);
    assert.equal(res2.statusCode, 200);
    assert.deepEqual(res2.body.categories, []);
});

test("getCategories rejects inactive or suspended restaurants with 404", async (t) => {
    t.mock.method(pool, "query", async () => ({ rows: [] }));

    for (const id of [INACTIVE_RESTAURANT, SUSPENDED_RESTAURANT]) {
        const res = response();
        await getCategories({ query: { restaurant_id: id } }, res, assert.fail);
        assert.equal(res.statusCode, 404);
        assert.equal(res.body.success, false);
    }
});

test("getCategories rejects invalid restaurant_id without querying", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected database query"));
    const res = response();
    await getCategories({ query: { restaurant_id: "not-a-uuid" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("postCategory allows active restaurant-wide Admin and rejects unauthorized users", async (t) => {
    let call = 0;
    t.mock.method(pool, "query", async (sql) => {
        call += 1;
        assert.match(sql, /rm\.branch_id IS NULL AND rm\.status = 'active'\s+AND rm\.role = 'admin'/);
        if (call === 1) {
            return { rows: [{ id: CATEGORY_ID, restaurant_id: ACTIVE_RESTAURANT, name: "Soups", sort_order: 0, is_active: true }] };
        }
        return { rows: [] };
    });

    const okRes = response();
    await postCategory({ user: { uid: "admin-uid" }, body: { restaurant_id: ACTIVE_RESTAURANT, name: "Soups" } }, okRes, assert.fail);
    assert.equal(okRes.statusCode, 201);
    assert.equal(okRes.body.category.name, "Soups");

    let forbiddenError = null;
    await postCategory({ user: { uid: "non-admin-uid" }, body: { restaurant_id: ACTIVE_RESTAURANT, name: "Soups" } }, response(), (err) => { forbiddenError = err; });
    assert.equal(forbiddenError?.status, 403);
});

test("patchCategory allows active restaurant-wide Admin and rejects unauthorized users", async (t) => {
    let call = 0;
    t.mock.method(pool, "query", async (sql) => {
        call += 1;
        if (call === 1) {
            assert.match(sql, /rm\.branch_id IS NULL AND rm\.status = 'active'\s+AND rm\.role = 'admin'/);
            return { rows: [{ id: CATEGORY_ID, restaurant_id: ACTIVE_RESTAURANT, name: "Updated", is_active: true }] };
        }
        if (call === 2) {
            return { rows: [] };
        }
        return { rowCount: 1, rows: [{ "?column?": 1 }] };
    });

    const okRes = response();
    await patchCategory({ params: { id: CATEGORY_ID }, user: { uid: "admin-uid" }, body: { name: "Updated" } }, okRes, assert.fail);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.category.name, "Updated");

    let forbiddenError = null;
    await patchCategory({ params: { id: CATEGORY_ID }, user: { uid: "non-admin-uid" }, body: { name: "Hacked" } }, response(), (err) => { forbiddenError = err; });
    assert.equal(forbiddenError?.status, 403);
});
