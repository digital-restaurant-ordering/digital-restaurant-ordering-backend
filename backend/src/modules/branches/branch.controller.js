import {
    addMenuItemToBranch, createBranch, createTable, deactivateBranch, listBranches,
    getTableQrContext, listTables, updateBranch, updateBranchMenuItem, updateTable
} from "./branch.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const bodyObject = (body) => body && typeof body === "object" && !Array.isArray(body);

function validImageReference(value) {
    if (typeof value !== "string" || !value) return true;
    if (value.startsWith("/") && !value.startsWith("//")) return true;
    try { return new URL(value).protocol === "https:"; }
    catch { return false; }
}

function validBranchBody(body, partial = false) {
    const changes = {};
    const required = (field, value) => !partial && (value === undefined || value === null);
    for (const field of ["name", "address"]) {
        const value = body[field];
        if (required(field, value) || value !== undefined && (typeof value !== "string" || !value.trim() || value.trim().length > (field === "name" ? 150 : 1000))) {
            return { error: `${field} must be a non-empty string${field === "name" ? " of at most 150 characters" : ""}.` };
        }
        if (value !== undefined) changes[field] = value.trim();
    }
    if (body.phone !== undefined) {
        if (body.phone !== null && (typeof body.phone !== "string" || body.phone.length > 30)) return { error: "phone must be a string of at most 30 characters or null." };
        changes.phone = body.phone;
    }
    if (body.status !== undefined) {
        if (!["active", "inactive"].includes(body.status)) return { error: "status must be active or inactive." };
        changes.status = body.status;
    }
    for (const [field, key] of [["aba_qr_image_url", "abaQrImageUrl"], ["aba_account_name", "abaAccountName"]]) {
        const value = body[field];
        const max = field === "aba_qr_image_url" ? 2048 : 150;
        if (value !== undefined && value !== null && (typeof value !== "string" || value.length > max)) return { error: `${field} must be a string of at most ${max} characters or null.` };
        if (field === "aba_qr_image_url" && value && !validImageReference(value)) return { error: "aba_qr_image_url must be an HTTPS URL or a root-relative image path." };
        if (value !== undefined) changes[key] = value?.trim() || null;
    }
    return { changes };
}

export async function getBranches(req, res, next) {
    const { restaurantId } = req.params;
    if (!UUID.test(restaurantId ?? "")) return fail(res, 400, "A valid restaurant id is required.");
    try { return res.json({ success: true, branches: await listBranches(restaurantId, req.user.uid) }); }
    catch (error) { return next(error); }
}

export async function postBranch(req, res, next) {
    const { restaurantId } = req.params;
    if (!UUID.test(restaurantId ?? "")) return fail(res, 400, "A valid restaurant id is required.");
    if (!bodyObject(req.body)) return fail(res, 400, "Request body must be a JSON object.");
    const { changes, error } = validBranchBody(req.body);
    if (error) return fail(res, 400, error);
    try {
        const branch = await createBranch({ firebaseUid: req.user.uid, restaurantId, ...changes });
        return res.status(201).json({ success: true, branch });
    } catch (caught) { return next(caught); }
}

export async function patchBranch(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid branch id is required.");
    if (!bodyObject(req.body)) return fail(res, 400, "Request body must be a JSON object.");
    const { changes, error } = validBranchBody(req.body, true);
    if (error) return fail(res, 400, error);
    if (Object.keys(changes).length === 0) return fail(res, 400, "Provide at least one branch field to update.");
    try {
        const branch = await updateBranch({ firebaseUid: req.user.uid, branchId: id, changes });
        return branch ? res.json({ success: true, branch }) : fail(res, 404, "Branch not found.");
    } catch (caught) { return next(caught); }
}

export async function deleteBranch(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid branch id is required.");
    try {
        const branch = await deactivateBranch(req.user.uid, id);
        return branch ? res.json({ success: true, branch }) : fail(res, 404, "Branch not found or already inactive.");
    } catch (error) { return next(error); }
}

export async function getTables(req, res, next) {
    const { branchId } = req.params;
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branch_id is required.");
    try { return res.json({ success: true, tables: await listTables(req.user.uid, branchId) }); }
    catch (error) { return next(error); }
}

export async function getTableFromQr(req, res, next) {
    const { token } = req.params;
    if (!UUID.test(token ?? "")) return fail(res, 400, "A valid table QR token is required.");
    try {
        const context = await getTableQrContext(token);
        return context ? res.json({ success: true, ...context }) : fail(res, 404, "Table QR code is invalid or inactive.");
    } catch (error) { return next(error); }
}

