import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import {
    getBranchOrderById,
    getBranchOrders,
    getKitchenOrders,
    getBranchSummary,
    getMyOrderById,
    getMyOrders,
    getRestaurantSummary,
    patchOrderStatus,
    postOrder
} from "./order.controller.js";

const router = Router();

router.post("/", authenticate, postOrder);
router.get("/me", authenticate, getMyOrders);

// Restaurant-wide Admin dashboard
router.get("/restaurant/:restaurantId/summary", authenticate, getRestaurantSummary);

// Branch-specific dashboard
router.get("/branch/:branchId/summary", authenticate, getBranchSummary);
router.get("/branch/:branchId/kitchen", authenticate, getKitchenOrders);
router.get("/branch/:branchId/:orderId", authenticate, getBranchOrderById);
router.get("/branch/:branchId", authenticate, getBranchOrders);

router.patch("/:id/status", authenticate, patchOrderStatus);
router.get("/:id", authenticate, getMyOrderById);

export default router;
