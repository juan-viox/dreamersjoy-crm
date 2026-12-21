'use client'

import { useState, useEffect, useCallback, useMemo } from 'react'
import { createClient } from '@/lib/supabase/client'
import { listAudienceTags, resolveAudience, type Audience } from '@/lib/campaign-audience'
import { IMAGE_MARKERS, MERGE_FIELDS, renderBody } from '@/lib/campaign-email'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import {
  ArrowLeft,
  Loader2,
  Send,
  Save,
  AlertTriangle,
  CheckCircle,
  ChevronLeft,
  ChevronRight,
  Lock,
  CalendarClock,
  X,
} from 'lucide-react'
import { getCurrentOrgId } from '@/lib/current-org'
import type { Campaign, CampaignRecipient } from '@/types'

interface WaveSchedule {
  id: string
  audience_tag: string
  scheduled_at: string
  status: string
  batch_size: number | null
  result: Record<string, number> | null
  error: string | null
}

const SCHEDULE_STATUS_LABEL: Record<string, string> = {
  scheduled: 'Scheduled',
  sending: 'Sending now',
  sent: 'Sent',
  cancelled: 'Cancelled',
  failed: 'Failed',
}

/**
 * `datetime-local` gives a wall-clock string with no zone. Parsing it with
 * `new Date()` reads it in the browser's zone, which is what she means by
 * "9am Tuesday", and toISOString then pins it to a real instant. Storing the
 * instant rather than the wall-clock string is what keeps a wave scheduled
 * across the March DST change from drifting by an hour.
 */
