-- Fix: hosts could not create or relabel sign-up questions.
--
-- event_fields has a CHECK constraint that calls
-- is_prohibited_payment_proof_field_name(), and PostgreSQL evaluates a
-- constraint's function as the role doing the write. P1-02 revoked that
-- function from authenticated while P1-04 granted authenticated INSERT and
-- UPDATE on event_fields (guarded by the event_fields_write_admin policy),
-- so every such write failed with "permission denied for function
-- is_prohibited_payment_proof_field_name".
--
-- The function is an immutable test on its text argument and reads no
-- table, so letting authenticated run it exposes nothing. Row access is
-- still decided by the existing RLS policy; anon stays revoked.

grant execute on function public.is_prohibited_payment_proof_field_name(text) to authenticated;
