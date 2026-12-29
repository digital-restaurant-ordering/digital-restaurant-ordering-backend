-- 002_integrity_functions_triggers_indexes.sql
-- Add-on migration for the 19-table Digital Restaurant Ordering System schema.
-- Apply only after 001_initial_restaurant_schema.sql on a DEVELOPMENT database.
--
-- Design notes:
-- 1. Constraints below enforce basic data integrity without assuming undocumented
--    order/payment status workflows. Inventory transactions retain the verified
--    legacy stock_in/stock_out/adjustment/waste vocabulary until migration 003
--    replaces it with directional movement types.
-- 2. Unique keys reflect natural identifiers/relationships in this schema.
-- 3. updated_at triggers maintain timestamps on tables that contain updated_at.
-- 4. Inventory stock is not automatically changed by inventory_transactions here:
--    transaction_type semantics must be defined by the application/business rules first.

BEGIN;

-- =========================================================
-- 1. UNIQUE CONSTRAINTS
-- =========================================================

ALTER TABLE users
    ADD CONSTRAINT uq_users_firebase_uid UNIQUE (firebase_uid);

ALTER TABLE branches
    ADD CONSTRAINT uq_branches_restaurant_name UNIQUE (restaurant_id, name);

ALTER TABLE inventory
    ADD CONSTRAINT uq_inventory_branch_ingredient UNIQUE (branch_id, ingredient_id);

ALTER TABLE restaurant_tables
    ADD CONSTRAINT uq_restaurant_tables_branch_number UNIQUE (branch_id, table_number),
    ADD CONSTRAINT uq_restaurant_tables_qr_code_token UNIQUE (qr_code_token);

ALTER TABLE branch_menu_items
    ADD CONSTRAINT uq_branch_menu_items_branch_menu UNIQUE (branch_id, menu_item_id);

ALTER TABLE menu_item_ingredients
    ADD CONSTRAINT uq_menu_item_ingredients_menu_ingredient
    UNIQUE (menu_item_id, ingredient_id);

ALTER TABLE orders
    ADD CONSTRAINT uq_orders_branch_order_number UNIQUE (branch_id, order_number);

-- =========================================================
-- 2. CHECK CONSTRAINTS
-- =========================================================

ALTER TABLE restaurant_tables
    ADD CONSTRAINT ck_restaurant_tables_capacity_positive
    CHECK (capacity > 0);

ALTER TABLE branch_menu_items
    ADD CONSTRAINT ck_branch_menu_items_price_nonnegative
    CHECK (price >= 0);

ALTER TABLE modifiers
    ADD CONSTRAINT ck_modifiers_additional_price_nonnegative
    CHECK (additional_price >= 0);

ALTER TABLE inventory
    ADD CONSTRAINT ck_inventory_quantity_nonnegative
        CHECK (quantity >= 0),
    ADD CONSTRAINT ck_inventory_low_stock_threshold_nonnegative
        CHECK (low_stock_threshold >= 0);

ALTER TABLE inventory_transactions
    ADD CONSTRAINT ck_inventory_transactions_quantity_positive
    CHECK (quantity > 0);

-- Legacy movement vocabulary expected by migration 003 before it replaces this
-- constraint with the explicit directional movement types.
ALTER TABLE inventory_transactions
    ADD CONSTRAINT inventory_transactions_transaction_type_check
    CHECK (transaction_type IN ('stock_in', 'stock_out', 'adjustment', 'waste'));

ALTER TABLE menu_item_ingredients
    ADD CONSTRAINT ck_menu_item_ingredients_quantity_positive
    CHECK (quantity_required > 0);

ALTER TABLE orders
    ADD CONSTRAINT ck_orders_subtotal_nonnegative CHECK (subtotal >= 0),
    ADD CONSTRAINT ck_orders_tax_amount_nonnegative CHECK (tax_amount >= 0),
    ADD CONSTRAINT ck_orders_service_charge_nonnegative CHECK (service_charge >= 0),
    ADD CONSTRAINT ck_orders_discount_amount_nonnegative CHECK (discount_amount >= 0),
    ADD CONSTRAINT ck_orders_total_nonnegative CHECK (total >= 0);

