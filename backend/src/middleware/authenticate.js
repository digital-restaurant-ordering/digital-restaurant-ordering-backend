
import { auth } from "../config/firebase-admin.js";
import { isLocalTokenRevoked, verifyToken } from "../modules/users/password-auth.js";

const INVALID_TOKEN_CODES = new Set([
    "auth/argument-error",
    "auth/id-token-expired",
    "auth/id-token-revoked",
    "auth/invalid-id-token",
    "auth/tenant-id-mismatch",
    "auth/user-disabled"
]);

export const authenticate = async (req, res, next) => {
    try {
        const authorization = req.headers.authorization;
        const match = typeof authorization === "string"
            ? authorization.match(/^Bearer\s+(\S+)$/i)
            : null;

        if (!match) {
            return res.status(401).json({
                success: false,
                message: "Authentication required. Please provide a valid token."
            });
        }

        let decodedToken;
        let authProvider;
        try {
            // Local-password and Firebase identities both resolve through the
            // same users.firebase_uid subject column.
            decodedToken = verifyToken(match[1]);
            if (await isLocalTokenRevoked(decodedToken.uid, decodedToken.tokenVersion)) {
                return res.status(401).json({ success: false, message: "Invalid or expired authentication token." });
            }
            authProvider = "local";
        } catch {
            try {
                decodedToken = await auth.verifyIdToken(match[1], true);
                authProvider = "firebase";
            } catch (error) {
                if (!INVALID_TOKEN_CODES.has(error?.code)) {
                    return next(error);
                }
                return res.status(401).json({
                    success: false,
                    message: "Invalid or expired authentication token."
                });
            }
        }

        req.user = {
            uid: decodedToken.uid,
            email: decodedToken.email || null,
            emailVerified: decodedToken.email_verified || false,
            name: decodedToken.name || null,
            role: decodedToken.role || null,
            authProvider
        };

        return next();
    } catch (error) {
        if (!INVALID_TOKEN_CODES.has(error?.code)) {
            return next(error);
        }

        return res.status(401).json({
            success: false,
            message: "Invalid or expired authentication token."
        });
    }
};
