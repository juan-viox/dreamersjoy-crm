import { createAdminClient } from '@/lib/supabase/admin'
import { resolveAudience } from '@/lib/campaign-audience'
import { describeError } from '@/lib/describe-error'
import {
  MissingPostalAddressError,
  buildHtml,
  buildText,
  type CampaignImages,
  getPostalAddress,
  listUnsubscribeHeaders,
  renderBody,
  resolveFrom,
  sharesDomainWithReplyTo,
} from '@/lib/campaign-email'

/**
 * One campaign send, whether a person pressed the button or a scheduled
 * wave came due.
 *
 * Both paths run exactly this code. That matters: the test-first gate, the
 * suppression check and the send ledger are the things standing between a
 * draft and 146 strangers' inboxes, and a scheduled send that quietly took
 * a shortcut past them would be the worst kind of bug to find out about
 * after the fact.
 *
 * Deliberately batch-at-a-time rather than "send the whole list": a young
 * sending domain that fires a hundred cold emails in one burst is how you
 * get filtered, and this CRM uses the same domain for order confirmations.
 */

/** Spacing between individual sends, in ms. Gentle on the domain reputation. */
const SEND_SPACING_MS = 1200

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Throwaway token for a test send, which has no ledger row to point at. */
function testToken(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Mark a campaign finished, but only when nothing is pending anywhere on
 * it — not just for the tag that happened to be sent now. Four scheduled
 * waves share one campaign, and closing it out after wave 1 would leave
 * the other three looking finished before they had run.
 */
async function closeOutIfFinished(
  supabase: ReturnType<typeof createAdminClient>,
  campaignId: string
): Promise<void> {
  const { count } = await supabase
    .from('campaign_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('campaign_id', campaignId)
    .eq('status', 'pending')

  if (!count) {
    await supabase
      .from('campaigns')
      .update({ status: 'sent', completed_at: new Date().toISOString() })
      .eq('id', campaignId)
  }
}

export type SendOutcome =
  | {
      ok: true
      test: true
      to: string
      renderedFor: string
      warning?: string
    }
  | {
      ok: true
      test: false
      sent: number
      skipped: number
      failed: number
      remaining: number
      from: string
      replyTo?: string
      postalAddress: string
      message?: string
      warning?: string
    }
  | {
      ok: false
      status: number
      error: string
      /**
       * Whether waiting could fix this on its own.
       *
       * The distinction only matters to a scheduled wave. A person clicking
       * Send reads the error and acts on it; the cron has nobody to read to,
       * so it has to decide for itself whether to give up. "Sending is still
       * locked" and "the key is not set yet" are states somebody is about to
       * change, and a wave that gives up on them is a wave that silently
       * never goes out. "This campaign is cancelled" will never change by
       * waiting, and retrying it forever would hide a real mistake.
       *
       * Default false: a new failure is permanent until someone has thought
       * about whether it should not be.
       */
      retryable: boolean
    }

export interface RunCampaignSendOptions {
  campaignId: string
  /** 'test' sends one copy to `to` and writes nothing to the ledger. */
  mode?: 'test' | 'live'
  /** Required for mode 'test'. */
  to?: string
  /**
   * Send to this tag instead of the campaign's own `audience_tag`. A
   * scheduled wave passes its own tag here, so one campaign can go out to
   * four different slices of the list on four different days.
   */
  audienceTag?: string
  /** Overrides the campaign's `batch_size`. Null/undefined falls back to it. */
  batchSize?: number | null
}

export async function runCampaignSend(
  opts: RunCampaignSendOptions
): Promise<SendOutcome> {
  const { campaignId, mode = 'live', to, audienceTag, batchSize } = opts
  const isTest = mode === 'test'

  const resendKey = process.env.RESEND_API_KEY
  if (!resendKey) {
    return {
      ok: false,
      status: 503,
      error: 'RESEND_API_KEY is not configured — cannot send a campaign.',
      retryable: true,
    }
  }

  let postalAddress: string
  try {
    postalAddress = getPostalAddress()
  } catch (err) {
    if (err instanceof MissingPostalAddressError) {
      return { ok: false, status: 503, error: err.message, retryable: true }
    }
    throw err
  }

  const supabase = createAdminClient()

  const { data: campaign, error: campaignError } = await supabase
    .from('campaigns')
    .select('*')
    .eq('id', campaignId)
    .maybeSingle()

  if (campaignError) throw campaignError
  if (!campaign) return { ok: false, status: 404, error: 'Campaign not found', retryable: false }
  if (campaign.status === 'cancelled') {
    return { ok: false, status: 409, error: 'Campaign is cancelled', retryable: false }
  }

  // Same images for the test and the real send, so what she approves in the
  // test is byte-for-byte what the list receives.
  const images: CampaignImages = {
    heroUrl: campaign.hero_image_url,
    heroAlt: campaign.hero_image_alt,
    secondUrl: campaign.second_image_url,
    secondAlt: campaign.second_image_alt,
    linkUrl: campaign.image_link_url,
  }

  const { from, replyTo } = resolveFrom(
    campaign.from_name,
    campaign.from_email,
    campaign.reply_to
  )
  if (/noreply@|no-reply@/i.test(from)) {
    return {
      ok: false,
      status: 503,
      error:
        'Campaign would send from a no-reply address. Set RESEND_FROM_EMAIL ' +
        '(or the campaign From address) to a real, monitored mailbox on a ' +
        'domain verified in Resend before sending.',
      retryable: true,
    }
  }

  const tag: string | null = audienceTag ?? campaign.audience_tag ?? null
  if (!tag) {
    return {
      ok: false,
      status: 409,
      error: 'This campaign has no audience tag. Choose who it goes to first.',
      retryable: true,
    }
  }

  const effectiveBatchSize: number =
    batchSize ?? campaign.batch_size ?? 20

  // The audience is whoever carries the tag right now, scoped to this
  // tenant explicitly: the admin client bypasses RLS, so without this the
  // query would span every organization in the database.
  const audience = await resolveAudience(supabase, tag, campaign.organization_id)

  if (audience.members.length === 0) {
    return {
      ok: false,
      status: 409,
      error:
        `Nobody carries the tag "${tag}" with a deliverable email address. ` +
        `Tag some contacts first.`,
      retryable: true,
    }
  }

  // ---- Test send: one copy, rendered for the first person on the list ----
  if (isTest) {
    const dest = to?.trim()
    if (!dest || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(dest)) {
      return {
        ok: false,
        status: 400,
        error: 'Give a valid address to send the test to.',
      retryable: false,
      }
    }

    const sample = audience.members[0]
    const vars = {
      salutation: sample.first_name,
      lastName: sample.last_name,
      jobTitle: sample.job_title,
      companyName: sample.company_name,
      email: dest,
    }
    const rendered = renderBody(campaign.body, vars)
    const token = testToken()

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        reply_to: replyTo,
        to: [dest],
        subject: `[TEST] ${renderBody(campaign.subject, vars)}`,
        text: buildText(rendered, token),
        html: buildHtml(rendered, token, images),
      }),
    })

    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      return {
        ok: false,
        status: 502,
        error: `Resend rejected the test (${res.status}): ${detail}`.slice(0, 600),
      retryable: false,
      }
    }

    await supabase
      .from('campaigns')
      .update({
        test_sent_at: new Date().toISOString(),
        test_sent_to: dest,
        // A new test invalidates an earlier confirmation: the copy may
        // have changed since, so it has to be read and confirmed again.
        test_confirmed_at: null,
      })
      .eq('id', campaignId)

    return {
      ok: true,
      test: true,
      to: dest,
      renderedFor: sample.email,
      warning:
        'Test sent. The subject is prefixed with [TEST] and the unsubscribe ' +
        'link in a test is not live — everything else is exactly what each ' +
        'person will receive.',
    }
  }

  // ---- Real send ----
  if (!campaign.test_confirmed_at) {
    return {
      ok: false,
      status: 409,
      error:
        'Send a test first and confirm it looks right. Nothing goes to the ' +
        'list until you have read a copy yourself.',
      retryable: true,
    }
  }

  // Write a ledger row for everyone on the list who does not have one yet.
  // The unique index on (campaign_id, email_lower) makes this idempotent,
  // so a re-run cannot double-email anyone. email_lower is a stored generated
  // column holding lower(email); the conflict target has to name a real
  // column, because PostgREST cannot express ON CONFLICT (lower(email)).
  const audienceEmails = audience.members.map((m) => m.email)
  const { data: existing, error: existingError } = await supabase
    .from('campaign_recipients')
    .select('email')
    .eq('campaign_id', campaignId)
  if (existingError) throw existingError
  const known = new Set((existing ?? []).map((r) => String(r.email).toLowerCase()))

  const newRows = audience.members
    .filter((m) => !known.has(m.email.toLowerCase()))
    .map((m) => ({
      organization_id: campaign.organization_id,
      campaign_id: campaignId,
      contact_id: m.contact_id,
      email: m.email,
      company_name: m.company_name,
      salutation: m.first_name,
    }))

  if (newRows.length) {
    const { error: insertError } = await supabase
      .from('campaign_recipients')
      .upsert(newRows, {
        onConflict: 'campaign_id,email_lower',
        ignoreDuplicates: true,
      })
    if (insertError) throw insertError
  }

  const { data: pending, error: pendingError } = await supabase
    .from('campaign_recipients')
    .select('id, email, salutation, company_name, unsubscribe_token, contact_id')
    .eq('campaign_id', campaignId)
    .eq('status', 'pending')
    // Someone untagged since an earlier batch keeps their pending row but
    // is no longer on the list, so they are not sent to.
    .in('email', audienceEmails)
    .order('created_at', { ascending: true })
    .limit(effectiveBatchSize)

  if (pendingError) throw pendingError

  if (!pending || pending.length === 0) {
    await closeOutIfFinished(supabase, campaignId)
    return {
      ok: true,
      test: false,
      sent: 0,
      skipped: 0,
      failed: 0,
      remaining: 0,
      from,
      replyTo,
      postalAddress,
      message: 'Everyone on this list has already been sent to.',
    }
  }

  // Suppression check happens now, against the live opt-out list.
  const emails = pending.map((r) => r.email.toLowerCase())
  const { data: suppressed, error: suppressionError } = await supabase
    .from('email_suppressions')
    .select('email')
    .in('email', emails)
  if (suppressionError) throw suppressionError
  const suppressedSet = new Set((suppressed ?? []).map((s) => s.email.toLowerCase()))

  await supabase
    .from('campaigns')
    .update({
      status: 'sending',
      first_sent_at: campaign.first_sent_at ?? new Date().toISOString(),
    })
    .eq('id', campaignId)

  let sent = 0
  let skipped = 0
  let failed = 0

  const byEmail = new Map(audience.members.map((m) => [m.email.toLowerCase(), m]))

  for (const r of pending) {
    if (suppressedSet.has(r.email.toLowerCase())) {
      await supabase
        .from('campaign_recipients')
        .update({ status: 'skipped_suppressed' })
        .eq('id', r.id)
      skipped++
      continue
    }

    // Merge data comes from the live contact where we still have it, so
    // {{Last Name}} and {{Job Title}} work; the ledger row is the fallback.
    const member = byEmail.get(r.email.toLowerCase())
    const vars = {
      salutation: member?.first_name ?? r.salutation,
      lastName: member?.last_name ?? null,
      jobTitle: member?.job_title ?? null,
      companyName: member?.company_name ?? r.company_name,
      email: r.email,
    }
    const rendered = renderBody(campaign.body, vars)
    const renderedSubject = renderBody(campaign.subject, vars)

    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          reply_to: replyTo,
          to: [r.email],
          subject: renderedSubject,
          text: buildText(rendered, r.unsubscribe_token),
          html: buildHtml(rendered, r.unsubscribe_token, images),
          headers: listUnsubscribeHeaders(r.unsubscribe_token),
        }),
      })

      if (res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { id?: string }
        await supabase
          .from('campaign_recipients')
          .update({
            status: 'sent',
            provider_message_id: payload.id ?? null,
            sent_at: new Date().toISOString(),
            error: null,
          })
          .eq('id', r.id)

        await supabase.from('activities').insert({
          organization_id: campaign.organization_id,
          contact_id: r.contact_id,
          type: 'email',
          title: `Campaign: ${campaign.name}`,
          description: `To: ${r.email}\nSubject: ${renderedSubject}`,
          completed: true,
          metadata: {
            campaign_id: campaignId,
            audience_tag: tag,
            to: r.email,
            provider_message_id: payload.id ?? null,
            sent_at: new Date().toISOString(),
          },
        })

        sent++
      } else {
        const detail = await res.text().catch(() => '')
        await supabase
          .from('campaign_recipients')
          .update({ status: 'failed', error: `${res.status}: ${detail}`.slice(0, 500) })
          .eq('id', r.id)
        failed++
      }
    } catch (err) {
      await supabase
        .from('campaign_recipients')
        .update({
          status: 'failed',
          error: describeError(err).slice(0, 500),
        })
        .eq('id', r.id)
      failed++
    }

    await sleep(SEND_SPACING_MS)
  }

  const { count: remaining } = await supabase
    .from('campaign_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('campaign_id', campaignId)
    .eq('status', 'pending')
    .in('email', audienceEmails)

  await closeOutIfFinished(supabase, campaignId)

  return {
    ok: true,
    test: false,
    sent,
    skipped,
    failed,
    remaining: remaining ?? 0,
    from,
    replyTo,
    postalAddress,
    // Not an error, but worth seeing: the point of a separate sending
    // subdomain is lost if replies come back to the same domain.
    warning: sharesDomainWithReplyTo(from, replyTo)
      ? 'From and Reply-To are on the same domain, so this campaign is not ' +
        'insulating your main mailbox. Send from a subdomain such as ' +
        'mail.<your-domain> and keep Reply-To on the main one.'
      : undefined,
  }
}
