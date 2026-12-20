-- Campaigns, the way the sister CRM does them.
--
-- The first cut of campaigns stapled a fixed list of recipient rows to each
-- campaign. That works for one send but it cannot answer "who is on this
-- list right now", it cannot be reused for a follow-up, and it means the
-- same prospect exists as a campaign_recipient without ever becoming a
-- contact you can call, tag or put in the pipeline.
--
-- So the audience becomes a tag on contacts, resolved at send time:
--   audience = contacts carrying the tag, minus anyone in email_suppressions
-- and campaign_recipients goes back to being what it should be — the ledger
-- of what was actually sent, written as each message goes out.

-- ── Tags on contacts ────────────────────────────────────────────────────
alter table contacts
  add column if not exists tags text[] not null default '{}';

-- Audience lookups are "contacts where tags @> array['BC Wave 1']".
create index if not exists idx_contacts_tags on contacts using gin (tags);

-- ── Campaigns: tag audience, template, and the test-send gate ───────────
alter table campaigns
  add column if not exists audience_tag text;

alter table campaigns
  add column if not exists template_id uuid references email_templates(id) on delete set null;

-- A campaign cannot go to the whole list until a test has been sent AND the
-- sender has confirmed it looked right. Two columns, not one: sending a test
-- is not the same as having read it.
alter table campaigns
  add column if not exists test_sent_at timestamptz;

alter table campaigns
  add column if not exists test_confirmed_at timestamptz;

-- Where the test went, so the UI can say "sent to you at …" rather than
-- leaving the sender guessing which address it used.
alter table campaigns
  add column if not exists test_sent_to text;

-- ── Delivery feedback, so the Campaigns page can show opens ─────────────
-- Written by the Resend webhook, not by the send route.
alter table campaign_recipients
  add column if not exists delivered_at timestamptz;

alter table campaign_recipients
  add column if not exists opened_at timestamptz;

alter table campaign_recipients
  add column if not exists bounced_at timestamptz;

alter table campaign_recipients
  add column if not exists complained_at timestamptz;

-- The webhook arrives knowing only Resend's message id.
create index if not exists idx_campaign_recipients_provider_message_id
  on campaign_recipients (provider_message_id)
  where provider_message_id is not null;
