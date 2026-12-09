import { supabase } from './supabase';
import type { AnonSiteStats, SiteStats } from '../types';

// Admin-only site counts from the admin_stats() RPC in SUPABASE_SETUP.md
// (Step 3f, part 9). The function itself checks is_admin() and raises for
// everyone else, so this throws rather than returning zeros.
export async function loadSiteStats(days = 14): Promise<SiteStats> {
  const { data, error } = await supabase.rpc('admin_stats', { days });
  if (error) throw error;
  return data as SiteStats;
}

// Admin-only counts of work made while signed out, from admin_anon_stats()
// (SUPABASE_SETUP.md Step 3f, part 10). Throws for non-admins, or when that
// part hasn't been run yet.
export async function loadAnonStats(days = 14): Promise<AnonSiteStats> {
  const { data, error } = await supabase.rpc('admin_anon_stats', { days });
  if (error) throw error;
  return data as AnonSiteStats;
}
