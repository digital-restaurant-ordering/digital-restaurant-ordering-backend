import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { getBranchOrderById, getBranchOrders, getBranchSummary, getMyOrderById, getMyOrders, patchOrderStatus, postOrder } from "./order.controller.js";

const router = Router();

router.post("/", authenticate, postOrder);
router.get("/me", authenticate, getMyOrders);
router.get("/branch/:branchId/summary", authenticate, getBranchSummary);
router.get("/branch/:branchId/:orderId", authenticate, getBranchOrderById);
router.get("/branch/:branchId", authenticate, getBranchOrders);
router.patch("/:id/status", authenticate, patchOrderStatus);
router.get("/:id", authenticate, getMyOrderById);

export default router;
