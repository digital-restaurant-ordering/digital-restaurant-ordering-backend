-- Inventory SQL reference.
-- Runtime authorization is enforced by inventory.service.js. Do not execute these
-- statements without applying the same active-membership and restaurant/branch checks.

-- ingredients INSERT: $1 restaurant_id, $2 name, $3 unit.
-- Shared restaurant ingredient writes require a restaurant-wide Admin.
INSERT INTO ingredients (restaurant_id, name, unit)
VALUES ($1, $2, $3)
RETURNING id, restaurant_id, name, unit, is_active, created_at;

-- ingredients SELECT: $1 restaurant_id.
SELECT id, restaurant_id, name, unit, is_active, created_at
FROM ingredients
WHERE restaurant_id = $1
ORDER BY name, id;

-- ingredients UPDATE: $1 ingredient_id, $2 name, $3 unit, $4 is_active.
-- Shared restaurant ingredient writes require a restaurant-wide Admin.
UPDATE ingredients
SET name = COALESCE($2, name),
    unit = COALESCE($3, unit),
    is_active = COALESCE($4, is_active)
WHERE id = $1
RETURNING id, restaurant_id, name, unit, is_active;

-- Inventory rows always start at zero. Record opening stock through
-- record_inventory_movement(..., 'stock_in', ...) after migration 003.
INSERT INTO inventory (branch_id, ingredient_id, quantity, low_stock_threshold)
VALUES ($1, $2, 0, COALESCE($3, 0))
RETURNING id, branch_id, ingredient_id, quantity, low_stock_threshold, updated_at;

-- Branch inventory SELECT: $1 branch_id.
SELECT i.id, i.branch_id, i.ingredient_id, g.name, g.unit, i.quantity,
       i.low_stock_threshold,
       (i.quantity <= i.low_stock_threshold) AS is_low_stock,
       i.updated_at
FROM inventory i
JOIN ingredients g ON g.id = i.ingredient_id
WHERE i.branch_id = $1
ORDER BY g.name, i.id;

-- Threshold-only update: $1 inventory_id, $2 branch_id, $3 threshold.
-- Never include quantity in a direct inventory UPDATE.
UPDATE inventory
SET low_stock_threshold = $3, updated_at = NOW()
WHERE id = $1 AND branch_id = $2 AND $3 >= 0
RETURNING id, branch_id, ingredient_id, quantity, low_stock_threshold, updated_at;

-- Recipe insert: $1 menu_item_id, $2 ingredient_id, $3 positive quantity_required,
-- $4 restaurant_id. Both records must belong to the same restaurant.
INSERT INTO menu_item_ingredients (menu_item_id, ingredient_id, quantity_required)
SELECT $1, $2, $3
WHERE EXISTS (
    SELECT 1
    FROM menu_items mi
    JOIN categories c ON c.id = mi.category_id
    JOIN ingredients g ON g.restaurant_id = c.restaurant_id
    WHERE mi.id = $1 AND g.id = $2
      AND g.is_active = TRUE AND c.restaurant_id = $4
)
RETURNING id, menu_item_id, ingredient_id, quantity_required;

-- Recipe SELECT: $1 restaurant_id, optional $2 menu_item_id.
SELECT mii.id, mii.menu_item_id, mi.name AS menu_item_name,
       mii.ingredient_id, g.name AS ingredient_name, g.unit,
       mii.quantity_required
FROM menu_item_ingredients mii
JOIN menu_items mi ON mi.id = mii.menu_item_id
JOIN categories c ON c.id = mi.category_id
JOIN ingredients g ON g.id = mii.ingredient_id
WHERE c.restaurant_id = $1
  AND ($2::uuid IS NULL OR mii.menu_item_id = $2)
ORDER BY mi.name, g.name, mii.id;

-- Recipe quantity update: $1 recipe_id, $2 positive quantity_required.
UPDATE menu_item_ingredients
SET quantity_required = $2
WHERE id = $1 AND $2 > 0
RETURNING id, menu_item_id, ingredient_id, quantity_required;

-- Recipe deletion is a restaurant-wide shared-definition change; authorize a
-- restaurant-wide Admin before executing.
DELETE FROM menu_item_ingredients
WHERE id = $1
RETURNING id, menu_item_id, ingredient_id;

-- Do NOT INSERT/UPDATE/DELETE inventory_transactions directly after migration
-- 003. These SECURITY DEFINER functions are the only supported stock writers:
--
-- SELECT public.record_inventory_movement(
--   $1::uuid, $2::uuid, $3::varchar, $4::numeric, $5::uuid, $6::text
-- );
--
-- SELECT public.record_inventory_consumption_batch(
--   $1::uuid, $2::uuid, $3::uuid, $4::jsonb
-- );
--
-- SELECT public.record_inventory_correction(
--   $1::uuid, $2::uuid, $3::numeric, $4::uuid, $5::text
-- );

-- Ledger SELECT: $1 inventory_id.
SELECT id, inventory_id, transaction_type, quantity, note, created_by, created_at
FROM inventory_transactions
WHERE inventory_id = $1
ORDER BY created_at DESC, id DESC;

-- Inventory and ledger hard deletes are intentionally omitted.
