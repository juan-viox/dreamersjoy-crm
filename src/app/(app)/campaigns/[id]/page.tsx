'use client'

import { useState, useEffect, useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { getCurrentOrgId } from '@/lib/current-org'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { ArrowLeft, Loader2, Send, Save, UserPlus, AlertTriangle, CheckCircle } from 'lucide-react'
import type { Campaign, CampaignRecipient, Contact } from '@/types'

interface SendResult {
  sent: number
  skipped: number
  failed: number
  remaining: number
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
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<SendResult | null>(null)
  const [adding, setAdding] = useState(false)

  // Editable fields
  const [name, setName] = useState('')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [fromName, setFromName] = useState('')
  const [fromEmail, setFromEmail] = useState('')
  const [replyTo, setReplyTo] = useState('')
  const [batchSize, setBatchSize] = useState(20)

  const load = useCallback(async () => {
    const [cRes, rRes] = await Promise.all([
      supabase.from('campaigns').select('*').eq('id', id).maybeSingle(),
      supabase
        .from('campaign_recipients')
        .select('*')
        .eq('campaign_id', id)
        .order('created_at', { ascending: true }),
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
      setBatchSize(c.batch_size ?? 20)
    }
    setRecipients((rRes.data ?? []) as CampaignRecipient[])
    setLoading(false)
  }, [id, supabase])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mount data fetch; load() sets state once the query resolves
    load()
  }, [load])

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
      })
      .eq('id', id)
    setSaving(false)
    if (e) setError(e.message)
    else load()
  }

  /**
   * Pulls contacts into this campaign. Anyone already on the campaign is left
   * alone (the unique index on campaign_id + email handles the rest), and
   * contacts without an email address are skipped.
   */
  async function addContacts() {
    setAdding(true)
    setError('')
    const { data: contacts, error: cErr } = await supabase
      .from('contacts')
      .select('id, first_name, last_name, email, company:companies(name)')
      .not('email', 'is', null)

    if (cErr) {
      setAdding(false)
      setError(cErr.message)
      return
    }

    let orgId: string
    try {
      orgId = await getCurrentOrgId(supabase)
    } catch (e) {
      setAdding(false)
      setError(e instanceof Error ? e.message : 'Could not resolve your organization.')
      return
    }

    const existing = new Set(recipients.map((r) => r.email.toLowerCase()))
    const rows = (contacts ?? [])
      .filter((c) => c.email && !existing.has(String(c.email).toLowerCase()))
      .map((c) => {
        const contact = c as unknown as Contact & { company?: { name?: string } | null }
        return {
          organization_id: orgId,
          campaign_id: id,
          contact_id: contact.id,
          email: String(contact.email),
          company_name: contact.company?.name ?? null,
          salutation: contact.first_name || null,
        }
      })

    if (rows.length === 0) {
      setAdding(false)
      setError('No new contacts with an email address to add.')
      return
    }

    const { error: insErr } = await supabase.from('campaign_recipients').insert(rows)
    setAdding(false)
    if (insErr) setError(insErr.message)
    else load()
  }

  async function sendBatch() {
    if (
      !confirm(
        `Send the next batch of up to ${batchSize} emails?\n\nThis sends real email and cannot be undone.`
      )
    )
      return
    setSending(true)
    setError('')
    setResult(null)
    try {
      const res = await fetch(`/api/v1/campaigns/${id}/send`, { method: 'POST' })
      const payload = await res.json()
      if (!res.ok) {
        setError(payload.error ?? `Send failed (${res.status})`)
      } else {
        setResult(payload as SendResult)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    setSending(false)
    load()
  }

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

  const counts = recipients.reduce<Record<string, number>>((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1
    return acc
  }, {})
  const pending = counts.pending ?? 0
  const unsaved =
    name !== campaign.name ||
    subject !== campaign.subject ||
    body !== campaign.body ||
    (fromName || null) !== (campaign.from_name ?? null) ||
    (fromEmail || null) !== (campaign.from_email ?? null) ||
    (replyTo || null) !== (campaign.reply_to ?? null) ||
    batchSize !== (campaign.batch_size ?? 20)

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <Link href="/campaigns" className="btn btn-ghost">
          <ArrowLeft className="w-4 h-4" /> Campaigns
        </Link>
        <div className="flex items-center gap-3">
          <button onClick={save} disabled={saving || !unsaved} className="btn btn-secondary">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            {unsaved ? 'Save changes' : 'Saved'}
          </button>
          <button
            onClick={sendBatch}
            disabled={sending || pending === 0 || unsaved || !subject.trim()}
            className="btn btn-primary"
            title={
              unsaved
                ? 'Save your changes first'
                : !subject.trim()
                  ? 'Add a subject line first'
                  : pending === 0
                    ? 'No recipients left to send'
                    : undefined
            }
          >
            {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            Send next {Math.min(batchSize, pending)}
          </button>
        </div>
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
          <p className="text-sm">
            Sent {result.sent}. Skipped {result.skipped} who had opted out. Failed {result.failed}.{' '}
            {result.remaining} still to go.
          </p>
        </div>
      )}

      <div className="card space-y-4">
        <div>
          <label className="block text-sm font-medium mb-1">Campaign name</label>
          <input value={name} onChange={(e) => setName(e.target.value)} className="w-full" />
        </div>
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
            <label className="block text-sm font-medium mb-1">
              From address — use the sending subdomain
            </label>
            <input
              type="email"
              value={fromEmail}
              onChange={(e) => setFromEmail(e.target.value)}
              placeholder="studio@mail.dreamersjoystudio.com"
              className="w-full"
            />
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1">
            Reply-To — where answers should land
          </label>
          <input
            type="email"
            value={replyTo}
            onChange={(e) => setReplyTo(e.target.value)}
            placeholder="hello@dreamersjoystudio.com"
            className="w-full md:w-1/2"
          />
          <p className="text-xs text-slate-500 mt-2">
            Keep these on two different domains. A mailbox gets filtered because of the domain
            that <em>sends</em> the mail, so campaigns go out from the subdomain while replies
            come back to your real inbox, which stays clean.
          </p>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1">Subject</label>
          <input
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className="w-full"
            placeholder="Fresh flowers for your reception desk, from a studio down the road"
          />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1">
            Message —{' '}
            <span className="font-normal text-slate-500">
              {'{{greeting}}'} becomes &ldquo;Hi Sarah,&rdquo; when we know the name and
              &ldquo;Hello,&rdquo; when we don&rsquo;t. {'{{company}}'} is the business name.
            </span>
          </label>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={16}
            className="w-full font-mono text-sm"
          />
          <p className="text-xs text-slate-500 mt-2">
            Your studio name, postal address and an unsubscribe link are added to the bottom of
            every message automatically. You don&rsquo;t need to write them here, and they
            can&rsquo;t be removed.
          </p>
        </div>
        <div className="w-48">
          <label className="block text-sm font-medium mb-1">Emails per batch</label>
          <input
            type="number"
            min={1}
            max={200}
            value={batchSize}
            onChange={(e) => setBatchSize(Math.max(1, Math.min(200, Number(e.target.value) || 1)))}
            className="w-full"
          />
        </div>
      </div>

      <div className="card">
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold">Recipients ({recipients.length})</h2>
          <button onClick={addContacts} disabled={adding} className="btn btn-secondary">
            {adding ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <UserPlus className="w-4 h-4" />
            )}
            Add all contacts with an email
          </button>
        </div>

        <div className="flex flex-wrap gap-3 mb-4 text-sm">
          {Object.entries(STATUS_LABEL).map(([k, label]) =>
            counts[k] ? (
              <span key={k} className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                {label}: {counts[k]}
              </span>
            ) : null
          )}
        </div>

        {recipients.length === 0 ? (
          <p className="text-sm text-slate-500">
            No recipients yet. Import your prospect list into Contacts, then add them here.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-2 pr-4 font-medium">Business</th>
                  <th className="py-2 pr-4 font-medium">Email</th>
                  <th className="py-2 pr-4 font-medium">Greeting</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {recipients.map((r) => (
                  <tr key={r.id} className="border-t border-slate-100">
                    <td className="py-2 pr-4">{r.company_name ?? '—'}</td>
                    <td className="py-2 pr-4">{r.email}</td>
                    <td className="py-2 pr-4">
                      {r.salutation ? `Hi ${r.salutation},` : 'Hello,'}
                    </td>
                    <td className="py-2 pr-4">
                      {STATUS_LABEL[r.status] ?? r.status}
                      {r.error && (
                        <span className="block text-xs text-red-600 max-w-xs truncate" title={r.error}>
                          {r.error}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
