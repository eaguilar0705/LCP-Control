alter table public.ledger_accounts drop constraint ledger_accounts_code_check;
alter table public.ledger_accounts add constraint ledger_accounts_code_check
 check(code ~ '^[1-8][0-9]{3}(-[0-9]{3}){0,3}$');

insert into public.ledger_accounts(code,name,parent,bucket,nature,postable)
 values('8000','Cuentas de orden de control',null,'memorandum','debit',false);

do $migration$
declare signature text; definition text;
begin
 foreach signature in array array['private.change_ledger_account(jsonb)','private.import_business_excel(jsonb,boolean)'] loop
  definition:=pg_get_functiondef(signature::regprocedure);
  if strpos(definition,'[1-7][0-9]{3}')=0 then raise exception 'Revisar códigos en %',signature; end if;
  execute replace(definition,'[1-7][0-9]{3}','[1-8][0-9]{3}');
 end loop;
end $migration$;
