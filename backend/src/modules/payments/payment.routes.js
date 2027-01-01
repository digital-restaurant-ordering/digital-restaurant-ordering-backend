import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import {
    getAllBranchPaymentOrders, getPendingPaymentOrders, getSharedAbaQr, postConfirmPayment, postPayment,
    postRefundPayment, postRejectPayment
} from "./payment.controller.js";

const router = Router();
router.get("/aba-qr", getSharedAbaQr);
router.post("/orders/:orderId", authenticate, postPayment);
router.get("/branch/:branchId/pending-orders", authenticate, getPendingPaymentOrders);
router.get("/branch/:branchId/orders", authenticate, getAllBranchPaymentOrders);
router.post("/:paymentId/confirm", authenticate, postConfirmPayment);
router.post("/:paymentId/reject", authenticate, postRejectPayment);
router.post("/:paymentId/refund", authenticate, postRefundPayment);
export default router;
