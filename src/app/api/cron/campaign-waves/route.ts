import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { runCampaignSend } from '@/lib/campaign-send'
import { describeError } from '@/lib/describe-error'

/**
 * Fires scheduled campaign waves that have come due.
 *
 * Vercel Cron calls this on a schedule (see vercel.json) with
 * `Authorization: Bearer $CRON_SECRET`. Without CRON_SECRET configured the
 * route refuses every request: an unauthenticated endpoint that sends mail
 * to a cold list is not something to leave open, so this fails closed.
 *
 * One wave per tick, deliberately. Waves are days apart in practice, the
 * tick is frequent, and sending one at a time keeps a slow run from
 * starving the next or blowing the function's time budget.
 *
 * A run that is cut short mid-wave is safe: every message is marked sent
 * in `campaign_recipients` as it goes out, so the row stays 'sending' and
 * the next tick picks up exactly where this one stopped. Nobody is sent to
 * twice, and nobody is skipped.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 300

/**
 * How long a wave keeps waiting for a fixable problem to clear before it
 * gives up and marks itself failed.
 *
 * It has to be bounded. A wave that retries forever is as silent as one
 * that fails without saying so: it would sit on the page reading
 * "scheduled" months after its date, and nobody would notice. A day is
 * long enough to cover an evening's delay or a morning's — somebody
 * reading the test copy over breakfast rather than the night before — and
 * short enough that a wave which never cleared is still obviously
 * connected to the day it was meant to go out.
 */
const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000

interface ScheduleRow {
  id: string
  campaign_id: string
  audience_tag: string
  batch_size: number | null
  scheduled_at: string
  status: string
}

async function handle(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret) {
    return NextResponse.json(
      {
        error:
          'CRON_SECRET is not configured. Scheduled waves are disabled until ' +
          'it is set in the project environment.',
      },
      { status: 503 }
    )
  }

  const auth = request.headers.get('authorization')
  if (auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabase = createAdminClient()
  const now = new Date().toISOString()

  const { data: due, error: dueError } = await supabase
    .from('campaign_schedules')
    .select('id, campaign_id, audience_tag, batch_size, scheduled_at, status')
    .in('status', ['scheduled', 'sending'])
    .lte('scheduled_at', now)
    .order('scheduled_at', { ascending: true })
    .limit(1)

  if (dueError) {
    return NextResponse.json({ error: dueError.message }, { status: 500 })
  }

  if (!due || due.length === 0) {
    return NextResponse.json({ ok: true, fired: 0, message: 'Nothing due.' })
  }

  const schedule = due[0] as ScheduleRow

  await supabase
    .from('campaign_schedules')
    .update({
      status: 'sending',
      started_at: now,
      updated_at: now,
    })
    .eq('id', schedule.id)

  try {
    const outcome = await runCampaignSend({
      campaignId: schedule.campaign_id,
      mode: 'live',
      audienceTag: schedule.audience_tag,
      batchSize: schedule.batch_size,
    })

    if (!outcome.ok) {
      // A wave that is merely not ready yet must not be written off. The
      // commonest case by far is that sending is still locked because
      // nobody has read the test copy yet — a state that ends the moment
      // somebody clicks a button. Giving up on it would mean the wave
      // never goes out and nothing says so, which is the worst of the
      // three possible outcomes: worse than sending late, and much worse
      // than failing loudly.
      const waitedFor = Date.now() - new Date(schedule.scheduled_at).getTime()
      const stillWorthWaiting = outcome.retryable && waitedFor < RETRY_WINDOW_MS

      if (stillWorthWaiting) {
        // Back to 'scheduled', because that is the truth: this wave is not
        // sending. Leaving it on 'sending' would retry just the same but
        // would read, to anyone looking at the page, as though it were
        // already going out.
        await supabase
          .from('campaign_schedules')
          .update({
            status: 'scheduled',
            started_at: null,
            error: outcome.error.slice(0, 1000),
            updated_at: new Date().toISOString(),
          })
          .eq('id', schedule.id)

        return NextResponse.json({
          ok: true,
          fired: 0,
          waiting: true,
          schedule_id: schedule.id,
          audience_tag: schedule.audience_tag,
          reason: outcome.error,
          retry_until: new Date(
            new Date(schedule.scheduled_at).getTime() + RETRY_WINDOW_MS
          ).toISOString(),
        })
      }

      await supabase
        .from('campaign_schedules')
        .update({
          status: 'failed',
          error: (outcome.retryable
            ? `Gave up after waiting ${Math.round(RETRY_WINDOW_MS / 3_600_000)} ` +
              `hours for this to clear: ${outcome.error}`
            : outcome.error
          ).slice(0, 1000),
          updated_at: new Date().toISOString(),
        })
        .eq('id', schedule.id)

      return NextResponse.json({
        ok: false,
        schedule_id: schedule.id,
        audience_tag: schedule.audience_tag,
        error: outcome.error,
        gave_up_waiting: outcome.retryable,
      })
    }

    if (outcome.test) {
      // Not reachable — scheduled runs are always live sends — but the
      // union makes TypeScript ask, and silently ignoring it would be worse.
      return NextResponse.json({ ok: true, fired: 0, message: 'Unexpected test outcome.' })
    }

    const finished = outcome.remaining === 0
    await supabase
      .from('campaign_schedules')
      .update({
        status: finished ? 'sent' : 'sending',
        sent_at: finished ? new Date().toISOString() : null,
        result: {
          sent: outcome.sent,
          skipped: outcome.skipped,
          failed: outcome.failed,
          remaining: outcome.remaining,
        },
        error: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', schedule.id)

    return NextResponse.json({
      ok: true,
      fired: 1,
      schedule_id: schedule.id,
      audience_tag: schedule.audience_tag,
      sent: outcome.sent,
      skipped: outcome.skipped,
      failed: outcome.failed,
      remaining: outcome.remaining,
      finished,
    })
  } catch (err) {
    const message = describeError(err)
    await supabase
      .from('campaign_schedules')
      .update({
        status: 'failed',
        error: message.slice(0, 1000),
        updated_at: new Date().toISOString(),
      })
      .eq('id', schedule.id)

    return NextResponse.json({ ok: false, error: message }, { status: 500 })
  }
}

// Vercel Cron issues GET. POST is accepted too so the schedule can be
// kicked by hand with curl when testing.
export const GET = handle
export const POST = handle
