import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Who a campaign goes to.
 *
 * A campaign's audience is not a stapled-on list of rows — it is "every
 * contact carrying this tag, minus anyone who asked us to stop". That means
 * the question "who is on this list right now" has one answer, the same tag
 * can be reused for a follow-up, and every prospect is a real contact you can
 * also call, retag or move into the pipeline.
 *
 * campaign_recipients is the send ledger: it records what was actually sent
 * to whom. It is written at send time from this audience, never before.
 */

export interface AudienceMember {
  contact_id: string
  email: string
  first_name: string | null
  last_name: string | null
  job_title: string | null
  company_name: string | null
}

export interface Audience {
  tag: string
  /** Deliverable members, in send order, with opt-outs already removed. */
  members: AudienceMember[]
  /** Everyone carrying the tag who has an email address at all. */
  tagged: number
  /** How many of those asked us to stop and are therefore skipped. */
  suppressed: number
}

interface ContactRow {
  id: string
  first_name: string | null
  last_name: string | null
  email: string | null
  job_title: string | null
  companies: { name: string | null } | { name: string | null }[] | null
}

function companyName(row: ContactRow): string | null {
  const c = row.companies
  if (!c) return null
  return Array.isArray(c) ? (c[0]?.name ?? null) : c.name
}

/**
 * Every tag in use, with how many contacts carry it.
 *
 * Counted in JS from the contact rows rather than by a SQL `unnest`, because
 * supabase-js cannot express that without a database function and this list
 * is small enough that it does not matter. If the contact list ever grows
 * past a few thousand, move this to an RPC.
 */
export async function listAudienceTags(
  supabase: SupabaseClient,
  organizationId?: string
): Promise<{ tag: string; count: number }[]> {
  let q = supabase.from('contacts').select('tags').not('email', 'is', null)
  if (organizationId) q = q.eq('organization_id', organizationId)
  const { data, error } = await q

  if (error) throw new Error(error.message)

  const counts = new Map<string, number>()
  for (const row of (data ?? []) as { tags: string[] | null }[]) {
    for (const tag of row.tags ?? []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }

  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => a.tag.localeCompare(b.tag))
}

/**
 * Resolves a tag to the people who would receive the next send.
 *
 * The suppression check happens here, against the live opt-out list, so the
 * number shown in the composer is the number that will actually be emailed.
 * The send route checks again immediately before each message — someone can
 * opt out between the preview and the send.
 */
export async function resolveAudience(
  supabase: SupabaseClient,
  tag: string,
  organizationId?: string
): Promise<Audience> {
  if (!tag) return { tag, members: [], tagged: 0, suppressed: 0 }

  let q = supabase
    .from('contacts')
    .select('id, first_name, last_name, email, job_title, companies(name)')
    .contains('tags', [tag])
    .not('email', 'is', null)
    .order('created_at', { ascending: true })
  if (organizationId) q = q.eq('organization_id', organizationId)
  const { data, error } = await q

  if (error) throw new Error(error.message)

  const rows = (data ?? []) as unknown as ContactRow[]
  const withEmail = rows.filter((r) => r.email && r.email.trim())

  const emails = withEmail.map((r) => r.email!.trim().toLowerCase())
  let suppressedSet = new Set<string>()
  if (emails.length) {
    let sq = supabase.from('email_suppressions').select('email').in('email', emails)
    if (organizationId) sq = sq.eq('organization_id', organizationId)
    const { data: supp, error: suppError } = await sq
    if (suppError) throw new Error(suppError.message)
    suppressedSet = new Set((supp ?? []).map((s) => String(s.email).toLowerCase()))
  }

  const members: AudienceMember[] = []
  let suppressed = 0
  for (const r of withEmail) {
    const email = r.email!.trim()
    if (suppressedSet.has(email.toLowerCase())) {
      suppressed++
      continue
    }
    members.push({
      contact_id: r.id,
      email,
      first_name: r.first_name,
      last_name: r.last_name,
      job_title: r.job_title,
      company_name: companyName(r),
    })
  }

  return { tag, members, tagged: withEmail.length, suppressed }
}
