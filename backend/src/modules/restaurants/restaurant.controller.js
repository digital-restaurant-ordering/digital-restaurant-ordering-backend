import { getRestaurant, listDashboardBranches, listPublicBranches, listRestaurants, updateRestaurant } from "./restaurant.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RESTAURANT_STATUSES = new Set(["active", "inactive", "suspended"]);
const fail = (res, status, message) => res.status(status).json({ success: false, message });

function validateImageUrl(value) {
    if (value === null) return { value: null };
    if (typeof value !== "string") return { error: "image_url must be an HTTP(S) URL, a relative path, or null." };

    const imageUrl = value.trim();
    if (!imageUrl) return { value: null };
    if (imageUrl.length > 2048 || /[\u0000-\u001f\u007f\\]/.test(imageUrl)) {
        return { error: "image_url must be at most 2048 characters and contain no control characters or backslashes." };
    }

    if (/^[a-z][a-z\d+.-]*:/i.test(imageUrl)) {
        try {
            const parsed = new URL(imageUrl);
            if (!["http:", "https:"].includes(parsed.protocol)
                || !parsed.hostname
                || parsed.username
                || parsed.password) {
                return { error: "image_url must be an HTTP(S) URL, a relative path, or null." };
            }
        } catch {
            return { error: "image_url must be an HTTP(S) URL, a relative path, or null." };
        }
    } else if (imageUrl.startsWith("//")) {
        return { error: "image_url must be an HTTP(S) URL, a relative path, or null." };
    }

    return { value: imageUrl };
}

export async function getRestaurants(req, res, next) {
    try {
        return res.json({ success: true, restaurants: await listRestaurants() });
    } catch (error) { return next(error); }
}

export async function getRestaurantById(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid restaurant id is required.");
    try {
        const restaurant = await getRestaurant(id);
        return restaurant
            ? res.json({ success: true, restaurant })
            : fail(res, 404, "Restaurant not found.");
    } catch (error) { return next(error); }
}

export async function getDashboardBranches(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid restaurant id is required.");
    try {
        const branches = await listDashboardBranches(id, req.user.uid);
        if (branches === null) {
            return fail(res, 403, "An active Admin or branch-specific Manager membership is required for this restaurant.");
        }
        return res.json({ success: true, branches });
    } catch (error) { return next(error); }
}

export async function getPublicBranches(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid restaurant id is required.");
    try {
        const branches = await listPublicBranches(id);
        return branches === null
            ? fail(res, 404, "Restaurant not found.")
            : res.json({ success: true, branches });
    } catch (error) { return next(error); }
}

export async function patchRestaurant(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid restaurant id is required.");

    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)) {
        return fail(res, 400, "Request body must be a JSON object.");
    }
    const changes = {};
    if (body.name !== undefined) {
        if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 150) {
            return fail(res, 400, "name must be a non-empty string of at most 150 characters.");
        }
        changes.name = body.name.trim();
    }
    if (body.description !== undefined) {
        if (body.description !== null && typeof body.description !== "string") {
            return fail(res, 400, "description must be a string or null.");
        }
        changes.description = body.description;
    }
    if (body.status !== undefined) {
        if (!RESTAURANT_STATUSES.has(body.status)) {
            return fail(res, 400, "status must be active, inactive, or suspended.");
        }
        changes.status = body.status;
    }
    if (body.image_url !== undefined) {
        const image = validateImageUrl(body.image_url);
        if (image.error) return fail(res, 400, image.error);
        changes.imageUrl = image.value;
    }
    if (Object.keys(changes).length === 0) return fail(res, 400, "Provide at least one restaurant field to update.");

    try {
        const restaurant = await updateRestaurant(id, changes, req.user.uid);
        return restaurant
            ? res.json({ success: true, restaurant })
            : fail(res, 404, "Restaurant not found.");
    } catch (error) { return next(error); }
}
