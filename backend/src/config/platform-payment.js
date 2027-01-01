function readImageUrl(value) {
    if (typeof value !== "string") return null;
    const url = value.trim();
    if (!url) return null;
    if (url.startsWith("/") && !url.startsWith("//")) return url;
    try { return new URL(url).protocol === "https:" ? url : null; }
    catch { return null; }
}

/** Platform-level shared QR configured through restricted deployment settings. */
export function getSharedAbaQrConfig() {
    const imageUrl = readImageUrl(process.env.PLATFORM_ABA_QR_IMAGE_URL);
    const accountName = typeof process.env.PLATFORM_ABA_ACCOUNT_NAME === "string"
        ? process.env.PLATFORM_ABA_ACCOUNT_NAME.trim()
        : "";
    if (!imageUrl || !accountName || accountName.length > 150) return null;
    return { image_url: imageUrl, account_name: accountName };
}
