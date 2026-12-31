import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { deleteStaff, getStaff, patchStaff, postStaff } from "./staff.controller.js";

const router = Router();
router.get("/:restaurantId/staff", authenticate, getStaff);
router.post("/:restaurantId/staff", authenticate, postStaff);
router.patch("/:restaurantId/staff/:membershipId", authenticate, patchStaff);
router.delete("/:restaurantId/staff/:membershipId", authenticate, deleteStaff);
export default router;
