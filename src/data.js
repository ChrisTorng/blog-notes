import tagDefinitions from '../shared/tags.json' with { type: 'json' }
import { ensureSlug, translatedNoteSlug } from './slug.js'
import { noteTitle } from './markdown.js'
import { queueCreatedNote, queueDraftNote } from './note-mail.js'

export const PAGE_SIZE = 20
const tagIds = new Set(tagDefinitions.map((tag) => tag.id))
export const allTags = tagDefinitions

export function cleanTags(value) {
  if (!Array.isArray(value)) throw new Error('tags 必須是陣列')
  const tags = [...new Set(value.map(String))]
  if (tags.some((id) => !tagIds.has(id))) throw new Error('包含未知的主題標籤')
  return tags
}

export function checkNoteInput(value) {
  if (!value || typeof value !== 'object') throw new Error('缺少 Note 資料')
  const status = value.status ?? 'draft'
  const rawMarkdown = value.markdown ?? ''
  const markdown = typeof rawMarkdown === 'string' && !rawMarkdown.trim() ? '' : rawMarkdown
  const title = typeof value.title === 'string' ? value.title.trim() : ''
  if (!title) throw new Error('請填寫標題')
  if (
    typeof markdown !== 'string' ||
    (status === 'published' && !markdown) ||
    markdown.length > 30000
  ) {
    throw new Error('請填寫內文（Markdown 必須是 1～30,000 字元）')
  }
  if (title && title.length > 160) throw new Error('標題不得超過 160 字元')
  if (!['draft', 'published'].includes(status))
    throw new Error('狀態必須是 draft 或 published')
  const bookmarkId = value.bookmark_id || null
  if (bookmarkId && !/^[0-9a-f-]{36}$/.test(bookmarkId))
    throw new Error('書籤 ID 格式無效')
  // Only the reference ID is authoritative; never persist snapshots of the
  // linked bookmark title, URL, or summary. Older columns remain for migration.
  return { title, markdown, status, tags: cleanTags(value.tags ?? []),
    bookmark_id: bookmarkId, bookmark_title: null, bookmark_url: null }
}

const fields = `n.id, n.slug, n.rss_guid, n.title, n.markdown, n.status, n.created_at, n.updated_at, n.published_at,
  n.bookmark_id, n.bookmark_title, n.bookmark_url,
  COALESCE((SELECT json_group_array(tag_id) FROM note_tags WHERE note_id=n.id), '[]') AS tags`

function decode(note) {
  return note ? { ...note, tags: JSON.parse(note.tags || '[]') } : null
}

export async function hasBookmarkReference(db, id) {
  return Boolean(await db.prepare('SELECT 1 FROM notes WHERE bookmark_id=? LIMIT 1').bind(id).first())
}

export async function publishedNotesByBookmark(db, ids) {
  if (!ids.length) return []
  const placeholders = ids.map(() => '?').join(',')
  const rows = await db.prepare(
    `SELECT ${fields} FROM notes n WHERE n.status='published' AND n.bookmark_id IN (${placeholders})
     ORDER BY n.published_at DESC, n.id DESC`
  ).bind(...ids).all()
  return rows.results.map(decode)
}

export async function getNote(db, id, includeDraft = false) {
  const row = await db
    .prepare(
      `SELECT ${fields} FROM notes n WHERE n.id = ?${includeDraft ? '' : " AND n.status = 'published'"}`
    )
    .bind(id)
    .first()
  return decode(row)
}

export async function getNoteBySlug(db, slug) {
  const row = await db.prepare(`SELECT ${fields} FROM notes n WHERE n.slug=? AND n.status='published' LIMIT 1`).bind(slug).first()
  return decode(row)
}
export async function getNoteByOldSlug(db, slug) {
  const row = await db.prepare(`SELECT ${fields} FROM note_slug_redirects r JOIN notes n ON n.id=r.note_id
    WHERE r.slug=? AND n.status='published' LIMIT 1`).bind(slug).first()
  return decode(row)
}
export async function listNotes(
  db,
  { page = 1, pageSize = PAGE_SIZE, tag = '', includeDraft = false } = {}
) {
  const safePage = Math.max(1, Math.min(100000, Number(page) || 1))
  const size = Math.max(1, Math.min(100, Number(pageSize) || PAGE_SIZE))
  const where = [includeDraft ? '1 = 1' : "n.status = 'published'"]
  const params = []
  if (tag) {
    if (!tagIds.has(tag)) throw new Error('未知的 Tag')
    where.push(
      'EXISTS (SELECT 1 FROM note_tags nt WHERE nt.note_id = n.id AND nt.tag_id = ?)'
    )
    params.push(tag)
  }
  const filter = where.join(' AND ')
  const total = (
    await db
      .prepare(`SELECT COUNT(*) AS total FROM notes n WHERE ${filter}`)
      .bind(...params)
      .first()
  ).total
  const result = await db
    .prepare(
      `SELECT ${fields} FROM notes n WHERE ${filter}
    ORDER BY COALESCE(n.published_at, n.created_at) DESC, n.created_at DESC, n.id DESC LIMIT ? OFFSET ?`
    )
    .bind(...params, size, (safePage - 1) * size)
    .all()
  return {
    items: result.results.map(decode),
    page: safePage,
    pageSize: size,
    total,
    pages: Math.max(1, Math.ceil(total / size)),
  }
}

function newId(now) {
  const prefix = now.slice(0, 10).replaceAll('-', '')
  return `${prefix}-${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`
}

