-- 003_inventory_consumption_integrity.sql
-- Add explicit, idempotent kitchen consumption and auditable stock movements.
--
-- This migration targets the verified live schema, which already has equivalent
-- checks/unique constraints for inventory quantity, threshold, transaction
-- quantity, recipe quantity, and (branch_id, ingredient_id). Do not recreate
-- those objects here. Migration 002 is not assumed to have run.
--
-- All stock quantity changes must use the SECURITY DEFINER functions below.
-- Runtime roles must be granted EXECUTE explicitly after their role names are
-- confirmed. PUBLIC is denied direct DML on the new audit tables and execution
-- of the stock functions. The inventory guard trigger blocks ordinary direct
-- quantity updates unless a controlled function sets its transaction-local
-- guard. This guard prevents accidental bypass; PostgreSQL table owners and
-- sufficiently privileged roles remain trusted administrators.

BEGIN;

-- =========================================================
-- 0. PREFLIGHT: fail before changing schema if the verified baseline drifted
-- =========================================================

DO $$
DECLARE
    missing_objects text;
    unexpected_types text;
BEGIN
    SELECT string_agg(required_name, ', ' ORDER BY required_name)
      INTO missing_objects
      FROM unnest(ARRAY[
          'public.inventory',
          'public.inventory_transactions',
          'public.orders',
          'public.order_items',
          'public.branches',
          'public.ingredients'
      ]) AS required(required_name)
     WHERE to_regclass(required_name) IS NULL;

    IF missing_objects IS NOT NULL THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: required verified tables are missing: %', missing_objects;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'inventory'
           AND column_name = 'quantity' AND data_type <> 'numeric'
    ) OR NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'inventory'
           AND column_name = 'quantity' AND numeric_precision = 14 AND numeric_scale = 3
    ) THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: inventory.quantity must remain numeric(14,3).';
    END IF;

    IF to_regclass('public.inventory_consumption_batches') IS NOT NULL
       OR to_regclass('public.order_item_ingredient_consumptions') IS NOT NULL THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: one or both new consumption tables already exist; inspect for a partial/manual installation.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.inventory i
        JOIN public.branches b ON b.id = i.branch_id
        JOIN public.ingredients g ON g.id = i.ingredient_id
        WHERE b.restaurant_id <> g.restaurant_id
    ) THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: inventory contains branch/ingredient restaurant mismatches.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'inventory_transactions'
           AND column_name IN ('consumption_id', 'correction_of_transaction_id',
                               'request_idempotency_key', 'request_fingerprint')
    ) THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: one or both new inventory transaction link columns already exist; inspect for a partial/manual installation.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.inventory
         WHERE quantity < 0 OR low_stock_threshold < 0
    ) THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: negative inventory quantity or low-stock threshold exists.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.inventory_transactions WHERE quantity <= 0
    ) THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: inventory_transactions contains a non-positive quantity.';
    END IF;

    SELECT string_agg(DISTINCT transaction_type, ', ' ORDER BY transaction_type)
      INTO unexpected_types
      FROM public.inventory_transactions
     WHERE transaction_type NOT IN ('stock_in', 'stock_out', 'adjustment', 'waste');

    IF unexpected_types IS NOT NULL THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: unexpected existing inventory transaction types: %', unexpected_types;
    END IF;

    IF EXISTS (SELECT 1 FROM public.inventory_transactions WHERE transaction_type IN ('adjustment', 'waste')) THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: legacy adjustment/waste rows need explicit direction and semantic mapping before replacing the movement-type check.';
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint con
          JOIN pg_class rel ON rel.oid = con.conrelid
          JOIN pg_namespace ns ON ns.oid = rel.relnamespace
         WHERE ns.nspname = 'public' AND rel.relname = 'inventory_transactions'
           AND con.conname = 'inventory_transactions_transaction_type_check'
           AND con.contype = 'c'
    ) THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: expected live transaction-type check inventory_transactions_transaction_type_check was not found; inspect live constraints before proceeding.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.inventory i
        GROUP BY i.branch_id, i.ingredient_id HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION 'Migration 003 preflight failed: duplicate branch/ingredient inventory rows exist.';
    END IF;
END;
$$;

-- =========================================================
-- 1. REQUEST BATCH AND ACTUAL CONSUMPTION EVENTS
-- =========================================================

CREATE TABLE public.inventory_consumption_batches (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    branch_id uuid NOT NULL,
    idempotency_key uuid NOT NULL,
    request_fingerprint jsonb NOT NULL,
    recorded_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT inventory_consumption_batches_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_consumption_batches_branch_id_fkey
        FOREIGN KEY (branch_id) REFERENCES public.branches(id) ON DELETE RESTRICT,
    CONSTRAINT inventory_consumption_batches_recorded_by_fkey
        FOREIGN KEY (recorded_by) REFERENCES public.users(id) ON DELETE SET NULL,
    CONSTRAINT inventory_consumption_batches_idempotency_key_key UNIQUE (idempotency_key),
    CONSTRAINT inventory_consumption_batches_fingerprint_object_check
        CHECK (jsonb_typeof(request_fingerprint) = 'object')
);

