import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import worker from '../src/index.js'
import { createNote, getNote, getNoteBySlug, listNotes, updateNote } from '../src/data.js'
import { rssXml, allRssXml, sitemapXml } from '../src/feeds.js'
import { deliverNoteMail, drainNoteMail, noteMailStatus } from '../src/note-mail.js'

function database() {
  const db = new DatabaseSync(':memory:')
  const wrap = (sql, args=[]) => ({
    bind: (...next) => wrap(sql,next),
    first: () => db.prepare(sql).get(...args) || null,
    all: () => ({results:db.prepare(sql).all(...args)}),
    run: () => ({meta:{changes:db.prepare(sql).run(...args).changes}}),
  })
  for (const name of readdirSync(new URL('../migrations/',import.meta.url)).sort())
    db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'))
  return {
    prepare: (sql) => wrap(sql),
    batch: (stmts) => {
      db.exec('BEGIN')
      try {
        const results=stmts.map(s=>s.run())
        db.exec('COMMIT')
        return results
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    query: (...args) => db.prepare(args[0]).all(...args.slice(1)),
    exec: sql => db.exec(sql),
  }
}
const fixture=(title,status='draft')=>({title,markdown:'Body [go](/about/) <script>bad()</script>',tags:['ai'],status})

test('first explicit publication is atomic; draft, subsequent edits and republishing never enqueue again',async()=>{
  const db=database(), marks=[]
  const onNew=()=>marks.push('new')
  const draft=await createNote(db,fixture('Initial draft'),null,onNew)
  assert.equal(db.query('SELECT COUNT(*) AS n FROM note_mail_outbox')[0].n,0)
  const [version]=await Promise.all([
    updateNote(db,draft.id,fixture('First publish','published'),null,onNew),
    updateNote(db,draft.id,fixture('Simultaneous update','published'),null,onNew)
  ])
  assert.equal(marks.length,1)
  const [event]=db.query('SELECT * FROM note_mail_outbox')
  assert.equal(event.note_id,draft.id)
  assert.equal(event.published_at,version.published_at)
  await updateNote(db,draft.id,fixture('Edited afterward','published'),null,onNew)
  await updateNote(db,draft.id,fixture('Withdrawn again'),null,onNew)
  await updateNote(db,draft.id,fixture('Republished','published'),null,onNew)
  assert.equal(marks.length,1)
  assert.equal(db.query('SELECT COUNT(*) AS n FROM note_mail_outbox')[0].n,1)
})

test('no backfill or old-note republication; unsent new note stays pending independently of public save',async()=>{
  const db=database();let queued=0
  const old=await createNote(db,fixture('Before automation','published'))
  await updateNote(db,old.id,fixture('Old withdrawn'))
  await updateNote(db,old.id,fixture('Old reissue','published'),null,()=>queued++)
  assert.equal(queued,0)
  const item=await createNote(db,fixture('After automation','published'),null,()=>queued++)
  assert.equal(queued,1)
  assert.equal((await getNote(db,item.id)).status,'published')
  assert.equal(db.query('SELECT state FROM note_mail_outbox')[0].state,'pending')
})


test('edits and re-publication preserve the first date, permalink, list position and RSS item',async()=>{
  const db=database()
  const old=await createNote(db,fixture('Older note','published'))
  const original='2025-11-15T01:02:03.000Z'
  db.prepare('UPDATE notes SET published_at=? WHERE id=?').bind(original,old.id).run()
  const newer=await createNote(db,fixture('Newer note','published'))
  const edit=await updateNote(db,old.id,fixture('Older note edited','published'))
  assert.equal(edit.published_at,original)
  const privateEdit=await updateNote(db,old.id,fixture('Older note withdrawn'))
  assert.equal(privateEdit.published_at,original)
  assert.equal(await getNote(db,old.id),null)
  assert.equal(await getNoteBySlug(db,old.slug),null)
  assert.deepEqual((await listNotes(db)).items.map(n=>n.id),[newer.id])
  const republished=await updateNote(db,old.id,fixture('Older note republished','published'))
  assert.equal(republished.published_at,original)
  assert.equal(republished.slug,old.slug)
  assert.equal(republished.rss_guid,old.rss_guid)
  assert.notEqual(republished.updated_at,original)
  const {items}=await listNotes(db)
  assert.deepEqual(items.map(n=>n.id),[newer.id,old.id])
  const site='https://christorng.idv.tw'
  for (const feed of [rssXml(items,site),allRssXml(items,[],site)]) {
    assert.ok(feed.indexOf('Newer note')<feed.indexOf('Older note republished'))
    assert.ok(feed.includes('<pubDate>'+new Date(original).toUTCString()+'</pubDate>'))
    assert.ok(feed.includes('<guid isPermaLink="true">'+old.rss_guid+'</guid>'))
  }
  // The sitemap's last-modified field is not the publication time.
  assert.ok(sitemapXml(items,site).includes('<lastmod>'+republished.updated_at+'</lastmod>'))
})

test('a legacy withdrawn note with an outbox recovers its exact original date without a new event',async()=>{
  const db=database()
  const old=await createNote(db,fixture('Legacy published note','published'),null,()=>{})
  const original='2025-11-15T01:02:03.000Z'
  db.prepare("UPDATE notes SET status='draft',published_at=NULL WHERE id=?").bind(old.id).run()
  db.prepare('UPDATE note_mail_outbox SET published_at=? WHERE note_id=?').bind(original,old.id).run()
  const restored=await updateNote(db,old.id,fixture('Legacy restored','published'),null,()=>assert.fail('unexpected mail'))
  assert.equal(restored.published_at,original)
  assert.equal(restored.rss_guid,old.rss_guid)
  assert.equal(db.query('SELECT count(*) n FROM note_mail_outbox')[0].n,1)
})

test('failed D1 publication rolls back the first-publication event',async()=>{
  const db=database(), draft=await createNote(db,fixture('Draft to roll back'))
  db.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON note_tags BEGIN SELECT RAISE(ABORT,'fixture'); END")
  await assert.rejects(updateNote(db,draft.id,fixture('Attempt','published'),null,()=>assert.fail()),/fixture/)
  assert.equal((await getNote(db,draft.id,true)).status,'draft')
  assert.equal(db.query('SELECT * FROM note_mail_outbox').length,0)
})

test('bounded retry, single leased RPC and terminal outcomes, never invoking local/disabled transport',async()=>{
  const db=database(), note=await createNote(db,fixture('Outbound','published'),null,()=>{})
  const calls=[]
  let state='disabled'
  const env={DB:db,AUTH_MODE:'access',NOTE_MAIL_ENABLED:'1',NOTE_MAIL:{notifyPublishedNote:async(input)=>{
    calls.push(input)
    return {status:state}
  }}}
  assert.equal(await deliverNoteMail({...env,AUTH_MODE:'local'},note.id),'disabled')
  assert.equal(await deliverNoteMail({...env,NOTE_MAIL_ENABLED:'0'},note.id),'disabled')
  assert.equal(calls.length,0)
  const outcomes=await Promise.all([deliverNoteMail(env,note.id),deliverNoteMail(env,note.id)])
  assert.deepEqual(outcomes.sort(),['idle','unavailable'])
  assert.deepEqual(calls,[{id:note.id,publishedAt:note.published_at}])
  assert.equal((await noteMailStatus(env)).items[0].state,'pending')
  assert.equal(await deliverNoteMail(env,note.id),'idle')
  let due=db.query('SELECT run_after_ms FROM note_mail_outbox')[0].run_after_ms
  state='needs_review'
  assert.equal(await deliverNoteMail(env,note.id,due),'needs_review')
  assert.equal(await deliverNoteMail(env,note.id,due+60_000),'idle')
  assert.equal(calls.length,2)
  assert.equal((await noteMailStatus(env)).items[0].state,'needs_review')
  assert.deepEqual(await noteMailStatus({...env,NOTE_MAIL_ENABLED:'0'}),{enabled:false,items:[]})

  state='unavailable'
  const exhausted=await createNote(db,fixture('Retry budget','published'),null,()=>{})
  for(let n=1;n<=7;n++){
    due=db.query('SELECT run_after_ms FROM note_mail_outbox WHERE note_id=?',exhausted.id)[0].run_after_ms
    assert.equal(await deliverNoteMail(env,exhausted.id,due),n<7?'unavailable':'needs_review')
  }
  assert.equal((await noteMailStatus(env)).items.find(x=>x.note_id===exhausted.id).attempts,7)
  const total=calls.length
  await drainNoteMail(env)
  assert.equal(calls.length,total)
})

test('withdrawn note never leaves the outbox for the receiver',async()=>{
  const db=database(), note=await createNote(db,fixture('Withdraw me','published'),null,()=>{})
  await updateNote(db,note.id,fixture('Withdrawn'))
  const env={DB:db,AUTH_MODE:'access',NOTE_MAIL_ENABLED:'1',NOTE_MAIL:{
    notifyPublishedNote:async()=>assert.fail('withdrawn note sent'),
  }}
  assert.equal(await deliverNoteMail(env,note.id),'ineligible')
  assert.equal((await noteMailStatus(env)).items[0].state,'ineligible')
})

test('public mail projection renders only published notes safely and returns exact canonical metadata',async()=>{
  const db=database()
  const [pub,draft]=await Promise.all([createNote(db,fixture('Public projection','published')),createNote(db,fixture('Private projection'))])
  const url='https://christorng.idv.tw/notes/api/'
  const denied=await worker.fetch(new Request(url+draft.id+'?mail=1'),{DB:db})
  assert.equal(denied.status,404)
  const answer=await worker.fetch(new Request(url+pub.id+'?mail=1'),{DB:db})
  assert.equal(answer.status,200)
  const row=await answer.json()
  assert.deepEqual(Object.keys(row).sort(),['canonical','html','id','published_at','slug','status','tags','title'])
  assert.equal(row.title,pub.title)
  assert.equal(row.published_at,pub.published_at)
  assert.equal(row.canonical,'https://christorng.idv.tw/notes/'+pub.slug+'/')
  assert.match(row.html,/href="https:\/\/christorng\.idv\.tw\/about\/"/)
  assert.doesNotMatch(row.html,/<script/)
})

test('mail projection embeds the published bookmark and complete reading summary',async()=>{
 const db=database(), bookmark='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const note=await createNote(db,{...fixture('Referenced mail','published'),bookmark_id:bookmark});
 let seen=0;
 const BOOKMARKS={async fetch(req){seen++;const url=new URL(req.url);assert.equal(url.pathname,'/bookmarks/api/embed/'+bookmark);assert.equal(url.searchParams.get('reading'),'1');assert.equal(url.searchParams.get('math'),'rss');return new Response('<article><h1>書籤標題</h1><p>完整普通摘要</p><section id="reading-summary">精讀摘要完整內容</section></article>');}};
 const response=await worker.fetch(new Request('https://christorng.idv.tw/notes/api/'+note.id+'?mail=1'),{DB:db,BOOKMARKS});
 assert.equal(response.status,200);const row=await response.json();assert.equal(seen,1);
 assert.match(row.html,/引用書籤/);assert.match(row.html,/書籤標題/);assert.match(row.html,/完整普通摘要/);assert.match(row.html,/精讀摘要完整內容/);assert.doesNotMatch(row.html,/查看目前內容/);
});

test('daily digest projection avoids the embedded bookmark and is public-only',async()=>{
 const db=database(), bookmark='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const note=await createNote(db,{...fixture('Daily digest note','published'),bookmark_id:bookmark});
 const draft=await createNote(db,{...fixture('Private digest note'),bookmark_id:bookmark});
 const env={DB:db,BOOKMARKS:{async fetch(){assert.fail('daily digest must not resolve an embed')}}};
 const base='https://christorng.idv.tw/notes/api/';
 const response=await worker.fetch(new Request(base+note.id+'?mail=1&reference=0'),env);
 assert.equal(response.status,200);
 const row=await response.json();
 assert.equal(row.bookmark_id,bookmark);assert.equal(row.published_at,note.published_at);
 assert.equal(row.canonical,'https://christorng.idv.tw/notes/'+note.slug+'/');
 assert.match(row.html,/href="https:\/\/christorng\.idv\.tw\/about\/"/);
 assert.doesNotMatch(row.html,/引用書籤|<script/);
 assert.equal((await worker.fetch(new Request(base+draft.id+'?mail=1&reference=0'),env)).status,404);
});
