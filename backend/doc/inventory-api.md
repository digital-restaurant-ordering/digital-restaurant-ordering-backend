# Inventory API

All routes are mounted at `/api/v1/inventory` and require a Firebase bearer token.

## Ingredients

| Method | Route | Purpose |
|---|---|---|
| GET | `/restaurants/:restaurantId/ingredients` | List restaurant ingredients |
| POST | `/restaurants/:restaurantId/ingredients` | Create an ingredient |
| PATCH | `/ingredients/:ingredientId` | Update name, unit, or active state |

Ingredient creation and updates require a restaurant-wide Admin because the ingredient catalog is shared by every branch. A branch Manager may view the catalog.

## Branch stock

| Method | Route | Purpose |
|---|---|---|
| GET | `/branches/:branchId` | List stock, units, and low-stock flags |
| POST | `/branches/:branchId` | Create a zero-quantity inventory row |
| PATCH | `/branches/:branchId/:inventoryId/threshold` | Update low-stock threshold |
| POST | `/branches/:branchId/:inventoryId/movements` | Record a stock movement |
| GET | `/branches/:branchId/transactions` | List immutable stock ledger entries |

Creating an inventory row always starts at zero. Record an initial quantity with a `stock_in` movement. The API never writes `inventory.quantity` directly; movement writes use `record_inventory_movement(...)` from migration 003.

Movement request example:

```json
{
  "idempotency_key": "018f47c2-7b2a-7cc3-8a9e-123456789abc",
  "transaction_type": "stock_in",
  "quantity": "12.500",
  "note": "Supplier delivery"
}
```

Supported movement types: `stock_in`, `stock_out`, `adjustment_in`, `adjustment_out`, and `branch_spoilage`. Quantities must be positive and have at most three decimal places.

## Recipes

| Method | Route | Purpose |
|---|---|---|
| GET | `/restaurants/:restaurantId/recipes?menu_item_id=...` | List recipe ingredients |
| POST | `/restaurants/:restaurantId/recipes` | Add an ingredient requirement |
| PATCH | `/recipes/:recipeId` | Change required quantity |
| DELETE | `/recipes/:recipeId` | Remove a recipe association |

Recipe mutations require a restaurant-wide Admin because recipes are shared menu definitions. Each recipe item must link a menu item and ingredient from the same restaurant.

## Kitchen consumption

1. A staff member changes the order status to `preparing` through the existing Orders API.
2. A Cook, branch Manager, or restaurant-wide Admin calls:
   `POST /branches/:branchId/orders/:orderId/items/:orderItemId/start-cooking`
3. Once that item is marked `preparing`, the kitchen reports actual use:
   `POST /branches/:branchId/consumption-batches`

Consumption request example:

```json
{
  "idempotency_key": "018f47c2-7b2a-7cc3-8a9e-123456789abd",
  "events": [
    {
      "order_item_id": "018f47c2-7b2a-7cc3-8a9e-123456789abe",
      "inventory_id": "018f47c2-7b2a-7cc3-8a9e-123456789abf",
      "ingredient_id": "018f47c2-7b2a-7cc3-8a9e-123456789ac0",
      "quantity_used": "0.250",
      "event_type": "cooking_consumption"
    }
  ]
}
```

`event_type` is `cooking_consumption` or `cooking_waste`. Each batch may contain only one event per order-item/inventory pair. The database function enforces idempotency, branch ownership, recipe membership, stock sufficiency, and the order/item preparation gate. The migration trigger is also updated to reject direct consumption inserts before preparation starts.

## Authorization

- Restaurant-wide Admin (`branch_id IS NULL`): access across active branches.
- Branch Manager: only the explicitly assigned active branch.
- Cook: read branch inventory, start cooking, and record consumption only in the assigned active branch.
- An unscoped Manager is never granted branch access.
- Shared ingredient and recipe writes are Admin-only to prevent a single-branch Manager changing restaurant-wide definitions.

## Migration and deployment notes

- Apply migrations only to an isolated development database after reviewing the target schema.
- Migration 002 now creates the legacy transaction-type check that migration 003 preflight expects.
- Migration 003 adds the controlled SQL functions and preparation-state trigger.
- After migration 003, explicitly grant the backend runtime role `EXECUTE` on the three inventory functions as described in that migration's deployment checklist. Do not grant runtime ownership, direct quantity-update privileges, or function-owner role membership.
- No migration was executed and no database was connected to during this implementation.
