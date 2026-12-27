-- 001_initial_restaurant_schema.sql
-- Reconstructed from the supplied production Neon column metadata export.
-- Includes the 19 application tables; excludes the unrelated playing_with_neon table.
-- Column order, types, nullability, defaults, primary keys, and foreign keys follow the export.
-- NOTE: The export does not contain unique constraints (other than PKs), CHECK constraints,
-- indexes, triggers, or FK ON DELETE/UPDATE actions. Those are intentionally not guessed.

BEGIN;

CREATE TABLE restaurants (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    name varchar(150) NOT NULL,
    description text,
    status varchar(20) NOT NULL DEFAULT 'active'::character varying,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    firebase_uid varchar(128) NOT NULL,
    email varchar(255),
    full_name varchar(150) NOT NULL,
    phone varchar(30),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branches (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    restaurant_id uuid NOT NULL REFERENCES restaurants(id),
    name varchar(150) NOT NULL,
    address text NOT NULL,
    phone varchar(30),
    status varchar(20) NOT NULL DEFAULT 'active'::character varying,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE categories (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    restaurant_id uuid NOT NULL REFERENCES restaurants(id),
    name varchar(100) NOT NULL,
    description text,
    sort_order integer NOT NULL DEFAULT 0,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ingredients (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    restaurant_id uuid NOT NULL REFERENCES restaurants(id),
    name varchar(150) NOT NULL,
    unit varchar(30) NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE inventory (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    branch_id uuid NOT NULL REFERENCES branches(id),
    ingredient_id uuid NOT NULL REFERENCES ingredients(id),
    quantity numeric(14,3) NOT NULL DEFAULT 0,
    low_stock_threshold numeric(14,3) NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE kitchen_stations (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    branch_id uuid NOT NULL REFERENCES branches(id),
    name varchar(100) NOT NULL,
    description text,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE menu_items (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    category_id uuid NOT NULL REFERENCES categories(id),
    name varchar(150) NOT NULL,
    description text,
    image_url text,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurant_memberships (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id),
    restaurant_id uuid NOT NULL REFERENCES restaurants(id),
    branch_id uuid REFERENCES branches(id),
    role varchar(30) NOT NULL,
    status varchar(20) NOT NULL DEFAULT 'active'::character varying,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurant_tables (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    branch_id uuid NOT NULL REFERENCES branches(id),
    table_number varchar(30) NOT NULL,
    capacity smallint NOT NULL DEFAULT 2,
    status varchar(20) NOT NULL DEFAULT 'available'::character varying,
    qr_code_token uuid NOT NULL DEFAULT gen_random_uuid(),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branch_menu_items (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    branch_id uuid NOT NULL REFERENCES branches(id),
    menu_item_id uuid NOT NULL REFERENCES menu_items(id),
    price numeric(12,2) NOT NULL,
    currency char(3) NOT NULL DEFAULT 'USD'::bpchar,
    is_available boolean NOT NULL DEFAULT true,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE inventory_transactions (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    inventory_id uuid NOT NULL REFERENCES inventory(id),
    transaction_type varchar(30) NOT NULL,
    quantity numeric(14,3) NOT NULL,
    note text,
    created_by uuid REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE menu_item_ingredients (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    menu_item_id uuid NOT NULL REFERENCES menu_items(id),
    ingredient_id uuid NOT NULL REFERENCES ingredients(id),
    quantity_required numeric(14,3) NOT NULL
);

CREATE TABLE modifiers (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    menu_item_id uuid NOT NULL REFERENCES menu_items(id),
    name varchar(100) NOT NULL,
    additional_price numeric(12,2) NOT NULL DEFAULT 0,
    currency char(3) NOT NULL DEFAULT 'USD'::bpchar,
    is_available boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    branch_id uuid NOT NULL REFERENCES branches(id),
    user_id uuid NOT NULL REFERENCES users(id),
    table_id uuid REFERENCES restaurant_tables(id),
    order_number varchar(50) NOT NULL,
    order_type varchar(20) NOT NULL,
    status varchar(20) NOT NULL DEFAULT 'placed'::character varying,
    currency char(3) NOT NULL,
    subtotal numeric(12,2) NOT NULL,
    tax_amount numeric(12,2) NOT NULL DEFAULT 0,
    service_charge numeric(12,2) NOT NULL DEFAULT 0,
    discount_amount numeric(12,2) NOT NULL DEFAULT 0,
    total numeric(12,2) NOT NULL,
    delivery_address text,
    customer_note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_history (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES orders(id),
    changed_by uuid REFERENCES users(id),
    status varchar(20) NOT NULL,
    note text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_items (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES orders(id),
    menu_item_id uuid REFERENCES menu_items(id),
    kitchen_station_id uuid REFERENCES kitchen_stations(id),
    item_name varchar(150) NOT NULL,
    unit_price numeric(12,2) NOT NULL,
    quantity integer NOT NULL,
    line_total numeric(12,2) NOT NULL,
    preparation_status varchar(20) NOT NULL DEFAULT 'pending'::character varying,
    special_instructions text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payments (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES orders(id),
    amount numeric(12,2) NOT NULL,
    currency char(3) NOT NULL,
    payment_method varchar(30) NOT NULL,
    status varchar(20) NOT NULL DEFAULT 'pending'::character varying,
    transaction_reference varchar(150),
    paid_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_item_modifiers (
    id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
    order_item_id uuid NOT NULL REFERENCES order_items(id),
    modifier_id uuid REFERENCES modifiers(id),
    modifier_name varchar(100) NOT NULL,
    additional_price numeric(12,2) NOT NULL DEFAULT 0
);

COMMIT;
