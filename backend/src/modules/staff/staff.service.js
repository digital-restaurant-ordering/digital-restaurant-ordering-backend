import pool from "../../config/database.js";
import { auth } from "../../config/firebase-admin.js";
import { createNotification } from "../notifications/notification.service.js";

const STAFF_ROLES = new Set(["admin", "manager", "cashier", "server", "cook", "driver"]);
const VERIFIED_IDENTITY_ERROR = "Staff membership requires a verified Firebase identity matching this account email.";

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

async function requireVerifiedFirebaseIdentity(user) {
    if (typeof user.firebase_uid !== "string" || !user.firebase_uid.trim()) {
        throw httpError(403, VERIFIED_IDENTITY_ERROR);
    }

    let firebaseUser;
    try {
        firebaseUser = await auth.getUser(user.firebase_uid);
    } catch (error) {
        if (["auth/user-not-found", "auth/invalid-uid"].includes(error?.code)) {
            throw httpError(403, VERIFIED_IDENTITY_ERROR);
        }
        throw error;
    }

    const accountEmail = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
    const verifiedEmail = typeof firebaseUser.email === "string"
        ? firebaseUser.email.trim().toLowerCase()
        : "";
    if (firebaseUser.uid !== user.firebase_uid
        || firebaseUser.disabled
        || firebaseUser.emailVerified !== true
        || !accountEmail
        || verifiedEmail !== accountEmail) {
        throw httpError(403, VERIFIED_IDENTITY_ERROR);
    }
}

async function requireStaffAccess(client, firebaseUid, restaurantId, lockRestaurant = false) {
    const { rows } = await client.query(
        `SELECT r.id, rm.role, rm.branch_id
         FROM restaurants r
         JOIN restaurant_memberships rm ON rm.restaurant_id = r.id AND rm.status = 'active'
         JOIN users u ON u.id = rm.user_id AND u.firebase_uid = $1
         LEFT JOIN branches b ON b.id = rm.branch_id
                            AND b.restaurant_id = r.id
                            AND b.status = 'active'
         WHERE r.id = $2 AND r.status = 'active'
           AND ((rm.role = 'admin' AND rm.branch_id IS NULL)
                OR (rm.role = 'manager' AND rm.branch_id = b.id))
         ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END, rm.branch_id
         ${lockRestaurant ? "FOR UPDATE OF r" : ""}`,
        [firebaseUid, restaurantId]
    );
    const isRestaurantAdmin = rows.some(({ role, branch_id: branchId }) =>
        role === "admin" && branchId === null
    );
    const branchIds = [...new Set(rows
        .filter(({ role, branch_id: branchId }) => role === "manager" && branchId !== null)
        .map(({ branch_id: branchId }) => branchId))];
    if (!isRestaurantAdmin && branchIds.length === 0) {
        throw httpError(403, "An active restaurant-wide Admin or assigned branch Manager membership is required.");
    }
    return { isRestaurantAdmin, branchIds };
}

function requireAssignedManagerBranch(access, branchId) {
    if (!access.isRestaurantAdmin && !access.branchIds.includes(branchId)) {
        throw httpError(403, "Managers may manage staff only in their assigned branches.");
    }
}

function validateScope(role, branchId) {
    if (role !== "admin" && !branchId) throw httpError(400, "A branch_id is required for non-Admin staff.");
}

async function requireValidBranch(client, restaurantId, branchId) {
    if (branchId === null) return;
    const { rowCount } = await client.query(
        "SELECT 1 FROM branches WHERE id = $1 AND restaurant_id = $2 AND status = 'active' FOR SHARE",
        [branchId, restaurantId]);
    if (!rowCount) throw httpError(400, "branch_id must identify an active branch in this restaurant.");
}

