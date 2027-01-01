import express from "express";
import cors from "cors";
import helmet from "helmet";
import { isAllowedOrigin } from "./config/cors.js";
import { authenticate } from "./middleware/authenticate.js";
import { errorHandler, notFound } from "./middleware/errorHandler.js";
import apiRoutes from "./routes/index.js";
import { authApiLimiter, generalApiLimiter, passwordSetupLimiter } from "./middleware/rate-limit.js";

const app = express();
const proxyHops = process.env.TRUST_PROXY_HOPS;
if (proxyHops !== undefined) {
    if (!/^\d+$/.test(proxyHops)) throw new Error("TRUST_PROXY_HOPS must be a non-negative integer.");
    app.set("trust proxy", Number(proxyHops));
}

app.use(helmet());
app.use(cors({
    origin(origin, callback) {
        callback(null, isAllowedOrigin(origin));
    },
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json());

app.get("/", (req, res) => {
    res.json({
        success: true,
        message: "Digital Restaurant Ordering API is running!"
    });
});

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        message: "Backend is healthy"
    });
});

app.get("/api/v1/auth/me", authenticate, (req, res) => {
    res.status(200).json({
        success: true,
        message: "You are authenticated!",
        user: req.user
    });
});

app.use("/api/v1/users/register", authApiLimiter);
app.use("/api/v1/users/login", authApiLimiter);
app.use("/api/v1/users/me/set-password", passwordSetupLimiter);
app.use("/api/v1", generalApiLimiter, apiRoutes);
app.use(notFound);
app.use(errorHandler);

export default app;

