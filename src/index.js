import { notesExport } from './export.js'
import {
  allTags,
  createNote,
  deleteNote,
  getNote,
  getNoteBySlug,
  getNoteByOldSlug,
  adjacentNotes,
  listNotes,
  PAGE_SIZE,
  pageNumber,
  updateNote,
} from './data.js'
import { ensurePublishedBookmark } from './bookmark-publication.js'
import { adminIdentity, allowedOrigin } from './auth.js'
import { notePath, noteTitle, renderMarkdown } from './markdown.js'
import { dispatchNoteMail, drainNoteMail, noteMailEnabled, noteMailStatus } from './note-mail.js'
import { readLimitedText } from './http.js'
import { publicNotePage } from './public-page.js'
import { publicNotesList } from './public-list.js'
import { bookmarkEmbeds } from './bookmark-embed.js'
import { noteBodyHtml } from './public-content.js'
import { allRssXml, readBlogItems, rssXml, sitemapXml } from './feeds.js'
import { editorHtml, editorJavaScript, editorStateJavaScript } from './editor-assets.generated.js'

// Note management assets come from the same Worker as the protected API.
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
const xml = (body, mime = 'application/xml', hasReferences = false) =>
  new Response(body, {
    headers: {
      'Content-Type': mime + '; charset=utf-8',
      'Cache-Control': hasReferences ? 'no-store' : 'public, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    },
  })
const siteUrl = (env) => (env.SITE_URL || 'https://christorng.idv.tw').replace(/\/$/, '')
const noteSlug = /^[0-9]{8}-[a-f0-9]{10}$/
const editorPages = new Set(['/notes/editor', '/notes/editor/', '/notes/editor/index.html'])
const editorModules = new Map([
  ['/notes/editor.js', editorJavaScript],
  ['/notes/editor-state.js', editorStateJavaScript],
])
const editorAsset = (body, type, cache) => new Response(body, {headers:{
  'Content-Type': type + '; charset=utf-8',
  'Cache-Control': cache,
  'X-Content-Type-Options': 'nosniff',
}})

const isPublicPage = path => path === '/notes/' || path === '/notes' ||
  ['/notes/feed.xml','/notes/all/feed.xml','/notes/sitemap.xml'].includes(path) ||
  /^\/notes\/[a-z0-9-]{1,100}\/?$/.test(path) &&
  !['view','editor','admin','api','all','page'].includes(path.split('/')[2])


async function readPayload(req) {
  if (!req.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
    throw Error('Content-Type 必須為 application/json')
  const content = await readLimitedText(req, 150000)
  if (content.length > 110000) throw Error('請求內容過大')
  try {
    return JSON.parse(content)
  } catch {
    throw Error('JSON 格式無效')
  }
}

// Cache purging happens *after* D1 commits. A slow or failed purge must
// never be reported as a failed save (or prompt the user to create duplicates).
async function invalidateAfterSave(env, ctx, savedItem) {
  if (env.AUTH_MODE === 'local') return null
  try {
    if (!ctx?.exports?.PublicCache?.purgePublic || !env.BOOKMARK_EDITOR?.invalidatePublic)
      throw new Error('Public cache invalidation bindings unavailable')
    const purge = (async () => {
      await ctx.exports.PublicCache.purgePublic()
      await env.BOOKMARK_EDITOR.invalidatePublic()
    })()
    // Keep an outstanding purge alive if it exceeds the bounded response wait.
    ctx.waitUntil?.(purge.catch(error =>
      console.error('Notes public cache purge eventually failed', String(error))))
    let timeout
    try {
      await Promise.race([
        purge,
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Cache purge timed out')), 8000)
        }),
      ])
    } finally {
      clearTimeout(timeout)
    }
    return null
  } catch (error) {
    console.error('Notes saved, but cache purge incomplete', String(error))
    return json({
      ...savedItem,
      saved: true,
      code: 'PUBLIC_CACHE_PURGE_FAILED',
      warning: '隨筆已儲存，但公開快取尚未完成更新；公開頁可能暫時顯示舊內容。',
    }, 202)
  }
}

