-- Saldo consolidado al terminar cada operación. Una corrección puede actualizar
-- el valor varias veces dentro de la misma transacción.
create table private.kardex_balances (
 product_id uuid not null references public.products(id) on delete cascade, operation bigint not null,
 id uuid not null default gen_random_uuid(), recorded_at timestamptz not null default now(), initial_quantity integer not null, initial_value numeric(24,2) not null, quantity integer not null, value_nio numeric(24,2) not null,
 primary key(product_id,operation)
);
alter table private.kardex_balances enable row level security;
revoke all on private.kardex_balances from public,anon,authenticated;
create function private.capture_kardex_balance() returns trigger language plpgsql security definer set search_path='' as $$
begin
 insert into private.kardex_balances(product_id,operation,initial_quantity,initial_value,quantity,value_nio)
 values(new.product_id,txid_current(),coalesce(old.quantity,new.quantity),coalesce(old.value_nio,new.value_nio),new.quantity,new.value_nio)
 on conflict(product_id,operation) do update set quantity=excluded.quantity,value_nio=excluded.value_nio;
 return new;
end $$;
revoke all on function private.capture_kardex_balance() from public,anon,authenticated;
create trigger capture_kardex_balance after insert or update on private.inventory_value_balances
 for each row execute function private.capture_kardex_balance();
alter table public.inventory_movements add column kardex_operation bigint;
alter table public.inventory_movements alter column kardex_operation set default txid_current();
create index inventory_movements_product_kardex on public.inventory_movements(product_id,created_at desc,id);
create function private.product_kardex(p_product uuid,p_from date,p_to date,p_location text,p_offset integer)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if auth.uid() is null or private.staff_role() is distinct from 'admin' then raise insufficient_privilege; end if;
 if p_offset is null or p_offset<0 or p_from>p_to or p_location not in ('store','warehouse') then raise exception 'Revisa los filtros del Kárdex.'; end if;
 with moves as (
 select m.id,m.created_at,m.location,case when removed.id is not null and m.type='SALE' then 'VOID_SALE' else m.type end as type,coalesce(d.number,nullif(m.reference,''),m.note) as reference,
 m.after_quantity-m.before_quantity as delta,m.after_quantity as stock,
 case when m.type='SALE' or m.is_invoice_reversal then (sale.cost->>'unit_cost_nio')::numeric
 when rc.movement_id is not null then null when mc.movement_id is not null then mc.unit_cost_nio
 when g.movement_id is not null then g.unit_cost_nio else purchase.unit end as unit,
 case when exact.amount is not null then exact.amount when m.type='SALE' or m.is_invoice_reversal then coalesce((sale.cost->>'total_cost_nio')::numeric,round((sale.cost->>'unit_cost_nio')::numeric*(sale.cost->>'quantity')::int,2))
 when rc.movement_id is not null then null when mc.movement_id is not null then coalesce(mc.total_cost_nio,round(mc.unit_cost_nio*mc.quantity,2))
 when g.movement_id is not null then round(g.quantity*g.unit_cost_nio,2)
 else round(purchase.unit*abs(m.after_quantity-m.before_quantity),2) end as amount,
 round(v.value_nio/nullif(v.quantity,0),6) as average_after, v.value_nio as balance
 from public.inventory_movements m
 left join public.documents d on d.id=m.document_id
 left join private.document_deletions removed on m.document_id is null and removed.kind='invoice' and removed.number=case when m.type='SALE' then m.note when m.is_invoice_reversal then m.reference end
 left join private.kardex_balances v on v.operation=m.kardex_operation and v.product_id=m.product_id
 left join lateral (
 select abs(v.value_nio-v.initial_value) amount where v.quantity-v.initial_quantity=m.after_quantity-m.before_quantity
 and not exists(select 1 from public.inventory_movements other where other.id<>m.id and other.product_id=m.product_id and other.kardex_operation=m.kardex_operation)
 ) exact on true
 left join public.inventory_movement_costs mc on mc.movement_id=m.id
 left join private.receipt_inventory_changes rc on rc.movement_id=m.id
 left join private.inventory_count_gains g on g.movement_id=m.id
 left join lateral (
 select cost from jsonb_array_elements(coalesce(
 (select c.before_snapshot->'costs' from private.invoice_corrections c where c.document_id=coalesce(m.document_id,removed.document_id) and not m.is_invoice_reversal order by revision limit 1),
 removed.snapshot->'costs',
 (select jsonb_agg(to_jsonb(c)) from public.document_item_costs c where c.document_id=m.document_id and c.product_id=p_product)
 )) cost where cost->>'product_id'=p_product::text and (cost->>'quantity')::int=abs(m.after_quantity-m.before_quantity) limit 1
 ) sale on m.type='SALE' or m.is_invoice_reversal
 left join lateral (
 select case when count(*)=1 then min((line->>'landed_unit_cost_nio')::numeric) end as unit
 from public.purchase_shipments s cross join lateral jsonb_array_elements(coalesce(
   (select rr.before_snapshot->'lines' from private.receipt_revisions rr where rr.shipment_id=s.id order by rr.revision limit 1),
   (select jsonb_agg(to_jsonb(l)) from public.purchase_shipment_lines l where l.shipment_id=s.id and l.product_id=p_product)
 )) line
 where s.created_at=m.created_at and line->>'product_id'=p_product::text and line->>'location'=m.location and (line->>'quantity')::int=m.quantity
 ) purchase on m.type='ENTRY' and m.note='Pedido de importación recibido'
 where m.product_id=p_product and (p_location is null or m.location=p_location)
 and (p_from is null or m.created_at>=p_from::timestamp at time zone 'America/Managua')
 and (p_to is null or m.created_at<(p_to+1)::timestamp at time zone 'America/Managua')
 union all
 select v.id,v.recorded_at,'all','VALUE','Ajuste de valor consolidado',0,v.quantity,null,null,round(v.value_nio/nullif(v.quantity,0),6),v.value_nio
 from private.kardex_balances v where v.product_id=p_product and p_location is null
 and (p_from is null or v.recorded_at>=p_from::timestamp at time zone 'America/Managua')
 and (p_to is null or v.recorded_at<(p_to+1)::timestamp at time zone 'America/Managua')
 and not exists(select 1 from public.inventory_movements m where m.product_id=v.product_id and m.kardex_operation=v.operation)
 ), page as (select * from moves order by created_at desc,id desc limit 51 offset p_offset)
 select jsonb_build_object('rows',coalesce((select jsonb_agg(to_jsonb(p) order by created_at desc,id desc) from page p),'[]'),
 'average',(select average_cost_nio from public.product_costs where product_id=p_product),
 'quantity',(select sum(quantity) from public.inventory_balances where product_id=p_product),
 'value',(select v.value_nio from private.inventory_value_balances v where product_id=p_product
 and v.quantity=(select sum(quantity) from public.inventory_balances where product_id=p_product))) into result;
 return result;
end $$;
create function public.product_kardex(p_product uuid,p_from date,p_to date,p_location text,p_offset integer)
returns jsonb language sql stable security invoker set search_path='' as $$
 select private.product_kardex(p_product,p_from,p_to,p_location,p_offset)
$$;
revoke all on function public.product_kardex(uuid,date,date,text,integer),private.product_kardex(uuid,date,date,text,integer) from public,anon;
grant execute on function public.product_kardex(uuid,date,date,text,integer),private.product_kardex(uuid,date,date,text,integer) to authenticated;
notify pgrst,'reload schema';
