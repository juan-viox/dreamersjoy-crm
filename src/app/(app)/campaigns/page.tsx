'use client'

import { useState, useEffect, useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { getCurrentOrgId } from '@/lib/current-org'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Megaphone, Plus, Loader2, ShieldX } from 'lucide-react'
import EmptyState from '@/components/shared/EmptyState'
import type { Campaign } from '@/types'

interface CampaignRow extends Campaign {
  total: number
  sent: number
  pending: number
}

const STATUS_STYLES: Record<string, string> = {
  draft: 'bg-slate-100 text-slate-700',
  sending: 'bg-amber-100 text-amber-800',
  paused: 'bg-amber-100 text-amber-800',
  sent: 'bg-emerald-100 text-emerald-800',
  cancelled: 'bg-slate-100 text-slate-500',
}

export default function CampaignsPage() {
  const [rows, setRows] = useState<CampaignRow[]>([])
  const [suppressedCount, setSuppressedCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [showNew, setShowNew] = useState(false)
  const supabase = createClient()
  const router = useRouter()

  const load = useCallback(async () => {
    const [campaignsRes, recipientsRes, suppressionsRes] = await Promise.all([
      supabase.from('campaigns').select('*').order('created_at', { ascending: false }),
      supabase.from('campaign_recipients').select('campaign_id, status'),
      supabase.from('email_suppressions').select('id', { count: 'exact', head: true }),
    ])

    const counts = new Map<string, { total: number; sent: number; pending: number }>()
    for (const r of recipientsRes.data ?? []) {
      const c = counts.get(r.campaign_id) ?? { total: 0, sent: 0, pending: 0 }
      c.total++
      if (r.status === 'sent') c.sent++
      if (r.status === 'pending') c.pending++
      counts.set(r.campaign_id, c)
    }

    setRows(
      (campaignsRes.data ?? []).map((c: Campaign) => ({
        ...c,
        ...(counts.get(c.id) ?? { total: 0, sent: 0, pending: 0 }),
      }))
    )
    setSuppressedCount(suppressionsRes.count ?? 0)
    setLoading(false)
  }, [supabase])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mount data fetch; load() sets state once the query resolves
    load()
  }, [load])

  async function createCampaign() {
    if (!newName.trim()) return
    setCreating(true)
    let orgId: string
    try {
      orgId = await getCurrentOrgId(supabase)
    } catch (e) {
      setCreating(false)
      alert(e instanceof Error ? e.message : 'Could not resolve your organization.')
      return
    }
    const { data, error } = await supabase
      .from('campaigns')
      .insert({
        organization_id: orgId,
        name: newName.trim(),
        subject: '',
        body: '{{greeting}}\n\n',
        status: 'draft',
      })
      .select('id')
      .single()
    setCreating(false)
    if (error) {
      alert(`Could not create campaign: ${error.message}`)
      return
    }
    router.push(`/campaigns/${data.id}`)
  }

  if (loading) {
    return (
      <div>
        <h1 className="text-2xl font-bold mb-6">Campaigns</h1>
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="card animate-shimmer h-20" />
          ))}
        </div>
      </div>
    )
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-2xl font-bold">Campaigns</h1>
        <div className="flex items-center gap-3">
          <Link href="/campaigns/suppressions" className="btn btn-secondary">
            <ShieldX className="w-4 h-4" /> Opt-outs ({suppressedCount})
          </Link>
          <button onClick={() => setShowNew((v) => !v)} className="btn btn-primary">
            <Plus className="w-4 h-4" /> New campaign
          </button>
        </div>
      </div>

      {showNew && (
        <div className="card mb-6 flex items-center gap-3">
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') createCampaign()
            }}
            placeholder="Campaign name, e.g. Winter Edit — Bergen County offices"
            className="flex-1"
          />
          <button
            onClick={createCampaign}
            disabled={creating || !newName.trim()}
            className="btn btn-primary"
          >
            {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Create'}
          </button>
        </div>
      )}

      {rows.length === 0 ? (
        <EmptyState
          icon={Megaphone}
          title="No campaigns yet"
          description="A campaign is a list of recipients plus one message. Recipients are drawn from your contacts, anyone who has opted out is skipped automatically, and sending goes out in small batches."
        />
      ) : (
        <div className="space-y-3">
          {rows.map((c) => (
            <Link key={c.id} href={`/campaigns/${c.id}`} className="card block hover:shadow-md transition">
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="font-semibold truncate">{c.name}</div>
                  <div className="text-sm text-slate-500 truncate">
                    {c.subject || <span className="italic">No subject yet</span>}
                  </div>
                </div>
                <div className="flex items-center gap-4 shrink-0 text-sm">
                  <span className="text-slate-500">
                    {c.sent} sent · {c.pending} to go · {c.total} total
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                      STATUS_STYLES[c.status] ?? 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {c.status}
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}