CREATE TABLE public.order_item_ingredient_consumptions (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    batch_id uuid NOT NULL,
    order_item_id uuid NOT NULL,
    inventory_id uuid NOT NULL,
    ingredient_id uuid NOT NULL,
    quantity_used numeric(14,3) NOT NULL,
    event_type varchar(30) NOT NULL,
    recorded_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT order_item_ingredient_consumptions_pkey PRIMARY KEY (id),
    CONSTRAINT oiic_batch_id_fkey
        FOREIGN KEY (batch_id) REFERENCES public.inventory_consumption_batches(id) ON DELETE RESTRICT,
    CONSTRAINT oiic_order_item_id_fkey
        FOREIGN KEY (order_item_id) REFERENCES public.order_items(id) ON DELETE RESTRICT,
    CONSTRAINT oiic_inventory_id_fkey
        FOREIGN KEY (inventory_id) REFERENCES public.inventory(id) ON DELETE RESTRICT,
    CONSTRAINT oiic_ingredient_id_fkey
        FOREIGN KEY (ingredient_id) REFERENCES public.ingredients(id) ON DELETE RESTRICT,
    CONSTRAINT oiic_recorded_by_fkey
        FOREIGN KEY (recorded_by) REFERENCES public.users(id) ON DELETE SET NULL,
    CONSTRAINT oiic_quantity_used_positive_check CHECK (quantity_used > 0),
    CONSTRAINT oiic_event_type_check
        CHECK (event_type IN ('cooking_consumption', 'cooking_waste')),
    -- A single batch is one report per order item and inventory ingredient.
    -- Separate reports use separate batches and may produce multiple events.
    CONSTRAINT oiic_batch_item_inventory_key UNIQUE (batch_id, order_item_id, inventory_id)
);

-- =========================================================
-- 2. LEDGER REFERENCES AND MOVEMENT VOCABULARY
-- =========================================================

ALTER TABLE public.inventory_transactions
    ADD COLUMN consumption_id uuid,
    ADD COLUMN correction_of_transaction_id uuid,
    ADD COLUMN request_idempotency_key uuid,
    ADD COLUMN request_fingerprint jsonb;

ALTER TABLE public.inventory_transactions
    ADD CONSTRAINT inventory_transactions_consumption_id_fkey
        FOREIGN KEY (consumption_id)
        REFERENCES public.order_item_ingredient_consumptions(id) ON DELETE RESTRICT,
    ADD CONSTRAINT inventory_transactions_correction_of_fkey
        FOREIGN KEY (correction_of_transaction_id)
        REFERENCES public.inventory_transactions(id) ON DELETE RESTRICT,
    ADD CONSTRAINT inventory_transactions_correction_type_check
        CHECK ((transaction_type IN ('correction_in', 'correction_out')) =
               (correction_of_transaction_id IS NOT NULL)),
    ADD CONSTRAINT inventory_transactions_consumption_type_check
        CHECK ((transaction_type IN ('cooking_consumption', 'cooking_waste')) =
               (consumption_id IS NOT NULL)),
    ADD CONSTRAINT inventory_transactions_request_fingerprint_pair_check
        CHECK ((request_idempotency_key IS NULL) = (request_fingerprint IS NULL));

-- Replace the exact verified four-value check, preserving unrelated checks.
ALTER TABLE public.inventory_transactions
    DROP CONSTRAINT inventory_transactions_transaction_type_check;

ALTER TABLE public.inventory_transactions
    ADD CONSTRAINT inventory_transactions_transaction_type_check
    CHECK (transaction_type IN (
        'cooking_consumption', 'cooking_waste', 'branch_spoilage',
        'stock_in', 'stock_out', 'adjustment_in', 'adjustment_out',
        'correction_in', 'correction_out'
    ));

-- =========================================================
-- 3. NEW INDEXES (existing live equivalents are intentionally preserved)
-- =========================================================

CREATE INDEX inventory_consumption_batches_branch_created_idx
    ON public.inventory_consumption_batches (branch_id, created_at DESC);

CREATE INDEX oiic_order_item_created_idx
    ON public.order_item_ingredient_consumptions (order_item_id, created_at DESC, id);

CREATE INDEX oiic_inventory_created_idx
    ON public.order_item_ingredient_consumptions (inventory_id, created_at DESC, id);

CREATE UNIQUE INDEX inventory_transactions_consumption_id_uidx
    ON public.inventory_transactions (consumption_id)
    WHERE consumption_id IS NOT NULL;

CREATE INDEX inventory_transactions_correction_of_idx
    ON public.inventory_transactions (correction_of_transaction_id)
    WHERE correction_of_transaction_id IS NOT NULL;

CREATE UNIQUE INDEX inventory_transactions_request_idempotency_uidx
    ON public.inventory_transactions (request_idempotency_key)
    WHERE request_idempotency_key IS NOT NULL;

-- =========================================================
-- 4. VALIDATION AND APPEND-ONLY GUARDS
-- =========================================================

CREATE OR REPLACE FUNCTION public.validate_order_item_ingredient_consumption()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
    batch_branch uuid;
    order_branch uuid;
    inventory_branch uuid;
    inventory_ingredient uuid;
    item_menu_id uuid;
    order_status varchar(20);
    item_preparation_status varchar(20);
    recipe_found boolean;
