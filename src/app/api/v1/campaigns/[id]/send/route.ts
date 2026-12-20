import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveAudience } from '@/lib/campaign-audience'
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
 * Sends one batch of a campaign, or a single test copy.
 *
 * POST {}                        -> send the next batch to the audience tag
 * POST {"mode":"test","to":"…"}  -> send one copy, rendered for the first
 *                                   person on the list, to that address
 *
 * Deliberately batch-at-a-time rather than "send the whole list": a young
 * sending domain that fires a hundred cold emails in one burst is how you
 * get filtered, and this CRM uses the same domain for order confirmations.
 * Call this once per batch, spread over days.
 *
 * The audience is resolved from the campaign's tag at send time, not from a
 * list stapled on earlier, so someone tagged (or untagged, or opted out)
 * since the campaign was written is handled correctly. campaign_recipients
 * is the send ledger: a row is written only as a message goes out, which is
 * also what stops anyone being emailed twice by the same campaign.
 *
 * Guards, all of which refuse the send rather than degrade it:
 *  - RESEND_API_KEY must be configured.
 *  - CAMPAIGN_POSTAL_ADDRESS must be set (CAN-SPAM physical address).
 *  - The From address must not be the shared `noreply@` default.
 *  - A real send requires a test to have been sent AND confirmed.
 *  - Every address is checked against email_suppressions immediately
 *    before sending, not when the audience was resolved.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** Spacing between individual sends, in ms. Gentle on the domain reputation. */
const SEND_SPACING_MS = 1200

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Throwaway token for a test send, which has no ledger row to point at. */
function testToken(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params

    const payload = (await request
      .clone()
      .json()
      .catch(() => ({}))) as { mode?: string; to?: string }
    const isTest = payload.mode === 'test'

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

    if (!campaign.audience_tag) {
      return NextResponse.json(
        { error: 'This campaign has no audience tag. Choose who it goes to first.' },
        { status: 409 }
      )
    }

    // The audience is whoever carries the tag right now, scoped to this
    // tenant explicitly: the admin client bypasses RLS, so without this the
    // query would span every organization in the database.
    const audience = await resolveAudience(
      supabase,
      campaign.audience_tag,
      campaign.organization_id
    )

    if (audience.members.length === 0) {
      return NextResponse.json(
        {
          error:
            `Nobody carries the tag "${campaign.audience_tag}" with a deliverable ` +
            `email address. Tag some contacts first.`,
        },
        { status: 409 }
      )
    }

    // ---- Test send: one copy, rendered for the first person on the list ----
    if (isTest) {
      const to = payload.to?.trim()
      if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
        return NextResponse.json(
          { error: 'Give a valid address to send the test to.' },
          { status: 400 }
        )
      }

      const sample = audience.members[0]
      const rendered = renderBody(campaign.body, {
        salutation: sample.first_name,
        lastName: sample.last_name,
        jobTitle: sample.job_title,
        companyName: sample.company_name,
        email: to,
      })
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
          to: [to],
          subject: `[TEST] ${renderBody(campaign.subject, {
            salutation: sample.first_name,
            lastName: sample.last_name,
            jobTitle: sample.job_title,
            companyName: sample.company_name,
            email: to,
          })}`,
          text: buildText(rendered, token),
          html: buildHtml(rendered, token),
        }),
      })

      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        return NextResponse.json(
          { error: `Resend rejected the test (${res.status}): ${detail}`.slice(0, 600) },
          { status: 502 }
        )
      }

      await supabase
        .from('campaigns')
        .update({
          test_sent_at: new Date().toISOString(),
          test_sent_to: to,
          // A new test invalidates an earlier confirmation: the copy may
          // have changed since, so it has to be read and confirmed again.
          test_confirmed_at: null,
        })
        .eq('id', id)

      return NextResponse.json({
        success: true,
        test: true,
        to,
        rendered_for: sample.email,
        warning:
          'Test sent. The subject is prefixed with [TEST] and the unsubscribe ' +
          'link in a test is not live — everything else is exactly what each ' +
          'person will receive.',
      })
    }

    // ---- Real send ----
    if (!campaign.test_confirmed_at) {
      return NextResponse.json(
        {
          error:
            'Send a test first and confirm it looks right. Nothing goes to the ' +
            'list until you have read a copy yourself.',
        },
        { status: 409 }
      )
    }

    // Write a ledger row for everyone on the list who does not have one yet.
    // The unique index on (campaign_id, lower(email)) makes this idempotent,
    // so a re-run cannot double-email anyone.
    const audienceEmails = audience.members.map((m) => m.email)
    const { data: existing, error: existingError } = await supabase
      .from('campaign_recipients')
      .select('email')
      .eq('campaign_id', id)
    if (existingError) throw existingError
    const known = new Set((existing ?? []).map((r) => String(r.email).toLowerCase()))

    const newRows = audience.members
      .filter((m) => !known.has(m.email.toLowerCase()))
      .map((m) => ({
        organization_id: campaign.organization_id,
        campaign_id: id,
        contact_id: m.contact_id,
        email: m.email,
        company_name: m.company_name,
        salutation: m.first_name,
      }))

    if (newRows.length) {
      const { error: insertError } = await supabase
        .from('campaign_recipients')
        .upsert(newRows, { onConflict: 'campaign_id,email', ignoreDuplicates: true })
      if (insertError) throw insertError
    }

    const { data: pending, error: pendingError } = await supabase
      .from('campaign_recipients')
      .select('id, email, salutation, company_name, unsubscribe_token, contact_id')
      .eq('campaign_id', id)
      .eq('status', 'pending')
      // Someone untagged since an earlier batch keeps their pending row but
      // is no longer on the list, so they are not sent to.
      .in('email', audienceEmails)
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
        message: 'Everyone on this list has already been sent to. Campaign marked sent.',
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
            description: `To: ${r.email}\nSubject: ${renderedSubject}`,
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
      .in('email', audienceEmails)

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
