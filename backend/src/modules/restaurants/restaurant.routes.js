import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { getDashboardBranches, getPublicBranches, getRestaurantById, getRestaurants, patchRestaurant } from "./restaurant.controller.js";

const router = Router();

router.get("/", getRestaurants);
router.get("/:id/branches", authenticate, getDashboardBranches);
router.get("/:id/public-branches", getPublicBranches);
router.get("/:id", getRestaurantById);
router.patch("/:id", authenticate, patchRestaurant);

export default router;
