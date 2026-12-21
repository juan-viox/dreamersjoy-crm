-- Campaign images: a hero above the message and a second image below it.
--
-- Stored per campaign rather than per organization because the right photo
-- changes with the season and with what the campaign is selling. Every
-- column is nullable: a campaign with none of these set renders exactly as
-- it did before, text only.
--
-- Alt text is a separate column and is not decorative. Outlook and most
-- corporate mail clients block remote images by default, so for a large
-- share of business recipients the alt text IS the image.

alter table campaigns
  add column if not exists hero_image_url    text,
  add column if not exists hero_image_alt    text,
  add column if not exists second_image_url  text,
  add column if not exists second_image_alt  text,
  add column if not exists image_link_url    text;

-- Only https URLs. These are interpolated into src/href attributes in the
-- generated HTML, so the constraint is what keeps a javascript: or data:
-- URL — or a stray quote closing the attribute early — out of every
-- recipient's inbox. The app validates too; this is the backstop that holds
-- even if a row is written by hand.
alter table campaigns
  drop constraint if exists campaigns_image_urls_https;

alter table campaigns
  add constraint campaigns_image_urls_https check (
    (hero_image_url   is null or hero_image_url   ~ '^https://[^\s"''<>]+$') and
    (second_image_url is null or second_image_url ~ '^https://[^\s"''<>]+$') and
    (image_link_url   is null or image_link_url   ~ '^https://[^\s"''<>]+$')
  );

comment on column campaigns.hero_image_url is
  'https URL of the image shown above the message body. JPEG or PNG — Outlook on Windows cannot render WebP.';
comment on column campaigns.second_image_alt is
  'Alt text for the lower image. Shown instead of the photo wherever images are blocked.';