async function adminApi(req, env, url, path, ctx) {
  const identity = await adminIdentity(req, env)
  if (!identity) return json({ error: '尚未通過管理員驗證' }, 401)
  if (!allowedOrigin(req, env)) return json({ error: '不允許跨來源修改' }, 403)
  if (path === '/notes/api/admin/export' && req.method === 'GET')
    return notesExport(env.DB)
  if (path === '/notes/api/admin/whoami' && req.method === 'GET')
    return json(identity)
  if (path === '/notes/api/admin/newsletter-status' && req.method === 'GET')
    return json(await noteMailStatus(env))
  const bookmark = path.match(/^\/notes\/api\/admin\/bookmarks\/([0-9a-f-]{36})$/)
  if (bookmark && req.method === 'GET') {
    const html = await env.BOOKMARK_EDITOR.previewBookmark(bookmark[1])
    return html ? json({ html }) : json({ error: '引用的書籤不存在' }, 404)
  }
  if (path === '/notes/api/admin/preview' && req.method === 'POST') {
    const data = await readPayload(req)
    if (typeof data.markdown !== 'string' || data.markdown.length > 30000)
      return json({ error: 'Markdown 格式或長度無效' }, 400)
    return json({
      html: renderMarkdown(data.markdown),
      title: (typeof data.title === 'string' ? data.title.trim().slice(0, 160) : '') || '隨筆',
    })
  }
  if (path === '/notes/api/admin/' || path === '/notes/api/admin') {
    if (req.method === 'GET') return json(await listNotes(env.DB, {
      includeDraft: true,
      pageSize: 100,
      page: pageNumber(url.searchParams.get('page')),
    }))
    if (req.method === 'POST') {
      const raw = await readPayload(req)
      await ensurePublishedBookmark(env, raw)
      let queued = false
      const created = await createNote(env.DB, raw, env.AI, noteMailEnabled(env) ? () => { queued = true } : null)
      dispatchNoteMail(env, ctx, created, queued)
      const response = queued ? {...created,newsletter:'pending'} : created
      return await invalidateAfterSave(env, ctx, response) || json(response,201)
    }
  }
  const found = path.match(/^\/notes\/api\/admin\/([^/]+)\/?$/)
  if (found && noteSlug.test(found[1])) {
    if (req.method === 'GET') {
      const item = await getNote(env.DB, found[1], true)
      return item ? json(item) : json({ error: '找不到資料' }, 404)
    }
    if (req.method === 'PUT') {
      // Avoid recommending a bookmark when the requested Note does not exist.
      if (!await getNote(env.DB, found[1], true))
        return json({ error: '找不到資料' }, 404)
      const raw = await readPayload(req)
      await ensurePublishedBookmark(env, raw)
      let queued = false
      const item = await updateNote(env.DB, found[1], raw, env.AI, noteMailEnabled(env) ? () => { queued = true } : null)
      if (!item) return json({ error: '找不到資料' },404)
      dispatchNoteMail(env, ctx, item, queued)
      const response = queued ? {...item,newsletter:'pending'} : item
      return await invalidateAfterSave(env, ctx, response) || json(response)
    }
    if (req.method === 'DELETE') {
      const deleted = await deleteNote(env.DB, found[1])
      if (!deleted) return json({ error: '找不到資料' },404)
      return await invalidateAfterSave(env, ctx, {ok:true}) || json({ok:true})
    }
  }
  return json({ error: '不存在的管理 API' }, 404)
}

async function combinedData(env, page, tag = '') {
  const count = page * PAGE_SIZE
  const [first, blogs] = await Promise.all([
    listNotes(env.DB, { page: 1, pageSize: Math.min(100, count), tag }),
    readBlogItems(env),
  ])
  const notesBatch = [...first.items]
  while (notesBatch.length < Math.min(first.total, count)) {
    const next = await listNotes(env.DB, {
      page: Math.floor(notesBatch.length / 100) + 1,
      pageSize: 100,
      tag,
    })
    if (!next.items.length) break
    notesBatch.push(...next.items)
  }
  const blogItems = tag ? blogs.items.filter((item) => item.tags.includes(tag)) : blogs.items
  const items = [
    ...notesBatch.map((note) => ({
      kind: 'note',
      ...note,
      date: note.published_at || note.created_at,
      displayTitle: noteTitle(note),
    })),
    ...blogItems,
  ].sort((a, b) => b.date.localeCompare(a.date))
  const total = first.total + blogItems.length
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const selected = page > pages ? [] : items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  const notes = selected.filter(item => item.kind === 'note')
  // Fetch only the visible page's references; never request the reading summary.
  // An unavailable reference must not prevent the timeline itself from loading.
  const origin = siteUrl(env)
  const embeds = await bookmarkEmbeds(notes, env, origin, {showReading:false}).catch(() => ({}))
  return {
    items: selected.map(item => item.kind === 'note'
      ? {...item, html:noteBodyHtml(item,origin,embeds[item.bookmark_id] || '')}
      : item),
    page, pages, total,
    warning: blogs.error,
  }
}

