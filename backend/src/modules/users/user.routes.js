import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { login, register } from "./auth.controller.js";

import {
    syncMyProfile,
    getMyProfile,
    getMyMemberships,
    updateMyProfile,
    setMyPassword,
    logout
} from "./user.controller.js";

const router = Router();

// Account creation and sign-in are public; profile routes below require a token.
router.post("/register", register);
router.post("/login", login);

// Profile routes accept either supported backend or Firebase bearer tokens.
router.use(authenticate);

router.post("/sync", syncMyProfile);
router.get("/me", getMyProfile);
router.get("/me/memberships", getMyMemberships);
router.post("/me/set-password", setMyPassword);
router.post("/me/logout", logout);
router.patch("/me", updateMyProfile);

export default router;
