import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The signed-in user's organization_id.
 *
 * The live database is multi-tenant: every table carries organization_id and
 * RLS checks it against get_user_org_id(). The column is NOT NULL and has no
 * default, so an insert that omits it fails twice over — once on the
 * constraint, once on the RLS WITH CHECK. Client-side inserts must therefore
 * set it explicitly, and this is the single place that resolves it.
 */
export async function getCurrentOrgId(supabase: SupabaseClient): Promise<string> {
  const { data: auth } = await supabase.auth.getUser()
  const userId = auth?.user?.id
  if (!userId) throw new Error('Not signed in.')

  const { data, error } = await supabase
    .from('profiles')
    .select('organization_id')
    .eq('id', userId)
    .single()

  if (error) throw new Error(`Could not resolve your organization: ${error.message}`)
  if (!data?.organization_id) throw new Error('Your profile has no organization set.')
  return data.organization_id as string
}
