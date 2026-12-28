-- A host can write the questions of their own gathering.
--
-- event_fields has had host-only write policies and column grants since
-- P1-04, but every write runs the payment-proof name check, and the role
-- the app uses was never allowed to execute that check. Any insert or
-- update by a host therefore failed with "permission denied for function".
-- The check takes a label and returns a boolean; it reads no table.

grant execute on function public.is_prohibited_payment_proof_field_name(text) to authenticated;
