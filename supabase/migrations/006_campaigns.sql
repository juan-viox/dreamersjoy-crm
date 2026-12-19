-- 006: Email campaigns, per-recipient tracking, and opt-out
--
-- MULTI-TENANT shape. The live database runs 001_initial_schema.sql:
-- every table carries organization_id and is protected by RLS using
-- get_user_org_id() / is_super_admin(). Two tenants share it, so campaign
-- tables must be scoped the same way -- otherwise one tenant could read or
-- edit the other's prospect list and opt-outs.
--
-- CAN-SPAM (15 U.S.C. 7704) requires a working opt-out and a valid physical
-- postal address in every commercial message. email_suppressions is the
-- opt-out list and the sender must consult it immediately before each send.
-- Gmail/Yahoo additionally require one-click unsubscribe (RFC 8058).

create table if not exists campaigns (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  subject text not null,
  body text not null,
  preheader text,
  from_name text,
  -- Campaigns send from a dedicated subdomain so a run of cold email cannot
  -- damage the reputation of the mailbox that sends order confirmations.
  from_email text,
  -- ...while replies still land in the studio's real inbox.
  reply_to text,
  status text not null default 'draft'
    check (status in ('draft','sending','paused','sent','cancelled')),
  batch_size int not null default 20 check (batch_size between 1 and 200),
  notes text,
  created_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  first_sent_at timestamptz,
  completed_at timestamptz
);
create index if not exists idx_campaigns_org on campaigns(organization_id);
create index if not exists idx_campaigns_status on campaigns(organization_id, status);

create table if not exists campaign_recipients (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  contact_id uuid references contacts(id) on delete set null,
  -- Denormalised so a campaign's history survives contact edits/deletes.
  email text not null,
  company_name text,
  salutation text,
  status text not null default 'pending'
    check (status in ('pending','sent','failed','skipped_suppressed','cancelled')),
  -- Opaque per-recipient token behind the unsubscribe link. Unique, so a
  -- leaked token can only ever unsubscribe the one address it belongs to.
  unsubscribe_token text not null default encode(gen_random_bytes(24),'hex'),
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

create table if not exists email_suppressions (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  email text not null,
  reason text not null default 'unsubscribed'
    check (reason in ('unsubscribed','bounced','complained','manual')),
  source_campaign_id uuid references campaigns(id) on delete set null,
  note text,
  created_at timestamptz not null default now()
);
-- Case-insensitive, per tenant: one suppression per address however typed.
create unique index if not exists idx_email_suppressions_email
  on email_suppressions(organization_id, lower(email));

do $$ begin
  create trigger campaigns_updated_at before update on campaigns
    for each row execute function update_updated_at();
exception when duplicate_object then null; end $$;

alter table campaigns enable row level security;
alter table campaign_recipients enable row level security;
alter table email_suppressions enable row level security;

do $$
declare t text;
begin
  foreach t in array array['campaigns','campaign_recipients','email_suppressions'] loop
    execute format(
      'create policy %1$s_select on %1$s for select using (organization_id = get_user_org_id() or is_super_admin())', t);
    execute format(
      'create policy %1$s_insert on %1$s for insert with check (organization_id = get_user_org_id())', t);
    execute format(
      'create policy %1$s_update on %1$s for update using (organization_id = get_user_org_id())', t);
    execute format(
      'create policy %1$s_delete on %1$s for delete using (organization_id = get_user_org_id())', t);
  end loop;
exception when duplicate_object then null;
end $$;
