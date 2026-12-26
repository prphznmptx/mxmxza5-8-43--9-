alter table public.books_receipts
  add column if not exists processing_token uuid,
  add column if not exists retry_task_enqueued boolean not null default false,
  add column if not exists ocr_total_amount numeric(20,4);

alter table public.books_invoices
  add column if not exists scanned_receipt_id uuid references public.books_receipts(id) on delete restrict,
  add column if not exists scanned_tax_is_one_off boolean not null default false;

create unique index if not exists books_invoices_scanned_receipt_idx
  on public.books_invoices (scanned_receipt_id)
  where scanned_receipt_id is not null;

create or replace function public.apply_books_invoice_tax()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  selected_rate numeric;
  selected_booking public.hotel_bookings%rowtype;
begin
  if new.scanned_receipt_id is not null then
    if not exists (
      select 1 from public.books_receipts as receipt
       where receipt.id = new.scanned_receipt_id
         and receipt.organization_id = new.organization_id
         and receipt.document_kind = 'sales_invoice'
         and receipt.status in ('ready', 'approved')
    ) then
      raise exception 'Scanned invoice source is not available for this organization';
    end if;
    if new.invoice_number ~ '^(HOTEL|MENU|EVENT|TASK)-' then
      raise exception 'Scanned invoices cannot use a reserved Books invoice number';
    end if;
    if new.tax_rate_id is null then
      new.scanned_tax_is_one_off := new.tax_amount > 0;
      return new;
    end if;
    new.scanned_tax_is_one_off := false;
  end if;

  if new.invoice_number like 'HOTEL-%' then
    select * into selected_booking from public.hotel_bookings
     where 'HOTEL-' || confirmation_number = new.invoice_number;
    if found then
      new.tax_rate_id := selected_booking.vat_rate_id;
      new.tax_rate_percentage := selected_booking.vat_rate_percentage;
      new.tax_amount := selected_booking.vat_amount;
      return new;
    end if;
  end if;

  if new.tax_rate_id is not null then
    select rate_percentage into selected_rate
      from public.books_tax_rates
     where id = new.tax_rate_id
       and organization_id = new.organization_id
       and (tax_scope <> 'invoice' or confirmed_at is not null)
       and is_active
       and new.issue_date >= effective_from
       and (effective_to is null or new.issue_date <= effective_to);
    if selected_rate is null then raise exception 'Selected tax rate is not active for this invoice date'; end if;
    new.tax_rate_percentage := selected_rate;
    if new.invoice_number like 'HOTEL-%' then
      if public.checkout_currency_minor_units(new.currency_code) is null then
        raise exception 'Hotel invoice currency is not supported';
      end if;
      new.tax_amount := round(
        new.subtotal * selected_rate / 100,
        public.checkout_currency_minor_units(new.currency_code)
      );
    elsif new.invoice_number like 'TASK-%' then
      if abs(new.tax_amount - new.subtotal * selected_rate / 100)
         > (1 + selected_rate / 100) * power(10::numeric, -public.checkout_currency_minor_units(new.currency_code)) / 2 then
        raise exception 'Task invoice VAT does not match its subtotal and rate';
      end if;
    else
      new.tax_amount := round(new.subtotal * selected_rate / 100, 4);
    end if;
  else
    new.tax_rate_percentage := 0;
    new.tax_amount := 0;
  end if;

  if new.invoice_number like 'HOTEL-%' then
    select * into selected_booking
      from public.hotel_bookings
     where 'HOTEL-' || confirmation_number = new.invoice_number;
    if found and (
      new.currency_code::text <> selected_booking.currency_code::text
      or new.subtotal <> selected_booking.taxable_subtotal
      or new.tax_amount <> selected_booking.vat_amount
      or new.other_charges <> selected_booking.lht_amount
    ) then
      raise exception 'Hotel invoice totals do not match the verified reservation';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.save_books_scanned_sales_invoice(
  p_receipt_id uuid,
  p_invoice_number text,
  p_customer_name text,
  p_issue_date date,
  p_due_date date,
  p_currency_code char(3),
  p_subtotal numeric,
  p_tax_amount numeric,
  p_total_amount numeric,
  p_tax_rate_id uuid,
  p_tax_rate_percentage numeric,
  p_total_override boolean,
  p_total_override_reason text,
  p_date_not_on_receipt boolean,
  p_save_as_draft boolean
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  receipt public.books_receipts%rowtype;
  invoice_row public.books_invoices%rowtype;
  customer_id uuid;
  duplicate_invoice boolean;
  minor_units smallint;
  override_reason text;
  invoice_number_clean text := nullif(trim(coalesce(p_invoice_number, '')), '');
  customer_name_clean text := nullif(trim(coalesce(p_customer_name, '')), '');
  invoice_notes text;
begin
  select * into receipt
    from public.books_receipts
   where id = p_receipt_id
     and organization_id in (select public.user_books_organization_ids())
   for update;
  if not found then raise exception 'Document not found'; end if;
  if receipt.document_kind <> 'sales_invoice' or receipt.status not in ('pending', 'processing', 'failed', 'ready') then
    raise exception 'Scanned sales invoice is not available for editing';
  end if;
  if invoice_number_clean is null or customer_name_clean is null then
    raise exception 'Invoice number and customer are required';
  end if;
  if invoice_number_clean ~ '^(HOTEL|MENU|EVENT|TASK)-' then
    raise exception 'Use an invoice number that is not reserved by Books';
  end if;
  if p_issue_date is null or p_due_date is null or p_due_date < p_issue_date then
    raise exception 'Enter valid invoice and due dates';
  end if;
  if p_subtotal is null or p_subtotal <= 0 or coalesce(p_tax_amount, 0) < 0
     or p_total_amount is null or p_total_amount <= 0
     or coalesce(p_tax_rate_percentage, 0) < 0 or coalesce(p_tax_rate_percentage, 0) > 100 then
    raise exception 'Enter valid subtotal, tax, and one-off tax rate';
  end if;
  minor_units := public.checkout_currency_minor_units(p_currency_code);
  if minor_units is null then raise exception 'Currency is not supported'; end if;
  if abs(p_total_amount - p_subtotal - coalesce(p_tax_amount, 0)) > power(10::numeric, -minor_units) / 2 then
    raise exception 'Invoice total does not match subtotal and tax';
  end if;
  update public.books_receipts
     set status = 'ready', processing_token = null, retry_task_enqueued = false, next_attempt_at = null, error_message = null
   where id = receipt.id;

  override_reason := nullif(trim(coalesce(p_total_override_reason, '')), '');
  if coalesce(p_total_override, false) and override_reason is null then
    raise exception 'A reason is required to approve a document whose total differs from the document';
  end if;

  select contact.id into customer_id
    from public.books_contacts contact
   where contact.organization_id = receipt.organization_id
     and lower(contact.name) = lower(customer_name_clean)
     and contact.type in ('customer', 'both')
   order by contact.created_at
   limit 1;
  if customer_id is null then
    insert into public.books_contacts (organization_id, name, type)
    values (receipt.organization_id, customer_name_clean, 'customer')
    returning id into customer_id;
  end if;

  if receipt.invoice_id is not null then
    select * into invoice_row
      from public.books_invoices
     where id = receipt.invoice_id
       and organization_id = receipt.organization_id
       and scanned_receipt_id = receipt.id
       and status = 'draft'
     for update;
    if not found then raise exception 'The linked scanned invoice is no longer an editable draft'; end if;
  end if;

  select exists (
    select 1 from public.books_invoices
     where organization_id = receipt.organization_id
       and invoice_number = invoice_number_clean
       and id is distinct from invoice_row.id
  ) into duplicate_invoice;
  if duplicate_invoice then raise exception 'An invoice numbered % already exists', invoice_number_clean; end if;

  invoice_notes := array_to_string(array_remove(array[
    'Imported from a scanned sales invoice.',
    case when p_tax_rate_id is null and coalesce(p_tax_amount, 0) > 0 then 'Tax amount and any one-off rate are captured from this document; verify before filing.' end,
    case when coalesce(p_total_override, false) then 'Total differs from the scanned invoice: ' || override_reason || '.' end,
    case when coalesce(p_date_not_on_receipt, false) then 'Issue date was not on the scanned invoice.' end
  ], null), ' ');

  if invoice_row.id is null then
    insert into public.books_invoices (
      organization_id, contact_id, invoice_number, issue_date, due_date, currency_code,
      subtotal, tax_amount, tax_rate_id, tax_rate_percentage, status, notes,
      receipt_url, receipt_storage_key, scanned_receipt_id, scanned_tax_is_one_off
    ) values (
      receipt.organization_id, customer_id, invoice_number_clean, p_issue_date, p_due_date, p_currency_code,
      p_subtotal, coalesce(p_tax_amount, 0), p_tax_rate_id, coalesce(p_tax_rate_percentage, 0), 'draft', invoice_notes,
      receipt.receipt_url, receipt.storage_key, receipt.id, p_tax_rate_id is null and coalesce(p_tax_amount, 0) > 0
    ) returning * into invoice_row;
  else
    update public.books_invoices
       set contact_id = customer_id,
           invoice_number = invoice_number_clean,
           issue_date = p_issue_date,
           due_date = p_due_date,
           currency_code = p_currency_code,
           subtotal = p_subtotal,
           tax_amount = coalesce(p_tax_amount, 0),
           tax_rate_id = p_tax_rate_id,
           tax_rate_percentage = coalesce(p_tax_rate_percentage, 0),
           scanned_tax_is_one_off = p_tax_rate_id is null and coalesce(p_tax_amount, 0) > 0,
           notes = invoice_notes
     where id = invoice_row.id
     returning * into invoice_row;
  end if;

  if p_tax_rate_id is not null and abs(invoice_row.tax_amount - coalesce(p_tax_amount, 0)) > power(10::numeric, -minor_units) / 2 then
    raise exception 'The tax amount does not match the selected confirmed rate';
  end if;

  update public.books_invoice_lines
     set description = 'Invoice ' || invoice_number_clean,
         quantity = 1,
         unit_price = p_subtotal
   where invoice_id = invoice_row.id
     and organization_id = receipt.organization_id;
  if not found then
    insert into public.books_invoice_lines (invoice_id, organization_id, description, quantity, unit_price)
    values (invoice_row.id, receipt.organization_id, 'Invoice ' || invoice_number_clean, 1, p_subtotal);
  end if;

  if not coalesce(p_save_as_draft, false) then
    update public.books_invoices set status = 'sent' where id = invoice_row.id and organization_id = receipt.organization_id;
  end if;

  update public.books_receipts
     set invoice_id = invoice_row.id,
         status = case when coalesce(p_save_as_draft, false) then 'ready' else 'approved' end,
         vendor = customer_name_clean,
         receipt_date = p_issue_date,
         invoice_number = invoice_number_clean,
         due_date = p_due_date,
         currency_code = p_currency_code,
         subtotal_amount = p_subtotal,
         tax_amount = coalesce(p_tax_amount, 0),
         total_amount = p_total_amount,
         processing_token = null,
         retry_task_enqueued = false,
         next_attempt_at = null,
         error_message = null
   where id = receipt.id;

  return invoice_row.id;
end;
$$;

revoke all on function public.save_books_scanned_sales_invoice(uuid, text, text, date, date, char, numeric, numeric, numeric, uuid, numeric, boolean, text, boolean, boolean) from public, anon;
grant execute on function public.save_books_scanned_sales_invoice(uuid, text, text, date, date, char, numeric, numeric, numeric, uuid, numeric, boolean, text, boolean, boolean) to authenticated;

create or replace function public.save_books_receipt_manual_entry(
  p_receipt_id uuid,
  p_vendor text,
  p_receipt_date date,
  p_invoice_number text,
  p_due_date date,
  p_currency_code char(3),
  p_subtotal numeric,
  p_tax_amount numeric,
  p_tip_amount numeric,
  p_total_amount numeric
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  receipt public.books_receipts%rowtype;
  vendor_name text := nullif(trim(coalesce(p_vendor, '')), '');
begin
  select * into receipt
    from public.books_receipts
   where id = p_receipt_id
     and organization_id in (select public.user_books_organization_ids())
   for update;
  if not found then raise exception 'Document not found'; end if;
  if receipt.document_kind = 'sales_invoice' then raise exception 'Use the scanned invoice review to save this document'; end if;
  if receipt.status not in ('pending', 'processing', 'failed', 'ready') then
    raise exception 'Document is no longer available for manual entry';
  end if;
  if vendor_name is null or p_receipt_date is null or p_currency_code is null
     or p_subtotal is null or p_subtotal <= 0 or coalesce(p_tax_amount, 0) < 0
     or coalesce(p_tip_amount, 0) < 0 or p_total_amount is null or p_total_amount <= 0 then
    raise exception 'Enter a name, date, currency, subtotal, tax, tip, and total';
  end if;
  if receipt.document_kind = 'supplier_invoice' and nullif(trim(coalesce(p_invoice_number, '')), '') is null then
    raise exception 'Supplier invoice number is required';
  end if;
  if receipt.document_kind = 'supplier_invoice' and p_due_date is not null and p_due_date < p_receipt_date then
    raise exception 'Due date must be on or after the invoice date';
  end if;

  update public.books_receipts
     set status = 'ready',
         processing_token = null,
         retry_task_enqueued = false,
         next_attempt_at = null,
         error_message = null,
         vendor = vendor_name,
         receipt_date = p_receipt_date,
         invoice_number = case when document_kind = 'receipt' then null else nullif(trim(p_invoice_number), '') end,
         due_date = case when document_kind = 'receipt' then null else p_due_date end,
         currency_code = p_currency_code,
         subtotal_amount = p_subtotal,
         tax_amount = coalesce(p_tax_amount, 0),
         tip_amount = case when document_kind = 'receipt' then coalesce(p_tip_amount, 0) else null end,
         total_amount = p_total_amount,
         validation_notes = 'Details entered manually.'
   where id = receipt.id;
end;
$$;

revoke all on function public.save_books_receipt_manual_entry(uuid, text, date, text, date, char, numeric, numeric, numeric, numeric) from public, anon;
grant execute on function public.save_books_receipt_manual_entry(uuid, text, date, text, date, char, numeric, numeric, numeric, numeric) to authenticated;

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
     set status = 'pending', error_message = null, processing_attempts = 0,
         dispatch_attempts = 0, retry_task_enqueued = false, next_attempt_at = null
   where id = target_receipt.id;
end;
$$;

revoke all on function public.retry_books_receipt(uuid) from public, anon;
grant execute on function public.retry_books_receipt(uuid) to authenticated;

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
    new.retry_task_enqueued := false;
  end if;
  return new;
end;
$$;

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
     set retry_task_enqueued = false
   where status = 'pending'
     and retry_task_enqueued
     and next_attempt_at < now() - interval '2 minutes';

  update public.books_receipts
     set status = 'failed',
         error_message = 'Receipt reading could not be started. Retry reading or enter the details manually.',
         next_attempt_at = null
   where status = 'pending'
     and retry_task_enqueued = false
     and dispatch_attempts >= 5
     and next_attempt_at <= now();

  for receipt in
    select id, organization_id
      from public.books_receipts
     where status = 'pending'
       and retry_task_enqueued = false
       and dispatch_attempts < 5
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
       set status = case when processing_attempts < 5 then 'pending' else 'failed' end,
           processing_token = null,
           retry_task_enqueued = false,
           next_attempt_at = case when processing_attempts < 5 then now() else null end,
           error_message = case
             when processing_attempts < 5 then 'The receipt scanner is busy. Your file is safe and we’re automatically retrying; no need to upload it again.'
             else 'We couldn’t read this document. Retry reading or enter the details manually.'
           end
     where status = 'processing'
       and status_updated_at < now() - interval '6 minutes'
    returning id
  )
  select count(*) into recovered_count from recovered;
  return recovered_count;
end;
$$;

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
