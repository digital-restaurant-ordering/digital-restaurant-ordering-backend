
/**
 * Request Validation Middleware
 * Digital Restaurant Ordering System
 */

// Validate request body
export const validateBody = (rules) => {
    return (req, res, next) => {
        const errors = [];

        for (const [field, rule] of Object.entries(rules)) {
            const value = req.body?.[field];

            // Required field validation
            if (rule.required && (
                value === undefined ||
                value === null ||
                value === ""
            )) {
                errors.push({
                    field,
                    message: `${field} is required.`
                });

                continue;
            }

            // Skip optional fields when not provided
            if (value === undefined || value === null) {
                continue;
            }

            // Data type validation
            if (rule.type && typeof value !== rule.type) {
                errors.push({
                    field,
                    message: `${field} must be a ${rule.type}.`
                });

                continue;
            }

            // Minimum length validation
            if (
                rule.minLength &&
                typeof value === "string" &&
                value.length < rule.minLength
            ) {
                errors.push({
                    field,
                    message: `${field} must contain at least ${rule.minLength} characters.`
                });
            }

            // Maximum length validation
            if (
                rule.maxLength &&
                typeof value === "string" &&
                value.length > rule.maxLength
            ) {
                errors.push({
                    field,
                    message: `${field} must not exceed ${rule.maxLength} characters.`
                });
            }

            // Email validation
            if (
                rule.email &&
                typeof value === "string" &&
                !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
            ) {
                errors.push({
                    field,
                    message: `${field} must be a valid email address.`
                });
            }

            // Allowed values validation
            if (
                rule.enum &&
                !rule.enum.includes(value)
            ) {
                errors.push({
                    field,
                    message: `${field} must be one of: ${rule.enum.join(", ")}.`
                });
            }
        }

        // Return validation errors
        if (errors.length > 0) {
            return res.status(400).json({
                success: false,
                message: "Validation failed.",
                errors
            });
        }

        next();
    };
};
