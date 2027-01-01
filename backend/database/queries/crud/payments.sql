-- REFERENCE ONLY: this file is not used by the backend runtime.
-- Do not run these writes directly in production. They bypass the service's
-- order locking, actor authorization, and payment-state transition checks.
-- Use src/modules/payments/payment.service.js as the authoritative workflow.

-- payments INSERT: $1 order_id, $2 amount, $3 currency, $4 payment_method, $5 transaction_reference.
-- Result: pending payment row. Never store card numbers, CVV, or other cardholder credentials.
-- Unsafe without additional checks: amount/currency/method are supplied by the caller.
INSERT INTO payments (order_id, amount, currency, payment_method, transaction_reference)
VALUES ($1, $2, $3, $4, $5)
RETURNING id, order_id, amount, currency, payment_method, status, transaction_reference, created_at;

-- payments SELECT: $1 order_id. Result: payment records; keep separate from order lifecycle status.
SELECT id, order_id, amount, currency, payment_method, status, transaction_reference, paid_at, created_at
FROM payments WHERE order_id = $1 ORDER BY created_at, id;

-- Unsafe reference query: status can be forced by payment ID without checking the prior
-- state or verifying a processor result. The application service enforces these rules.
UPDATE payments SET status = $2, transaction_reference = COALESCE($3, transaction_reference),
  paid_at = CASE WHEN $2 = 'paid' THEN COALESCE(paid_at, NOW()) ELSE paid_at END
WHERE id = $1 AND $2 IN ('pending', 'paid', 'failed', 'refunded', 'partially_refunded')
RETURNING id, order_id, amount, currency, payment_method, status, transaction_reference, paid_at;
-- Payment DELETE omitted: payment records are financial history and must be retained.
