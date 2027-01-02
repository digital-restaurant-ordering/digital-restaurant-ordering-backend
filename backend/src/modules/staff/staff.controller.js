import { createStaffMembership, deactivateStaffMembership, listRestaurantStaff, STAFF_ROLES, updateStaffMembership } from "./staff.service.js";
import { disconnectUserSockets } from "../../realtime/room-access.js";
import { emitUserNotifications } from "../../realtime/socket.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const objectBody = (body) => body && typeof body === "object" && !Array.isArray(body);

function validateRole(role) {
    return typeof role === "string" && STAFF_ROLES.has(role);
}

async function respondWithStaff(req, res, staff) {
    const { firebase_uid: firebaseUid, notifications = [], ...publicStaff } = staff;
    if (publicStaff.status === "inactive") {
        if (!firebaseUid) throw new Error("Cannot revoke realtime access without the staff Firebase UID.");
        await disconnectUserSockets(req.app?.get("io"), firebaseUid);
    }
    try {
        const io = req.app?.get("io");
        if (io) await emitUserNotifications(io, notifications);
    } catch (error) { console.error("Socket.IO notification emit failed:", error?.message ?? error); }
    return res.json({ success: true, staff: publicStaff });
}

export async function getStaff(req, res, next) {
    const { restaurantId } = req.params;
    if (!UUID.test(restaurantId ?? "")) return fail(res, 400, "A valid restaurant id is required.");
    try { return res.json({ success: true, staff: await listRestaurantStaff({ firebaseUid: req.user.uid, restaurantId }) }); }
    catch (error) { return next(error); }
}

export async function postStaff(req, res, next) {
    const { restaurantId } = req.params;
    if (!UUID.test(restaurantId ?? "")) return fail(res, 400, "A valid restaurant id is required.");
    const body = req.body;
    if (!objectBody(body)) return fail(res, 400, "Request body must be a JSON object.");
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, "A valid email is required.");
    if (!validateRole(body.role)) return fail(res, 400, "role must be admin, manager, cashier, server, cook, or driver.");
    const branchId = body.branch_id ?? null;
    if (branchId !== null && !UUID.test(branchId)) return fail(res, 400, "branch_id must be a valid UUID or null.");
    if (body.role !== "admin" && branchId === null) return fail(res, 400, "A branch_id is required for non-Admin staff.");
    try {
        const staff = await createStaffMembership({ firebaseUid: req.user.uid, restaurantId, email, role: body.role, branchId });
        const { firebase_uid: _firebaseUid, notifications = [], ...publicStaff } = staff;
        try {
            const io = req.app?.get("io");
            if (io) await emitUserNotifications(io, notifications);
        } catch (error) { console.error("Socket.IO notification emit failed:", error?.message ?? error); }
        return res.status(201).json({ success: true, staff: publicStaff });
    } catch (error) { return next(error); }
}

export async function patchStaff(req, res, next) {
    const { restaurantId, membershipId } = req.params;
    if (!UUID.test(restaurantId ?? "") || !UUID.test(membershipId ?? "")) return fail(res, 400, "Valid restaurant and membership ids are required.");
    const body = req.body;
    if (!objectBody(body)) return fail(res, 400, "Request body must be a JSON object.");
    const changes = {};
    if (body.role !== undefined) {
        if (!validateRole(body.role)) return fail(res, 400, "role must be admin, manager, cashier, server, cook, or driver.");
        changes.role = body.role;
    }
    if (body.branch_id !== undefined) {
        if (body.branch_id !== null && !UUID.test(body.branch_id)) return fail(res, 400, "branch_id must be a valid UUID or null.");
        changes.branchId = body.branch_id;
    }
    if (body.status !== undefined) {
        if (!["active", "inactive"].includes(body.status)) return fail(res, 400, "status must be active or inactive.");
        changes.status = body.status;
    }
    if (!Object.keys(changes).length) return fail(res, 400, "Provide role, branch_id, or status to update.");
    try {
        const staff = await updateStaffMembership({ firebaseUid: req.user.uid, restaurantId, membershipId, changes });
        return staff ? await respondWithStaff(req, res, staff) : fail(res, 404, "Staff membership not found.");
    } catch (error) { return next(error); }
}

export async function deleteStaff(req, res, next) {
    const { restaurantId, membershipId } = req.params;
    if (!UUID.test(restaurantId ?? "") || !UUID.test(membershipId ?? "")) return fail(res, 400, "Valid restaurant and membership ids are required.");
    try {
        const staff = await deactivateStaffMembership({ firebaseUid: req.user.uid, restaurantId, membershipId });
        return staff ? await respondWithStaff(req, res, staff) : fail(res, 404, "Staff membership not found.");
    } catch (error) { return next(error); }
}
