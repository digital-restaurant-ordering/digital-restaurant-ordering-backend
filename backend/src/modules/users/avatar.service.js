import { randomUUID } from "node:crypto";
import pool from "../../config/database.js";
import {
    deleteAvatarObject,
    getAvatarObjectKey,
    getAvatarObjectUrl,
    putAvatarObject
} from "../../config/object-storage.js";

const profileFields = `
    u.id,
    u.firebase_uid,
    u.email,
    u.full_name,
    u.phone,
    u.avatar_url,
    u.created_at,
    u.updated_at`;

async function removeObjectIfUnreferenced(avatarUrl) {
    const key = getAvatarObjectKey(avatarUrl);
    if (!key) return;

    const { rows } = await pool.query(
        "SELECT EXISTS (SELECT 1 FROM users WHERE avatar_url = $1) AS is_referenced",
        [avatarUrl]
    );
    if (rows[0]?.is_referenced) return;
    await deleteAvatarObject(key);
}

async function tryRemoveObject(avatarUrl, operation) {
    try {
        await removeObjectIfUnreferenced(avatarUrl);
        return false;
    } catch (error) {
        console.error(`Avatar object cleanup failed after ${operation}:`, error?.name ?? "Error");
        return true;
    }
}

export async function uploadUserAvatar(firebaseUid, file) {
    const key = `user-avatars/${randomUUID()}.${file.extension}`;
    const avatarUrl = getAvatarObjectUrl(key);

    try {
        await putAvatarObject({ key, buffer: file.buffer, contentType: file.contentType });
    } catch (error) {
        console.error("Avatar object upload failed:", error?.name ?? "Error");
        throw Object.assign(new Error("Could not store the avatar image."), { status: 502 });
    }

    let rows;
    try {
        ({ rows } = await pool.query(
            `WITH existing AS MATERIALIZED (
                SELECT id, avatar_url FROM users WHERE firebase_uid = $1 FOR UPDATE
             )
             UPDATE users AS u
             SET avatar_url = $2, updated_at = NOW()
             FROM existing
             WHERE u.id = existing.id
             RETURNING ${profileFields},
                       existing.avatar_url AS previous_avatar_url`,
            [firebaseUid, avatarUrl]
        ));
    } catch (error) {
        await tryRemoveObject(avatarUrl, "failed profile update");
        throw error;
    }

    if (!rows[0]) {
        await tryRemoveObject(avatarUrl, "missing user profile");
        return null;
    }

    const { previous_avatar_url: previousAvatarUrl, ...user } = rows[0];
    const cleanupWarning = previousAvatarUrl && previousAvatarUrl !== avatarUrl
        ? await tryRemoveObject(previousAvatarUrl, "avatar replacement")
        : false;
    return { user, cleanupWarning };
}

export async function deleteUserAvatar(firebaseUid) {
    const { rows } = await pool.query(
        `WITH existing AS MATERIALIZED (
            SELECT id, avatar_url FROM users WHERE firebase_uid = $1 FOR UPDATE
         )
         UPDATE users AS u
         SET avatar_url = NULL, updated_at = NOW()
         FROM existing
         WHERE u.id = existing.id
         RETURNING ${profileFields},
                   existing.avatar_url AS previous_avatar_url`,
        [firebaseUid]
    );
    if (!rows[0]) return null;

    const { previous_avatar_url: previousAvatarUrl, ...user } = rows[0];
    const cleanupWarning = previousAvatarUrl
        ? await tryRemoveObject(previousAvatarUrl, "avatar deletion")
        : false;
    return { user, cleanupWarning };
}
