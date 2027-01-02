import { Router } from "express";

import userRoutes from "../modules/users/user.routes.js";
import categoryRoutes from "../modules/categories/category.routes.js";
import menuRoutes from "../modules/menu/menu.routes.js";
import restaurantRoutes from "../modules/restaurants/restaurant.routes.js";
import orderRoutes from "../modules/orders/order.routes.js";
import inventoryRoutes from "../modules/inventory/inventory.routes.js";
import branchRoutes from "../modules/branches/branch.routes.js";
import staffRoutes from "../modules/staff/staff.routes.js";
import paymentRoutes from "../modules/payments/payment.routes.js";
import notificationRoutes from "../modules/notifications/notification.routes.js";

const router = Router();

router.use("/users", userRoutes);
router.use("/notifications", notificationRoutes);
router.use("/categories", categoryRoutes);
router.use("/menu", menuRoutes);
router.use("/", branchRoutes);
router.use("/restaurants", staffRoutes);
router.use("/restaurants", restaurantRoutes);
router.use("/orders", orderRoutes);
router.use("/payments", paymentRoutes);
router.use("/inventory", inventoryRoutes);

export default router;
