-- Adds "invoice" to the payment methods job_payments accepts, so the CRM's
-- Record Payment forms can offer "Invoice". Run BEFORE deploying the matching
-- code. Additive only: no existing row changes.

BEGIN;

ALTER TABLE public.job_payments
  DROP CONSTRAINT IF EXISTS job_payments_payment_method_check;

ALTER TABLE public.job_payments
  ADD CONSTRAINT job_payments_payment_method_check
  CHECK (payment_method IN ('card_stripe', 'cash', 'zelle', 'venmo', 'check', 'card_venmo', 'invoice', 'other'));

COMMIT;

-- Verify (read-only): the definition should list 'invoice'.
-- select conname, pg_get_constraintdef(oid) from pg_constraint
-- where conrelid = 'public.job_payments'::regclass
--   and conname = 'job_payments_payment_method_check';

-- Rollback (fails while any 'invoice' row exists, by design):
-- ALTER TABLE public.job_payments DROP CONSTRAINT IF EXISTS job_payments_payment_method_check;
-- ALTER TABLE public.job_payments ADD CONSTRAINT job_payments_payment_method_check
--   CHECK (payment_method IN ('card_stripe', 'cash', 'zelle', 'venmo', 'check', 'card_venmo', 'other'));