BEGIN
    SELECT b.branch_id INTO batch_branch
      FROM public.inventory_consumption_batches b
     WHERE b.id = NEW.batch_id;
    SELECT o.branch_id, oi.menu_item_id, o.status, oi.preparation_status
      INTO order_branch, item_menu_id, order_status, item_preparation_status
      FROM public.order_items oi
      JOIN public.orders o ON o.id = oi.order_id
     WHERE oi.id = NEW.order_item_id
     FOR SHARE OF oi, o;
    SELECT i.branch_id, i.ingredient_id
      INTO inventory_branch, inventory_ingredient
      FROM public.inventory i
     WHERE i.id = NEW.inventory_id;

    IF batch_branch IS NULL OR order_branch IS NULL OR inventory_branch IS NULL THEN
        RAISE EXCEPTION 'Consumption validation failed: batch, order item, or inventory row does not exist.';
    END IF;
    IF batch_branch <> order_branch THEN
        RAISE EXCEPTION 'Consumption validation failed: batch branch does not match the order item branch.';
    END IF;
    IF batch_branch <> inventory_branch THEN
        RAISE EXCEPTION 'Consumption validation failed: inventory belongs to another branch.';
    END IF;
    IF inventory_ingredient <> NEW.ingredient_id THEN
        RAISE EXCEPTION 'Consumption validation failed: ingredient does not match the inventory row.';
    END IF;
    IF item_menu_id IS NULL THEN
        RAISE EXCEPTION 'Consumption validation failed: order item has no menu_item_id, so recipe membership cannot be verified.';
    END IF;
    IF order_status IS DISTINCT FROM 'preparing'
       OR item_preparation_status IS DISTINCT FROM 'preparing' THEN
        RAISE EXCEPTION 'Ingredient consumption is allowed only after the order and order item have started preparation.';
    END IF;

    SELECT true INTO recipe_found
      FROM public.menu_item_ingredients mii
      JOIN public.menu_items mi ON mi.id = mii.menu_item_id
      JOIN public.categories cat ON cat.id = mi.category_id
      JOIN public.ingredients ing ON ing.id = mii.ingredient_id
     WHERE mii.menu_item_id = item_menu_id
       AND mii.ingredient_id = NEW.ingredient_id
       AND cat.restaurant_id = ing.restaurant_id
     FOR SHARE OF mii, mi, cat, ing;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Consumption validation failed: ingredient is not associated with this order item menu item in menu_item_ingredients.';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER oiic_validate_branch_and_ingredient
BEFORE INSERT OR UPDATE ON public.order_item_ingredient_consumptions
FOR EACH ROW EXECUTE FUNCTION public.validate_order_item_ingredient_consumption();

-- Validate inventory ownership on every future insert or identity change.
CREATE OR REPLACE FUNCTION public.validate_inventory_branch_ingredient()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
    branch_restaurant uuid;
    ingredient_restaurant uuid;
BEGIN
    SELECT b.restaurant_id INTO branch_restaurant
      FROM public.branches b WHERE b.id = NEW.branch_id FOR SHARE;
    SELECT g.restaurant_id INTO ingredient_restaurant
      FROM public.ingredients g WHERE g.id = NEW.ingredient_id FOR SHARE;
    IF branch_restaurant IS NULL OR ingredient_restaurant IS NULL THEN
        RAISE EXCEPTION 'Inventory validation failed: branch or ingredient does not exist.';
    END IF;
    IF branch_restaurant <> ingredient_restaurant THEN
        RAISE EXCEPTION 'Inventory validation failed: branch and ingredient must belong to the same restaurant.';
    END IF;
    IF TG_OP = 'UPDATE'
       AND (NEW.branch_id IS DISTINCT FROM OLD.branch_id
            OR NEW.ingredient_id IS DISTINCT FROM OLD.ingredient_id)
       AND (EXISTS (SELECT 1 FROM public.inventory_transactions t WHERE t.inventory_id = OLD.id)
            OR EXISTS (SELECT 1 FROM public.order_item_ingredient_consumptions c WHERE c.inventory_id = OLD.id)) THEN
        RAISE EXCEPTION 'Inventory branch/ingredient cannot change after stock movements or consumption history exist.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_validate_branch_ingredient
BEFORE INSERT OR UPDATE OF branch_id, ingredient_id ON public.inventory
FOR EACH ROW EXECUTE FUNCTION public.validate_inventory_branch_ingredient();

-- Prevent parent ownership changes from making a future inventory row
-- cross-restaurant after its original insert validation.
CREATE OR REPLACE FUNCTION public.validate_inventory_parent_restaurant_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF TG_TABLE_NAME = 'branches' AND EXISTS (
        SELECT 1 FROM public.inventory i
        JOIN public.ingredients g ON g.id = i.ingredient_id
        WHERE i.branch_id = OLD.id AND g.restaurant_id <> NEW.restaurant_id
    ) THEN
        RAISE EXCEPTION 'Branch restaurant cannot change while it would mismatch existing inventory ingredients.';
    ELSIF TG_TABLE_NAME = 'ingredients' AND EXISTS (
        SELECT 1 FROM public.inventory i
        JOIN public.branches b ON b.id = i.branch_id
        WHERE i.ingredient_id = OLD.id AND b.restaurant_id <> NEW.restaurant_id
    ) THEN
        RAISE EXCEPTION 'Ingredient restaurant cannot change while it would mismatch existing branch inventory.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER branches_inventory_restaurant_guard
BEFORE UPDATE OF restaurant_id ON public.branches
FOR EACH ROW WHEN (OLD.restaurant_id IS DISTINCT FROM NEW.restaurant_id)
EXECUTE FUNCTION public.validate_inventory_parent_restaurant_change();

CREATE TRIGGER ingredients_inventory_restaurant_guard
BEFORE UPDATE OF restaurant_id ON public.ingredients
FOR EACH ROW WHEN (OLD.restaurant_id IS DISTINCT FROM NEW.restaurant_id)
EXECUTE FUNCTION public.validate_inventory_parent_restaurant_change();

