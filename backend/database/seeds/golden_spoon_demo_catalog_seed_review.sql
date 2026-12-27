-- =============================================================================
-- Digital Restaurant Ordering System
-- DEMO CATALOG SEED — REVIEW ONLY; NOT EXECUTED
-- =============================================================================
-- Target: confirmed Neon DEVELOPMENT branch only.
-- Scope: 1 restaurant, 1 branch, 4 categories, 8 menu items, 8 branch prices.
--
-- Schema basis:
--   Migration 001 exact definitions for restaurants, branches, categories,
--   menu_items, and branch_menu_items.
--   Migration 002 adds uniqueness/check constraints and updated_at triggers.
--
-- Safety:
--   * This file has NOT been executed.
--   * It contains INSERT/UPDATE statements and therefore performs writes if run.
--   * Review with Antigravity and verify the Neon connection target first.
--   * Does not create users, memberships, orders, payments, tables, modifiers,
--     ingredients, inventory, inventory_transactions, or migration objects.
--   * Does not call or modify any Migration 003 inventory functions/tables.
--   * Uses reserved deterministic UUIDs and aborts if a demo name already exists
--     under a different ID. Re-running after the first successful run is safe.
--
-- Demo IDs:
--   Restaurant: 10000000-0000-4000-8000-000000000001
--   Branch:     10000000-0000-4000-8000-000000000002
--
-- After successful manual execution, the customer menu can be opened with:
--   ?restaurant_id=10000000-0000-4000-8000-000000000001
--   &branch_id=10000000-0000-4000-8000-000000000002
-- =============================================================================

BEGIN;

-- Preflight 1: require the five exact catalog tables from Migration 001.
DO $preflight_tables$
BEGIN
    IF to_regclass('public.restaurants') IS NULL
       OR to_regclass('public.branches') IS NULL
       OR to_regclass('public.categories') IS NULL
       OR to_regclass('public.menu_items') IS NULL
       OR to_regclass('public.branch_menu_items') IS NULL THEN
        RAISE EXCEPTION
            'Seed aborted: one or more required catalog tables are missing. Verify the applied migrations.';
    END IF;
END;
$preflight_tables$;

-- Preflight 2: avoid silently taking over existing rows with the demo names.
DO $preflight_collisions$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.restaurants
        WHERE name = 'Golden Spoon Demo'
          AND id <> '10000000-0000-4000-8000-000000000001'::uuid
    ) THEN
        RAISE EXCEPTION
            'Seed aborted: restaurant name Golden Spoon Demo already exists under another ID.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.branches
        WHERE restaurant_id = '10000000-0000-4000-8000-000000000001'::uuid
          AND name = 'Phnom Penh Demo Branch'
          AND id <> '10000000-0000-4000-8000-000000000002'::uuid
    ) THEN
        RAISE EXCEPTION
            'Seed aborted: demo branch name already exists under another ID.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM (VALUES
            ('Khmer Favourites'),
            ('Asian Cuisine'),
            ('Drinks'),
            ('Desserts')
        ) AS demo(name)
        JOIN public.categories c
          ON c.restaurant_id = '10000000-0000-4000-8000-000000000001'::uuid
         AND c.name = demo.name
        WHERE c.id NOT IN (
            '20000000-0000-4000-8000-000000000001'::uuid,
            '20000000-0000-4000-8000-000000000002'::uuid,
            '20000000-0000-4000-8000-000000000003'::uuid,
            '20000000-0000-4000-8000-000000000004'::uuid
        )
    ) THEN
        RAISE EXCEPTION
            'Seed aborted: one or more demo category names already exist under different IDs.';
    END IF;
END;
$preflight_collisions$;

-- 1. Restaurant
INSERT INTO public.restaurants (id, name, description, status)
VALUES (
    '10000000-0000-4000-8000-000000000001',
    'Golden Spoon Demo',
    'A demo restaurant serving Cambodian favourites and popular Asian dishes.',
    'active'
)
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    status = EXCLUDED.status;

-- 2. Branch
INSERT INTO public.branches (
    id, restaurant_id, name, address, phone, status
)
VALUES (
    '10000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    'Phnom Penh Demo Branch',
    'Demo address, Phnom Penh, Cambodia',
    NULL,
    'active'
)
ON CONFLICT (id) DO UPDATE SET
    restaurant_id = EXCLUDED.restaurant_id,
    name = EXCLUDED.name,
    address = EXCLUDED.address,
    phone = EXCLUDED.phone,
    status = EXCLUDED.status;