async function assertActiveAdminRemains(client, restaurantId) {
    const { rows } = await client.query(
        `SELECT COUNT(*)::int AS count FROM restaurant_memberships
         WHERE restaurant_id = $1 AND role = 'admin' AND branch_id IS NULL AND status = 'active'`,
        [restaurantId]);
    if (Number(rows[0]?.count ?? 0) < 1) throw httpError(409, "A restaurant must keep at least one active Admin.");
}

export async function listRestaurantStaff({ firebaseUid, restaurantId }) {
    const client = await pool.connect();
    try {
        const access = await requireStaffAccess(client, firebaseUid, restaurantId);
        const branchFilter = access.isRestaurantAdmin ? "" : "AND rm.branch_id = ANY($2::uuid[])";
        const params = access.isRestaurantAdmin ? [restaurantId] : [restaurantId, access.branchIds];
        const { rows } = await client.query(
            `SELECT rm.id AS membership_id, rm.restaurant_id, rm.branch_id,
                    b.name AS branch_name, rm.role, rm.status, rm.created_at,
                    u.id AS user_id, u.email, u.full_name
             FROM restaurant_memberships rm
             JOIN users u ON u.id = rm.user_id
             LEFT JOIN branches b ON b.id = rm.branch_id
                                  AND b.restaurant_id = rm.restaurant_id
             WHERE rm.restaurant_id = $1 AND rm.role <> 'customer'
               AND (rm.branch_id IS NULL OR b.id IS NOT NULL)
               ${branchFilter}
             ORDER BY CASE WHEN rm.role = 'admin' THEN 0 ELSE 1 END,
                      lower(u.full_name), lower(u.email), rm.id`, params);
        return rows;
    } finally { client.release(); }
}

export async function createStaffMembership({ firebaseUid, restaurantId, email, role, branchId }) {
    const client = await pool.connect();
    let started = false;
    let releaseError;
    try {
        await client.query("BEGIN"); started = true;
        const access = await requireStaffAccess(client, firebaseUid, restaurantId, true);
        validateScope(role, branchId);
        requireAssignedManagerBranch(access, branchId);
        await requireValidBranch(client, restaurantId, branchId);
        const { rows: users } = await client.query(
            `SELECT id, firebase_uid, email, full_name
             FROM users WHERE lower(email) = lower($1) FOR SHARE`, [email]);
        if (users.length === 0) throw httpError(404, "No synchronized user profile exists for this email.");
        if (users.length > 1) throw httpError(409, "More than one user profile matches this email; resolve the duplicate before assigning staff.");
        const user = users[0];
        await requireVerifiedFirebaseIdentity(user);
        const { rows: existing } = await client.query(
            `SELECT id FROM restaurant_memberships
             WHERE restaurant_id = $1 AND user_id = $2 AND branch_id IS NOT DISTINCT FROM $3::uuid
             FOR UPDATE`, [restaurantId, user.id, branchId]);
        if (existing.length) throw httpError(409, "This user already has a membership for that restaurant and branch.");
        const { rows } = await client.query(
            `INSERT INTO restaurant_memberships (user_id, restaurant_id, branch_id, role, status)
             VALUES ($1, $2, $3, $4, 'active')
             RETURNING id AS membership_id, restaurant_id, branch_id, role, status, created_at`,
            [user.id, restaurantId, branchId, role]);
        if (role === "admin") await assertActiveAdminRemains(client, restaurantId);
        const notification = await createNotification(client, {
            userId: user.id, restaurantId, branchId, type: "staff.membership_added",
            title: "Restaurant staff access added",
            message: `You were added as ${role}${branchId ? " for a branch" : ""}.`,
            data: { membership_id: rows[0].membership_id, role, branch_id: branchId },
            eventKey: `membership:${rows[0].membership_id}:created`
        });
        await client.query("COMMIT"); started = false;
        return { ...rows[0], user_id: user.id, email: user.email, full_name: user.full_name,
            firebase_uid: user.firebase_uid, notifications: notification ? [notification] : [] };
    } catch (error) {
        if (started) { try { await client.query("ROLLBACK"); } catch (rollbackError) { releaseError = rollbackError; } }
        throw error;
    } finally { client.release(releaseError); }
}

