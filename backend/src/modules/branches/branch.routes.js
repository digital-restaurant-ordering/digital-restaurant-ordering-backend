import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import {
    deleteBranch, deleteTable, getBranches, getTableFromQr, getTables, patchBranch, patchBranchMenuItem,
    patchTable, postBranch, postBranchMenuItem, postTable
} from "./branch.controller.js";

const router = Router();
router.get("/tables/qr/:token", getTableFromQr);
router.get("/restaurants/:restaurantId/branches/manage", authenticate, getBranches);
router.post("/restaurants/:restaurantId/branches", authenticate, postBranch);
router.patch("/branches/:id", authenticate, patchBranch);
router.delete("/branches/:id", authenticate, deleteBranch);
router.get("/branches/:branchId/tables", authenticate, getTables);
router.post("/branches/:branchId/tables", authenticate, postTable);
router.post("/branches/:branchId/menu-items", authenticate, postBranchMenuItem);
router.patch("/branches/:branchId/menu-items/:menuItemId", authenticate, patchBranchMenuItem);
router.patch("/tables/:id", authenticate, patchTable);
router.delete("/tables/:id", authenticate, deleteTable);
export default router;
