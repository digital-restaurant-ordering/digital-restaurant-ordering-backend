-- =============================================================================
-- Isolated demo catalog for a separate restaurant
-- REVIEW ONLY: inspect and manually approve before any execution.
-- This file is not a migration and has not been executed.
-- It inserts catalog rows only; it does not update or delete existing records.
-- =============================================================================

BEGIN;

-- Serialize this proposal and prevent concurrent writes while its preflight and
-- inserts run. A failed preflight aborts the transaction; issue ROLLBACK before
-- closing the session. COMMIT is intentionally the final statement.
LOCK TABLE public.restaurants,
           public.branches,
           public.categories,
           public.menu_items,
           public.branch_menu_items
    IN SHARE ROW EXCLUSIVE MODE;

-- Abort on any UUID used by the proposal in a different catalog table. The
-- migration schema does not enforce UUID uniqueness across tables.
DO $preflight_cross_table_ids$
DECLARE
    proposed record;
    table_name text;
    id_exists boolean;
BEGIN
    FOR proposed IN
        SELECT * FROM (VALUES
            ('restaurants', '11000000-0000-4000-8000-000000000001'::uuid),
            ('branches', '12000000-0000-4000-8000-000000000001'::uuid),
            ('categories', '13000000-0000-4000-8000-000000000001'::uuid),
            ('categories', '13000000-0000-4000-8000-000000000002'::uuid),
            ('categories', '13000000-0000-4000-8000-000000000003'::uuid),
            ('categories', '13000000-0000-4000-8000-000000000004'::uuid),
            ('menu_items', '14000000-0000-4000-8000-000000000001'::uuid),
            ('menu_items', '14000000-0000-4000-8000-000000000002'::uuid),
            ('menu_items', '14000000-0000-4000-8000-000000000003'::uuid),
            ('menu_items', '14000000-0000-4000-8000-000000000004'::uuid),
            ('menu_items', '14000000-0000-4000-8000-000000000005'::uuid),
            ('menu_items', '14000000-0000-4000-8000-000000000006'::uuid),
            ('menu_items', '14000000-0000-4000-8000-000000000007'::uuid),
            ('menu_items', '14000000-0000-4000-8000-000000000008'::uuid),
            ('branch_menu_items', '15000000-0000-4000-8000-000000000001'::uuid),
            ('branch_menu_items', '15000000-0000-4000-8000-000000000002'::uuid),
            ('branch_menu_items', '15000000-0000-4000-8000-000000000003'::uuid),
            ('branch_menu_items', '15000000-0000-4000-8000-000000000004'::uuid),
            ('branch_menu_items', '15000000-0000-4000-8000-000000000005'::uuid),
            ('branch_menu_items', '15000000-0000-4000-8000-000000000006'::uuid),
            ('branch_menu_items', '15000000-0000-4000-8000-000000000007'::uuid),
            ('branch_menu_items', '15000000-0000-4000-8000-000000000008'::uuid)
        ) AS ids(expected_table, object_id)
    LOOP
        FOREACH table_name IN ARRAY ARRAY[
            'restaurants', 'branches', 'categories', 'menu_items', 'branch_menu_items'
        ] LOOP
            IF table_name <> proposed.expected_table THEN
                EXECUTE format(
                    'SELECT EXISTS (SELECT 1 FROM public.%I WHERE id = $1)', table_name
                ) INTO id_exists USING proposed.object_id;
                IF id_exists THEN
                    RAISE EXCEPTION 'Seed aborted: proposed UUID % already exists in public.%, not public.%.',
                        proposed.object_id, table_name, proposed.expected_table;
                END IF;
            END IF;
        END LOOP;
    END LOOP;
END;
$preflight_cross_table_ids$;

