-- Payment verification and full refund audit metadata.
BEGIN;

ALTER TABLE payments
    ADD COLUMN verified_by uuid REFERENCES users(id),
    ADD COLUMN verification_method varchar(30),
    ADD COLUMN verification_note text,
    ADD COLUMN refund_reason text,
    ADD COLUMN refunded_by uuid REFERENCES users(id),
    ADD COLUMN refunded_at timestamptz;

CREATE INDEX idx_orders_branch_waiting_payment
    ON orders (branch_id, created_at DESC)
    WHERE status = 'placed';

COMMIT;
