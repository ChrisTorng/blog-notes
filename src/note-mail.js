const ready = new Set(['queued', 'duplicate', 'ineligible', 'needs_review'])
const maxAttempts = 7
const minute = 60_000
const backoff = [minute, 5*minute, 15*minute, 30*minute, 60*minute, 2*60*minute]
const leaseMs = 2*minute

export function noteMailEnabled(env) {
  return env.NOTE_MAIL_ENABLED === '1' && env.AUTH_MODE === 'access' &&
    typeof env.NOTE_MAIL?.notifyPublishedNote === 'function'
}

// Use in the note data transaction, not after it. For updates, insert while the
// authoring row is still a never-published draft. Its canonical slug and GUID
// survive unpublishing, so legacy notes cannot be sent on republish.
export function queueCreatedNote(db, id, publishedAt, now) {
  return db.prepare(`INSERT OR IGNORE INTO note_mail_outbox
    (note_id,published_at,run_after_ms,changed_at_ms) VALUES (?,?,?,?)`)
    .bind(id,publishedAt,now,now)
}
export function queueDraftNote(db, id, publishedAt, now) {
  return db.prepare(`INSERT OR IGNORE INTO note_mail_outbox
    (note_id,published_at,run_after_ms,changed_at_ms)
    SELECT id,?,?,? FROM notes WHERE id=? AND status='draft' AND published_at IS NULL
      AND NULLIF(slug,'') IS NULL AND NULLIF(rss_guid,'') IS NULL`)
    .bind(publishedAt,now,now,id)
}

async function finish(db, id, lease, state, now, next) {
  await db.prepare(`UPDATE note_mail_outbox SET state=?,run_after_ms=?,changed_at_ms=?,lease_token=NULL
    WHERE note_id=? AND state='pending' AND lease_token=?`).bind(state,next,now,id,lease).run()
}

export async function deliverNoteMail(env, id, now=Date.now()) {
  if (!noteMailEnabled(env)) return 'disabled'
  const lease=crypto.randomUUID()
  const claim=await env.DB.prepare(`UPDATE note_mail_outbox
    SET attempts=attempts+1,run_after_ms=?,changed_at_ms=?,lease_token=?
    WHERE note_id=? AND state='pending' AND run_after_ms<=?
    RETURNING published_at,attempts`).bind(now+leaseMs,now,lease,id,now).first()
  if (!claim) return 'idle'
  if (claim.attempts > maxAttempts) {
    await finish(env.DB,id,lease,'needs_review',now,now)
    return 'needs_review'
  }

  let status
  const note=await env.DB.prepare('SELECT status,published_at,slug FROM notes WHERE id=?').bind(id).first()
  if (!note || note.status !== 'published' || note.published_at !== claim.published_at) {
    status='ineligible'
  } else if (note.slug) {
    try {
      const result=await env.NOTE_MAIL.notifyPublishedNote({id,publishedAt:claim.published_at})
      status=result?.status==='disabled'?'unavailable':result?.status
    } catch {
      // An interrupted RPC can be retried: the receiving worker owns the
      // permanent idempotency claim and never retries an ambiguous Kit send.
      status='unavailable'
    }
  } else {
    // The D1 publication can survive an interruption before permalink setup.
    status='unavailable'
  }
  const ended=Math.max(now,Date.now())
  if (!ready.has(status) && status !== 'unavailable') status='needs_review'
  if (status==='unavailable' && claim.attempts >= maxAttempts) status='needs_review'
  const retry=status==='unavailable'
  const next=retry ? ended + backoff[Math.min(claim.attempts-1,backoff.length-1)] : ended
  await finish(env.DB,id,lease,retry?'pending':status,ended,next)
  return status
}

export function dispatchNoteMail(env, ctx, item, queued) {
  if (!queued || !item?.id || typeof ctx?.waitUntil !== 'function') return
  ctx.waitUntil(deliverNoteMail(env,item.id).catch(() => {
    console.error('Notes newsletter durable handoff delayed; pending lease will be recovered')
  }))
}

export async function drainNoteMail(env) {
  if (!noteMailEnabled(env)) return
  const rows=await env.DB.prepare(`SELECT note_id FROM note_mail_outbox
    WHERE state='pending' AND run_after_ms<=? ORDER BY run_after_ms,note_id LIMIT 3`).bind(Date.now()).all()
  await Promise.all((rows.results || []).map(({note_id})=>deliverNoteMail(env,note_id).catch(() => {
    console.error('Notes newsletter durable retry delayed')
  })))
}

export async function noteMailStatus(env) {
  const enabled=noteMailEnabled(env)
  if (!enabled) return {enabled,items:[]}
  const rows=await env.DB.prepare(`SELECT note_id,published_at,state,attempts,changed_at_ms
    FROM note_mail_outbox ORDER BY changed_at_ms DESC,note_id LIMIT 15`).all()
  return {enabled,items:rows.results || []}
}
