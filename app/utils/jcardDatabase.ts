import { supabase } from './supabase';
import { CustomFont, JCard, JCardContent, JCardPreviewRow } from '../types';
import { duplicateJCardImages } from './supabaseImages';
import { deterministicUuid, isCloudId, jcardCloudId } from './cloudId';

interface DbJCard {
  id: string; user_id: string; mixtape_id: string | null;
  title: string; content: JCardContent; created_at: string; updated_at: string;
  is_public: boolean | null; is_copy: boolean | null; copied_from_id: string | null;
}

interface DbJCardPreviewRow {
  id: string; title: string; user_id: string; mixtape_id: string | null; updated_at: string;
  flap_count: number; has_inside: boolean; content: JCardContent;
}

function dbToJCard(r: DbJCard): JCard {
  return {
    id: r.id, title: r.title, userId: r.user_id, mixtapeId: r.mixtape_id, content: r.content,
    createdAt: r.created_at, updatedAt: r.updated_at, isPublic: r.is_public ?? false,
    isCopy: r.is_copy ?? false, copiedFromId: r.copied_from_id,
  };
}

function dbToJCardPreviewRow(r: DbJCardPreviewRow): JCardPreviewRow {
  return {
    id: r.id, title: r.title, userId: r.user_id, mixtapeId: r.mixtape_id, updatedAt: r.updated_at,
    flapCount: r.flap_count, hasInside: r.has_inside, content: r.content,
  };
}

export async function listJCards(userId: string): Promise<JCard[]> {
  const { data, error } = await supabase.from('jcards').select('*').eq('user_id', userId).order('updated_at', { ascending: false });
  if (error) throw error;
  return (data as DbJCard[]).map(dbToJCard);
}

export async function loadJCard(id: string): Promise<JCard | null> {
  const { data, error } = await supabase.from('jcards').select('*').eq('id', id).single();
  if (error) { if (error.code === 'PGRST116') return null; throw error; }
  return dbToJCard(data as DbJCard);
}

/** A single card, only if it's public (or the caller owns it — RLS decides). Null when hidden/missing. */
export async function loadPublicJCard(id: string): Promise<JCard | null> {
  const { data, error } = await supabase
    .from('jcards').select('*').eq('id', id).eq('is_public', true).eq('is_copy', false).single();
  if (error) { if (error.code === 'PGRST116') return null; throw error; }
  return dbToJCard(data as DbJCard);
}

/** Public cards a user has chosen to show on their profile. */
export async function listPublicJCardsByUser(userId: string): Promise<JCard[]> {
  const { data, error } = await supabase
    .from('jcards').select('*').eq('user_id', userId).eq('is_public', true).eq('is_copy', false)
    .order('updated_at', { ascending: false });
  if (error) throw error;
  return (data as DbJCard[]).map(dbToJCard);
}

/** Public cards linked to a mixtape, shown on that mixtape's detail page. */
export async function listPublicJCardsForMixtape(mixtapeId: string): Promise<JCard[]> {
  const { data, error } = await supabase
    .from('jcards').select('*').eq('mixtape_id', mixtapeId).eq('is_public', true).eq('is_copy', false)
    .order('updated_at', { ascending: false });
  if (error) throw error;
  return (data as DbJCard[]).map(dbToJCard);
}

/**
 * Custom font payloads for a page of public cards, keyed by card id. The
 * preview view strips these (they're large base64 blobs), so the Explore grid
 * fetches them separately, client-side, after the page has painted. Cards
 * without custom fonts are left out.
 */
export async function loadPublicJCardFonts(ids: string[]): Promise<Record<string, CustomFont[]>> {
  if (!ids.length) return {};
  const { data, error } = await supabase
    .from('jcards').select('id, fonts:content->customFonts')
    .in('id', ids).eq('is_public', true).eq('is_copy', false)
    .not('content->customFonts', 'is', null);
  if (error) throw error;
  const rows = data as { id: string; fonts: CustomFont[] | null }[];
  return Object.fromEntries(rows.filter((r) => r.fonts?.length).map((r) => [r.id, r.fonts!]));
}

/** Trimmed rows (no inside content, no custom fonts, no data: URLs) from the public_jcard_previews view. */
export async function searchPublicJCards(
  query: string,
  limit = 12,
  offset = 0,
): Promise<{ cards: JCardPreviewRow[]; total: number }> {
  let req = supabase.from('public_jcard_previews').select('*', { count: 'exact' });
  if (query.trim()) {
    req = req.ilike('title', `%${query.trim()}%`);
  }
  const { data, error, count } = await req
    .order('updated_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (error) throw error;
  return { cards: (data as DbJCardPreviewRow[]).map(dbToJCardPreviewRow), total: count ?? 0 };
}

/**
 * Whether a write failed because `mixtape_id` points at a tape that isn't in
 * the cloud: one deleted since the card was linked, or a local draft linked
 * while signed out that was never saved (or was saved under a new id).
 */
function isMissingMixtapeError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return !!e && e.code === '23503' && typeof e.message === 'string' && e.message.includes('jcards_mixtape_id_fkey');
}

/**
 * Run a jcards write, and if Postgres refuses it because the linked mixtape
 * doesn't exist, retry with a link that does: a local draft's id is first
 * mapped to the UUID its first cloud save gets (see saveMixtape), and failing
 * that the link is dropped. A dead link must never cost the card its save.
 * The returned row carries the link that was actually stored.
 */
async function withMixtapeLink<T>(mixtapeId: string | null | undefined, write: (mixtapeId: string | null) => Promise<T>): Promise<T> {
  const first = mixtapeId ?? null;
  try {
    return await write(first);
  } catch (err) {
    if (!first || !isMissingMixtapeError(err)) throw err;
  }
  if (!isCloudId(first)) {
    try {
      return await write(deterministicUuid(first));
    } catch (err) {
      if (!isMissingMixtapeError(err)) throw err;
    }
  }
  return write(null);
}

