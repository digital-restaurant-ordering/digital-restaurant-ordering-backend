import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { validateBody } from "../../middleware/validation.js";

import {
    syncMyProfile,
    getMyProfile,
    getMyMemberships,
    updateMyProfile
} from "./user.controller.js";

const router = Router();

// All user profile routes require Firebase authentication.
router.use(authenticate);

router.post("/sync", syncMyProfile);
router.get("/me", getMyProfile);
router.get("/me/memberships", getMyMemberships);
router.patch("/me", updateMyProfile);

export default router;