-- Branch and menu identity become historical once actual consumption exists.
CREATE OR REPLACE FUNCTION public.guard_consumed_order_identity_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF TG_TABLE_NAME = 'order_items'
       AND (NEW.menu_item_id IS DISTINCT FROM OLD.menu_item_id
            OR NEW.order_id IS DISTINCT FROM OLD.order_id)
       AND EXISTS (
           SELECT 1 FROM public.order_item_ingredient_consumptions c
            WHERE c.order_item_id = OLD.id
       ) THEN
        RAISE EXCEPTION 'order_items.order_id and menu_item_id cannot change after ingredient consumption is recorded.';
    ELSIF TG_TABLE_NAME = 'orders'
       AND NEW.branch_id IS DISTINCT FROM OLD.branch_id
       AND EXISTS (
           SELECT 1 FROM public.order_items oi
           JOIN public.order_item_ingredient_consumptions c ON c.order_item_id = oi.id
            WHERE oi.order_id = OLD.id
       ) THEN
        RAISE EXCEPTION 'orders.branch_id cannot change after ingredient consumption is recorded.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER order_items_consumption_identity_guard
BEFORE UPDATE OF order_id, menu_item_id ON public.order_items
FOR EACH ROW EXECUTE FUNCTION public.guard_consumed_order_identity_change();

CREATE TRIGGER orders_consumption_branch_guard
BEFORE UPDATE OF branch_id ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.guard_consumed_order_identity_change();

CREATE OR REPLACE FUNCTION public.guard_inventory_function_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
    authorized_owner text;
BEGIN
    SELECT pg_get_userbyid(p.proowner)
      INTO authorized_owner
      FROM pg_proc p
     WHERE p.oid = to_regprocedure(
               'public.record_inventory_consumption_batch(uuid,uuid,uuid,jsonb)');
    IF current_setting('app.inventory_stock_function', true) IS DISTINCT FROM 'on'
       OR authorized_owner IS DISTINCT FROM current_user THEN
        RAISE EXCEPTION '% writes must use a controlled inventory function.', TG_TABLE_NAME;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_consumption_batches_controlled_insert
BEFORE INSERT ON public.inventory_consumption_batches
FOR EACH ROW EXECUTE FUNCTION public.guard_inventory_function_write();

CREATE TRIGGER oiic_controlled_insert
BEFORE INSERT ON public.order_item_ingredient_consumptions
FOR EACH ROW EXECUTE FUNCTION public.guard_inventory_function_write();

CREATE OR REPLACE FUNCTION public.validate_inventory_transaction_links()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
    authorized_owner text;
    event_inventory uuid;
    event_quantity numeric(14,3);
    event_type varchar(30);
    original_inventory uuid;
    original_type varchar(30);
BEGIN
    SELECT pg_get_userbyid(p.proowner)
      INTO authorized_owner
      FROM pg_proc p
     WHERE p.oid = to_regprocedure(
               'public.record_inventory_consumption_batch(uuid,uuid,uuid,jsonb)');
    IF current_setting('app.inventory_stock_function', true) IS DISTINCT FROM 'on'
       OR authorized_owner IS DISTINCT FROM current_user THEN
        RAISE EXCEPTION 'Inventory ledger writes must use a controlled inventory function.';
    END IF;
    IF NEW.consumption_id IS NOT NULL THEN
        SELECT c.inventory_id, c.quantity_used, c.event_type
          INTO event_inventory, event_quantity, event_type
          FROM public.order_item_ingredient_consumptions c
         WHERE c.id = NEW.consumption_id;
        IF event_inventory IS NULL OR event_inventory <> NEW.inventory_id
           OR event_quantity <> NEW.quantity OR event_type <> NEW.transaction_type
           OR NEW.correction_of_transaction_id IS NOT NULL THEN
            RAISE EXCEPTION 'Inventory transaction does not match its consumption event.';
        END IF;
    END IF;
    IF NEW.correction_of_transaction_id IS NOT NULL THEN
        SELECT t.inventory_id, t.transaction_type
          INTO original_inventory, original_type
          FROM public.inventory_transactions t
         WHERE t.id = NEW.correction_of_transaction_id;
        IF original_inventory IS NULL OR original_inventory <> NEW.inventory_id THEN
            RAISE EXCEPTION 'Correction and original transaction must reference the same inventory row.';
        END IF;
        IF original_type IN ('correction_in', 'correction_out')
           OR NEW.transaction_type <> CASE
               WHEN original_type IN ('cooking_consumption', 'cooking_waste', 'branch_spoilage', 'stock_out', 'adjustment_out')
                   THEN 'correction_in'
               ELSE 'correction_out'
           END THEN
            RAISE EXCEPTION 'Correction must be an opposite-direction movement against an original non-correction transaction.';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_transactions_validate_links
BEFORE INSERT OR UPDATE ON public.inventory_transactions
FOR EACH ROW EXECUTE FUNCTION public.validate_inventory_transaction_links();

CREATE OR REPLACE FUNCTION public.require_consumption_ledger_row()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.inventory_transactions t WHERE t.consumption_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'Consumption event % must commit with exactly one inventory transaction.', NEW.id;
    END IF;
    RETURN NULL;
END;
$$;

-- Deferred because the controlled function inserts the event before its ledger
-- row, but both must exist when the transaction commits.
CREATE CONSTRAINT TRIGGER oiic_requires_inventory_transaction
AFTER INSERT ON public.order_item_ingredient_consumptions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.require_consumption_ledger_row();

CREATE OR REPLACE FUNCTION public.reject_inventory_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    RAISE EXCEPTION '% is append-only; record a compensating movement instead', TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER inventory_transactions_append_only
BEFORE UPDATE OR DELETE ON public.inventory_transactions
FOR EACH ROW EXECUTE FUNCTION public.reject_inventory_history_mutation();

CREATE TRIGGER inventory_transactions_no_truncate
BEFORE TRUNCATE ON public.inventory_transactions
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_inventory_history_mutation();

CREATE TRIGGER oiic_append_only
BEFORE UPDATE OR DELETE ON public.order_item_ingredient_consumptions
FOR EACH ROW EXECUTE FUNCTION public.reject_inventory_history_mutation();