export async function createNote(db, raw, ai = null, onFirstPublication = null) {
  const input = checkNoteInput(raw)
  // Resolve the English URL before inserting data so translation failures do not
  // produce published notes without a canonical permalink.
  const preferredSlug = input.status === 'published' ? await translatedNoteSlug(noteTitle(input), ai) : ''
  const now = new Date().toISOString()
  const id = newId(now)
  const statements = [
    db
      .prepare(
        `INSERT INTO notes(id,title,markdown,status,created_at,published_at,updated_at,bookmark_id,bookmark_title,bookmark_url)
    VALUES(?,?,?,?,?,?,?,?,?,?)`
      )
      .bind(
        id,
        input.title,
        input.markdown,
        input.status,
        now,
        input.status === 'published' ? now : null,
        now,
        input.bookmark_id,
        input.bookmark_title,
        input.bookmark_url
      ),
  ]
  statements.push(
    ...input.tags.map((tag) =>
      db
        .prepare('INSERT INTO note_tags(note_id,tag_id) VALUES(?,?)')
        .bind(id, tag)
    )
  )
  const queue = typeof onFirstPublication === 'function' && input.status === 'published'
  if (queue) statements.push(queueCreatedNote(db,id,now,Date.parse(now)))
  const results = await db.batch(statements)
  if (queue && results.at(-1)?.meta?.changes === 1) onFirstPublication()
  if (input.status === 'published') {
    const slug = await ensureSlug(db, 'notes', id, noteTitle(input), preferredSlug)
    await db.prepare('UPDATE notes SET rss_guid=COALESCE(rss_guid, ?) WHERE id=?')
      .bind('https://christorng.idv.tw/notes/' + encodeURIComponent(slug) + '/', id).run()
  }
  return getNote(db, id, true)
}

export async function updateNote(db, id, raw, ai = null, onFirstPublication = null) {
  const input = checkNoteInput(raw)
  const current = await getNote(db, id, true)
  if (!current) return null
  const preferredSlug = input.status === 'published' && !current.slug
    ? await translatedNoteSlug(noteTitle(input), ai) : ''
  const now = new Date().toISOString()
  const queue = typeof onFirstPublication === 'function' && input.status === 'published'
  // Visibility lives in status, not in published_at. Keep the first instant
  // through draft edits and recover older rows only from their exact mail event.
  const stmts = [
    db
      .prepare(
        "UPDATE notes SET title=?, markdown=?, status=?, published_at=CASE WHEN ?='published' THEN COALESCE(published_at, (SELECT published_at FROM note_mail_outbox WHERE note_id=notes.id), ?) ELSE published_at END, updated_at=?, bookmark_id=?, bookmark_title=?, bookmark_url=? WHERE id=?"
      )
      .bind(input.title, input.markdown, input.status, input.status, now, now, input.bookmark_id, input.bookmark_title, input.bookmark_url, id),
    db.prepare('DELETE FROM note_tags WHERE note_id=?').bind(id),
    ...input.tags.map((tag) =>
      db
        .prepare('INSERT INTO note_tags(note_id,tag_id) VALUES(?,?)')
        .bind(id, tag)
    ),
  ]
  if (queue) stmts.unshift(queueDraftNote(db,id,now,Date.parse(now)))
  const results = await db.batch(stmts)
  if (queue && results[0]?.meta?.changes === 1) onFirstPublication()
  if (input.status === 'published') {
    const slug = await ensureSlug(db, 'notes', id, noteTitle(input), preferredSlug)
    await db.prepare('UPDATE notes SET rss_guid=COALESCE(rss_guid, ?) WHERE id=?')
      .bind('https://christorng.idv.tw/notes/' + encodeURIComponent(slug) + '/', id).run()
  }
  return getNote(db, id, true)
}

export async function deleteNote(db, id) {
  const current = await getNote(db, id, true)
  if (!current) return false
  await db.batch([
    db.prepare('DELETE FROM note_tags WHERE note_id=?').bind(id),
    db.prepare('DELETE FROM note_slug_redirects WHERE note_id=?').bind(id),
    db.prepare('DELETE FROM notes WHERE id=?').bind(id),
  ])
  return true
}

export function pageNumber(input) {
  const value = Number(input)
  return Number.isSafeInteger(value) && value > 0 && value <= 100000 ? value : 1
}

export async function noteTagCounts(db) {
  const rows = await db
    .prepare(
      "SELECT nt.tag_id, COUNT(*) AS count FROM note_tags nt JOIN notes n ON n.id=nt.note_id WHERE n.status='published' GROUP BY nt.tag_id"
    )
    .all()
  return Object.fromEntries(rows.results.map((row) => [row.tag_id, row.count]))
}
export async function exportNoteBatch(db, afterId = '') {
  const rows = await db
    .prepare(
      `SELECT ${fields} FROM notes n WHERE n.id > ? ORDER BY n.id LIMIT 100`
    )
    .bind(afterId)
    .all()
  return rows.results.map(decode)
}

// Keep the same chronological ordering and tie-breakers as the public list.
export async function adjacentNotes(db,note) {
  const lookup=(comparison,order)=>db.prepare(`SELECT id,slug,title,markdown FROM notes WHERE status='published' AND slug IS NOT NULL AND slug<>'' AND (COALESCE(published_at,created_at),created_at,id) ${comparison} (?,?,?) ORDER BY COALESCE(published_at,created_at) ${order},created_at ${order},id ${order} LIMIT 1`).bind(note.published_at||note.created_at,note.created_at,note.id).first();
  const [prev,next]=await Promise.all([lookup('<','DESC'),lookup('>','ASC')]);
  return {prev,next};
}
