-- Create the profile row in the database, not the browser.
--
-- pending_orders.user_id references profiles(id), so a customer with no
-- profile row cannot have a payment recorded: the insert fails with 23503 and
-- create-payment-intent — correctly — refuses to take the money. The customer
-- sees "We could not start this payment" and no retry can ever work, because
-- nothing on that path creates the missing row.
--
-- The row was being written by the browser (src/lib/auth.ts): once at signup
-- when a session exists, and otherwise on the next sign-in through the login
-- form. Email confirmation is on, so signup has no session. And clicking the
-- confirmation link signs the customer straight in — they never touch the
-- login form, so the fallback never ran either.
--
-- The result was that brand-new customers were blocked on their first order.
-- Between 2026-10-15 and 2026-11-25 at least twelve checkouts were refused
-- this way, roughly $637 of orders, one of them $178.65. Victoria Burhans
-- tried nine times on 2026-11-25 before giving up.
--
-- Doing it here means every path creates the profile — email signup, the
-- confirmation link, OAuth, an admin creating a user by hand — because they
-- all end in a row in auth.users.

create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, name, email, role)
  values (
    new.id,
    -- The name is stashed in user metadata at signup precisely so it survives
    -- email confirmation. Fall back to the local part of the address rather
    -- than leaving the row nameless.
    coalesce(
      nullif(trim(new.raw_user_meta_data ->> 'name'), ''),
      split_part(coalesce(new.email, ''), '@', 1)
    ),
    new.email,
    'customer'
  )
  on conflict (id) do nothing;

  return new;
exception when others then
  -- A profile row is not worth failing a signup over: if this cannot be
  -- written, the customer should still get an account. profiles.email is
  -- unique, so a recycled address would otherwise make signup itself fail.
  -- create-payment-intent carries a second guard that fills the row in
  -- before it needs it.
  raise warning 'handle_new_user could not create a profile for %: %', new.id, sqlerrm;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- Backfill everyone who signed up before the trigger existed, so no existing
-- account is still carrying the fault. Skips ids that already have a row and
-- addresses already claimed by a different id, since profiles.email is unique.
insert into profiles (id, name, email, role)
select
  u.id,
  coalesce(
    nullif(trim(u.raw_user_meta_data ->> 'name'), ''),
    split_part(coalesce(u.email, ''), '@', 1)
  ),
  u.email,
  'customer'
from auth.users u
where not exists (select 1 from profiles p where p.id = u.id)
  and not exists (select 1 from profiles p2 where p2.email is not distinct from u.email)
on conflict (id) do nothing;

comment on function handle_new_user() is
  'Creates the profiles row for a new auth user. In the database because the browser could miss it: the email confirmation link signs the customer in without going through the login form.';
