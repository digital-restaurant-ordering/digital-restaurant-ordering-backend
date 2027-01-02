
import {
    syncUser,
    getUserByFirebaseUid,
    getMembershipsByUserId,
    updateUserProfile
} from "./user.service.js";
import { deleteUserAvatar, uploadUserAvatar } from "./avatar.service.js";
import { revokeLocalTokens, setPasswordForExistingUser } from "./password-auth.js";

export async function uploadMyAvatar(req, res, next) {
    if (!req.avatarFile) {
        return res.status(400).json({ success: false, message: "An avatar file is required." });
    }

    try {
        const result = await uploadUserAvatar(req.user.uid, req.avatarFile);
        if (!result) {
            return res.status(404).json({
                success: false,
                message: "User profile not found. Please synchronize your profile first."
            });
        }
        return res.status(200).json({
            success: true,
            message: "Avatar updated successfully.",
            user: result.user,
            ...(result.cleanupWarning
                ? { warning: "The previous avatar could not be removed from storage." }
                : {})
        });
    } catch (error) {
        return next(error);
    }
}

export async function deleteMyAvatar(req, res, next) {
    try {
        const result = await deleteUserAvatar(req.user.uid);
        if (!result) {
            return res.status(404).json({
                success: false,
                message: "User profile not found. Please synchronize your profile first."
            });
        }
        return res.status(200).json({
            success: true,
            message: "Avatar removed successfully.",
            user: result.user,
            ...(result.cleanupWarning
                ? { warning: "The avatar was removed from your profile, but its storage object could not be deleted." }
                : {})
        });
    } catch (error) {
        return next(error);
    }
}

export const logout = async (req, res, next) => {
    try {
        await revokeLocalTokens(req.user.uid);
        return res.status(200).json({ success: true, message: "Signed out successfully." });
    } catch (error) { return next(error); }
};

// POST /api/v1/users/me/set-password
export const setMyPassword = async (req, res) => {
    if (req.user?.authProvider !== "firebase") {
        return res.status(403).json({ success: false, message: "A valid Firebase sign-in is required to set a local password." });
    }
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)) {
        return res.status(400).json({ success: false, message: "Request body must be a JSON object." });
    }
    try {
        await setPasswordForExistingUser(req.user.uid, body.password);
        return res.status(200).json({ success: true, message: "Local password set successfully." });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ success: false, message: error.message });
        console.error("Set local password error:", error.message);
        return res.status(500).json({ success: false, message: "Could not set local password." });
    }
};

// POST /api/v1/users/sync
export const syncMyProfile = async (req, res) => {
    try {
        const user = await syncUser(req.user);

        return res.status(200).json({
            success: true,
            message: "User profile synchronized successfully.",
            user
        });
    } catch (error) {
        console.error("User synchronization error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not synchronize user profile."
        });
    }
};

// GET /api/v1/users/me
export const getMyProfile = async (req, res) => {
    try {
        const user = await getUserByFirebaseUid(req.user.uid);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User profile not found. Please synchronize your profile first."
            });
        }

        return res.status(200).json({
            success: true,
            user
        });
    } catch (error) {
        console.error("Get user profile error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not retrieve user profile."
        });
    }
};

// GET /api/v1/users/me/memberships
export const getMyMemberships = async (req, res) => {
    try {
        const user = await getUserByFirebaseUid(req.user.uid);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User profile not found. Please synchronize your profile first."
            });
        }

        const memberships = await getMembershipsByUserId(user.id);

        return res.status(200).json({
            success: true,
            memberships
        });
    } catch (error) {
        console.error("Get user memberships error:", error);

        return res.status(500).json({
            success: false,
            message: "Could not retrieve user memberships."
        });
    }
};


// PATCH /api/v1/users/me
export const updateMyProfile = async (req, res) => {
    try {
        const body = req.body ?? {};
        if (typeof body !== "object" || Array.isArray(body)) {
            return res.status(400).json({
                success: false,
                message: "Request body must be a JSON object."
            });
        }
        const { full_name, phone } = body;

        if (
            full_name !== undefined &&
            (typeof full_name !== "string" || !full_name.trim())
        ) {
            return res.status(400).json({
                success: false,
                message: "Full name must be a non-empty string."
            });
        }

        if (
            phone !== undefined &&
            phone !== null &&
            typeof phone !== "string"
        ) {
            return res.status(400).json({
                success: false,
                message: "Phone must be a string or null."
            });
        }

        if (full_name === undefined && phone === undefined) {
            return res.status(400).json({
                success: false,
                message: "Provide full_name or phone to update."
            });
        }

        const user = await updateUserProfile(req.user.uid, {
            full_name:
                full_name === undefined ? undefined : full_name.trim(),
            phone
        });

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User profile not found. Please synchronize first."
            });
        }

        return res.status(200).json({
            success: true,
            message: "Profile updated successfully.",
            user
        });
    } catch (error) {
        console.error("Update user profile error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not update user profile."
        });
    }
};
