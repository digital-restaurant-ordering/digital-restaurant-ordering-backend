import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import {
    deleteRecipe,
    getBranchInventory,
    getIngredients,
    getInventoryTransactions,
    getRecipes,
    patchIngredient,
    patchInventoryThreshold,
    patchRecipeItem,
    postBranchInventory,
    postConsumptionBatch,
    postIngredient,
    postRecipeItem,
    postStartCooking,
    postStockMovement
} from "./inventory.controller.js";

const router = Router();

router.use(authenticate);

router.get("/restaurants/:restaurantId/ingredients", getIngredients);
router.post("/restaurants/:restaurantId/ingredients", postIngredient);
router.patch("/ingredients/:ingredientId", patchIngredient);

router.get("/restaurants/:restaurantId/recipes", getRecipes);
router.post("/restaurants/:restaurantId/recipes", postRecipeItem);
router.patch("/recipes/:recipeId", patchRecipeItem);
router.delete("/recipes/:recipeId", deleteRecipe);

router.get("/branches/:branchId", getBranchInventory);
router.post("/branches/:branchId", postBranchInventory);
router.patch("/branches/:branchId/:inventoryId/threshold", patchInventoryThreshold);
router.post("/branches/:branchId/:inventoryId/movements", postStockMovement);
router.get("/branches/:branchId/transactions", getInventoryTransactions);

router.post("/branches/:branchId/orders/:orderId/items/:orderItemId/start-cooking", postStartCooking);
router.post("/branches/:branchId/consumption-batches", postConsumptionBatch);

export default router;