-- Bidirectional identity and name checks. Names are not constrained unique in
-- the catalog schema, so check them before inserting and preserve any existing
-- row when the exact seed is run again.
DO $preflight_record_collisions$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.restaurants
         WHERE (id = '11000000-0000-4000-8000-000000000001'::uuid
                AND name <> 'Copper Kettle Demo House')
            OR (name = 'Copper Kettle Demo House'
                AND id <> '11000000-0000-4000-8000-000000000001'::uuid)
    ) THEN
        RAISE EXCEPTION 'Seed aborted: restaurant UUID or name belongs to a different record.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.branches
         WHERE (id = '12000000-0000-4000-8000-000000000001'::uuid
                AND (restaurant_id <> '11000000-0000-4000-8000-000000000001'::uuid
                     OR name <> 'Willow Market Test Branch'))
            OR (restaurant_id = '11000000-0000-4000-8000-000000000001'::uuid
                AND name = 'Willow Market Test Branch'
                AND id <> '12000000-0000-4000-8000-000000000001'::uuid)
    ) THEN
        RAISE EXCEPTION 'Seed aborted: branch UUID, restaurant relationship, or scoped name collision.';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM (VALUES
              ('13000000-0000-4000-8000-000000000001'::uuid, 'Demo Small Plates'),
              ('13000000-0000-4000-8000-000000000002'::uuid, 'Demo Hearth Mains'),
              ('13000000-0000-4000-8000-000000000003'::uuid, 'Demo Garden Bowls'),
              ('13000000-0000-4000-8000-000000000004'::uuid, 'Demo Sweet Finish')
          ) AS proposed(id, name)
          JOIN public.categories c
            ON (c.id = proposed.id AND
                (c.restaurant_id <> '11000000-0000-4000-8000-000000000001'::uuid
                 OR c.name <> proposed.name))
            OR (c.restaurant_id = '11000000-0000-4000-8000-000000000001'::uuid
                AND c.name = proposed.name AND c.id <> proposed.id)
    ) THEN
        RAISE EXCEPTION 'Seed aborted: category UUID, restaurant relationship, or scoped name collision.';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM (VALUES
              ('14000000-0000-4000-8000-000000000001'::uuid, '13000000-0000-4000-8000-000000000001'::uuid, 'Charred Tamarind Tofu'),
              ('14000000-0000-4000-8000-000000000002'::uuid, '13000000-0000-4000-8000-000000000001'::uuid, 'Lemongrass Rice Cakes'),
              ('14000000-0000-4000-8000-000000000003'::uuid, '13000000-0000-4000-8000-000000000002'::uuid, 'Smoky Pepper Noodles'),
              ('14000000-0000-4000-8000-000000000004'::uuid, '13000000-0000-4000-8000-000000000002'::uuid, 'Crisp Eggplant Rice Bowl'),
              ('14000000-0000-4000-8000-000000000005'::uuid, '13000000-0000-4000-8000-000000000003'::uuid, 'Green Market Grain Bowl'),
              ('14000000-0000-4000-8000-000000000006'::uuid, '13000000-0000-4000-8000-000000000003'::uuid, 'Roasted Pumpkin Salad'),
              ('14000000-0000-4000-8000-000000000007'::uuid, '13000000-0000-4000-8000-000000000004'::uuid, 'Palm Sugar Custard Cup'),
              ('14000000-0000-4000-8000-000000000008'::uuid, '13000000-0000-4000-8000-000000000004'::uuid, 'Coconut Lime Rice Pudding')
          ) AS proposed(id, category_id, name)
          LEFT JOIN public.menu_items same_id ON same_id.id = proposed.id
          LEFT JOIN public.categories same_id_category ON same_id_category.id = same_id.category_id
          LEFT JOIN public.menu_items same_name ON same_name.name = proposed.name
          LEFT JOIN public.categories same_name_category ON same_name_category.id = same_name.category_id
         WHERE (same_id.id IS NOT NULL AND
                (same_id.name <> proposed.name OR
                 same_id.category_id <> proposed.category_id OR
                 same_id_category.restaurant_id <> '11000000-0000-4000-8000-000000000001'::uuid))
            OR (same_name.id IS NOT NULL AND
                same_name_category.restaurant_id = '11000000-0000-4000-8000-000000000001'::uuid
                AND same_name.id <> proposed.id)
    ) THEN
        RAISE EXCEPTION 'Seed aborted: menu-item UUID, restaurant relationship, or scoped name collision.';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM (VALUES
              ('15000000-0000-4000-8000-000000000001'::uuid, '14000000-0000-4000-8000-000000000001'::uuid),
              ('15000000-0000-4000-8000-000000000002'::uuid, '14000000-0000-4000-8000-000000000002'::uuid),
              ('15000000-0000-4000-8000-000000000003'::uuid, '14000000-0000-4000-8000-000000000003'::uuid),
              ('15000000-0000-4000-8000-000000000004'::uuid, '14000000-0000-4000-8000-000000000004'::uuid),
              ('15000000-0000-4000-8000-000000000005'::uuid, '14000000-0000-4000-8000-000000000005'::uuid),
              ('15000000-0000-4000-8000-000000000006'::uuid, '14000000-0000-4000-8000-000000000006'::uuid),
              ('15000000-0000-4000-8000-000000000007'::uuid, '14000000-0000-4000-8000-000000000007'::uuid),
              ('15000000-0000-4000-8000-000000000008'::uuid, '14000000-0000-4000-8000-000000000008'::uuid)
          ) AS proposed(id, menu_item_id)
          LEFT JOIN public.branch_menu_items same_id ON same_id.id = proposed.id
          LEFT JOIN public.branch_menu_items same_pair
            ON same_pair.branch_id = '12000000-0000-4000-8000-000000000001'::uuid
           AND same_pair.menu_item_id = proposed.menu_item_id
         WHERE (same_id.id IS NOT NULL AND
                (same_id.branch_id <> '12000000-0000-4000-8000-000000000001'::uuid
                 OR same_id.menu_item_id <> proposed.menu_item_id))
            OR (same_pair.id IS NOT NULL AND same_pair.id <> proposed.id)
    ) THEN
        RAISE EXCEPTION 'Seed aborted: branch-menu UUID or unique branch/menu relationship collision.';
    END IF;