export async function updateStaffMembership({ firebaseUid, restaurantId, membershipId, changes }) {
    const client = await pool.connect();
    let started = false;
    let releaseError;
    try {
        await client.query("BEGIN"); started = true;
        const access = await requireStaffAccess(client, firebaseUid, restaurantId, true);
        const { rows: currentRows } = await client.query(
            `SELECT id, user_id, role, branch_id, status FROM restaurant_memberships
             WHERE id = $1 AND restaurant_id = $2 FOR UPDATE`, [membershipId, restaurantId]);
        const current = currentRows[0];
        if (!current) { await client.query("ROLLBACK"); started = false; return null; }
        requireAssignedManagerBranch(access, current.branch_id);
        const nextRole = changes.role ?? current.role;
        const nextBranchId = changes.branchId === undefined ? current.branch_id : changes.branchId;
        const nextStatus = changes.status ?? current.status;
        const removesActiveRestaurantAdmin = current.role === "admin"
            && current.branch_id === null
            && current.status === "active"
            && !(nextRole === "admin" && nextBranchId === null && nextStatus === "active");
        validateScope(nextRole, nextBranchId);
        requireAssignedManagerBranch(access, nextBranchId);
        await requireValidBranch(client, restaurantId, nextBranchId);
        if (nextStatus === "active") {
            const { rows: users } = await client.query(
                "SELECT firebase_uid, email FROM users WHERE id = $1 FOR SHARE", [current.user_id]);
            if (!users[0]) throw httpError(409, "The staff account no longer exists.");
            await requireVerifiedFirebaseIdentity(users[0]);
        }
        await client.query(
            `UPDATE restaurant_memberships SET role = $3, branch_id = $4, status = $5
             WHERE id = $1 AND restaurant_id = $2`,
            [membershipId, restaurantId, nextRole, nextBranchId, nextStatus]);
        if (removesActiveRestaurantAdmin) await assertActiveAdminRemains(client, restaurantId);
        const { rows } = await client.query(
            `SELECT rm.id AS membership_id, rm.restaurant_id, rm.branch_id, b.name AS branch_name,
                    rm.role, rm.status, rm.created_at, u.id AS user_id, u.firebase_uid, u.email, u.full_name
             FROM restaurant_memberships rm JOIN users u ON u.id = rm.user_id
             LEFT JOIN branches b ON b.id = rm.branch_id WHERE rm.id = $1`, [membershipId]);
        const changed = nextRole !== current.role || nextBranchId !== current.branch_id || nextStatus !== current.status;
        const notifications = changed ? await (async () => {
            const notification = await createNotification(client, {
                userId: current.user_id, restaurantId, branchId: nextBranchId, type: "staff.membership_updated",
                title: "Restaurant staff access updated",
                message: nextStatus === "inactive" ? "Your restaurant staff access was deactivated."
                    : `Your restaurant staff access is now ${nextRole}${nextBranchId ? " for an assigned branch" : ""}.`,
                data: { membership_id: membershipId, role: nextRole, branch_id: nextBranchId, status: nextStatus },
                eventKey: `membership:${membershipId}:state:${nextRole}:${nextBranchId ?? "restaurant"}:${nextStatus}`
            });
            return notification ? [notification] : [];
        })() : [];
        await client.query("COMMIT"); started = false;
        return { ...rows[0], notifications };
    } catch (error) {
        if (started) { try { await client.query("ROLLBACK"); } catch (rollbackError) { releaseError = rollbackError; } }
        throw error;
    } finally { client.release(releaseError); }
}

export async function deactivateStaffMembership({ firebaseUid, restaurantId, membershipId }) {
    return updateStaffMembership({ firebaseUid, restaurantId, membershipId, changes: { status: "inactive" } });
}

export { STAFF_ROLES };
