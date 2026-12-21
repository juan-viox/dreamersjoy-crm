import crmConfig from '@/crm.config'

/**
 * Helpers for rendering a campaign email.
 *
 * Two rules are enforced here rather than left to whoever writes the copy:
 *
 *  1. Every commercial message carries a working unsubscribe link and a
 *     valid physical postal address (CAN-SPAM, 15 U.S.C. 7704(a)(5)).
 *  2. Bulk senders to Gmail/Yahoo must offer one-click unsubscribe
 *     (RFC 8058) via the List-Unsubscribe / List-Unsubscribe-Post headers.
 *
 * The postal address is deliberately NOT defaulted. A campaign send fails
 * loudly if CAMPAIGN_POSTAL_ADDRESS is unset, because a wrong or missing
 * address is a legal problem, not a cosmetic one.
 */

export class MissingPostalAddressError extends Error {
  constructor() {
    super(
      'CAMPAIGN_POSTAL_ADDRESS is not set. US law requires a valid physical ' +
        'postal address in every commercial email. Set it in the Vercel ' +
        'environment (a registered PO box is fine) before sending a campaign.'
    )
    this.name = 'MissingPostalAddressError'
  }
}

export function getPostalAddress(): string {
  const addr = process.env.CAMPAIGN_POSTAL_ADDRESS?.trim()
  if (!addr) throw new MissingPostalAddressError()
  return addr
}

/** Absolute base URL of this CRM, used to build unsubscribe links. */
export function getAppBaseUrl(): string {
  const explicit = process.env.NEXT_PUBLIC_APP_URL?.trim()
  if (explicit) return explicit.replace(/\/+$/, '')
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL
  if (vercel) return `https://${vercel.replace(/\/+$/, '')}`
  return 'http://localhost:3000'
}

export function unsubscribeUrl(token: string): string {
  return `${getAppBaseUrl()}/api/public/unsubscribe?t=${encodeURIComponent(token)}`
}

export interface RecipientVars {
  /** First name, when we are confident the inbox belongs to that person. */
  salutation?: string | null
  companyName?: string | null
  lastName?: string | null
  jobTitle?: string | null
  email: string
}

/**
 * The merge fields a campaign body may use, keyed by their normalised name.
 *
 * Normalisation strips everything that is not a letter or a digit and lowers
 * the case, so {{First Name}}, {{first_name}} and {{FIRSTNAME}} are all the
 * same field. That is deliberate: the person writing the copy should not have
 * to match an exact spelling for the email to come out right.
 */
function mergeValues(v: RecipientVars): Record<string, string> {
  const first = v.salutation?.trim() ?? ''
  return {
    greeting: first ? `Hi ${first},` : 'Hello,',
    firstname: first,
    lastname: v.lastName?.trim() ?? '',
    companyname: v.companyName?.trim() ?? 'your team',
    company: v.companyName?.trim() ?? 'your team',
    jobtitle: v.jobTitle?.trim() ?? '',
    businessname: crmConfig.name,
    email: v.email,
  }
}

/** The field names offered in the composer, in the order they are shown. */
export const MERGE_FIELDS = [
  '{{greeting}}',
  '{{First Name}}',
  '{{Last Name}}',
  '{{Company Name}}',
  '{{Job Title}}',
] as const

/**
 * Substitutes the merge fields in a campaign body.
 *
 * {{greeting}} resolves to "Hi <name>," when we are confident the address
 * belongs to that person, and to a neutral "Hello," when we are not — so a
 * list built from published inbox addresses never greets the wrong person.
 *
 * An unrecognised field is left in place rather than blanked out. A typo then
 * shows up as {{Frist Name}} in the preview, where it can be caught, instead
 * of silently vanishing from every copy of the email.
 */
export function renderBody(body: string, v: RecipientVars): string {
  const values = mergeValues(v)
  return body.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, rawKey: string) => {
    const key = rawKey.toLowerCase().replace(/[^a-z0-9]/g, '')
    return key in values ? values[key] : whole
  })
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * The markers a body uses to say where its photographs go.
 *
 * A paragraph consisting of nothing but {{image1}} or {{image2}} is replaced
 * by that photograph. Anywhere else the marker is left alone, the same way an
 * unrecognised merge field is, so a typo shows up in the preview instead of
 * quietly moving a picture.
 *
 * Position lives in the copy rather than in this file because it is a writing
 * decision, not an engineering one: a photograph belongs after the sentence it
 * illustrates, and which sentence that is changes with every edit. Hard-coding
 * "after the third paragraph" would silently point at the wrong paragraph the
 * first time a line was added above it.
 */
