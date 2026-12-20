import { NextResponse } from 'next/server'
import { runCampaignSend } from '@/lib/campaign-send'

/**
 * Sends one batch of a campaign, or a single test copy, on demand.
 *
 * POST {}                        -> send the next batch to the audience tag
 * POST {"mode":"test","to":"…"}  -> send one copy, rendered for the first
 *                                   person on the list, to that address
 *
 * The work itself lives in `runCampaignSend` so that this route and the
 * scheduled-wave cron cannot drift apart: the test-first gate, the
 * suppression check and the send ledger are enforced in one place.
 */

export const dynamic = 'force-dynamic'
// A wave of ~37 at 1.2s spacing plus Resend's own latency runs past 60s.
// If the platform caps this lower, the ledger makes a cut-short run safe:
// whoever was already sent is marked sent, and the rest stay pending.
export const maxDuration = 300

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

    const outcome = await runCampaignSend({
      campaignId: id,
      mode: payload.mode === 'test' ? 'test' : 'live',
      to: payload.to,
    })

    if (!outcome.ok) {
      return NextResponse.json({ error: outcome.error }, { status: outcome.status })
    }

    if (outcome.test) {
      return NextResponse.json({
        success: true,
        test: true,
        to: outcome.to,
        rendered_for: outcome.renderedFor,
        warning: outcome.warning,
      })
    }

    return NextResponse.json({
      success: true,
      sent: outcome.sent,
      skipped: outcome.skipped,
      failed: outcome.failed,
      remaining: outcome.remaining,
      postal_address_used: outcome.postalAddress,
      from: outcome.from,
      reply_to: outcome.replyTo,
      message: outcome.message,
      warning: outcome.warning,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    )
  }
}
