import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { getNotifications, patchAllNotificationsRead, patchNotificationRead } from "./notification.controller.js";

const router = Router();
router.use(authenticate);
router.get("/", getNotifications);
router.patch("/read-all", patchAllNotificationsRead);
router.patch("/:notificationId/read", patchNotificationRead);
export default router;
