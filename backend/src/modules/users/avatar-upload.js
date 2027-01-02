import multer from "multer";
import sharp from "sharp";

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const MAX_AVATAR_PIXELS = 16_000_000;
const outputFormats = {
    jpeg: { extension: "jpg", contentType: "image/jpeg" },
    png: { extension: "png", contentType: "image/png" },
    webp: { extension: "webp", contentType: "image/webp" }
};

const multipart = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_AVATAR_BYTES, files: 1, fields: 0, parts: 1 }
});

export function uploadAvatarMultipart(req, res, next) {
    multipart.single("avatar")(req, res, async (multipartError) => {
        if (multipartError) {
            const tooLarge = multipartError.code === "LIMIT_FILE_SIZE";
            return res.status(tooLarge ? 413 : 400).json({
                success: false,
                message: tooLarge
                    ? "Avatar image must be 5 MB or smaller."
                    : "Provide one file in the avatar field."
            });
        }
        if (!req.file) return next();

        try {
            const options = { failOn: "error", limitInputPixels: MAX_AVATAR_PIXELS };
            const metadata = await sharp(req.file.buffer, options).metadata();
            const format = outputFormats[metadata.format];
            if (!format) {
                return res.status(415).json({
                    success: false,
                    message: "Avatar image must be a JPEG, PNG, or WebP image."
                });
            }

            const buffer = await sharp(req.file.buffer, options)
                .rotate()
                .toFormat(metadata.format)
                .toBuffer();
            if (buffer.length > MAX_AVATAR_BYTES) {
                return res.status(413).json({
                    success: false,
                    message: "Processed avatar image must be 5 MB or smaller."
                });
            }

            req.avatarFile = { buffer, ...format };
            return next();
        } catch {
            return res.status(400).json({
                success: false,
                message: "The uploaded file is not a valid image."
            });
        }
    });
}
