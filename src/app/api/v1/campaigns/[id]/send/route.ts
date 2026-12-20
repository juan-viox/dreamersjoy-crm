import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  MissingPostalAddressError,
  buildHtml,
  buildText,
  getPostalAddress,
  listUnsubscribeHeaders,
  renderBody,
  resolveFrom,
  sharesDomainWithReplyTo,
} from '@/lib/campaign-email'

/**
 * Sends one batch of a campaign.
 *
 * Deliberately batch-at-a-time rather than "send the whole list": a young
 * sending domain that fires a hundred cold emails in one burst is how you
 * get filtered, and this CRM uses the same domain for order confirmations.
 * Call this once per batch, spread over days.
 *
 * Guards, all of which refuse the send rather than degrade it:
 *  - RESEND_API_KEY must be configured.
 *  - CAMPAIGN_POSTAL_ADDRESS must be set (CAN-SPAM physical address).
 *  - The From address must not be the shared `noreply@` default.
 *  - Every address is checked against email_suppressions immediately
 *    before sending, not when the recipient list was built.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** Spacing between individual sends, in ms. Gentle on the domain reputation. */
const SEND_SPACING_MS = 1200

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params

    const resendKey = process.env.RESEND_API_KEY
    if (!resendKey) {
      return NextResponse.json(
        { error: 'RESEND_API_KEY is not configured — cannot send a campaign.' },
        { status: 503 }
      )
    }

    let postalAddress: string
    try {
      postalAddress = getPostalAddress()
    } catch (err) {
      if (err instanceof MissingPostalAddressError) {
        return NextResponse.json({ error: err.message }, { status: 503 })
      }
      throw err
    }

    const supabase = createAdminClient()

    const { data: campaign, error: campaignError } = await supabase
      .from('campaigns')
      .select('*')
      .eq('id', id)
      .maybeSingle()

    if (campaignError) throw campaignError
    if (!campaign) {
      return NextResponse.json({ error: 'Campaign not found' }, { status: 404 })
    }
    if (campaign.status === 'cancelled') {
      return NextResponse.json({ error: 'Campaign is cancelled' }, { status: 409 })
    }

    const { from, replyTo } = resolveFrom(
      campaign.from_name,
      campaign.from_email,
      campaign.reply_to
    )
    if (/noreply@|no-reply@/i.test(from)) {
      return NextResponse.json(
        {
          error:
            'Campaign would send from a no-reply address. Set RESEND_FROM_EMAIL ' +
            '(or the campaign From address) to a real, monitored mailbox on a ' +
            'domain verified in Resend before sending.',
        },
        { status: 503 }
      )
    }

    const batchSize: number = campaign.batch_size ?? 20

    const { data: pending, error: pendingError } = await supabase
      .from('campaign_recipients')
      .select('id, email, salutation, company_name, unsubscribe_token, contact_id')
      .eq('campaign_id', id)
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(batchSize)

    if (pendingError) throw pendingError

    if (!pending || pending.length === 0) {
      await supabase
        .from('campaigns')
        .update({ status: 'sent', completed_at: new Date().toISOString() })
        .eq('id', id)
      return NextResponse.json({
        success: true,
        sent: 0,
        skipped: 0,
        failed: 0,
        remaining: 0,
        message: 'No recipients left to send. Campaign marked sent.',
      })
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
      .eq('id', id)

    let sent = 0
    let skipped = 0
    let failed = 0

    for (const r of pending) {
      if (suppressedSet.has(r.email.toLowerCase())) {
        await supabase
          .from('campaign_recipients')
          .update({ status: 'skipped_suppressed' })
          .eq('id', r.id)
        skipped++
        continue
      }

      const rendered = renderBody(campaign.body, {
        salutation: r.salutation,
        companyName: r.company_name,
        email: r.email,
      })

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
            subject: campaign.subject,
            text: buildText(rendered, r.unsubscribe_token),
            html: buildHtml(rendered, r.unsubscribe_token),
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
            description: `To: ${r.email}\nSubject: ${campaign.subject}`,
            completed: true,
            metadata: {
              campaign_id: id,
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
            error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          })
          .eq('id', r.id)
        failed++
      }

      await sleep(SEND_SPACING_MS)
    }

    const { count: remaining } = await supabase
      .from('campaign_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('campaign_id', id)
      .eq('status', 'pending')

    if (!remaining) {
      await supabase
        .from('campaigns')
        .update({ status: 'sent', completed_at: new Date().toISOString() })
        .eq('id', id)
    }

    return NextResponse.json({
      success: true,
      sent,
      skipped,
      failed,
      remaining: remaining ?? 0,
      postal_address_used: postalAddress,
      from,
      reply_to: replyTo,
      // Not an error, but worth seeing: the point of a separate sending
      // subdomain is lost if replies come back to the same domain.
      warning: sharesDomainWithReplyTo(from, replyTo)
        ? 'From and Reply-To are on the same domain, so this campaign is not ' +
          'insulating your main mailbox. Send from a subdomain such as ' +
          'mail.<your-domain> and keep Reply-To on the main one.'
        : undefined,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    )
  }
}
