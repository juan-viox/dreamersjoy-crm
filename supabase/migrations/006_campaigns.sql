-- ============================================================
-- 006: Email campaigns, per-recipient tracking, and opt-out
--
-- Single-tenant / standalone shape, matching 001_standalone_schema.sql
-- (no organization_id, no RLS policies). Writes from the public
-- unsubscribe endpoint go through the service-role client.
--
-- US commercial email (CAN-SPAM, 15 U.S.C. 7704) requires every
-- commercial message to carry a working opt-out and a valid physical
-- postal address. `email_suppressions` is the opt-out list; the sender
-- must consult it before every send. Gmail and Yahoo additionally
-- require one-click unsubscribe (RFC 8058) for bulk senders.
-- ============================================================

-- ========== CAMPAIGNS ==========
create table if not exists campaigns (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  subject text not null,
  -- Body is authored as plain text with {{placeholders}}; the sender
  -- renders it to HTML and appends the required footer.
  body text not null,
  preheader text,
  from_name text,
  -- Campaigns send from a dedicated subdomain so a run of cold email cannot
  -- damage the reputation of the mailbox that sends order confirmations.
  from_email text,
  -- ...while replies still land in the studio's real inbox.
  reply_to text,
  status text not null default 'draft'
    check (status in ('draft', 'sending', 'paused', 'sent', 'cancelled')),
  -- How many recipients one /send call is allowed to process. Keeps a
  -- young sending domain from blasting its whole list in one go.
  batch_size int not null default 20 check (batch_size between 1 and 200),
  notes text,
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  first_sent_at timestamptz,
  completed_at timestamptz
);

create index if not exists idx_campaigns_status on campaigns(status);

-- ========== CAMPAIGN RECIPIENTS ==========
create table if not exists campaign_recipients (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references campaigns(id) on delete cascade,
  contact_id uuid references contacts(id) on delete set null,
  -- Denormalised so a campaign's history survives contact edits/deletes.
  email text not null,
  company_name text,
  salutation text,
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'failed', 'skipped_suppressed', 'cancelled')),
  -- Opaque per-recipient token that backs the unsubscribe link. Unique so
  -- a leaked token can only ever unsubscribe the one address it belongs to.
  unsubscribe_token text not null default encode(gen_random_bytes(24), 'hex'),
  provider_message_id text,
  error text,
  sent_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists idx_campaign_recipients_token
  on campaign_recipients(unsubscribe_token);
-- One send per address per campaign, so a re-run cannot double-email anyone.
create unique index if not exists idx_campaign_recipients_unique
  on campaign_recipients(campaign_id, lower(email));
create index if not exists idx_campaign_recipients_pending
  on campaign_recipients(campaign_id, status);

-- ========== EMAIL SUPPRESSIONS (the opt-out list) ==========
create table if not exists email_suppressions (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  reason text not null default 'unsubscribed'
    check (reason in ('unsubscribed', 'bounced', 'complained', 'manual')),
  source_campaign_id uuid references campaigns(id) on delete set null,
  note text,
  created_at timestamptz not null default now()
);

-- Case-insensitive: one suppression per address, however it was typed.
create unique index if not exists idx_email_suppressions_email
  on email_suppressions(lower(email));

-- ========== UPDATED_AT TRIGGER ==========
-- 001_standalone_schema.sql does not define update_updated_at(), so define
-- it here if it is missing rather than assuming either schema variant.
create or replace function set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

do $$ begin
  create trigger campaigns_updated_at
    before update on campaigns
    for each row execute function set_updated_at();
exception when duplicate_object then null;
end $$;