const worker = {
  async scheduled(_controller, env) {
    await drainNoteMail(env)
  },
  async fetch(req, env, ctx, inner = false) {
    if (req.method === 'HEAD') {
      const result = await worker.fetch(new Request(req, { method: 'GET' }), env, ctx, inner)
      return new Response(null, { status: result.status, headers: result.headers })
    }
    const url = new URL(req.url)
    const path = url.pathname
    if (req.method === 'OPTIONS') return new Response(null, { status: 405 })
    if (!inner && req.method === 'GET' && env.AUTH_MODE !== 'local' &&
        isPublicPage(path) && ctx?.exports?.PublicCache?.fetch) {
      const publicRequest = new Request(req)
      publicRequest.headers.delete('Authorization')
      publicRequest.headers.delete('Cookie')
      return ctx.exports.PublicCache.fetch(publicRequest)
    }
    try {
      if (req.method === 'GET' && editorPages.has(path)) {
        const localShell = env.AUTH_MODE === 'local' && ['localhost','127.0.0.1'].includes(url.hostname)
        if (!localShell && !await adminIdentity(req, env))
          return json({ error: '尚未通過管理員驗證' }, 401)
        if (path === '/notes/editor') {
          url.pathname += '/'
          return Response.redirect(url, 308)
        }
        return editorAsset(editorHtml, 'text/html', 'private, no-store')
      }
      if (req.method === 'GET' && editorModules.has(path))
        return editorAsset(editorModules.get(path), 'application/javascript', 'no-cache')
      if (path === '/notes/api/admin' || path.startsWith('/notes/api/admin/'))
        return await adminApi(req, env, url, path, ctx)
      if (/^\/notes\/api\/session\/?$/.test(path) && req.method === 'GET')
        return json({ admin: Boolean(await adminIdentity(req, env)) })
      if (path === '/notes/api/categories' && req.method === 'GET') {
        const rows = await env.DB.prepare(
          "SELECT nt.tag_id, COUNT(*) AS count FROM note_tags nt JOIN notes n ON n.id=nt.note_id WHERE n.status='published' GROUP BY nt.tag_id"
        ).all()
        return json(allTags.map((tag) => ({
          ...tag, noteCount: rows.results.find((row) => row.tag_id === tag.id)?.count || 0,
        })))
      }
      if (path === '/notes/api/tags' && req.method === 'GET') return json(allTags)
      if ((path === '/notes/api' || path === '/notes/api/') && req.method === 'GET')
        return json(await listNotes(env.DB, {
          page: pageNumber(url.searchParams.get('page')),
          tag: url.searchParams.get('tag') || '',
        }))
      if (path === '/notes/api/all' && req.method === 'GET')
        return json(await combinedData(env, pageNumber(url.searchParams.get('page')), url.searchParams.get('tag') || ''))
      if (path.startsWith('/notes/api/') && req.method === 'GET') {
        const id = decodeURIComponent(path.slice('/notes/api/'.length)).replace(/\/$/, '')
        if (!noteSlug.test(id)) return json({ error: '資料不存在' }, 404)
        const item = await getNote(env.DB, id)
        if (!item) return json({ error: '資料不存在' }, 404)
        if (url.searchParams.get('mail') === '1') {
          if (!item.slug || !item.published_at) return json({ error: '資料不存在' }, 404)
          const origin=siteUrl(env)
          // The daily digest renders the corresponding bookmark separately; avoid a duplicate embed.
          if (url.searchParams.get('reference') === '0') {
            return json({ id:item.id,slug:item.slug,status:item.status,published_at:item.published_at,
              tags:item.tags,title:noteTitle(item),bookmark_id:item.bookmark_id,
              html:noteBodyHtml(item,origin,'',{asReference:true,mathMode:'rss'}),
              canonical:origin+notePath(item) })
          }
          // Mail is a single-entry view: resolve the same canonical bookmark as the detail page.
          // A transient service error must not queue an incomplete email.
          const embeds=await bookmarkEmbeds([item],env,origin,{showReading:true,mathMode:'rss'})
          return json({ id:item.id,slug:item.slug,status:item.status,published_at:item.published_at,
            tags:item.tags,title:noteTitle(item),html:noteBodyHtml(item,origin,embeds[item.bookmark_id]||'',{mathMode:'rss'}),
            canonical:origin+notePath(item) })
        }
        return json(item)
      }
      if ((path === '/notes/' || path === '/notes') && req.method === 'GET')
        return publicNotesList(req, env)
      if (path === '/notes/feed.xml' && req.method === 'GET') {
        const tag = url.searchParams.get('tag') || ''
        const data = await listNotes(env.DB, { pageSize: 100, tag })
        const embeds = await bookmarkEmbeds(data.items, env, siteUrl(env), {mathMode:'rss'})
        return xml(rssXml(data.items, siteUrl(env), tag, embeds), 'application/rss+xml', Object.keys(embeds).length > 0)
      }
      if (path === '/notes/all/feed.xml' && req.method === 'GET') {
        const tag = url.searchParams.get('tag') || ''
        const [notes, blogs] = await Promise.all([
          listNotes(env.DB, { pageSize: 100, tag }),
          readBlogItems(env),
        ])
        if (blogs.error && !blogs.items.length)
          return new Response(blogs.error, { status: 503, headers: { 'Retry-After': '60' } })
        const embeds = await bookmarkEmbeds(notes.items, env, siteUrl(env), {mathMode:'rss'})
        return xml(allRssXml(notes.items, blogs.items, siteUrl(env), tag, embeds), 'application/rss+xml', Object.keys(embeds).length > 0)
      }
      if (path === '/notes/sitemap.xml' && req.method === 'GET') {
        const total = (await listNotes(env.DB, { pageSize: 1 })).total
        const notes = []
        for (let count = 0; count < total; count += 100) {
          const result = await listNotes(env.DB, { page: Math.floor(count / 100) + 1, pageSize: 100 })
          notes.push(...result.items)
        }
        return xml(sitemapXml(notes, siteUrl(env)))
      }
      if (req.method === 'GET') {
        // Existing ID links redirect only for public notes; private editor previews
        // retain the legacy static route and authentication checks.
        const oldId = path === '/notes/view/' || path === '/notes/view'
          ? url.searchParams.get('id') : null
        if (oldId && noteSlug.test(oldId)) {
          const existing = await getNote(env.DB, oldId)
          if (existing?.slug)
            return Response.redirect(url.origin + '/notes/' + encodeURIComponent(existing.slug) + '/', 308)
        }
        const match = path.match(/^\/notes\/([a-z0-9-]{1,100})\/?$/)
        if (match && !['view','editor','admin','api','all','page'].includes(match[1])) {
          const key = match[1]
          const note = noteSlug.test(key) ? await getNote(env.DB,key)
            : await getNoteBySlug(env.DB,key) || await getNoteByOldSlug(env.DB,key)
          if (note?.slug) {
            const canonical = '/notes/' + note.slug + '/'
            if (url.pathname !== canonical) return Response.redirect(url.origin + canonical,308)
            const [embeds,adjacent] = await Promise.all([bookmarkEmbeds([note], env, url.origin),adjacentNotes(env.DB,note)])
            return publicNotePage(req,note,embeds[note.bookmark_id] || '',adjacent)
          }
          return json({ error: '找不到隨筆' },404)
        }
      }
      // All other paths remain on the GitHub Pages static origin.
      if (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
        return json({ error: '不存在的 API' },404)
      return fetch(req)
    } catch (e) {
      if (e instanceof URIError) return json({ error: '網址格式無效' }, 400)
      const bad = e instanceof Error && /Markdown|Tag|tags|標題|狀態|JSON|請求|未知|Content-Type|資料|引用書籤|分類|AI/.test(e.message)
      return json({ error: bad ? e.message : '伺服器內部錯誤' }, bad ? 400 : 500)
    }
  },
}
export default worker
