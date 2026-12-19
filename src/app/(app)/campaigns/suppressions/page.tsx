'use client'

import { useState, useEffect, useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { getCurrentOrgId } from '@/lib/current-org'
import Link from 'next/link'
import { ArrowLeft, ShieldX, Plus, Loader2, Trash2 } from 'lucide-react'
import type { EmailSuppression } from '@/types'

const REASON_LABEL: Record<string, string> = {
  unsubscribed: 'Unsubscribed',
  bounced: 'Bounced',
  complained: 'Marked as spam',
  manual: 'Added by hand',
}

export default function SuppressionsPage() {
  const [rows, setRows] = useState<EmailSuppression[]>([])
  const [loading, setLoading] = useState(true)
  const [email, setEmail] = useState('')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState('')
  const supabase = createClient()

  const load = useCallback(async () => {
    const { data } = await supabase
      .from('email_suppressions')
      .select('*')
      .order('created_at', { ascending: false })
    setRows((data ?? []) as EmailSuppression[])
    setLoading(false)
  }, [supabase])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mount data fetch; load() sets state once the query resolves
    load()
  }, [load])

  async function add() {
    const value = email.trim().toLowerCase()
    if (!value) return
    setAdding(true)
    setError('')
    let orgId: string
    try {
      orgId = await getCurrentOrgId(supabase)
    } catch (err) {
      setAdding(false)
      setError(err instanceof Error ? err.message : 'Could not resolve your organization.')
      return
    }
    const { error: e } = await supabase
      .from('email_suppressions')
      .insert({ organization_id: orgId, email: value, reason: 'manual' })
    setAdding(false)
    if (e) setError(e.message)
    else {
      setEmail('')
      load()
    }
  }

  async function remove(row: EmailSuppression) {
    if (
      !confirm(
        `Remove ${row.email} from the opt-out list?\n\nOnly do this if they asked to be put back on. Emailing someone who opted out is what gets a sending domain blocked.`
      )
    )
      return
    await supabase.from('email_suppressions').delete().eq('id', row.id)
    load()
  }

  return (
    <div className="space-y-6">
      <Link href="/campaigns" className="btn btn-ghost">
        <ArrowLeft className="w-4 h-4" /> Campaigns
      </Link>

      <div>
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <ShieldX className="w-6 h-6" /> Opt-outs
        </h1>
        <p className="text-sm text-slate-500 mt-1 max-w-2xl">
          Every campaign checks this list immediately before it sends, so nobody here is emailed
          again. Anyone who clicks the unsubscribe link in a message lands here on their own.
        </p>
      </div>

      <div className="card flex items-center gap-3">
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add()
          }}
          placeholder="Add an address by hand, e.g. someone who asked you in person"
          className="flex-1"
        />
        <button onClick={add} disabled={adding || !email.trim()} className="btn btn-primary">
          {adding ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
          Add
        </button>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {loading ? (
        <div className="card animate-shimmer h-32" />
      ) : rows.length === 0 ? (
        <p className="text-sm text-slate-500">Nobody has opted out yet.</p>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-500">
                <th className="py-2 pr-4 font-medium">Email</th>
                <th className="py-2 pr-4 font-medium">Reason</th>
                <th className="py-2 pr-4 font-medium">When</th>
                <th className="py-2 font-medium"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-slate-100">
                  <td className="py-2 pr-4">{r.email}</td>
                  <td className="py-2 pr-4">{REASON_LABEL[r.reason] ?? r.reason}</td>
                  <td className="py-2 pr-4">{new Date(r.created_at).toLocaleDateString()}</td>
                  <td className="py-2 text-right">
                    <button
                      onClick={() => remove(r)}
                      className="btn btn-ghost"
                      aria-label={`Remove ${r.email} from the opt-out list`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
