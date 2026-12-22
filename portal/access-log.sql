-- Savaya Intelligence: access log (who signed in, when, and what they did in the library).
-- Run once in Supabase: SQL Editor -> New query -> paste all of it -> Run.
-- Safe to run again. It does NOT touch your library passcode.

-- 1. The log table ---------------------------------------------------------------
create table if not exists public.access_log (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  user_id uuid,
  email   text,
  event   text not null,
  detail  jsonb not null default '{}'::jsonb,
  ip      text,
  device  text
);
create index if not exists access_log_at on public.access_log (at desc);
alter table public.access_log enable row level security;

-- Only admins can read it. Nobody can write, edit or delete rows directly:
-- entries only come in through the functions below, so the log can't be tidied up.
revoke all on public.access_log from anon, authenticated;
grant select on public.access_log to authenticated;
drop policy if exists access_log_admin_read on public.access_log;
create policy access_log_admin_read on public.access_log for select to authenticated
  using (public.member_role() = 'admin');

-- 2. Internal writer: adds email, IP address and browser from the request ---------
create or replace function public._access_log(p_event text, p_detail jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare h json; ip text; ua text;
begin
  begin h := current_setting('request.headers', true)::json; exception when others then h := null; end;
  ip := nullif(trim(split_part(coalesce(h->>'x-forwarded-for', h->>'x-real-ip', ''), ',', 1)), '');
  ua := left(h->>'user-agent', 300);
  insert into public.access_log (user_id, email, event, detail, ip, device)
  values (auth.uid(), coalesce(auth.jwt()->>'email', (select email from auth.users where id = auth.uid())),
          p_event, coalesce(p_detail, '{}'::jsonb), ip, ua);
end $$;
revoke all on function public._access_log(text, jsonb) from public, anon, authenticated;

-- 3. What the portal may log about itself -----------------------------------------
create or replace function public.log_event(p_event text, p_detail jsonb default '{}'::jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return; end if;
  if p_event not in ('sign_in', 'sign_in_refused', 'visit', 'sign_out', 'library_blocked',
                     'library_open', 'library_download', 'library_upload', 'library_delete') then return; end if;
  if length(coalesce(p_detail, '{}'::jsonb)::text) > 2000 then p_detail := '{}'::jsonb; end if;
  -- one "sign_in" per real Google sign-in, however many tabs are opened afterwards
  if p_event = 'sign_in' and exists (select 1 from public.access_log where user_id = auth.uid()
       and event = 'sign_in' and detail->>'session' = p_detail->>'session') then return; end if;
  perform public._access_log(p_event, p_detail);
end $$;
revoke all on function public.log_event(text, jsonb) from anon;

-- 4. Library passcode checks now log themselves (the browser can't skip or fake these)
create or replace function public.unlock_library(p_code text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare h text; fails int;
begin
  if auth.uid() is null or public.member_role() is null then return false; end if;
  select count(*) into fails from public.library_attempts
   where user_id = auth.uid() and at > now() - interval '15 minutes';
  if fails >= 5 then raise exception 'Too many wrong codes. Try again in 15 minutes.'; end if;
  select code_hash into h from public.library_settings where id = 1;
  if h is null then raise exception 'No library passcode has been set yet.'; end if;
  if crypt(p_code, h) = h then
    delete from public.library_attempts where user_id = auth.uid();
    insert into public.library_unlocks(user_id, until) values (auth.uid(), now() + interval '8 hours')
      on conflict (user_id) do update set until = excluded.until;
    perform public._access_log('library_unlock', '{}'::jsonb);
    return true;
  end if;
  insert into public.library_attempts(user_id) values (auth.uid());
  perform public._access_log('library_wrong_code', jsonb_build_object('attempt', fails + 1));
  return false;
end $$;

create or replace function public.lock_library() returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from public.library_unlocks where user_id = auth.uid();
  perform public._access_log('library_lock', '{}'::jsonb);
end $$;

create or replace function public.set_library_code(p_old text, p_new text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare h text;
begin
  if public.member_role() is distinct from 'admin' then raise exception 'Only admins can change the code.'; end if;
  if length(coalesce(p_new, '')) < 6 then raise exception 'Use at least 6 characters.'; end if;
  select code_hash into h from public.library_settings where id = 1;
  if h is not null and crypt(p_old, h) <> h then
    perform public._access_log('library_code_change_failed', '{}'::jsonb);
    return false;
  end if;
  insert into public.library_settings(id, code_hash, updated_at) values (1, crypt(p_new, gen_salt('bf')), now())
    on conflict (id) do update set code_hash = excluded.code_hash, updated_at = now();
  delete from public.library_unlocks where user_id <> auth.uid();
  perform public._access_log('library_code_changed', '{}'::jsonb);
  return true;
end $$;

revoke all on function public.unlock_library(text) from anon;
revoke all on function public.set_library_code(text, text) from anon;
revoke all on function public.lock_library() from anon;
