-- Repair jsonb values that the API stored as JSON *strings* instead of objects/arrays.
-- Cause: postgres.js JSON.stringify()s every parameter the server types as jsonb, so a parameter
-- that was already JSON text ("$n::jsonb" with json(...)) was stored as a jsonb string scalar
-- ("{\"a\":1}" instead of {"a":1}). The code now binds "$n::text::jsonb"; this fixes rows written
-- before that. Idempotent: only touches rows whose value is a string holding an object or array.
-- Do not apply to the live project until the PR that adds it is merged.

update public.runs
   set stats = (stats #>> '{}')::jsonb
 where jsonb_typeof(stats) = 'string' and left(stats #>> '{}', 1) in ('{', '[');

update public.matches
   set skill_gap = (skill_gap #>> '{}')::jsonb
 where jsonb_typeof(skill_gap) = 'string' and left(skill_gap #>> '{}', 1) in ('{', '[');

update public.profiles
   set stack_extracted = jsonb_set(stack_extracted, '{skills}', ((stack_extracted -> 'skills') #>> '{}')::jsonb)
 where jsonb_typeof(stack_extracted -> 'skills') = 'string'
   and left(stack_extracted #>> '{skills}', 1) in ('{', '[');

update public.idempotency_keys
   set body = (body #>> '{}')::jsonb
 where jsonb_typeof(body) = 'string' and left(body #>> '{}', 1) in ('{', '[');

update rolekart.run_batches
   set response = (response #>> '{}')::jsonb
 where jsonb_typeof(response) = 'string' and left(response #>> '{}', 1) in ('{', '[');
