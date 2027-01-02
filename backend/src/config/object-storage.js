import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export const AVATAR_BUCKET = "restaurant-public";

let client;

function getStorageSettings() {
    const endpointValue = process.env.AWS_ENDPOINT_URL_S3;
    const region = process.env.AWS_REGION;
    if (!endpointValue || !region) {
        throw Object.assign(new Error("Avatar object storage is not configured."), { status: 503 });
    }

    let endpoint;
    try {
        endpoint = new URL(endpointValue);
    } catch {
        throw Object.assign(new Error("Avatar object storage is not configured."), { status: 503 });
    }
    if (!["http:", "https:"].includes(endpoint.protocol)
        || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw Object.assign(new Error("Avatar object storage is not configured."), { status: 503 });
    }

    return { endpoint, region };
}

export function getObjectStorageClient() {
    const { endpoint, region } = getStorageSettings();
    if (!client) {
        client = new S3Client({
            endpoint: endpoint.toString(),
            region,
            forcePathStyle: true,
            requestChecksumCalculation: "WHEN_REQUIRED"
        });
    }
    return client;
}

export function getAvatarObjectUrl(key) {
    const { endpoint } = getStorageSettings();
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/${AVATAR_BUCKET}/${key}`;
    return endpoint.toString();
}

export function getAvatarObjectKey(avatarUrl) {
    if (typeof avatarUrl !== "string") return null;

    const { endpoint } = getStorageSettings();
    let candidate;
    try {
        candidate = new URL(avatarUrl);
    } catch {
        return null;
    }
    if (candidate.origin !== endpoint.origin
        || candidate.username || candidate.password || candidate.search || candidate.hash) return null;

    const prefix = `${endpoint.pathname.replace(/\/+$/, "")}/${AVATAR_BUCKET}/`;
    if (!candidate.pathname.startsWith(prefix)) return null;

    let key;
    try {
        key = decodeURIComponent(candidate.pathname.slice(prefix.length));
    } catch {
        return null;
    }
    return /^user-avatars\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|webp)$/i.test(key)
        ? key
        : null;
}

export async function putAvatarObject({ key, buffer, contentType }) {
    await getObjectStorageClient().send(new PutObjectCommand({
        Bucket: AVATAR_BUCKET,
        Key: key,
        Body: buffer,
        ContentType: contentType,
        CacheControl: "public, max-age=31536000, immutable"
    }));
}

export async function deleteAvatarObject(key) {
    await getObjectStorageClient().send(new DeleteObjectCommand({
        Bucket: AVATAR_BUCKET,
        Key: key
    }));
}