export async function createJCard(userId: string, input: {
  id?: string; title: string; content: JCardContent; mixtapeId?: string | null; isPublic?: boolean;
  isCopy?: boolean; copiedFromId?: string | null;
}): Promise<JCard> {
  const row: Record<string, unknown> = {
    user_id: userId, mixtape_id: input.mixtapeId ?? null, title: input.title, content: input.content,
    is_public: input.isPublic ?? false, is_copy: input.isCopy ?? false, copied_from_id: input.copiedFromId ?? null,
  };
  // Callers that need the id before the row exists pass their own — a copy
  // files its images under `${userId}/${cardId}/` before inserting. Everyone
  // else lets Supabase generate one.
  if (input.id) row.id = input.id;
  return withMixtapeLink(input.mixtapeId, async (mixtapeId) => {
    const { data, error } = await supabase.from('jcards').insert({ ...row, mixtape_id: mixtapeId }).select().single();
    if (error) throw error;
    return dbToJCard(data as DbJCard);
  });
}

export class JCardCopyError extends Error {
  constructor(public reason: 'source-unavailable') {
    super(reason);
    this.name = 'JCardCopyError';
  }
}

/**
 * Duplicate someone else's public card into `userId`'s library: private,
 * unlinked from the source's mixtape, flagged as an untouched copy, and
 * pointed at its own images rather than the original author's.
 */
export async function copyPublicJCard(sourceId: string, userId: string): Promise<JCard> {
  const source = await loadPublicJCard(sourceId);
  if (!source) throw new JCardCopyError('source-unavailable');
  // Mint the id first so the images can be filed under the card that owns them.
  const id = crypto.randomUUID();
  const content = await duplicateJCardImages(source.content, userId, id);
  return createJCard(userId, {
    id,
    title: `${source.title || 'Untitled J-Card'} (copy)`,
    content,
    mixtapeId: null,
    isPublic: false,
    isCopy: true,
    copiedFromId: sourceId,
  });
}

export async function updateJCard(id: string, patch: Partial<{ title: string; content: JCardContent; mixtapeId: string | null; isPublic: boolean; isCopy: boolean }>): Promise<JCard> {
  const dbPatch: Record<string, unknown> = {};
  if (patch.title !== undefined) dbPatch.title = patch.title;
  if (patch.content !== undefined) dbPatch.content = patch.content;
  if (patch.mixtapeId !== undefined) dbPatch.mixtape_id = patch.mixtapeId;
  if (patch.isPublic !== undefined) dbPatch.is_public = patch.isPublic;
  if (patch.isCopy !== undefined) dbPatch.is_copy = patch.isCopy;
  const write = async (p: Record<string, unknown>) => {
    const { data, error } = await supabase.from('jcards').update(p).eq('id', id).select().single();
    if (error) throw error;
    return dbToJCard(data as DbJCard);
  };
  if (patch.mixtapeId === undefined) return write(dbPatch);
  return withMixtapeLink(patch.mixtapeId, (mixtapeId) => write({ ...dbPatch, mixtape_id: mixtapeId }));
}

export async function toggleJCardPublic(id: string, isPublic: boolean): Promise<void> {
  const { error } = await supabase.from('jcards').update({ is_public: isPublic }).eq('id', id);
  if (error) throw error;
}

export async function deleteJCard(id: string): Promise<void> {
  const { error } = await supabase.from('jcards').delete().eq('id', id);
  if (error) throw error;
}

/**
 * Create-or-update the card stored under `id`. Used for a card's first cloud
 * save: the id is decided by the client (see jcardCloudId), so a retry, a
 * second save that overlaps the first, or another tab saving the same draft
 * all write the same row instead of each inserting one.
 */
export async function saveJCardById(userId: string, id: string, input: {
  title: string; content: JCardContent; mixtapeId: string | null; isPublic: boolean;
  isCopy: boolean; copiedFromId: string | null;
}): Promise<JCard> {
  const row = {
    id, user_id: userId, mixtape_id: input.mixtapeId, title: input.title, content: input.content,
    is_public: input.isPublic, is_copy: input.isCopy, copied_from_id: input.copiedFromId,
    updated_at: new Date().toISOString(),
  };
  return withMixtapeLink(input.mixtapeId, async (mixtapeId) => {
    const { data, error } = await supabase.from('jcards').upsert({ ...row, mixtape_id: mixtapeId }).select().single();
    if (error) throw error;
    return dbToJCard(data as DbJCard);
  });
}

/**
 * Upload a card to the cloud, upserting it in place. A local draft (timestamp
 * id) is stored under the UUID derived from that id, so uploading it again, or
 * the designer saving the same draft, updates this row rather than adding one.
 * The returned card carries the cloud id; the caller should replace the local copy.
 */
export async function upsertJCard(card: JCard, userId: string): Promise<JCard> {
  const payload: Record<string, unknown> = {
    id: jcardCloudId(card.id),
    user_id: userId,
    mixtape_id: card.mixtapeId ?? null,
    title: card.title,
    content: card.content,
    is_public: card.isPublic ?? false,
    is_copy: card.isCopy ?? false,
    copied_from_id: card.copiedFromId ?? null,
    created_at: card.createdAt,
    updated_at: new Date().toISOString(),
  };

  return withMixtapeLink(card.mixtapeId, async (mixtapeId) => {
    const { data, error } = await supabase
      .from('jcards')
      .upsert({ ...payload, mixtape_id: mixtapeId })
      .select()
      .single();
    if (error) throw error;
    return dbToJCard(data as DbJCard);
  });
}