-- 3. Categories
INSERT INTO public.categories (
    id, restaurant_id, name, description, sort_order, is_active
)
VALUES
    ('20000000-0000-4000-8000-000000000001',
     '10000000-0000-4000-8000-000000000001',
     'Khmer Favourites',
     'Traditional Cambodian dishes and local favourites.', 1, TRUE),

    ('20000000-0000-4000-8000-000000000002',
     '10000000-0000-4000-8000-000000000001',
     'Asian Cuisine',
     'Popular dishes inspired by cuisines across Asia.', 2, TRUE),

    ('20000000-0000-4000-8000-000000000003',
     '10000000-0000-4000-8000-000000000001',
     'Drinks',
     'Coffee, smoothies, and refreshing drinks.', 3, TRUE),

    ('20000000-0000-4000-8000-000000000004',
     '10000000-0000-4000-8000-000000000001',
     'Desserts',
     'Sweet treats to finish your meal.', 4, TRUE)
ON CONFLICT (id) DO UPDATE SET
    restaurant_id = EXCLUDED.restaurant_id,
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    sort_order = EXCLUDED.sort_order,
    is_active = EXCLUDED.is_active;

-- 4. Menu items. image_url is NULL intentionally; no fake image URLs.
INSERT INTO public.menu_items (
    id, category_id, name, description, image_url, is_active
)
VALUES
    ('30000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000001',
     'Beef Lok Lak',
     'Stir-fried marinated beef served with rice, fresh vegetables, and pepper-lime dipping sauce.',
     NULL, TRUE),

    ('30000000-0000-4000-8000-000000000002',
     '20000000-0000-4000-8000-000000000001',
     'Fish Amok',
     'Cambodian-style steamed fish curry with coconut milk and fragrant kroeung.',
     NULL, TRUE),

    ('30000000-0000-4000-8000-000000000003',
     '20000000-0000-4000-8000-000000000001',
     'Khmer Red Curry',
     'A mild Cambodian red curry with vegetables, coconut milk, and steamed rice.',
     NULL, TRUE),

    ('30000000-0000-4000-8000-000000000004',
     '20000000-0000-4000-8000-000000000002',
     'Chicken Fried Rice',
     'Wok-fried rice with chicken, egg, spring onion, and seasonal vegetables.',
     NULL, TRUE),

    ('30000000-0000-4000-8000-000000000005',
     '20000000-0000-4000-8000-000000000002',
     'Fresh Spring Rolls',
     'Fresh rice-paper rolls with vegetables and a light dipping sauce.',
     NULL, TRUE),

    ('30000000-0000-4000-8000-000000000006',
     '20000000-0000-4000-8000-000000000003',
     'Mango Smoothie',
     'Blended ripe mango with milk and ice.',
     NULL, TRUE),

    ('30000000-0000-4000-8000-000000000007',
     '20000000-0000-4000-8000-000000000003',
     'Iced Latte',
     'Espresso with chilled milk served over ice.',
     NULL, TRUE),

    ('30000000-0000-4000-8000-000000000008',
     '20000000-0000-4000-8000-000000000004',
     'Mango Sticky Rice',
     'Sweet sticky rice served with ripe mango and coconut cream.',
     NULL, TRUE)
ON CONFLICT (id) DO UPDATE SET
    category_id = EXCLUDED.category_id,
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    image_url = EXCLUDED.image_url,
    is_active = EXCLUDED.is_active;

-- 5. Branch-specific price and availability.
-- Illustrative USD prices only; these are not real business prices.
INSERT INTO public.branch_menu_items (
    branch_id, menu_item_id, price, currency, is_available
)
VALUES
    ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000001', 8.50, 'USD', TRUE),
    ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000002', 7.00, 'USD', TRUE),
    ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000003', 6.50, 'USD', TRUE),
    ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000004', 5.50, 'USD', TRUE),
    ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000005', 4.50, 'USD', TRUE),
    ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000006', 3.00, 'USD', TRUE),
    ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000007', 3.50, 'USD', TRUE),
    ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000008', 4.00, 'USD', TRUE)
ON CONFLICT (branch_id, menu_item_id) DO UPDATE SET
    price = EXCLUDED.price,
    currency = EXCLUDED.currency,
    is_available = EXCLUDED.is_available;

COMMIT;

-- =============================================================================
-- READ-ONLY VERIFICATION (run separately after a reviewed manual execution)
-- =============================================================================
-- SELECT r.id AS restaurant_id, r.name AS restaurant_name,
--        b.id AS branch_id, b.name AS branch_name, b.status AS branch_status
-- FROM public.restaurants r
-- JOIN public.branches b ON b.restaurant_id = r.id
-- WHERE r.id = '10000000-0000-4000-8000-000000000001';

-- SELECT c.name AS category, mi.name AS item,
--        bmi.price, bmi.currency, bmi.is_available
-- FROM public.categories c
-- JOIN public.menu_items mi ON mi.category_id = c.id
-- JOIN public.branch_menu_items bmi ON bmi.menu_item_id = mi.id
-- WHERE c.restaurant_id = '10000000-0000-4000-8000-000000000001'
--   AND bmi.branch_id = '10000000-0000-4000-8000-000000000002'
-- ORDER BY c.sort_order, mi.name;