CREATE TRIGGER oiic_no_truncate
BEFORE TRUNCATE ON public.order_item_ingredient_consumptions
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_inventory_history_mutation();

CREATE TRIGGER inventory_consumption_batches_append_only
BEFORE UPDATE OR DELETE ON public.inventory_consumption_batches
FOR EACH ROW EXECUTE FUNCTION public.reject_inventory_history_mutation();

CREATE TRIGGER inventory_consumption_batches_no_truncate
BEFORE TRUNCATE ON public.inventory_consumption_batches
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_inventory_history_mutation();

CREATE OR REPLACE FUNCTION public.guard_inventory_quantity_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
    controlled_function_owner text;
BEGIN
    SELECT pg_get_userbyid(p.proowner)
      INTO controlled_function_owner
      FROM pg_proc p
     WHERE p.oid = to_regprocedure(
               'public.record_inventory_consumption_batch(uuid,uuid,uuid,jsonb)');
    IF OLD.quantity IS DISTINCT FROM NEW.quantity
       AND (current_setting('app.inventory_stock_function', true) IS DISTINCT FROM 'on'
            OR controlled_function_owner IS DISTINCT FROM current_user) THEN
        RAISE EXCEPTION 'inventory.quantity may only be changed by the controlled inventory movement functions.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_quantity_controlled_update
BEFORE UPDATE OF quantity ON public.inventory
FOR EACH ROW EXECUTE FUNCTION public.guard_inventory_quantity_update();

-- =========================================================
-- 5. CONTROLLED BATCH CONSUMPTION FUNCTION
-- =========================================================

CREATE OR REPLACE FUNCTION public.record_inventory_consumption_batch(
    p_idempotency_key uuid,
    p_branch_id uuid,
    p_recorded_by uuid,
    p_events jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    batch_uuid uuid;
    prior_batch public.inventory_consumption_batches%ROWTYPE;
    event_row record;
    stock_quantity numeric(14,3);
    consumption_uuid uuid;
    request_fingerprint jsonb;
    result_events jsonb;
BEGIN
    IF p_idempotency_key IS NULL THEN
        RAISE EXCEPTION 'Consumption batch idempotency key is required.';
    END IF;
    IF p_events IS NULL OR jsonb_typeof(p_events) <> 'array' OR jsonb_array_length(p_events) = 0 THEN
        RAISE EXCEPTION 'Consumption batch must contain at least one event.';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM public.branches b
          JOIN public.restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
          JOIN public.restaurant_memberships rm
            ON rm.restaurant_id = b.restaurant_id
           AND rm.user_id = p_recorded_by
           AND rm.status = 'active'
           AND (
                (rm.role = 'admin' AND rm.branch_id IS NULL)
                OR (rm.role IN ('manager', 'cook') AND rm.branch_id = b.id)
           )
         WHERE b.id = p_branch_id AND b.status = 'active'
    ) THEN
        RAISE EXCEPTION 'Consumption requires an active Admin, branch Manager, or branch Cook membership.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM jsonb_to_recordset(p_events) AS e(order_item_id uuid, inventory_id uuid)
        GROUP BY e.order_item_id, e.inventory_id HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION 'A batch may contain only one event per order item and inventory row; combine duplicate entries.';
    END IF;

    -- Derive the fingerprint from normalized JSON inside PostgreSQL so the
    -- caller cannot claim that a changed payload is an identical retry.
    SELECT jsonb_build_object(
               'branch_id', p_branch_id,
               'recorded_by', p_recorded_by,
               'events', jsonb_agg(jsonb_build_object(
                   'order_item_id', e.order_item_id,
                   'inventory_id', e.inventory_id,
                   'ingredient_id', e.ingredient_id,
                   'quantity_used', e.quantity_used,
                   'event_type', e.event_type
               ) ORDER BY e.inventory_id, e.order_item_id)
           )
      INTO request_fingerprint
      FROM jsonb_to_recordset(p_events) AS e(
          order_item_id uuid, inventory_id uuid, ingredient_id uuid,
          quantity_used numeric(14,3), event_type varchar(30));

    -- Serialize same-key requests before claiming the unique batch row. Under
    -- READ COMMITTED, a concurrent retry then observes the committed batch.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_idempotency_key::text, 0));
    PERFORM set_config('app.inventory_stock_function', 'on', true);
    INSERT INTO public.inventory_consumption_batches
        (branch_id, idempotency_key, request_fingerprint, recorded_by)
    VALUES (p_branch_id, p_idempotency_key, request_fingerprint, p_recorded_by)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO batch_uuid;

    IF batch_uuid IS NULL THEN
        SELECT * INTO prior_batch
          FROM public.inventory_consumption_batches
         WHERE idempotency_key = p_idempotency_key
         FOR UPDATE;
        IF prior_batch.request_fingerprint IS DISTINCT FROM request_fingerprint THEN
            RAISE EXCEPTION 'Idempotency key was already used with a different request fingerprint.';
        END IF;
        IF prior_batch.branch_id <> p_branch_id THEN
            RAISE EXCEPTION 'Idempotency key was already used for another branch.';
        END IF;
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'id', c.id, 'order_item_id', c.order_item_id,
                   'inventory_id', c.inventory_id, 'ingredient_id', c.ingredient_id,
                   'quantity_used', c.quantity_used, 'event_type', c.event_type,
                   'created_at', c.created_at
               ) ORDER BY c.created_at, c.id), '[]'::jsonb)
          INTO result_events
          FROM public.order_item_ingredient_consumptions c
         WHERE c.batch_id = prior_batch.id;
        RETURN jsonb_build_object('batch_id', prior_batch.id, 'replayed', true, 'events', result_events);
    END IF;

    -- Deterministic inventory row lock order prevents overlapping batches from
    -- deadlocking when they consume more than one ingredient.
    FOR event_row IN
        SELECT e.order_item_id, e.inventory_id, e.ingredient_id,
               e.quantity_used, e.event_type
          FROM jsonb_to_recordset(p_events) AS e(
              order_item_id uuid, inventory_id uuid, ingredient_id uuid,
              quantity_used numeric(14,3), event_type varchar(30))
         ORDER BY e.inventory_id, e.order_item_id
    LOOP
        IF event_row.quantity_used IS NULL OR event_row.quantity_used <= 0 THEN
            RAISE EXCEPTION 'Actual consumed quantity must be greater than zero.';
        END IF;
        IF event_row.event_type IS NULL OR event_row.event_type NOT IN ('cooking_consumption', 'cooking_waste') THEN
            RAISE EXCEPTION 'Consumption event type must be cooking_consumption or cooking_waste.';
        END IF;

        PERFORM set_config('app.inventory_stock_function', 'on', true);

        SELECT i.quantity INTO stock_quantity
          FROM public.inventory i
         WHERE i.id = event_row.inventory_id
           AND i.branch_id = p_branch_id
           AND i.ingredient_id = event_row.ingredient_id
         FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Inventory row is missing, belongs to another branch, or references another ingredient.';
        END IF;
        IF stock_quantity < event_row.quantity_used THEN
            RAISE EXCEPTION 'Insufficient inventory for inventory row %: available %, requested %.',
                event_row.inventory_id, stock_quantity, event_row.quantity_used;
        END IF;

        INSERT INTO public.order_item_ingredient_consumptions
            (batch_id, order_item_id, inventory_id, ingredient_id, quantity_used, event_type, recorded_by)
        VALUES
            (batch_uuid, event_row.order_item_id, event_row.inventory_id,
             event_row.ingredient_id, event_row.quantity_used, event_row.event_type, p_recorded_by)
        RETURNING id INTO consumption_uuid;

        UPDATE public.inventory
           SET quantity = quantity - event_row.quantity_used,
               updated_at = now()
         WHERE id = event_row.inventory_id
           AND branch_id = p_branch_id
           AND quantity >= event_row.quantity_used;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Inventory changed or became insufficient while recording consumption.';
        END IF;

        INSERT INTO public.inventory_transactions
            (inventory_id, transaction_type, quantity, note, created_by, consumption_id)
        VALUES (event_row.inventory_id, event_row.event_type, event_row.quantity_used,
                'Actual kitchen-reported ingredient use', p_recorded_by, consumption_uuid);
    END LOOP;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'id', c.id, 'order_item_id', c.order_item_id,
               'inventory_id', c.inventory_id, 'ingredient_id', c.ingredient_id,
               'quantity_used', c.quantity_used, 'event_type', c.event_type,
               'created_at', c.created_at
           ) ORDER BY c.created_at, c.id), '[]'::jsonb)
      INTO result_events
      FROM public.order_item_ingredient_consumptions c
     WHERE c.batch_id = batch_uuid;
    RETURN jsonb_build_object('batch_id', batch_uuid, 'replayed', false, 'events', result_events);