END;
$preflight_record_collisions$;

-- 1 restaurant. Conflict handling is insert-only; existing manual values remain.
INSERT INTO public.restaurants (id, name, description, status)
VALUES (
    '11000000-0000-4000-8000-000000000001',
    'Copper Kettle Demo House',
    'A separate demo restaurant featuring plant-forward market cooking.',
    'active'
)
ON CONFLICT (id) DO NOTHING;

-- 1 branch.
INSERT INTO public.branches (id, restaurant_id, name, address, phone, status)
VALUES (
    '12000000-0000-4000-8000-000000000001',
    '11000000-0000-4000-8000-000000000001',
    'Willow Market Test Branch',
    '18 Willow Market Lane, Phnom Penh, Cambodia',
    NULL,
    'active'
)
ON CONFLICT (id) DO NOTHING;

-- 4 categories.
INSERT INTO public.categories (id, restaurant_id, name, description, sort_order, is_active)
VALUES
    ('13000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', 'Demo Small Plates', 'Small seasonal dishes for sharing.', 1, TRUE),
    ('13000000-0000-4000-8000-000000000002', '11000000-0000-4000-8000-000000000001', 'Demo Hearth Mains', 'Comforting dishes from the market kitchen.', 2, TRUE),
    ('13000000-0000-4000-8000-000000000003', '11000000-0000-4000-8000-000000000001', 'Demo Garden Bowls', 'Vegetable-forward bowls and salads.', 3, TRUE),
    ('13000000-0000-4000-8000-000000000004', '11000000-0000-4000-8000-000000000001', 'Demo Sweet Finish', 'Light desserts with local ingredients.', 4, TRUE)
ON CONFLICT (id) DO NOTHING;

