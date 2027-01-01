import dotenv from "dotenv";

// Local overrides take priority while keeping the standard .env fallback.
dotenv.config({ path: ".env.local" });
dotenv.config();