END;
$$;

-- =========================================================
-- 6. CONTROLLED RECEIPT, STOCK-OUT, ADJUSTMENT, AND BRANCH SPOILAGE
-- =========================================================

CREATE OR REPLACE FUNCTION public.record_inventory_movement(
    p_idempotency_key uuid,
    p_inventory_id uuid,
    p_transaction_type varchar(30),
    p_quantity numeric(14,3),
    p_recorded_by uuid,
    p_note text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    current_quantity numeric(14,3);
    increases_stock boolean;
    movement_fingerprint jsonb;
    existing_tx public.inventory_transactions%ROWTYPE;
    inserted_id uuid;
BEGIN
    IF p_idempotency_key IS NULL THEN
        RAISE EXCEPTION 'Inventory movement idempotency key is required.';
    END IF;
    IF p_quantity IS NULL OR p_quantity <= 0 THEN
        RAISE EXCEPTION 'Inventory movement quantity must be greater than zero.';
    END IF;
    IF p_transaction_type NOT IN ('stock_in', 'stock_out', 'adjustment_in', 'adjustment_out', 'branch_spoilage') THEN
        RAISE EXCEPTION 'Movement type must be stock_in, stock_out, adjustment_in, adjustment_out, or branch_spoilage.';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM public.inventory i
          JOIN public.branches b ON b.id = i.branch_id AND b.status = 'active'
          JOIN public.restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
          JOIN public.restaurant_memberships rm
            ON rm.restaurant_id = b.restaurant_id
           AND rm.user_id = p_recorded_by
           AND rm.status = 'active'
           AND (
                (rm.role = 'admin' AND rm.branch_id IS NULL)
                OR (rm.role = 'manager' AND rm.branch_id = b.id)
           )
         WHERE i.id = p_inventory_id
    ) THEN
        RAISE EXCEPTION 'Stock movements require an active restaurant-wide Admin or branch Manager membership.';
    END IF;

    increases_stock := p_transaction_type IN ('stock_in', 'adjustment_in');
    movement_fingerprint := jsonb_build_object(
        'inventory_id', p_inventory_id, 'transaction_type', p_transaction_type,
        'quantity', p_quantity, 'recorded_by', p_recorded_by, 'note', p_note);

    PERFORM pg_advisory_xact_lock(hashtextextended(p_idempotency_key::text, 0));
    SELECT * INTO existing_tx FROM public.inventory_transactions
     WHERE request_idempotency_key = p_idempotency_key;
    IF FOUND THEN
        IF existing_tx.request_fingerprint IS DISTINCT FROM movement_fingerprint THEN
            RAISE EXCEPTION 'Inventory movement idempotency key was reused with a different request.';
        END IF;
        RETURN existing_tx.id;
    END IF;

    PERFORM set_config('app.inventory_stock_function', 'on', true);
    SELECT quantity INTO current_quantity
      FROM public.inventory WHERE id = p_inventory_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Inventory row % does not exist.', p_inventory_id;
    END IF;
    IF NOT increases_stock AND current_quantity < p_quantity THEN
        RAISE EXCEPTION 'Insufficient inventory for movement: available %, requested %.', current_quantity, p_quantity;
    END IF;

    INSERT INTO public.inventory_transactions
        (inventory_id, transaction_type, quantity, note, created_by,
         request_idempotency_key, request_fingerprint)
    VALUES (p_inventory_id, p_transaction_type, p_quantity, p_note, p_recorded_by,
            p_idempotency_key, movement_fingerprint)
    ON CONFLICT (request_idempotency_key) WHERE request_idempotency_key IS NOT NULL
    DO NOTHING
    RETURNING id INTO inserted_id;
    IF inserted_id IS NULL THEN
        SELECT * INTO existing_tx FROM public.inventory_transactions
         WHERE request_idempotency_key = p_idempotency_key FOR UPDATE;
        IF existing_tx.request_fingerprint IS DISTINCT FROM movement_fingerprint THEN
            RAISE EXCEPTION 'Inventory movement idempotency key was reused with a different request.';
        END IF;
        RETURN existing_tx.id;
    END IF;

    UPDATE public.inventory
       SET quantity = CASE WHEN increases_stock THEN quantity + p_quantity ELSE quantity - p_quantity END,
           updated_at = now()
     WHERE id = p_inventory_id
       AND (increases_stock OR quantity >= p_quantity);
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Inventory changed or became insufficient while recording movement.';
    END IF;

    RETURN inserted_id;