export const IMAGE_MARKERS = ['{{image1}}', '{{image2}}'] as const

/**
 * Which photograph a paragraph asks for, if it is a marker and nothing else.
 * Spelling is normalised like a merge field, so {{Image 1}} also works.
 */
function imageSlot(paragraph: string): 1 | 2 | null {
  const m = paragraph.trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/)
  if (!m) return null
  const key = m[1].toLowerCase().replace(/[^a-z0-9]/g, '')
  return key === 'image1' ? 1 : key === 'image2' ? 2 : null
}

/**
 * A link written in the copy as [the words people see](https://the-address).
 *
 * The body is escaped before it is put into the HTML, which is what stops a
 * stray angle bracket in someone's company name from breaking every copy of
 * the email. That escaping also means an <a> tag typed into the composer
 * arrives as literal text, so links need a syntax of their own.
 *
 * Only https addresses match. That is not politeness: the result is written
 * straight into an href, and a javascript: or data: address there would run
 * in the reader's mail client. Anything that is not https is left as the
 * plain text someone typed, where it is visible and can be fixed.
 */
const LINK = /\[([^\]\n]+)\]\((https:\/\/[^\s()<>"'\x00-\x1f\x7f]+)\)/gi

/**
 * Turn the link syntax into anchors. Runs on text that has ALREADY been
 * escaped, so the label and the address are both safe to interpolate — an
 * ampersand in a query string has become &amp;, which is what an href
 * wants anyway.
 */
function linkify(escaped: string): string {
  return escaped.replace(
    LINK,
    (_whole, label: string, href: string) =>
      `<a href="${href}" style="color:#8B7355;text-decoration:underline;">${label}</a>`
  )
}

/** Plain-text part, footer included. Sent alongside the HTML part. */
export function buildText(renderedBody: string, token: string): string {
  // The markers are placeholders for pictures, and a plain-text part has no
  // pictures. Dropping the paragraph entirely is right: leaving "{{image1}}"
  // sitting in the message is worse than leaving a gap.
  const text = renderedBody
    .trim()
    .split(/\n{2,}/)
    .filter((p) => imageSlot(p) === null)
    .join('\n\n')
    // Plain text cannot hide an address behind a word, so it shows both.
    // Dropping the address would leave "the Winter Edit" pointing nowhere
    // for anyone reading the text part.
    .replace(LINK, (_whole, label: string, href: string) => `${label} (${href})`)

  return [
    text,
    '',
    '—',
    crmConfig.name,
    getPostalAddress(),
    '',
    `Unsubscribe: ${unsubscribeUrl(token)}`,
  ].join('\n')
}

/** The two photographs a campaign can carry. Both optional. */
export interface CampaignImages {
  /** Placed where {{image1}} appears, or above the message if it does not. */
  heroUrl?: string | null
  /** Placed where {{image2}} appears, or below the message if it does not. */
  secondUrl?: string | null
  /** Where both images link to. Defaults to the site. */
  linkUrl?: string | null
  /** Alt text, read aloud and shown while images are blocked. */
  heroAlt?: string | null
  secondAlt?: string | null
}

/**
 * One image block, built for email clients rather than browsers.
 *
 * The `width` attribute is there for Outlook on Windows, which renders
 * through Word and ignores CSS width; `max-width` in the style keeps every
 * other client from overflowing the 560px column on a phone. `height:auto`
 * stops Outlook stretching the image, and `border:0` removes the blue link
 * ring older clients draw around a linked image.
 *
 * Only https URLs are allowed through. The URL is interpolated into an
 * attribute, so anything else — javascript:, data:, a stray quote — is a
 * way to inject markup into every recipient's mail.
 */
function imageBlock(src: string, alt: string, href: string, marginTop: string): string {
  if (!/^https:\/\/[^\s"'<>]+$/i.test(src)) return ''
  const safeHref = /^https:\/\/[^\s"'<>]+$/i.test(href) ? href : crmConfig.siteUrl
  const img =
    `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" width="560" ` +
    `style="display:block;width:100%;max-width:560px;height:auto;border:0;` +
    `outline:none;text-decoration:none;border-radius:4px;"/>`
  return (
    `<div style="margin:${marginTop} 0 24px;">` +
    `<a href="${escapeHtml(safeHref)}" style="text-decoration:none;border:0;">${img}</a>` +
    `</div>`
  )
}

/** HTML part. Inline styles only — email clients strip <style> blocks. */
export function buildHtml(
  renderedBody: string,
  token: string,
  images: CampaignImages = {}
): string {
  const url = unsubscribeUrl(token)
  const link = images.linkUrl?.trim() || crmConfig.siteUrl

  const block = (src: string | null | undefined, alt: string | null | undefined, top: string) =>
    src?.trim() ? imageBlock(src.trim(), alt?.trim() || '', link, top) : ''

  // Sitting between two paragraphs, a photograph wants a little air above it.
  // Sitting at the very top of the email it does not, because the wrapper
  // already supplies the padding.
  const inline1 = block(images.heroUrl, images.heroAlt, '8px')
  const inline2 = block(images.secondUrl, images.secondAlt, '8px')

  const placed = { 1: false, 2: false }
  const paragraphs = renderedBody
    .trim()
    .split(/\n{2,}/)
    .map((p) => {
      const slot = imageSlot(p)
      if (slot) {
        placed[slot] = true
        return slot === 1 ? inline1 : inline2
      }
      // Escape first, then make links out of the syntax, then turn the
      // single newlines inside a paragraph into breaks. In that order the
      // markup this function adds is the only markup that survives.
      const text = linkify(escapeHtml(p)).replace(/\n/g, '<br/>')
      return `<p style="margin:0 0 16px;line-height:1.6;">${text}</p>`
    })
    .join('')

  // A body written before the markers existed, or one where a marker was
  // deleted by accident, still shows both photographs: the first above the
  // message and the second below it, which is where they used to go. Losing
  // a picture silently would be the worse failure.
  const above = placed[1] ? '' : block(images.heroUrl, images.heroAlt, '0')
  const below = placed[2] ? '' : inline2

  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#fafaf8;">
<div style="max-width:560px;margin:0 auto;padding:28px 22px;font-family:Georgia,'Times New Roman',serif;font-size:16px;color:#1a1a2e;">
${above}
${paragraphs}
${below}
<hr style="border:none;border-top:1px solid #e3ddd4;margin:28px 0 14px;"/>
<div style="font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#6b6760;">
<div style="font-weight:600;color:#334155;">${escapeHtml(crmConfig.name)}</div>
<div>${escapeHtml(getPostalAddress())}</div>
<div style="margin-top:10px;">
<a href="${url}" style="color:#8B7355;">Unsubscribe from these emails</a>
</div>
</div>
</div>
</body></html>`
}

/** Headers that make the one-click unsubscribe work in Gmail and Yahoo. */
export function listUnsubscribeHeaders(token: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${unsubscribeUrl(token)}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  }
}

/**
 * Works out the From and Reply-To for a campaign.
 *
 * These are deliberately two different addresses. Sender reputation — the
 * thing that gets a mailbox filtered after a run of cold email — attaches to
 * the domain that signs the message (the From / DKIM domain), not to
 * Reply-To. So campaigns go out from a dedicated sending subdomain while
 * replies land in the studio's real inbox, which stays insulated from
 * anything the campaign does.
 *
 * A second mailbox on the SAME domain would not help: the reputation is
 * shared across the domain, order confirmations included.
 */
export function resolveFrom(
  fromName?: string | null,
  fromEmail?: string | null,
  replyToOverride?: string | null
): { from: string; replyTo: string } {
  const email =
    fromEmail?.trim() || process.env.CAMPAIGN_FROM_EMAIL?.trim() || process.env.RESEND_FROM_EMAIL?.trim() || crmConfig.email
  const name = fromName?.trim() || crmConfig.name
  const replyTo =
    replyToOverride?.trim() || process.env.CAMPAIGN_REPLY_TO?.trim() || crmConfig.email
  return { from: `${name} <${email}>`, replyTo }
}

/**
 * True when From and Reply-To sit on the same registrable domain, i.e. the
 * campaign is not actually insulating the studio's main mailbox.
 */
export function sharesDomainWithReplyTo(from: string, replyTo: string): boolean {
  const domainOf = (addr: string) => (addr.match(/@([^>\s]+)/)?.[1] ?? '').toLowerCase()
  const a = domainOf(from)
  const b = domainOf(replyTo)
  return Boolean(a) && a === b
}
