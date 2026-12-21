-- Savaya Intelligence: company library behind a passcode.
-- Run once in Supabase: SQL Editor -> New query -> paste -> Run.
-- BEFORE running: change the passcode on the last line (keep the quotes).
-- Safe to run again: it only creates what is missing and replaces the functions.

create extension if not exists pgcrypto;

-- 1. Where the passcode lives (hashed, never readable from the portal) ---------
create table if not exists public.library_settings (
  id        int primary key default 1 check (id = 1),
  code_hash text not null,
  updated_at timestamptz not null default now()
);
alter table public.library_settings enable row level security;   -- no policies: nobody can read it directly
revoke all on public.library_settings from anon, authenticated;

-- 2. Who has unlocked, and until when -------------------------------------------
create table if not exists public.library_unlocks (
  user_id uuid primary key,
  until   timestamptz not null
);
alter table public.library_unlocks enable row level security;
revoke all on public.library_unlocks from anon, authenticated;

-- 3. Failed attempts, to stop guessing --------------------------------------------
create table if not exists public.library_attempts (
  user_id uuid not null,
  at      timestamptz not null default now()
);
alter table public.library_attempts enable row level security;
revoke all on public.library_attempts from anon, authenticated;

-- 4. The documents index ------------------------------------------------------------
create table if not exists public.library_docs (
  id           uuid primary key default gen_random_uuid(),
  folder       text not null default 'General',
  title        text not null,
  company      text,
  file_path    text not null,
  file_name    text not null,
  size_bytes   bigint,
  content_type text,
  notes        text,
  uploaded_by  text,
  created_at   timestamptz not null default now()
);
alter table public.library_docs enable row level security;

-- 5. Functions ------------------------------------------------------------------------
create or replace function public.library_unlocked() returns boolean
language sql stable security definer set search_path = public as $$
  select public.member_role() is not null
     and exists (select 1 from public.library_unlocks where user_id = auth.uid() and until > now());
$$;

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
    return true;
  end if;
  insert into public.library_attempts(user_id) values (auth.uid());
  return false;
end $$;

create or replace function public.lock_library() returns void
language sql security definer set search_path = public as $$
  delete from public.library_unlocks where user_id = auth.uid();
$$;

-- Admins can change the code from the portal (they must know the current one).
create or replace function public.set_library_code(p_old text, p_new text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare h text;
begin
  if public.member_role() is distinct from 'admin' then raise exception 'Only admins can change the code.'; end if;
  if length(coalesce(p_new, '')) < 6 then raise exception 'Use at least 6 characters.'; end if;
  select code_hash into h from public.library_settings where id = 1;
  if h is not null and crypt(p_old, h) <> h then return false; end if;
  insert into public.library_settings(id, code_hash, updated_at) values (1, crypt(p_new, gen_salt('bf')), now())
    on conflict (id) do update set code_hash = excluded.code_hash, updated_at = now();
  delete from public.library_unlocks where user_id <> auth.uid();   -- everyone else must re-enter the new code
  return true;
end $$;

revoke all on function public.unlock_library(text) from anon;
revoke all on function public.set_library_code(text, text) from anon;
revoke all on function public.lock_library() from anon;
revoke all on function public.library_unlocked() from anon;

-- 6. Access rules: documents are only visible while unlocked --------------------------
drop policy if exists library_docs_read on public.library_docs;
create policy library_docs_read on public.library_docs for select to authenticated
  using (public.library_unlocked());
drop policy if exists library_docs_write on public.library_docs;
create policy library_docs_write on public.library_docs for insert to authenticated
  with check (public.library_unlocked() and public.member_role() in ('admin', 'member'));
drop policy if exists library_docs_update on public.library_docs;
create policy library_docs_update on public.library_docs for update to authenticated
  using (public.library_unlocked() and public.member_role() in ('admin', 'member'));
drop policy if exists library_docs_delete on public.library_docs;
create policy library_docs_delete on public.library_docs for delete to authenticated
  using (public.library_unlocked() and public.member_role() = 'admin');

-- 7. Private file bucket for the library ----------------------------------------------
insert into storage.buckets (id, name, public) values ('library', 'library', false)
  on conflict (id) do nothing;

drop policy if exists library_files_read on storage.objects;
create policy library_files_read on storage.objects for select to authenticated
  using (bucket_id = 'library' and public.library_unlocked());
drop policy if exists library_files_write on storage.objects;
create policy library_files_write on storage.objects for insert to authenticated
  with check (bucket_id = 'library' and public.library_unlocked() and public.member_role() in ('admin', 'member'));
drop policy if exists library_files_delete on storage.objects;
create policy library_files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'library' and public.library_unlocked() and public.member_role() = 'admin');

-- 8. Set the first passcode. CHANGE IT before you press Run. ---------------------------
insert into public.library_settings (id, code_hash)
values (1, crypt('CHANGE-ME-123', gen_salt('bf')))
on conflict (id) do nothing;