-- 8 menu items. image_url is NULL on initial insert and is never reset on rerun.
INSERT INTO public.menu_items (id, category_id, name, description, image_url, is_active)
VALUES
    ('14000000-0000-4000-8000-000000000001', '13000000-0000-4000-8000-000000000001', 'Charred Tamarind Tofu', 'Crisp tofu with a bright tamarind glaze and herbs.', NULL, TRUE),
    ('14000000-0000-4000-8000-000000000002', '13000000-0000-4000-8000-000000000001', 'Lemongrass Rice Cakes', 'Golden rice cakes with lemongrass and pickled greens.', NULL, TRUE),
    ('14000000-0000-4000-8000-000000000003', '13000000-0000-4000-8000-000000000002', 'Smoky Pepper Noodles', 'Wok-tossed noodles with roasted pepper and scallion.', NULL, TRUE),
    ('14000000-0000-4000-8000-000000000004', '13000000-0000-4000-8000-000000000002', 'Crisp Eggplant Rice Bowl', 'Rice with crisp eggplant, ginger, and savory sauce.', NULL, TRUE),
    ('14000000-0000-4000-8000-000000000005', '13000000-0000-4000-8000-000000000003', 'Green Market Grain Bowl', 'Warm grains with greens, cucumber, and lime dressing.', NULL, TRUE),
    ('14000000-0000-4000-8000-000000000006', '13000000-0000-4000-8000-000000000003', 'Roasted Pumpkin Salad', 'Roasted pumpkin with leafy greens and toasted seeds.', NULL, TRUE),
    ('14000000-0000-4000-8000-000000000007', '13000000-0000-4000-8000-000000000004', 'Palm Sugar Custard Cup', 'Silky custard lightly sweetened with palm sugar.', NULL, TRUE),
    ('14000000-0000-4000-8000-000000000008', '13000000-0000-4000-8000-000000000004', 'Coconut Lime Rice Pudding', 'Creamy rice pudding with coconut and fresh lime.', NULL, TRUE)
ON CONFLICT (id) DO NOTHING;

-- 8 branch-specific illustrative USD prices; existing prices are preserved.
INSERT INTO public.branch_menu_items (id, branch_id, menu_item_id, price, currency, is_available)
VALUES
    ('15000000-0000-4000-8000-000000000001', '12000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', 4.25, 'USD', TRUE),
    ('15000000-0000-4000-8000-000000000002', '12000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000002', 3.75, 'USD', TRUE),
    ('15000000-0000-4000-8000-000000000003', '12000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000003', 7.25, 'USD', TRUE),
    ('15000000-0000-4000-8000-000000000004', '12000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000004', 6.75, 'USD', TRUE),
    ('15000000-0000-4000-8000-000000000005', '12000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000005', 6.25, 'USD', TRUE),
    ('15000000-0000-4000-8000-000000000006', '12000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000006', 5.75, 'USD', TRUE),
    ('15000000-0000-4000-8000-000000000007', '12000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000007', 3.25, 'USD', TRUE),
    ('15000000-0000-4000-8000-000000000008', '12000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000008', 3.50, 'USD', TRUE)
ON CONFLICT (branch_id, menu_item_id) DO NOTHING;

-- Read-only verification queries; run separately only after manual approval.
-- SELECT r.id, r.name, b.id AS branch_id, b.name AS branch_name
-- FROM public.restaurants r
-- JOIN public.branches b ON b.restaurant_id = r.id
-- WHERE r.id = '11000000-0000-4000-8000-000000000001'::uuid;
--
-- SELECT c.name AS category, mi.name AS item, bmi.price, bmi.currency, bmi.is_available
-- FROM public.categories c
-- JOIN public.menu_items mi ON mi.category_id = c.id
-- JOIN public.branch_menu_items bmi ON bmi.menu_item_id = mi.id
-- WHERE c.restaurant_id = '11000000-0000-4000-8000-000000000001'::uuid
--   AND bmi.branch_id = '12000000-0000-4000-8000-000000000001'::uuid
-- ORDER BY c.sort_order, mi.name;

COMMIT;
