import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import crmConfig from '@/crm.config'

/**
 * Public, unauthenticated opt-out endpoint.
 *
 * GET  — the "Unsubscribe" link in the email footer. Acts immediately and
 *        shows a confirmation page, because a recipient who clicks
 *        unsubscribe should be done in one click.
 * POST — RFC 8058 one-click unsubscribe. Gmail and Yahoo POST here directly
 *        from their own UI; the response body is never shown to anyone.
 *
 * Both are idempotent: unsubscribing an already-suppressed address succeeds.
 *
 * NOTE: an email client that prefetches links can trigger the GET without
 * the recipient clicking. That fails safe — the address is suppressed and we
 * simply stop emailing someone who may not have asked to be removed. The
 * opposite failure (still emailing someone who did ask) is the one that
 * earns spam complaints, so the trade is deliberate. Suppressions are
 * visible in the CRM and can be removed by hand.
 */

export const dynamic = 'force-dynamic'

function page(title: string, message: string, status = 200) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="robots" content="noindex"/>
<title>${title}</title></head>
<body style="margin:0;background:#fafaf8;font-family:Helvetica,Arial,sans-serif;color:#1a1a2e;">
<div style="max-width:460px;margin:12vh auto;padding:0 24px;text-align:center;">
<h1 style="font-family:Georgia,serif;font-weight:400;font-size:26px;margin:0 0 14px;">${title}</h1>
<p style="line-height:1.6;color:#55514b;margin:0 0 24px;">${message}</p>
<p style="font-size:13px;color:#8a857e;margin:0;">${crmConfig.name}</p>
</div></body></html>`
  return new NextResponse(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function suppress(token: string): Promise<'ok' | 'not_found' | 'error'> {
  const supabase = createAdminClient()

  const { data: recipient, error: lookupError } = await supabase
    .from('campaign_recipients')
    .select('id, email, campaign_id, organization_id, contact_id')
    .eq('unsubscribe_token', token)
    .maybeSingle()

  if (lookupError) {
    console.error('unsubscribe lookup failed:', lookupError)
    return 'error'
  }
  if (!recipient) return 'not_found'

  const { error: insertError } = await supabase.from('email_suppressions').upsert(
    {
      organization_id: recipient.organization_id,
      email: recipient.email.toLowerCase(),
      reason: 'unsubscribed',
      source_campaign_id: recipient.campaign_id,
    },
    // Suppression is unique per (organization_id, email_lower) -- the list
    // is per tenant, so one tenant's opt-out must not silently swallow
    // another's. email_lower is a stored generated column holding
    // lower(email); the conflict target has to name a real column, because
    // PostgREST cannot express ON CONFLICT (lower(email)).
    { onConflict: 'organization_id,email_lower', ignoreDuplicates: true }
  )

  if (insertError) {
    console.error('unsubscribe insert failed:', insertError)
    return 'error'
  }

  // Best-effort audit trail; never fail the opt-out because logging failed.
  // Logged with contact_id null, because the contact row is about to go and
  // the FK would null it anyway.
  await supabase
    .from('activities')
    .insert({
      organization_id: recipient.organization_id,
      contact_id: null,
      type: 'email',
      title: 'Unsubscribed from email',
      description:
        `${recipient.email} opted out of marketing email and was removed ` +
        `from Contacts. The opt-out record remains, so they will not be ` +
        `emailed again even if the address is re-imported.`,
      completed: true,
      metadata: { email: recipient.email, campaign_id: recipient.campaign_id },
    })
    .then(
      () => undefined,
      (e: unknown) => console.error('unsubscribe activity log failed:', e)
    )

  // Remove them from Contacts outright. Someone who asked to be left alone
  // should not keep turning up in a call list or a future tag.
  //
  // What survives: the suppression row above (which is what stops them ever
  // being emailed again, re-import or not) and the campaign_recipients
  // ledger, which keeps email, company and salutation denormalised and has
  // contact_id ON DELETE SET NULL. So there is still a record of what was
  // sent and that they opted out — only the CRM contact card goes.
  if (recipient.contact_id) {
    const { error: deleteError } = await supabase
      .from('contacts')
      .delete()
      .eq('id', recipient.contact_id)
      .eq('organization_id', recipient.organization_id)
    if (deleteError) {
      // Not fatal: the suppression is already in place, which is the part
      // that legally matters. Leaving the contact behind is untidy, not
      // dangerous, so the opt-out still reports success.
      console.error('unsubscribe contact delete failed:', deleteError)
    }
  }

  return 'ok'
}

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get('t')?.trim()
  if (!token) return page('Link not recognised', 'This unsubscribe link is incomplete.', 400)

  const result = await suppress(token)
  if (result === 'not_found') {
    return page(
      'Link not recognised',
      'We could not match this link to a mailing. You may already have been removed.',
      404
    )
  }
  if (result === 'error') {
    return page(
      'Something went wrong',
      `We could not process that just now. Please reply to the email and we will remove you by hand.`,
      500
    )
  }
  return page(
    'You have been unsubscribed',
    'You will not receive further marketing email from us. Replies to a message you have already received will still reach us.'
  )
}

export async function POST(request: Request) {
  // Gmail/Yahoo one-click: the token may arrive in the query string.
  let token = new URL(request.url).searchParams.get('t')?.trim() ?? ''

  if (!token) {
    // Some clients post the List-Unsubscribe=One-Click form body instead.
    const body = await request.text().catch(() => '')
    token = new URLSearchParams(body).get('t')?.trim() ?? ''
  }

  if (!token) return NextResponse.json({ error: 'Missing token' }, { status: 400 })

  const result = await suppress(token)
  if (result === 'error') {
    return NextResponse.json({ error: 'Could not process unsubscribe' }, { status: 500 })
  }
  // Treat an unknown token as success: a bulk sender must not leak which
  // tokens are real, and the recipient's intent is satisfied either way.
  return NextResponse.json({ success: true })
}
