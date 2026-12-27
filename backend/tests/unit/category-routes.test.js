import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "category-route-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: categoryRoutes }, { default: pool }] = await Promise.all([
    import("../../src/modules/categories/category.routes.js"),
    import("../../src/config/database.js")
]);

const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

test("category POST authorization requires an active restaurant-wide admin", async (t) => {
    const postRoute = categoryRoutes.stack.find((layer) =>
        layer.route?.path === "/" && layer.route.methods.post
    );
    assert.ok(postRoute, "POST / category route should exist");

    // The route order is authenticate, authorize, then controller.
    const authorizeCategoryPost = postRoute.route.stack[1].handle;
    const query = t.mock.method(pool, "query", async (_sql, params) => {
        assert.deepEqual(params, ["firebase-manager", restaurantId, ["admin"], null]);
        return { rows: [] };
    });
    const res = response();
    let nextCalled = false;

    await authorizeCategoryPost({
        user: { uid: "firebase-manager" },
        params: {},
        query: {},
        body: { restaurant_id: restaurantId }
    }, res, () => { nextCalled = true; });

    assert.equal(query.mock.callCount(), 1);
    assert.equal(res.statusCode, 403);
    assert.equal(nextCalled, false);
});
