alter table public.books_receipts
  add column if not exists processing_attempts integer not null default 0 check (processing_attempts >= 0),
  add column if not exists dispatch_attempts integer not null default 0 check (dispatch_attempts >= 0),
  add column if not exists next_attempt_at timestamptz;

create or replace function public.touch_books_receipt_status()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status is distinct from old.status then
    new.status_updated_at := now();
  end if;
  if old.status = 'pending' and new.status = 'processing' then
    new.processing_attempts := old.processing_attempts + 1;
    new.next_attempt_at := null;
  end if;
  return new;
end;
$$;

create or replace function public.save_books_vat_rate(
  target_organization_id uuid,
  target_name text,
  target_rate_percentage numeric,
  target_effective_from date,
  target_country_code text default 'UG'
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  rate_id uuid;
  next_effective_from date;
  rate_effective_to date;
begin
  if not exists (
    select 1 from public.books_memberships as membership
     where membership.organization_id = target_organization_id
       and membership.user_id = auth.uid()
       and membership.role in ('owner', 'admin')
  ) then
    raise exception 'Only a Books owner or administrator can change tax rates';
  end if;
  if not exists (
    select 1 from public.books_organizations as organization
     where organization.id = target_organization_id
       and organization.tax_country_code = target_country_code
  ) then
    raise exception 'VAT rate jurisdiction must match the saved Books tax profile';
  end if;
  if nullif(trim(target_name), '') is null
     or target_rate_percentage is null
     or target_rate_percentage < 0
     or target_rate_percentage > 100
     or target_effective_from is null
     or target_country_code is null
     or target_country_code !~ '^[A-Z]{2}$' then
    raise exception 'Enter a valid tax name, country code, and rate';
  end if;

  perform 1 from public.books_organizations where id = target_organization_id for update;

  select min(effective_from) into next_effective_from
    from public.books_tax_rates
   where organization_id = target_organization_id
     and country_code = target_country_code
     and tax_scope = 'invoice'
     and is_active
     and effective_from > target_effective_from;
  rate_effective_to := case when next_effective_from is null then null else next_effective_from - 1 end;

  update public.books_tax_rates
     set is_active = false
   where organization_id = target_organization_id
     and country_code = target_country_code
     and tax_scope = 'invoice'
     and is_active
     and effective_from = target_effective_from;

  update public.books_tax_rates
     set effective_to = target_effective_from - 1
   where organization_id = target_organization_id
     and country_code = target_country_code
     and tax_scope = 'invoice'
     and is_active
     and effective_from < target_effective_from
     and (effective_to is null or effective_to >= target_effective_from);

  insert into public.books_tax_rates (
    organization_id, country_code, name, rate_percentage, effective_from,
    effective_to, is_active, confirmed_at, tax_scope
  ) values (
    target_organization_id, target_country_code, trim(target_name), target_rate_percentage,
    target_effective_from, rate_effective_to, true, now(), 'invoice'
  ) on conflict (organization_id, name, effective_from) do update set
    country_code = excluded.country_code,
    rate_percentage = excluded.rate_percentage,
    effective_to = excluded.effective_to,
    is_active = true,
    confirmed_at = excluded.confirmed_at,
    tax_scope = excluded.tax_scope
  returning id into rate_id;

  return rate_id;
end;
$$;

revoke all on function public.save_books_vat_rate(uuid, text, numeric, date, text) from public, anon;
grant execute on function public.save_books_vat_rate(uuid, text, numeric, date, text) to authenticated;

create or replace function public.confirm_books_vat_rate(target_organization_id uuid, target_rate_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  selected_rate public.books_tax_rates%rowtype;
begin
  if not exists (
    select 1 from public.books_memberships as membership
     where membership.organization_id = target_organization_id
       and membership.user_id = auth.uid()
       and membership.role in ('owner', 'admin')
  ) then
    raise exception 'Only a Books owner or administrator can confirm tax rates';
  end if;

  perform 1 from public.books_organizations where id = target_organization_id for update;

  select * into selected_rate
    from public.books_tax_rates
   where id = target_rate_id
     and organization_id = target_organization_id
     and is_active
     and tax_scope = 'invoice'
     and country_code = (
       select organization.tax_country_code
         from public.books_organizations as organization
        where organization.id = target_organization_id
     )
   for update;
  if not found then raise exception 'An active invoice-tax rate for this jurisdiction was not found'; end if;

  if exists (
    select 1 from public.books_tax_rates as rate
     where rate.organization_id = selected_rate.organization_id
       and rate.country_code = selected_rate.country_code
       and rate.tax_scope = 'invoice'
       and rate.is_active
       and rate.confirmed_at is not null
       and rate.id <> selected_rate.id
       and rate.effective_from <= coalesce(selected_rate.effective_to, 'infinity'::date)
       and coalesce(rate.effective_to, 'infinity'::date) >= selected_rate.effective_from
  ) then
    raise exception 'This period overlaps another confirmed invoice-tax rate. Review the effective dates before confirming';
  end if;

  update public.books_tax_rates
     set is_active = false
   where organization_id = selected_rate.organization_id
     and country_code = selected_rate.country_code
     and tax_scope = 'invoice'
     and is_active
     and confirmed_at is null
     and id <> selected_rate.id
     and effective_from <= coalesce(selected_rate.effective_to, 'infinity'::date)
     and coalesce(effective_to, 'infinity'::date) >= selected_rate.effective_from;

  update public.books_tax_rates
     set confirmed_at = now()
   where id = selected_rate.id;
end;
$$;

revoke all on function public.confirm_books_vat_rate(uuid, uuid) from public, anon;
grant execute on function public.confirm_books_vat_rate(uuid, uuid) to authenticated;

create or replace function public.retry_books_receipt(p_receipt_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  target_receipt public.books_receipts%rowtype;
begin
  select * into target_receipt
    from public.books_receipts as receipt
   where receipt.id = p_receipt_id
     and receipt.organization_id in (select public.user_books_organization_ids())
   for update;

  if not found then raise exception 'Document not found'; end if;
  if target_receipt.status <> 'failed' then raise exception 'Only failed documents can be retried'; end if;
  if exists (
    select 1 from public.books_receipts as duplicate
     where duplicate.organization_id = target_receipt.organization_id
       and duplicate.file_sha256 = target_receipt.file_sha256
       and duplicate.status <> 'failed'
       and duplicate.id <> target_receipt.id
  ) then
    raise exception 'A newer copy of this file is already in your documents';
  end if;

  update public.books_receipts
     set status = 'pending', error_message = null, processing_attempts = 0, dispatch_attempts = 0, next_attempt_at = null
   where id = target_receipt.id;
end;
$$;

revoke all on function public.retry_books_receipt(uuid) from public, anon;
grant execute on function public.retry_books_receipt(uuid) to authenticated;

create or replace function public.send_receipt_webhook()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  webhook_secret text;
begin
  if new.status <> 'pending' then
    return new;
  end if;

  select decrypted_secret
    into webhook_secret
    from vault.decrypted_secrets
   where name = 'supabase_webhook_secret'
   limit 1;

  if webhook_secret is null or webhook_secret = '' then
    raise exception 'Vault secret supabase_webhook_secret is not configured';
  end if;

  perform net.http_post(
    url := 'https://us-central1-speshio.cloudfunctions.net/processReceipt',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Webhook-Secret', webhook_secret
    ),
    body := jsonb_build_object(
      'correlationId', gen_random_uuid()::text,
      'receiptId', new.id,
      'organizationId', new.organization_id
    ),
    timeout_milliseconds := 10000
  );

  return new;
end;
$$;

revoke all on function public.send_receipt_webhook() from public;

create or replace function public.dispatch_books_receipt_retries()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  webhook_secret text;
  receipt record;
  dispatched integer := 0;
begin
  select decrypted_secret into webhook_secret
    from vault.decrypted_secrets
   where name = 'supabase_webhook_secret'
   limit 1;
  if webhook_secret is null or webhook_secret = '' then return 0; end if;

  update public.books_receipts
     set status = 'failed',
         error_message = 'Receipt processing could not be started after several delivery attempts. Use Retry reading to try again.',
         next_attempt_at = null
   where status = 'pending'
     and dispatch_attempts >= 3
     and next_attempt_at <= now();

  for receipt in
    select id, organization_id
      from public.books_receipts
     where status = 'pending'
       and dispatch_attempts < 3
       and ((next_attempt_at is null and created_at < now() - interval '30 seconds') or next_attempt_at <= now())
     order by created_at
     limit 100
     for update skip locked
  loop
    update public.books_receipts
       set dispatch_attempts = dispatch_attempts + 1,
           next_attempt_at = now() + interval '5 minutes'
     where id = receipt.id;

    begin
      perform net.http_post(
        url := 'https://us-central1-speshio.cloudfunctions.net/processReceipt',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'X-Webhook-Secret', webhook_secret
        ),
        body := jsonb_build_object(
          'correlationId', gen_random_uuid()::text,
          'receiptId', receipt.id,
          'organizationId', receipt.organization_id
        ),
        timeout_milliseconds := 10000
      );
      dispatched := dispatched + 1;
    exception when others then
      null;
    end;
  end loop;

  return dispatched;
end;
$$;

revoke all on function public.dispatch_books_receipt_retries() from public, anon, authenticated;

drop trigger if exists send_receipt_retry_webhook on public.books_receipts;
create trigger send_receipt_retry_webhook
after update of status on public.books_receipts
for each row
when (old.status = 'failed' and new.status = 'pending')
execute function public.send_receipt_webhook();

create or replace function public.fail_stale_books_receipts()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  recovered_count integer;
begin
  with recovered as (
    update public.books_receipts
       set status = case when processing_attempts < 3 then 'pending' else 'failed' end,
           next_attempt_at = case when processing_attempts < 3 then now() else null end,
           error_message = case
             when processing_attempts < 3 then 'Receipt reading stalled. An automatic retry is scheduled.'
             else 'Automatic receipt retries were exhausted. Use Retry reading to try again.'
           end
     where status = 'processing'
       and status_updated_at < now() - interval '6 minutes'
    returning id
  )
  select count(*) into recovered_count from recovered;

  return recovered_count;
end;
$$;

revoke all on function public.fail_stale_books_receipts() from public, anon, authenticated;

select cron.unschedule(jobid)
from cron.job
where jobname in ('books-receipts-stale-recovery', 'books-receipts-retry-dispatch');

select cron.schedule(
  'books-receipts-stale-recovery',
  '* * * * *',
  $$select public.fail_stale_books_receipts();$$
);

select cron.schedule(
  'books-receipts-retry-dispatch',
  '* * * * *',
  $$select public.dispatch_books_receipt_retries();$$
);