function localInputToIso(value: string): string | null {
  if (!value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

interface SendResult {
  sent: number
  skipped: number
  failed: number
  remaining: number
  warning?: string
}

interface TemplateRow {
  id: string
  name: string
  subject: string
  body: string
}

const STATUS_LABEL: Record<string, string> = {
  pending: 'To go',
  sent: 'Sent',
  failed: 'Failed',
  skipped_suppressed: 'Opted out',
  cancelled: 'Cancelled',
}

export default function CampaignDetailPage() {
  const { id } = useParams<{ id: string }>()
  const supabase = createClient()

  const [campaign, setCampaign] = useState<Campaign | null>(null)
  const [recipients, setRecipients] = useState<CampaignRecipient[]>([])
  const [tags, setTags] = useState<{ tag: string; count: number }[]>([])
  const [templates, setTemplates] = useState<TemplateRow[]>([])
  const [audience, setAudience] = useState<Audience | null>(null)

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [sending, setSending] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<SendResult | null>(null)
  const [previewIndex, setPreviewIndex] = useState(0)

  // Editable fields
  const [name, setName] = useState('')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [fromName, setFromName] = useState('')
  const [fromEmail, setFromEmail] = useState('')
  const [replyTo, setReplyTo] = useState('')
  const [batchSize, setBatchSize] = useState(30)
  const [audienceTag, setAudienceTag] = useState('')
  const [testTo, setTestTo] = useState('')

  // Scheduled waves
  const [schedules, setSchedules] = useState<WaveSchedule[]>([])
  const [scheduleTag, setScheduleTag] = useState('')
  const [scheduleAt, setScheduleAt] = useState('')
  const [schedulingBusy, setSchedulingBusy] = useState(false)

  const load = useCallback(async () => {
    const [cRes, rRes, tplRes, tagList, schedRes] = await Promise.all([
      supabase.from('campaigns').select('*').eq('id', id).maybeSingle(),
      supabase
        .from('campaign_recipients')
        .select('*')
        .eq('campaign_id', id)
        .order('created_at', { ascending: true }),
      supabase.from('email_templates').select('id, name, subject, body').order('name'),
      listAudienceTags(supabase).catch(() => []),
      supabase
        .from('campaign_schedules')
        .select('id, audience_tag, scheduled_at, status, batch_size, result, error')
        .eq('campaign_id', id)
        .order('scheduled_at', { ascending: true }),
    ])

    if (cRes.data) {
      const c = cRes.data as Campaign
      setCampaign(c)
      setName(c.name)
      setSubject(c.subject)
      setBody(c.body)
      setFromName(c.from_name ?? '')
      setFromEmail(c.from_email ?? '')
      setReplyTo(c.reply_to ?? '')
      setBatchSize(c.batch_size ?? 30)
      setAudienceTag(c.audience_tag ?? '')
      if (c.test_sent_to) setTestTo(c.test_sent_to)
    }
    setRecipients((rRes.data ?? []) as CampaignRecipient[])
    setTemplates((tplRes.data ?? []) as TemplateRow[])
    setTags(tagList)
    setSchedules((schedRes.data ?? []) as WaveSchedule[])

    if (!cRes.data?.test_sent_to) {
      const { data: auth } = await supabase.auth.getUser()
      if (auth?.user?.email) setTestTo((v) => v || auth.user!.email!)
    }

    setLoading(false)
  }, [id, supabase])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mount data fetch; load() sets state once the queries resolve
    load()
  }, [load])

  // Recompute the audience whenever the chosen tag changes. Nothing is
  // cleared here, and there is no separate loading flag: the resolved
  // audience carries its own tag, so "still loading" is simply "what we hold
  // does not match what is selected", and a leftover from a previous
  // selection is ignored in render rather than blanked out.
  useEffect(() => {
    let cancelled = false
    if (!audienceTag) return
    resolveAudience(supabase, audienceTag)
      .then((a) => {
        if (cancelled) return
        setAudience(a)
        setPreviewIndex(0)
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
    }
  }, [audienceTag, supabase])

  async function save() {
    setSaving(true)
    setError('')
    const { error: e } = await supabase
      .from('campaigns')
      .update({
        name,
        subject,
        body,
        from_name: fromName || null,
        from_email: fromEmail || null,
        reply_to: replyTo || null,
        batch_size: batchSize,
        audience_tag: audienceTag || null,
      })
      .eq('id', id)
    setSaving(false)
    if (e) setError(e.message)
    else load()
  }

  function applyTemplate(templateId: string) {
    if (!templateId) return
    const tpl = templates.find((t) => t.id === templateId)
    if (!tpl) return
    if (
      (subject.trim() || body.trim().length > 15) &&
      !confirm(`Replace the subject and message with "${tpl.name}"?`)
    )
      return
    setSubject(tpl.subject)
    setBody(tpl.body)
  }

  async function sendTest() {
    const to = testTo.trim()
    if (!to) {
      setError('Enter an address to send the test to.')
      return
    }
    setTesting(true)
    setError('')
    setResult(null)
    try {
      const res = await fetch(`/api/v1/campaigns/${id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'test', to }),
      })
      const payload = await res.json()
      if (!res.ok) setError(payload.error ?? `Test failed (${res.status})`)
      else setResult({ sent: 1, skipped: 0, failed: 0, remaining: 0, warning: payload.warning })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    setTesting(false)
    load()
  }

  async function confirmTest() {
    setError('')
    // .select() matters here. Without it this update reports success when
    // row-level security filtered the row out, because "no rows matched"
    // is not an error — and the button then does nothing at all, with
    // nothing on screen to say why. A super admin from another
    // organization hits exactly that: the select policy lets them read
    // this campaign, the update policy does not let them write it.
    const { data, error: e } = await supabase
      .from('campaigns')
      .update({ test_confirmed_at: new Date().toISOString() })
      .eq('id', id)
      .select('id')

    if (e) {
      setError(e.message)
      return
    }
    if (!data || data.length === 0) {
      setError(
        'Your account can see this campaign but is not allowed to change ' +
          'it, so nothing was saved. Sign in as a user belonging to the ' +
          'organization that owns this campaign and try again.'
      )
      return
    }
    load()
  }

  async function sendBatch() {
    const n = Math.min(batchSize, toGo)
    if (
      !confirm(
        `Send to the next ${n} ${n === 1 ? 'person' : 'people'} on "${audienceTag}"?\n\n` +
          `This sends real email and cannot be undone.`
      )
    )
      return
    setSending(true)
    setError('')
    setResult(null)
    try {
      const res = await fetch(`/api/v1/campaigns/${id}/send`, { method: 'POST' })
      const payload = await res.json()
      if (!res.ok) setError(payload.error ?? `Send failed (${res.status})`)
      else setResult(payload as SendResult)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    setSending(false)
    load()
  }

  async function addSchedule() {
    const iso = localInputToIso(scheduleAt)
    if (!scheduleTag) {
      setError('Choose which wave to schedule.')
      return
    }
    if (!iso) {
      setError('Choose a date and time for this wave.')
      return
    }
    if (new Date(iso).getTime() <= Date.now()) {
      setError('That time is in the past. Pick a time still to come.')
      return
    }

    setSchedulingBusy(true)
    setError('')
    try {
      const orgId = await getCurrentOrgId(supabase)
      const { error: e } = await supabase.from('campaign_schedules').insert({
        organization_id: orgId,
        campaign_id: id,
        audience_tag: scheduleTag,
        scheduled_at: iso,
        // Null means "everyone on this wave", which is what a wave is.
        batch_size: null,
      })
      if (e) {
        // The partial unique index is the thing that stops the same wave
        // being queued twice, so say what it means rather than leak it.
        setError(
          e.code === '23505'
            ? `"${scheduleTag}" is already scheduled on this campaign. Cancel that one first to move it.`
            : e.message
        )
      } else {
        setScheduleAt('')
        setScheduleTag('')
        load()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    setSchedulingBusy(false)
  }

  async function cancelSchedule(scheduleId: string, tag: string) {
    if (!confirm(`Cancel the scheduled send to "${tag}"?`)) return
    setError('')
    const { error: e } = await supabase
      .from('campaign_schedules')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', scheduleId)
    if (e) setError(e.message)
    else load()
  }

  const counts = useMemo(
    () =>
      recipients.reduce<Record<string, number>>((acc, r) => {
        acc[r.status] = (acc[r.status] ?? 0) + 1
        return acc
      }, {}),
    [recipients]
  )

  /**
   * The resolved audience, but only while it still matches the chosen tag —
   * otherwise it is a leftover from the previous selection.
   */
  const current = audience && audience.tag === audienceTag ? audience : null
  const audienceLoading = Boolean(audienceTag) && !current

  /**
   * Addresses this campaign is finished with. A ledger row still sitting at
   * 'pending' is NOT finished — it was written but never went out — so it
   * stays on the to-go list, which is also how the send route treats it.
   */
  const settled = useMemo(
    () =>
      new Set(
        recipients.filter((r) => r.status !== 'pending').map((r) => r.email.toLowerCase())
      ),
    [recipients]
  )

  /** Everyone on the tag who has not been dealt with yet, in send order. */
  const toGoList = useMemo(
    () => (current?.members ?? []).filter((m) => !settled.has(m.email.toLowerCase())),
    [current, settled]
  )
  const toGo = toGoList.length

  if (loading) return <div className="card animate-shimmer h-64" />
  if (!campaign)
    return (
      <div>
        <Link href="/campaigns" className="btn btn-ghost mb-4">
          <ArrowLeft className="w-4 h-4" /> Campaigns
        </Link>
        <p>Campaign not found.</p>
      </div>
    )

  const unsaved =
    name !== campaign.name ||
    subject !== campaign.subject ||
    body !== campaign.body ||
    (fromName || null) !== (campaign.from_name ?? null) ||
    (fromEmail || null) !== (campaign.from_email ?? null) ||
    (replyTo || null) !== (campaign.reply_to ?? null) ||
    batchSize !== (campaign.batch_size ?? 30) ||
    (audienceTag || null) !== (campaign.audience_tag ?? null)

  const testConfirmed = Boolean(campaign.test_confirmed_at)
  const testSent = Boolean(campaign.test_sent_at)

  const previewMember = toGoList[previewIndex] ?? current?.members[0] ?? null
  const previewVars = previewMember
    ? {
        salutation: previewMember.first_name,
        lastName: previewMember.last_name,
        jobTitle: previewMember.job_title,
        companyName: previewMember.company_name,
        email: previewMember.email,
      }
    : null

  const fromLine = `${fromName || 'DreamersJoy Floral Studio'} <${
    fromEmail || 'not set — the default sending address will be used'
  }>`

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <Link href="/campaigns" className="btn btn-ghost">
          <ArrowLeft className="w-4 h-4" /> Campaigns
        </Link>
        <button onClick={save} disabled={saving || !unsaved} className="btn btn-secondary">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          {unsaved ? 'Save changes' : 'Saved'}
        </button>
      </div>

      <div>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full text-2xl font-bold border-0 px-0 focus:ring-0 bg-transparent"
          aria-label="Campaign name"
        />
        <p className="text-sm text-slate-500">
          One message to everyone carrying a tag, with each person&rsquo;s name and company merged
          in.
        </p>
      </div>

      {error && (
        <div className="card flex items-start gap-3 border-l-4 border-red-500">
          <AlertTriangle className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
          <p className="text-sm">{error}</p>
        </div>
      )}

      {result && (
        <div className="card flex items-start gap-3 border-l-4 border-emerald-500">
          <CheckCircle className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
          <div className="text-sm">
            <p>
              Sent {result.sent}. Skipped {result.skipped} who had opted out. Failed{' '}
              {result.failed}. {result.remaining} still to go.
            </p>
            {result.warning && <p className="text-amber-700 mt-1">{result.warning}</p>}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        {/* ---- Composer ---- */}
        <div className="lg:col-span-2 space-y-6">
          <div className="card space-y-4">
            <div>
              <label className="block text-sm font-medium mb-1">Who is this going to</label>
              <select
                value={audienceTag}
                onChange={(e) => setAudienceTag(e.target.value)}
                className="w-full"
              >
                <option value="">Choose a tag…</option>
                {tags.map((t) => (
                  <option key={t.tag} value={t.tag}>
                    {t.tag} ({t.count})
                  </option>
                ))}
              </select>
              <p className="text-xs text-slate-500 mt-2">
                Everyone in Contacts carrying this tag. Tag people in Contacts to add them to a
                send; anyone who has opted out is removed automatically.
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium mb-1">Start from a template</label>
              <select
                defaultValue=""
                onChange={(e) => {
                  applyTemplate(e.target.value)
                  e.currentTarget.value = ''
                }}
                className="w-full"
              >
                <option value="">Write it from scratch</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="card space-y-4">
            <div>
              <label className="block text-sm font-medium mb-1">Subject</label>
              <input
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                className="w-full"
                placeholder="Fresh flowers for your reception area — a studio here in Wyckoff"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">Message</label>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={18}
                className="w-full font-mono text-sm"
              />
              <p className="text-xs text-slate-500 mt-2">
                {MERGE_FIELDS.map((f) => (
                  <code key={f} className="mr-2 px-1 py-0.5 bg-slate-100 rounded">
                    {f}
                  </code>
                ))}
                <br />
                <span className="inline-block mt-2">
                  Capitals and spaces do not matter. {'{{greeting}}'} becomes &ldquo;Hi
                  Sarah,&rdquo; when we know the name and &ldquo;Hello,&rdquo; when we don&rsquo;t.
                  Your studio name, town and an unsubscribe link are added automatically.
                </span>
                <span className="inline-block mt-2">
                  Put{' '}
                  {IMAGE_MARKERS.map((f) => (
                    <code key={f} className="mx-0.5 px-1 py-0.5 bg-slate-100 rounded">
                      {f}
                    </code>
                  ))}{' '}
                  on a line of their own to place the two photographs. Move the line and the
                  photograph moves with it. Leave a marker out and that photograph goes at the
                  top or the bottom instead, so it is never lost.
                </span>
                <span className="inline-block mt-2">
                  To link a word instead of showing a web address, write{' '}
                  <code className="px-1 py-0.5 bg-slate-100 rounded">
                    [Winter Edit](https://dreamersjoystudio.com/winter-edit)
                  </code>{' '}
                  — the words in square brackets are what the reader sees. Addresses must start
                  with https.
                </span>
              </p>
            </div>
          </div>

          <div className="card space-y-4">
            <h2 className="font-semibold">Sending addresses</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium mb-1">From name</label>
                <input
                  value={fromName}
                  onChange={(e) => setFromName(e.target.value)}
                  placeholder="Sarah at DreamersJoy Floral Studio"
                  className="w-full"
                />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">From address</label>
                <input
                  type="email"
                  value={fromEmail}
                  onChange={(e) => setFromEmail(e.target.value)}
                  placeholder="hello@dreamersjoystudio.com"
                  className="w-full"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">
                Replies go to
              </label>
              <input
                type="email"
                value={replyTo}
                onChange={(e) => setReplyTo(e.target.value)}
                placeholder="hello@dreamersjoystudio.com"
                className="w-full md:w-1/2"
              />
            </div>
            <div className="w-48">
              <label className="block text-sm font-medium mb-1">Emails per batch</label>
              <input
                type="number"
                min={1}
                max={200}
                value={batchSize}
                onChange={(e) =>
                  setBatchSize(Math.max(1, Math.min(200, Number(e.target.value) || 1)))
                }
                className="w-full"
              />
              <p className="text-xs text-slate-500 mt-2">
                How many go out each time you press send. Spread the batches over days rather
                than hours.
              </p>
            </div>
          </div>

          {/* ---- Preview ---- */}
          <div className="card">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-semibold">Preview</h2>
              {toGoList.length > 0 && (
                <div className="flex items-center gap-2 text-sm">
                  <button
                    onClick={() => setPreviewIndex((i) => Math.max(0, i - 1))}
                    disabled={previewIndex === 0}
                    className="btn btn-ghost px-2"
                    aria-label="Previous recipient"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  <span className="text-slate-500 tabular-nums">
                    {previewIndex + 1} of {toGoList.length}
                  </span>
                  <button
                    onClick={() =>
                      setPreviewIndex((i) => Math.min(toGoList.length - 1, i + 1))
                    }
                    disabled={previewIndex >= toGoList.length - 1}
                    className="btn btn-ghost px-2"
                    aria-label="Next recipient"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              )}
            </div>

            {!previewVars ? (
              <p className="text-sm text-slate-500">
                Choose a tag above to see what each person will receive.
              </p>
            ) : (
              <div className="space-y-3">
                <div className="text-sm text-slate-500">
                  To: <span className="text-slate-800">{previewVars.email}</span>
                </div>
                <div className="font-semibold">
                  {renderBody(subject, previewVars) || (
                    <span className="italic text-slate-400">No subject yet</span>
                  )}
                </div>
                <div className="whitespace-pre-wrap text-[15px] leading-relaxed border-t border-slate-100 pt-3">
                  {renderBody(body, previewVars)}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ---- Audience panel ---- */}
        <div className="space-y-6">
          <div className="card">
            <div className="text-4xl font-bold tabular-nums">
              {audienceLoading ? <Loader2 className="w-7 h-7 animate-spin" /> : toGo}
            </div>
            <p className="text-sm text-slate-500 mt-1">
              {current
                ? `will receive this, of ${current.tagged} tagged`
                : 'no tag chosen yet'}
            </p>
            {current && current.suppressed > 0 && (
              <p className="text-sm text-slate-500 mt-1">
                {current.suppressed} asked us to stop, skipped
              </p>
            )}
            {counts.sent ? (
              <p className="text-sm text-slate-500 mt-1">
                {counts.sent} already sent on this campaign
              </p>
            ) : null}

            <div className="border-t border-slate-100 mt-4 pt-4 space-y-1 text-sm text-slate-600">
              <div className="break-words">
                From <span className="text-slate-800">{fromLine}</span>
              </div>
              <div className="break-words">
                Replies go to{' '}
                <span className="text-slate-800">
                  {replyTo || 'hello@dreamersjoystudio.com'}
                </span>
              </div>
            </div>
          </div>

          <div className="card space-y-3">
            <div>
              <label className="block text-sm font-medium mb-1">Send the test to</label>
              <input
                type="email"
                value={testTo}
                onChange={(e) => setTestTo(e.target.value)}
                className="w-full"
                placeholder="you@example.com"
              />
            </div>

            <button
              onClick={sendTest}
              disabled={testing || unsaved || !subject.trim() || !previewVars}
              className="btn btn-secondary w-full justify-center"
              title={
                unsaved
                  ? 'Save your changes first'
                  : !subject.trim()
                    ? 'Add a subject line first'
                    : !previewVars
                      ? 'Choose a tag first'
                      : undefined
              }
            >
              {testing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Send className="w-4 h-4" />
              )}
              Send a test to 1
            </button>

            {testSent && !testConfirmed && (
              <button onClick={confirmTest} className="btn btn-primary w-full justify-center">
                <CheckCircle className="w-4 h-4" /> It looks right — unlock sending
              </button>
            )}

            <button
              onClick={sendBatch}
              disabled={sending || unsaved || toGo === 0 || !subject.trim() || !testConfirmed}
              className="btn btn-primary w-full justify-center"
              title={
                !testConfirmed
                  ? 'Send the test first and confirm it looks right'
                  : unsaved
                    ? 'Save your changes first'
                    : toGo === 0
                      ? 'Nobody left to send to'
                      : undefined
              }
            >
              {sending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : testConfirmed ? (
                <Send className="w-4 h-4" />
              ) : (
                <Lock className="w-4 h-4" />
              )}
              Send to next {Math.min(batchSize, toGo)}
            </button>

            <p className="text-xs text-slate-500">
              {testConfirmed
                ? `Sending is unlocked. Each press sends up to ${batchSize}.`
                : 'Send the test first and read it. This unlocks once you confirm it looks right.'}
            </p>
          </div>

          {/* ---- Schedule waves ---- */}
          <div className="card space-y-3">
            <h2 className="font-semibold flex items-center gap-2">
              <CalendarClock className="w-4 h-4" /> Schedule waves
            </h2>
            <p className="text-xs text-slate-500">
              Queue each wave for a date and time and it goes out on its own. Set them all up
              in one sitting — nothing sends until you have confirmed the test.
            </p>

            {schedules.length > 0 && (
              <ul className="space-y-2">
                {schedules.map((s) => {
                  const pending = s.status === 'scheduled' || s.status === 'sending'
                  // A note on a wave that is still queued is the cron saying
                  // why it could not go out yet and will try again — not a
                  // failure. Colouring it like one would send someone hunting
                  // for a broken thing when all it needs is the unlock button.
                  const waiting = s.status === 'scheduled' && !!s.error
                  return (
                    <li
                      key={s.id}
                      className="flex items-start justify-between gap-2 text-sm border border-slate-200 rounded-lg px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="font-medium truncate">{s.audience_tag}</div>
                        <div className="text-xs text-slate-500">
                          {formatWhen(s.scheduled_at)}
                          {' · '}
                          {SCHEDULE_STATUS_LABEL[s.status] ?? s.status}
                          {s.result?.sent != null && ` · ${s.result.sent} sent`}
                        </div>
                        {s.error && (
                          <div
                            className={`text-xs mt-1 break-words ${
                              waiting ? 'text-amber-700' : 'text-red-600'
                            }`}
                          >
                            {waiting ? `Waiting — ${s.error}` : s.error}
                          </div>
                        )}
                      </div>
                      {pending && (
                        <button
                          onClick={() => cancelSchedule(s.id, s.audience_tag)}
                          className="btn btn-ghost btn-sm shrink-0"
                          title="Cancel this scheduled send"
                          aria-label={`Cancel scheduled send to ${s.audience_tag}`}
                        >
                          <X className="w-4 h-4" />
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}

            <div className="space-y-2">
              <label className="block">
                <span className="text-xs text-slate-600">Wave</span>
                <select
                  value={scheduleTag}
                  onChange={(e) => setScheduleTag(e.target.value)}
                  className="input w-full"
                >
                  <option value="">Choose a tag…</option>
                  {tags.map((t) => (
                    <option key={t.tag} value={t.tag}>
                      {t.tag} ({t.count})
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="text-xs text-slate-600">Date and time</span>
                <input
                  type="datetime-local"
                  value={scheduleAt}
                  onChange={(e) => setScheduleAt(e.target.value)}
                  className="input w-full"
                />
              </label>

              <button
                onClick={addSchedule}
                disabled={schedulingBusy || !scheduleTag || !scheduleAt}
                className="btn btn-secondary w-full justify-center"
              >
                {schedulingBusy ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <CalendarClock className="w-4 h-4" />
                )}
                Schedule this wave
              </button>
            </div>

            {!testConfirmed && schedules.some((s) => s.status === 'scheduled') && (
              <p className="text-xs text-amber-700 flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                Waves are queued but sending is still locked. Send the test and confirm it, or
                these will fail when their time comes.
              </p>
            )}
          </div>

          {recipients.length > 0 && (
            <div className="card">
              <h2 className="font-semibold mb-3">Already sent</h2>
              <div className="flex flex-wrap gap-2 text-sm">
                {Object.entries(STATUS_LABEL).map(([k, label]) =>
                  counts[k] ? (
                    <span key={k} className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                      {label}: {counts[k]}
                    </span>
                  ) : null
                )}
              </div>
              {counts.failed ? (
                <ul className="mt-3 space-y-1 text-xs text-red-600">
                  {recipients
                    .filter((r) => r.status === 'failed')
                    .slice(0, 10)
                    .map((r) => (
                      <li key={r.id} className="truncate" title={r.error ?? ''}>
                        {r.email}: {r.error}
                      </li>
                    ))}
                </ul>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