END;
$$;

-- =========================================================
-- 7. COMPENSATING CORRECTIONS
-- =========================================================

CREATE OR REPLACE FUNCTION public.record_inventory_correction(
    p_idempotency_key uuid,
    p_original_transaction_id uuid,
    p_quantity numeric(14,3),
    p_recorded_by uuid,
    p_note text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    original_tx public.inventory_transactions%ROWTYPE;
    corrected_quantity numeric(14,3);
    correction_type varchar(30);
    current_quantity numeric(14,3);
    restores_stock boolean;
    correction_fingerprint jsonb;
    existing_tx public.inventory_transactions%ROWTYPE;
    inserted_id uuid;
BEGIN
    IF p_idempotency_key IS NULL THEN
        RAISE EXCEPTION 'Inventory correction idempotency key is required.';
    END IF;
    IF p_quantity IS NULL OR p_quantity <= 0 THEN
        RAISE EXCEPTION 'Correction quantity must be greater than zero.';
    END IF;

    SELECT * INTO original_tx
      FROM public.inventory_transactions
     WHERE id = p_original_transaction_id
     FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Original inventory transaction % does not exist.', p_original_transaction_id;
    END IF;
    IF original_tx.correction_of_transaction_id IS NOT NULL
       OR original_tx.transaction_type IN ('correction_in', 'correction_out') THEN
        RAISE EXCEPTION 'A correction must reference an original movement, not another correction.';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM public.inventory i
          JOIN public.branches b ON b.id = i.branch_id AND b.status = 'active'
          JOIN public.restaurants r ON r.id = b.restaurant_id AND r.status = 'active'
          JOIN public.restaurant_memberships rm
            ON rm.restaurant_id = b.restaurant_id
           AND rm.user_id = p_recorded_by
           AND rm.status = 'active'
           AND (
                (rm.role = 'admin' AND rm.branch_id IS NULL)
                OR (rm.role = 'manager' AND rm.branch_id = b.id)
           )
         WHERE i.id = original_tx.inventory_id
    ) THEN
        RAISE EXCEPTION 'Corrections require an active restaurant-wide Admin or branch Manager membership.';
    END IF;

    correction_type := CASE WHEN original_tx.transaction_type IN (
        'cooking_consumption', 'cooking_waste', 'branch_spoilage', 'stock_out', 'adjustment_out'
    ) THEN 'correction_in' ELSE 'correction_out' END;
    correction_fingerprint := jsonb_build_object(
        'original_transaction_id', original_tx.id, 'quantity', p_quantity,
        'recorded_by', p_recorded_by, 'note', p_note);
    PERFORM pg_advisory_xact_lock(hashtextextended(p_idempotency_key::text, 0));
    SELECT * INTO existing_tx FROM public.inventory_transactions
     WHERE request_idempotency_key = p_idempotency_key;
    IF FOUND THEN
        IF existing_tx.request_fingerprint IS DISTINCT FROM correction_fingerprint THEN
            RAISE EXCEPTION 'Inventory correction idempotency key was reused with a different request.';
        END IF;
        RETURN existing_tx.id;
    END IF;

    SELECT COALESCE(sum(t.quantity), 0) INTO corrected_quantity
      FROM public.inventory_transactions t
     WHERE t.correction_of_transaction_id = original_tx.id;
    IF corrected_quantity + p_quantity > original_tx.quantity THEN
        RAISE EXCEPTION 'Correction exceeds original movement quantity: original %, already corrected %, requested %.',
            original_tx.quantity, corrected_quantity, p_quantity;
    END IF;

    restores_stock := original_tx.transaction_type IN ('cooking_consumption', 'cooking_waste',
        'branch_spoilage', 'stock_out', 'adjustment_out');
    correction_type := CASE WHEN restores_stock THEN 'correction_in' ELSE 'correction_out' END;

    PERFORM set_config('app.inventory_stock_function', 'on', true);
    SELECT quantity INTO current_quantity
      FROM public.inventory WHERE id = original_tx.inventory_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Inventory row for original movement no longer exists.';
    END IF;
    IF NOT restores_stock AND current_quantity < p_quantity THEN
        RAISE EXCEPTION 'Insufficient inventory for correction_out: available %, requested %.', current_quantity, p_quantity;
    END IF;

    INSERT INTO public.inventory_transactions
        (inventory_id, transaction_type, quantity, note, created_by,
         correction_of_transaction_id, request_idempotency_key, request_fingerprint)
    VALUES (original_tx.inventory_id, correction_type, p_quantity, p_note, p_recorded_by,
            original_tx.id, p_idempotency_key, correction_fingerprint)
    ON CONFLICT (request_idempotency_key) WHERE request_idempotency_key IS NOT NULL
    DO NOTHING
    RETURNING id INTO inserted_id;
    IF inserted_id IS NULL THEN
        SELECT * INTO existing_tx FROM public.inventory_transactions
         WHERE request_idempotency_key = p_idempotency_key FOR UPDATE;
        IF existing_tx.request_fingerprint IS DISTINCT FROM correction_fingerprint THEN
            RAISE EXCEPTION 'Inventory correction idempotency key was reused with a different request.';
        END IF;
        RETURN existing_tx.id;
    END IF;

    UPDATE public.inventory
       SET quantity = CASE WHEN restores_stock THEN quantity + p_quantity ELSE quantity - p_quantity END,
           updated_at = now()
     WHERE id = original_tx.inventory_id
       AND (restores_stock OR quantity >= p_quantity);
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Inventory changed or became insufficient while recording correction.';
    END IF;

    RETURN inserted_id;
