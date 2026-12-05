-- RoleKart Phase 0: 10 test profiles for the overnight webhook test.
-- Run against the RoleKart Supabase project (NOT production data) after the migrations, as the
-- postgres role, once the owner account has signed up through Supabase Auth:
--
--   select set_config('rolekart.seed_email', '<owner auth email>', false);
--   \i supabase/seed/phase0_test_profiles.sql        -- or paste into the SQL editor
--
-- Expected segments (computed by triggers, see rolekart.sync_profile_segments):
--   internship|ahmedabad,gandhinagar,remote|fullstack  4 profiles  -> one shared sweep
--   full_time|bengaluru,remote|backend                 3 profiles  -> one shared sweep
--   internship|remote|frontend                         2 profiles  -> one shared sweep
--   (no skills)                                        1 profile   -> fallback_search
-- Profiles are re-runnable: unique (user_id, identity_key) + on conflict do nothing.

insert into public.users (id, email, timezone)
select id, email, 'Asia/Kolkata' from auth.users where email = current_setting('rolekart.seed_email')
on conflict (id) do nothing;

insert into public.profiles
  (user_id, name, person_email, portfolio_url, role_types, locations, experience_level, skills, about)
select u.id, v.name, v.person_email, v.portfolio_url, v.role_types, v.locations, v.experience_level, v.skills, v.about
  from public.users u
 cross join (values
   ('Adityasinh', null, 'https://portfolioadityasinh.vercel.app/',
      '{internship}'::text[], '{Ahmedabad,Gandhinagar,Remote}'::text[], 'student', '{React,Next.js,Node,Firebase}'::text[], null),
   ('P0 Intern A2', 'phase0-a2@rolekart.test', null,
      '{internship}', '{remote,gandhinagar,"Ahmedabad "}', 'student', '{React,Express,MongoDB}', null),
   ('P0 Intern A3', 'phase0-a3@rolekart.test', null,
      '{internship}', '{Ahmedabad,Gandhinagar,Remote}', 'fresher', '{Vue,Django}', null),
   ('P0 Intern A4', 'phase0-a4@rolekart.test', null,
      '{internship}', '{Gandhinagar,Ahmedabad,Remote}', 'student', '{Next.js,Supabase}', null),
   ('P0 Backend B1', 'phase0-b1@rolekart.test', null,
      '{full_time}', '{Bengaluru,Remote}', 'junior', '{Node,PostgreSQL}', null),
   ('P0 Backend B2', 'phase0-b2@rolekart.test', null,
      '{full_time}', '{Remote,Bengaluru}', 'mid', '{Go,Kafka}', null),
   ('P0 Backend B3', 'phase0-b3@rolekart.test', null,
      '{full_time}', '{bengaluru,remote}', 'mid', '{Java,Spring Boot}', null),
   ('P0 Frontend C1', 'phase0-c1@rolekart.test', null,
      '{internship}', '{Remote}', 'student', '{React,Tailwind}', null),
   ('P0 Frontend C2', 'phase0-c2@rolekart.test', null,
      '{internship}', '{Remote}', 'student', '{Angular,TypeScript}', null),
   ('Priya (switching to PM)', 'phase0-priya@rolekart.test', null,
      '{full_time}', '{Bengaluru,Remote}', 'mid', '{}',
      '5 years in backend, moving into product. Open to fintech and SaaS.')
 ) as v(name, person_email, portfolio_url, role_types, locations, experience_level, skills, about)
 where u.email = current_setting('rolekart.seed_email')
on conflict (user_id, identity_key) do nothing;

-- Check: select s.segment_key, count(*) from public.profile_segments ps
--        join public.search_segments s on s.id = ps.segment_id group by 1 order by 1;
