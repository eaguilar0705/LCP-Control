-- Los períodos afectan los comprobantes manuales. Las jornadas siguen teniendo
-- sus propios cierres y los módulos operativos mantienen sus validaciones.
create table private.accounting_month_events (
 period date not null check(extract(day from period)=1),
 revision integer not null check(revision>0),
 opened boolean not null,
 actor_id uuid not null references private.business_actors(id),
 changed_at timestamptz not null default now(),
 primary key(period,revision)
);
create table private.accounting_month_posts (
 request_id uuid primary key,
 period date not null,
 period_revision integer not null,
 actor_id uuid not null references private.business_actors(id),
 transaction_id bigint not null default txid_current(),
 foreign key(period,period_revision) references private.accounting_month_events(period,revision)
);
alter table private.accounting_month_events enable row level security;
alter table private.accounting_month_posts enable row level security;
revoke all on private.accounting_month_events,private.accounting_month_posts from public,anon,authenticated;

create function private.accounting_month(p_period date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare e private.accounting_month_events%rowtype;
begin
 if auth.uid() is null or not private.is_superadmin() then raise insufficient_privilege; end if;
 if p_period is null or extract(day from p_period)<>1 or
 p_period>=date_trunc('month',now() at time zone 'America/Managua')::date then
  raise exception 'Selecciona un mes anterior al actual.';
 end if;
 select * into e from private.accounting_month_events where period=p_period order by revision desc limit 1;
 return jsonb_build_object('period',p_period,'open',coalesce(e.opened,false),'revision',coalesce(e.revision,0));
end $$;

create function private.set_accounting_month(p_period date,p_open boolean,p_revision integer) returns jsonb
language plpgsql security definer set search_path='' as $$
declare state jsonb;
begin
 perform pg_advisory_xact_lock(hashtextextended('lcp-business-day',0));
 state:=private.accounting_month(p_period);
 if p_open is null or p_revision is null then raise exception 'Revisa el mes seleccionado.'; end if;
 if (state->>'open')::boolean=p_open then return state; end if;
 if (state->>'revision')::integer<>p_revision then raise exception 'Otro usuario cambió el período. Actualiza su estado.'; end if;
 insert into private.accounting_month_events(period,revision,opened,actor_id)
 values(p_period,p_revision+1,p_open,auth.uid());
 return private.accounting_month(p_period);
end $$;

create function public.accounting_month(p_period date) returns jsonb
language sql security invoker set search_path='' as $$select private.accounting_month(p_period)$$;
create function public.set_accounting_month(p_period date,p_open boolean,p_revision integer) returns jsonb
language sql security invoker set search_path='' as $$select private.set_accounting_month(p_period,p_open,p_revision)$$;

-- Solo la ruta manual concede la excepción para una inserción en un día cerrado.
-- La autorización corresponde a la solicitud, el mes, el actor y la transacción.
create function private.check_manual_month(p_day date) returns private.accounting_month_events
language plpgsql stable set search_path='' as $$
declare e private.accounting_month_events%rowtype;
begin
 select * into e from private.accounting_month_events where period=date_trunc('month',p_day)::date
  order by revision desc limit 1;
 if not found and p_day < date_trunc('month',now() at time zone 'America/Managua')::date then
  raise exception 'El mes contable está cerrado. Reábrelo en Contabilidad para guardar el comprobante.';
 end if;
 if e.period is not null then
  if not e.opened then raise exception 'El mes contable está cerrado. Reábrelo en Contabilidad para guardar el comprobante.'; end if;
  if not private.is_superadmin() then raise insufficient_privilege using message='Solo el superadmin puede trabajar en un mes reabierto.'; end if;
 end if;
 return e;
end $$;

create function private.refresh_month_cash_day(p_day date,p_entry uuid) returns void
language plpgsql set search_path='' as $$
declare b public.business_days%rowtype; calc jsonb; updated_report jsonb;
begin
 select * into b from public.business_days where day=p_day and closed_at is not null for update;
 if not found then return; end if;
 calc:=private.business_day_report(p_day);
 if (b.report->'expectedNio',b.report->'expectedUsd') is not distinct from
    (calc->'expectedNio',calc->'expectedUsd') then return; end if;
 updated_report:=b.report||jsonb_build_object('expectedNio',calc->'expectedNio','expectedUsd',calc->'expectedUsd',
  'cashMovementNio',calc->'cashMovementNio','cashMovementUsd',calc->'cashMovementUsd',
  'differenceNio',(b.report->>'countedNio')::numeric-(calc->>'expectedNio')::numeric,
  'differenceUsd',(b.report->>'countedUsd')::numeric-(calc->>'expectedUsd')::numeric);
 update public.business_days set report=updated_report,revision=revision+1
 where day=p_day returning public.business_days.* into b;
 insert into private.business_day_events(day,event,revision,actor_id,actor_name,reason,request_id,request_payload,report,opening_snapshot)
 values(p_day,'cash_movement',b.revision,auth.uid(),coalesce((select display_name from private.business_actors where id=auth.uid()),'Superadmin'),
 'Comprobante de un mes reabierto',gen_random_uuid(),jsonb_build_object('journalId',p_entry),updated_report,
 jsonb_build_object('openingNio',b.opening_nio,'openingUsd',b.opening_usd,'openedAt',b.opened_at,'closedAt',b.closed_at,'journalId',p_entry));
end $$;
revoke all on function private.refresh_month_cash_day(date,uuid) from public,anon,authenticated;

create function private.record_manual_journal(p_input jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare e private.accounting_month_events%rowtype; req uuid:=(p_input->>'requestId')::uuid; result uuid;
begin
 if auth.uid() is null or private.staff_role() is distinct from 'admin' then raise insufficient_privilege; end if;
 perform pg_advisory_xact_lock(hashtextextended('lcp-business-day',0));
 -- El RPC original compara actor y contenido en la recuperación de una solicitud.
 if p_input->>'kind' in ('adjustment','expense','transfer','income','deposit') and
 not exists(select 1 from public.journal_entries where request_id=req) then
  e:=private.check_manual_month((p_input->>'occurredOn')::date);
  if e.opened then
   insert into private.accounting_month_posts(request_id,period,period_revision,actor_id)
   values(req,e.period,e.revision,auth.uid());
  end if;
 end if;
 result:=private.record_journal_entry(p_input);
 if e.opened and exists(select 1 from public.journal_lines where entry_id=result and account in ('1110-001','1110-002')) then
  perform private.refresh_month_cash_day((p_input->>'occurredOn')::date,result);
 end if;
 return result;
end $$;
create or replace function public.record_journal_entry(p_input jsonb) returns uuid
language sql security invoker set search_path='' as $$select private.record_manual_journal(p_input)$$;

create function private.correct_manual_journal(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.journal_entries%rowtype; old_period private.accounting_month_events%rowtype; new_period private.accounting_month_events%rowtype; had_cash boolean; result jsonb;
begin
 if auth.uid() is null or not private.is_superadmin() then raise insufficient_privilege; end if;
 perform pg_advisory_xact_lock(hashtextextended('lcp-business-day',0));
 if not exists(select 1 from private.journal_corrections where request_id=(p_input->>'requestId')::uuid) then
  select * into e from public.journal_entries where id=(p_input->>'entryId')::uuid;
  if e.kind in ('adjustment','expense','transfer','income','deposit') then
   old_period:=private.check_manual_month(e.occurred_on);
   select exists(select 1 from public.journal_lines where entry_id=e.id and account in ('1110-001','1110-002')) into had_cash;
   new_period:=private.check_manual_month((p_input->>'occurredOn')::date);
  end if;
 end if;
 result:=private.correct_journal_entry(p_input);
 if old_period.opened and had_cash then perform private.refresh_month_cash_day(e.occurred_on,e.id); end if;
 if new_period.opened and exists(select 1 from public.journal_lines where entry_id=e.id and account in ('1110-001','1110-002')) then
  perform private.refresh_month_cash_day((p_input->>'occurredOn')::date,e.id);
 end if;
 return result;
end $$;
create or replace function public.correct_journal_entry(p_input jsonb) returns jsonb
language sql security invoker set search_path='' as $$select private.correct_manual_journal(p_input)$$;

create function private.void_manual_journal(p_id uuid,p_reason text) returns uuid
language plpgsql security definer set search_path='' as $$
declare e public.journal_entries%rowtype; period private.accounting_month_events%rowtype; result uuid;
begin
 if auth.uid() is null or private.staff_role() is distinct from 'admin' then raise insufficient_privilege; end if;
 perform pg_advisory_xact_lock(hashtextextended('lcp-business-day',0));
 select * into e from public.journal_entries where id=p_id;
 if e.voided_at is null and e.kind in ('adjustment','expense','transfer','income','deposit') then
  period:=private.check_manual_month(e.occurred_on);
 end if;
 result:=private.void_journal_entry(p_id,p_reason);
 if period.opened and exists(select 1 from public.journal_lines where entry_id=p_id and account in ('1110-001','1110-002')) then
  perform private.refresh_month_cash_day(e.occurred_on,p_id);
 end if;
 return result;
end $$;
create or replace function public.void_journal_entry(p_id uuid,p_reason text) returns uuid
language sql security invoker set search_path='' as $$select private.void_manual_journal(p_id,p_reason)$$;
revoke all on function private.void_manual_journal(uuid,text) from public,anon;
grant execute on function private.void_manual_journal(uuid,text) to authenticated;

do $migration$
declare d text:=pg_get_functiondef('private.guard_business_day()'::regprocedure);
 marker text:='if exists(select 1 from public.business_days where day in (v_day,v_old_day) and closed_at is not null) then';
begin
 if position(marker in d)=0 then raise exception 'Revisar guardia de jornada antes de instalar períodos.'; end if;
 execute replace(d,marker,$extra$
 if tg_table_name='journal_entries' and tg_op='INSERT' then
  if exists(select 1 from private.accounting_month_posts p where p.request_id=new.request_id
    and p.transaction_id=txid_current() and p.actor_id=auth.uid()
    and p.period=date_trunc('month',new.occurred_on)::date) then return new; end if;
 end if;
 $extra$||marker);
end $migration$;
revoke all on function private.check_manual_month(date) from public,anon,authenticated;
revoke all on function private.accounting_month(date),private.set_accounting_month(date,boolean,integer),
 public.accounting_month(date),public.set_accounting_month(date,boolean,integer),
 private.record_manual_journal(jsonb),private.correct_manual_journal(jsonb) from public,anon;
grant execute on function private.accounting_month(date),private.set_accounting_month(date,boolean,integer),
 public.accounting_month(date),public.set_accounting_month(date,boolean,integer),
 private.record_manual_journal(jsonb),private.correct_manual_journal(jsonb) to authenticated;
-- Los RPC públicos pasan por las comprobaciones del período. Los flujos
-- automáticos invocan las implementaciones anteriores como funciones internas.
revoke execute on function private.record_journal_entry(jsonb),private.correct_journal_entry(jsonb),
 private.void_journal_entry(uuid,text) from public,anon,authenticated;
notify pgrst,'reload schema';