END;
$$;

-- SECURITY DEFINER guards deliberately compare current_user to this common
-- function owner. Fail deployment if a pre-existing function has a different
-- owner instead of silently weakening the guard assumptions.
DO $$
DECLARE
    owner_count integer;
    function_count integer;
BEGIN
    SELECT count(DISTINCT p.proowner), count(*)
      INTO owner_count, function_count
      FROM pg_proc p
     WHERE p.oid IN (
         to_regprocedure('public.record_inventory_consumption_batch(uuid,uuid,uuid,jsonb)'),
         to_regprocedure('public.record_inventory_movement(uuid,uuid,character varying,numeric,uuid,text)'),
         to_regprocedure('public.record_inventory_correction(uuid,uuid,numeric,uuid,text)')
     );
    IF owner_count <> 1 OR function_count <> 3 THEN
        RAISE EXCEPTION 'Migration 003 security check failed: all three stock functions must exist and have one common owner.';
    END IF;
END;
$$;

-- =========================================================
-- 8. PRIVILEGES
-- =========================================================

REVOKE INSERT, UPDATE, DELETE ON public.inventory_consumption_batches FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE ON public.order_item_ingredient_consumptions FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE ON public.inventory_transactions FROM PUBLIC;
REVOKE TRUNCATE ON public.inventory_consumption_batches FROM PUBLIC;
REVOKE TRUNCATE ON public.order_item_ingredient_consumptions FROM PUBLIC;
REVOKE TRUNCATE ON public.inventory_transactions FROM PUBLIC;
REVOKE UPDATE (quantity) ON public.inventory FROM PUBLIC;

REVOKE ALL ON FUNCTION public.record_inventory_consumption_batch(uuid, uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_inventory_movement(uuid, uuid, varchar, numeric, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_inventory_correction(uuid, uuid, numeric, uuid, text) FROM PUBLIC;

-- Deployment permission checklist (no role names are assumed here):
-- 1. Identify the runtime role and common function owner after this migration.
-- 2. Grant the runtime role USAGE on schema public and EXECUTE only on these
--    exact functions:
--      record_inventory_consumption_batch(uuid,uuid,uuid,jsonb)
--      record_inventory_movement(uuid,uuid,character varying,numeric,uuid,text)
--      record_inventory_correction(uuid,uuid,numeric,uuid,text)
-- 3. Do not grant the runtime role ownership of the functions/tables, function
--    owner membership/SET ROLE, superuser, or direct UPDATE(quantity)/DML on
--    inventory, inventory_transactions, or the new append-only tables.
-- 4. REVOKE FROM PUBLIC does not remove explicit grants or inherited grants.
--    Verify effective privileges (including memberships) for the actual role.
-- 5. The common function owner needs schema USAGE; SELECT on branches,
--    ingredients, inventory, orders, order_items, menu_item_ingredients,
--    inventory_transactions and consumption tables; INSERT on consumption
--    and ledger tables; UPDATE on inventory; and the standard built-in
--    function privileges used by these routines. Do not grant these rights to
--    the runtime role unless it is intentionally the controlled function owner.

COMMENT ON TABLE public.inventory_consumption_batches IS
    'Idempotent, single-branch request envelope; request_fingerprint is derived canonically from branch, actor, and event payload inside PostgreSQL.';
COMMENT ON TABLE public.order_item_ingredient_consumptions IS
    'Append-only actual ingredient use reported by kitchen staff; recipe quantities are not used to deduct stock.';
COMMENT ON COLUMN public.inventory_transactions.consumption_id IS
    'Unique link to the actual consumption event that caused this ledger movement; null for other movement types.';
COMMENT ON COLUMN public.inventory_transactions.correction_of_transaction_id IS
    'Original ledger movement compensated by this correction; partial corrections may repeat but cannot exceed the original quantity.';

COMMIT;