ALTER TABLE order_items
    ADD CONSTRAINT ck_order_items_unit_price_nonnegative CHECK (unit_price >= 0),
    ADD CONSTRAINT ck_order_items_quantity_positive CHECK (quantity > 0),
    ADD CONSTRAINT ck_order_items_line_total_nonnegative CHECK (line_total >= 0);

ALTER TABLE payments
    ADD CONSTRAINT ck_payments_amount_nonnegative CHECK (amount >= 0);

ALTER TABLE order_item_modifiers
    ADD CONSTRAINT ck_order_item_modifiers_additional_price_nonnegative
    CHECK (additional_price >= 0);

-- =========================================================
-- 3. FUNCTION: AUTOMATIC updated_at MAINTENANCE
-- =========================================================

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;

-- =========================================================
-- 4. TRIGGERS: updated_at
-- =========================================================

CREATE TRIGGER trg_restaurants_set_updated_at
BEFORE UPDATE ON restaurants
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_users_set_updated_at
BEFORE UPDATE ON users
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_branches_set_updated_at
BEFORE UPDATE ON branches
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_categories_set_updated_at
BEFORE UPDATE ON categories
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_inventory_set_updated_at
BEFORE UPDATE ON inventory
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_menu_items_set_updated_at
BEFORE UPDATE ON menu_items
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_branch_menu_items_set_updated_at
BEFORE UPDATE ON branch_menu_items
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_orders_set_updated_at
BEFORE UPDATE ON orders
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- =========================================================
-- 5. INDEXES: FOREIGN KEYS AND COMMON LOOKUPS
-- =========================================================
-- PostgreSQL automatically indexes primary/unique keys, but does not
-- automatically index the referencing side of foreign keys.

CREATE INDEX idx_branches_restaurant_id
    ON branches (restaurant_id);

CREATE INDEX idx_categories_restaurant_id
    ON categories (restaurant_id);

CREATE INDEX idx_ingredients_restaurant_id
    ON ingredients (restaurant_id);

CREATE INDEX idx_inventory_ingredient_id
    ON inventory (ingredient_id);

CREATE INDEX idx_kitchen_stations_branch_id
    ON kitchen_stations (branch_id);

CREATE INDEX idx_menu_items_category_id
    ON menu_items (category_id);

CREATE INDEX idx_restaurant_memberships_user_id
    ON restaurant_memberships (user_id);

CREATE INDEX idx_restaurant_memberships_restaurant_id
    ON restaurant_memberships (restaurant_id);

CREATE INDEX idx_restaurant_memberships_branch_id
    ON restaurant_memberships (branch_id);

CREATE INDEX idx_restaurant_tables_branch_id
    ON restaurant_tables (branch_id);

CREATE INDEX idx_branch_menu_items_menu_item_id
    ON branch_menu_items (menu_item_id);

CREATE INDEX idx_inventory_transactions_inventory_id_created_at
    ON inventory_transactions (inventory_id, created_at DESC);

CREATE INDEX idx_inventory_transactions_created_by
    ON inventory_transactions (created_by);

CREATE INDEX idx_menu_item_ingredients_ingredient_id
    ON menu_item_ingredients (ingredient_id);

CREATE INDEX idx_modifiers_menu_item_id
    ON modifiers (menu_item_id);

CREATE INDEX idx_orders_user_created_at
    ON orders (user_id, created_at DESC);

CREATE INDEX idx_orders_branch_status_created_at
    ON orders (branch_id, status, created_at DESC);

CREATE INDEX idx_orders_table_id
    ON orders (table_id);

CREATE INDEX idx_order_history_order_created_at
    ON order_history (order_id, created_at DESC);

CREATE INDEX idx_order_history_changed_by
    ON order_history (changed_by);

CREATE INDEX idx_order_items_order_id
    ON order_items (order_id);

CREATE INDEX idx_order_items_menu_item_id
    ON order_items (menu_item_id);

CREATE INDEX idx_order_items_kitchen_station_id
    ON order_items (kitchen_station_id);

CREATE INDEX idx_payments_order_id_created_at
    ON payments (order_id, created_at DESC);

CREATE INDEX idx_order_item_modifiers_order_item_id
    ON order_item_modifiers (order_item_id);

CREATE INDEX idx_order_item_modifiers_modifier_id
    ON order_item_modifiers (modifier_id);

COMMIT;
