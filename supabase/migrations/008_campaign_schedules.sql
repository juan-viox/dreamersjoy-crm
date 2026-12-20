-- ============================================================
-- Scheduled campaign waves
--
-- A campaign has one body and one subject. A *schedule* says "send this
-- campaign to everyone carrying tag X at time T". Queueing four rows is
-- how four waves two days apart get set up in a single sitting.
--
-- Deliberately a separate table rather than a column on campaigns: one
-- campaign has many sends, each to a different slice of the list, and
-- each needs its own time, its own outcome and its own error.
-- ============================================================

create table if not exists campaign_schedules (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,

  -- Who this wave goes to. Resolved against contacts.tags at send time,
  -- not frozen now, so a contact tagged or untagged between scheduling
  -- and firing is handled correctly.
  audience_tag text not null,

  -- When it should go. Stored as timestamptz: the UI sends an instant,
  -- so this stays correct across the DST change in March.
  scheduled_at timestamptz not null,

  -- Cap on how many messages this one firing may send. Null means "the
  -- whole wave". A firing that is cut short leaves the rest pending and
  -- the next cron tick continues it.
  batch_size int,

  -- scheduled -> sending -> sent, or cancelled / failed.
  -- 'sending' is also the resume state: a run killed mid-wave leaves the
  -- row here, and the next tick picks it up again. The recipient ledger,
  -- not this column, is what prevents anyone being emailed twice.
  status text not null default 'scheduled'
    check (status in ('scheduled', 'sending', 'sent', 'cancelled', 'failed')),

  started_at timestamptz,
  sent_at timestamptz,
  result jsonb,
  error text,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The cron's only query: due rows, oldest first.
create index if not exists idx_campaign_schedules_due
  on campaign_schedules (scheduled_at)
  where status in ('scheduled', 'sending');

create index if not exists idx_campaign_schedules_campaign
  on campaign_schedules (campaign_id, scheduled_at);

-- One pending wave per tag per campaign. Stops a double-click, or a
-- second pass through the form, queueing the same wave twice.
create unique index if not exists uq_campaign_schedules_pending_tag
  on campaign_schedules (campaign_id, audience_tag)
  where status in ('scheduled', 'sending');

alter table campaign_schedules enable row level security;

do $$
begin
  create policy campaign_schedules_select on campaign_schedules
    for select using (organization_id = get_user_org_id() or is_super_admin());
  create policy campaign_schedules_insert on campaign_schedules
    for insert with check (organization_id = get_user_org_id());
  create policy campaign_schedules_update on campaign_schedules
    for update using (organization_id = get_user_org_id());
  create policy campaign_schedules_delete on campaign_schedules
    for delete using (organization_id = get_user_org_id());
exception when duplicate_object then null;
end $$;
