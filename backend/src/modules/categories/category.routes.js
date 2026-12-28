import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import {
    getCategories,
    patchCategory,
    postCategory
} from "./category.controller.js";

const router = Router();

router.get("/", authenticate, authorize("admin", "manager"), getCategories);
router.post("/", authenticate, authorize("admin"), postCategory);
router.patch("/:id", authenticate, patchCategory);

export default router;