export async function postTable(req, res, next) {
    const { branchId } = req.params;
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branch_id is required.");
    const body = req.body;
    if (!bodyObject(body)) return fail(res, 400, "Request body must be a JSON object.");
    if (typeof body.table_number !== "string" || !body.table_number.trim() || body.table_number.trim().length > 30) return fail(res, 400, "table_number must be a non-empty string of at most 30 characters.");
    if (body.capacity !== undefined && (!Number.isInteger(body.capacity) || body.capacity < 1 || body.capacity > 32767)) return fail(res, 400, "capacity must be a positive integer no greater than 32767.");
    try {
        const table = await createTable({ firebaseUid: req.user.uid, branchId, tableNumber: body.table_number.trim(), capacity: body.capacity });
        return res.status(201).json({ success: true, table });
    } catch (error) { return next(error); }
}

export async function patchTable(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid table id is required.");
    const body = req.body;
    if (!bodyObject(body)) return fail(res, 400, "Request body must be a JSON object.");
    const changes = {};
    if (body.table_number !== undefined) {
        if (typeof body.table_number !== "string" || !body.table_number.trim() || body.table_number.trim().length > 30) return fail(res, 400, "table_number must be a non-empty string of at most 30 characters.");
        changes.tableNumber = body.table_number.trim();
    }
    if (body.capacity !== undefined) {
        if (!Number.isInteger(body.capacity) || body.capacity < 1 || body.capacity > 32767) return fail(res, 400, "capacity must be a positive integer no greater than 32767.");
        changes.capacity = body.capacity;
    }
    if (body.status !== undefined) {
        if (!["available", "reserved", "occupied", "inactive"].includes(body.status)) return fail(res, 400, "status must be available, reserved, occupied, or inactive.");
        changes.status = body.status;
    }
    if (!Object.keys(changes).length) return fail(res, 400, "Provide at least one table field to update.");
    try {
        const table = await updateTable({ firebaseUid: req.user.uid, tableId: id, changes });
        return table ? res.json({ success: true, table }) : fail(res, 404, "Table not found.");
    } catch (error) { return next(error); }
}

export async function deleteTable(req, res, next) {
    const { id } = req.params;
    if (!UUID.test(id ?? "")) return fail(res, 400, "A valid table id is required.");
    try {
        const table = await updateTable({ firebaseUid: req.user.uid, tableId: id, changes: {}, deactivate: true });
        return table ? res.json({ success: true, table }) : fail(res, 404, "Table not found.");
    } catch (error) { return next(error); }
}

export async function postBranchMenuItem(req, res, next) {
    const { branchId } = req.params;
    if (!UUID.test(branchId ?? "")) return fail(res, 400, "A valid branch_id is required.");
    const body = req.body;
    if (!bodyObject(body)) return fail(res, 400, "Request body must be a JSON object.");
    if (!UUID.test(body.menu_item_id ?? "")) return fail(res, 400, "A valid menu_item_id is required.");
    if (typeof body.price !== "number" || !Number.isFinite(body.price) || body.price < 0) return fail(res, 400, "price must be a non-negative number.");
    const currency = body.currency ?? "USD";
    if (!["USD", "KHR"].includes(currency)) return fail(res, 400, "currency must be USD or KHR.");
    if (body.is_available !== undefined && typeof body.is_available !== "boolean") return fail(res, 400, "is_available must be a boolean.");
    try {
        const item = await addMenuItemToBranch({ firebaseUid: req.user.uid, branchId, menuItemId: body.menu_item_id, price: body.price, currency, isAvailable: body.is_available ?? true });
        return res.status(201).json({ success: true, item });
    } catch (error) { return next(error); }
}

export async function patchBranchMenuItem(req, res, next) {
    const { branchId, menuItemId } = req.params;
    if (!UUID.test(branchId ?? "") || !UUID.test(menuItemId ?? "")) return fail(res, 400, "Valid branch_id and menu_item_id are required.");
    const body = req.body;
    if (!bodyObject(body)) return fail(res, 400, "Request body must be a JSON object.");
    const changes = {};
    if (body.price !== undefined) {
        if (typeof body.price !== "number" || !Number.isFinite(body.price) || body.price < 0) return fail(res, 400, "price must be a non-negative number.");
        changes.price = body.price;
    }
    if (body.currency !== undefined) {
        if (!["USD", "KHR"].includes(body.currency)) return fail(res, 400, "currency must be USD or KHR.");
        changes.currency = body.currency;
    }
    if (body.is_available !== undefined) {
        if (typeof body.is_available !== "boolean") return fail(res, 400, "is_available must be a boolean.");
        changes.isAvailable = body.is_available;
    }
    if (!Object.keys(changes).length) return fail(res, 400, "Provide price, currency, or is_available.");
    try {
        const item = await updateBranchMenuItem({ firebaseUid: req.user.uid, branchId, menuItemId, changes });
        return item ? res.json({ success: true, item }) : fail(res, 404, "Menu item is not assigned to this branch.");
    } catch (error) { return next(error); }
}
