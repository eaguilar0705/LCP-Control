alter table public.documents
 add column decant_amount numeric(14,2) not null default 0 check(decant_amount between 0 and 10000000),
 add column decant_nio numeric(24,2) not null default 0 check(decant_nio>=0),
 add constraint decants_solo_facturados check(kind='invoice' or decant_amount=0);

do $migration$
declare d text; source text; replacement text;
begin
 d:=pg_get_functiondef('private.create_document(jsonb)'::regprocedure);
 for source,replacement in select * from (values
 ($from$jsonb_array_length(p_payload->'items') not between 1 and 100$from$, $to$jsonb_array_length(p_payload->'items') > 100$to$),
 ('v_discount<0 or v_discount>=v_total', 'v_discount<0 or (v_discount>0 and v_discount>=v_total)'),
 ('v_shipping numeric:=0;', 'v_decant numeric:=0; v_decant_nio numeric:=0; v_shipping numeric:=0;'),
 ('if p_payload ? ''shippingAmount'' then', $patch$
 if p_payload ? 'decantAmount' then
  v_decant:=private.accounting_number(p_payload,'decantAmount',10000000,2);
 end if;
 if jsonb_array_length(p_payload->'items')=0 and
    (v_kind<>'invoice' or v_decant<=0 or v_tier not in ('emprendedor','vip','premium')) then
  raise exception 'Agrega un perfume o registra un monto de decants con una lista mayorista.';
 end if;
 if v_decant>0 then
  if v_kind<>'invoice' then raise exception 'La venta de decants solo se registra en una factura.'; end if;
  if not exists(select 1 from public.ledger_accounts where code='4190' and active and postable and bucket='revenue') then
   raise exception 'Activa la cuenta Otros ingresos para facturar decants.';
  end if;
  v_decant_nio:=round(v_decant*case when v_currency='NIO' then 1 else private.accounting_rate(p_payload) end,2);
 end if;
 if p_payload ? 'shippingAmount' then$patch$),
 ('v_total:=v_total+v_shipping;', 'v_total:=v_total+v_shipping+v_decant;'),
 ('shipping_method,shipping_amount,shipping_nio)', 'shipping_method,shipping_amount,shipping_nio,decant_amount,decant_nio)'),
 ('v_original-v_total+v_shipping,v_discount,v_shipping_method,v_shipping,v_shipping_nio)',
  'v_original-v_total+v_shipping+v_decant,v_discount,v_shipping_method,v_shipping,v_shipping_nio,v_decant,v_decant_nio)')
 ) as patches(a,b) loop
  if position(source in d)=0 then raise exception 'Revisar emisor de facturas: %',source; end if;
  d:=replace(d,source,replacement);
 end loop;
 execute d;

 d:=pg_get_functiondef('private.correct_invoice(jsonb)'::regprocedure);
 for source,replacement in select * from (values
 ($from$jsonb_array_length(p_input->'items') not between 1 and 100$from$, $to$jsonb_array_length(p_input->'items') > 100$to$),
 ('if v_discount>=v_goods then','if v_discount>0 and v_discount>=v_goods then'),
 ('v_shipping numeric;', 'v_decant numeric; v_shipping numeric;'),
 ('v_total:=v_goods-v_discount+v_shipping;', $patch$
 -- Una edición proveniente de un cliente anterior conserva el dato y exige
 -- revisar el total si ese cliente intentó guardarlo sin los decants.
 v_decant:=case when p_input ? 'decantAmount' then private.accounting_number(p_input,'decantAmount',10000000,2)
 else coalesce((v_before->>'decant_amount')::numeric,0) end;
 if jsonb_array_length(p_input->'items')=0 and (v_decant<=0 or v_tier not in ('emprendedor','vip','premium')) then
  raise exception 'Agrega un perfume o registra un monto de decants con una lista mayorista.';
 end if;
 if v_decant>0 and not exists(select 1 from public.ledger_accounts where code='4190' and active and postable and bucket='revenue') then
  raise exception 'Activa la cuenta Otros ingresos para facturar decants.';
 end if;
 v_total:=v_goods-v_discount+v_shipping+v_decant;$patch$),
 ('shipping_method=v_shipping_method,','decant_amount=v_decant,decant_nio=round(v_decant*v_rate,2),shipping_method=v_shipping_method,')
 ) as patches(a,b) loop
  if position(source in d)=0 then raise exception 'Revisar edición de facturas: %',source; end if;
  d:=replace(d,source,replacement);
 end loop;
 execute d;
 d:=pg_get_functiondef('private.invoice_snapshot(uuid)'::regprocedure);
 source:='(select jsonb_agg(to_jsonb(i) order by i.id) from public.document_items i where i.document_id=d.id)';
 if strpos(d,source)=0 then raise exception 'Revisar detalle editable de factura'; end if;
 execute replace(d,'''items'','||source,
 $patch$'exchange_rate',coalesce(d.corrected_terms->'exchangeRate',d.request_payload->'exchangeRate'),'items',coalesce($patch$||source||',''[]'')');
end $migration$;

create or replace function private.document_json(p_id uuid) returns jsonb language sql stable security invoker set search_path='' as $$
 select (to_jsonb(d)-'request_payload')||jsonb_build_object('items',coalesce(
 (select jsonb_agg(to_jsonb(i) order by i.description) from public.document_items i where i.document_id=d.id),'[]'))
 from public.documents d where d.id=p_id
$$;

create or replace function private.credit_invoice_amount(p_id uuid) returns numeric
language sql stable security invoker set search_path='' as $$
 select case when count(i.id)=0 then (select d.decant_nio+d.shipping_nio from public.documents d where d.id=p_id and d.decant_amount>0)
 when count(i.id)>0 and count(c.document_item_id)=count(i.id)
 and bool_and(c.quantity=i.quantity and c.net_revenue_nio is not null and c.tax_nio is not null)
 then round(sum(c.net_revenue_nio+c.tax_nio),2)+(select d.shipping_nio+d.decant_nio from public.documents d where d.id=p_id) end
 from public.document_items i left join public.document_item_costs c
 on c.document_item_id=i.id and c.document_id=i.document_id and c.product_id=i.product_id where i.document_id=p_id
$$;

-- El débito de un pago dividido ya incluye el total de la factura.
-- Añadir las partidas a la vista vigente mantiene sus dependencias de reportes.
do $postings$
declare d text;
begin
 perform set_config('search_path','',true);
 d:=rtrim(pg_get_viewdef('private.operational_postings'::regclass,true),E' ;\n\r');
 execute 'create or replace view private.operational_postings as '||d||$append$
 union all select (d.created_at at time zone 'America/Managua')::date,'sale',d.id,
 private.sale_ledger_account(d.payment_method,d.currency),d.decant_nio,0::numeric
 from public.documents d where d.kind='invoice' and d.decant_nio>0 and not exists(
 select 1 from public.invoice_payments p where p.document_id=d.id)
 union all select (d.created_at at time zone 'America/Managua')::date,'sale',d.id,'4190',0::numeric,d.decant_nio
 from public.documents d where d.kind='invoice' and d.decant_nio>0$append$;
end $postings$;
notify pgrst,'reload schema';
