-- Mute a team channel or a client project. Per person: a muted one stops counting in the menu badge and the
-- bell, but stays in Messages and still shows its own unread dot. Only the mark is stored; nothing else changes.

create table portal.channel_mutes (
  admin_id uuid not null references portal.admins (id),
  kind text not null check (kind in ('channel', 'project')),
  target_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (admin_id, kind, target_id)
);
alter table portal.channel_mutes enable row level security;

-- My muted ids, grouped by kind.
create function portal.admin_mutes(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  return jsonb_build_object(
    'channels', coalesce((select jsonb_agg(target_id order by created_at) from portal.channel_mutes where admin_id = me and kind = 'channel'), '[]'::jsonb),
    'projects', coalesce((select jsonb_agg(target_id order by created_at) from portal.channel_mutes where admin_id = me and kind = 'project'), '[]'::jsonb)
  );
end;
$$;

-- Mute or unmute one channel or project for me.
create function portal.admin_set_mute(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  k text := p ->> 'kind';
  t uuid := (p ->> 'targetId')::uuid;
  want boolean := (p ->> 'muted')::boolean;
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if k not in ('channel', 'project') or t is null or want is null then perform portal.err('invalid_input'); end if;
  if want then
    insert into portal.channel_mutes (admin_id, kind, target_id) values (me, k, t) on conflict do nothing;
  else
    delete from portal.channel_mutes where admin_id = me and kind = k and target_id = t;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'portal'
  loop
    execute format('revoke all on function %s from public', fn.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', fn.sig);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', fn.sig);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on all tables in schema portal from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on all tables in schema portal to service_role;
  end if;
end
$$;
