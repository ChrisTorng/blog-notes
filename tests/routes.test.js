import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.js'
test('Worker rejects anonymous editor HTML and protects the admin data API', async () => {
  assert.equal(
    (await worker.fetch(new Request('https://example.org/notes/editor/'), {}))
      .status,
    401
  )
  assert.equal(
    (
      await worker.fetch(
        new Request('https://example.org/notes/api/admin/'),
        {}
      )
    ).status,
    401
  )
})
test('combined RSS fails explicitly rather than publishing a partial feed', async () => {
  const db = {
    prepare(sql) {
      return {
        bind() {
          return {
            first: async () => ({ total: 0 }),
            all: async () => ({ results: [] }),
          }
        },
      }
    },
  }
  const response = await worker.fetch(
    new Request('https://example.org/notes/all/feed.xml'),
    { DB: db, BLOG_FEED_URL: 'http://127.0.0.1:1/unavailable' }
  )
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('Retry-After'), '60')
})

test('legacy note slug permanently redirects to the new English canonical slug',async()=>{
  const db={prepare(sql){return {bind(){return {async first(){
    if(!sql.includes('note_slug_redirects'))return null;
    return {id:'20261116-de30a1b21e',slug:'using-an-emudhra-certificate',
      title:null,markdown:'eMudhra 憑證',status:'published',tags:'[]',
      created_at:'2026-11-16T00:00:00Z',published_at:'2026-11-16T00:00:00Z'};
  }}}}}};
  const result=await worker.fetch(new Request('https://example.org/notes/emudhra-ping-zheng/'),{DB:db});
  assert.equal(result.status,308);
  assert.equal(result.headers.get('location'),'https://example.org/notes/using-an-emudhra-certificate/');
});


test('invalid authenticated drafts and publications return JSON before any write', async (t) => {
  // Workers supplies this constant-time wrapper; Node's WebCrypto does not.
  const { timingSafeEqual } = await import('node:crypto')
  const old = Object.getOwnPropertyDescriptor(crypto.subtle, 'timingSafeEqual')
  if (!old) {
    Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
      configurable: true,
      value: (a,b) => timingSafeEqual(Buffer.from(a), Buffer.from(b)),
    })
    t.after(() => delete crypto.subtle.timingSafeEqual)
  }
  const token = 'private-isolated-test-token-for-notes'
  let prepareCalls = 0
  const env = { AUTH_MODE: 'local', LOCAL_ADMIN_TOKEN: token,
    DB: {prepare() { prepareCalls++; throw new Error('must not write invalid inputs') }} }
  const request = (body, path='/notes/api/admin/') => new Request('http://localhost'+path,{
    method:'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type':'application/json'}, body,
  })
  for (const [body,error] of [
    [{title:' ',markdown:'',status:'draft'}, /標題/],
    [{title:' ',markdown:'這一行不能當標題',status:'draft'}, /標題/],
    [{title:'題',markdown:' ',status:'published'}, /內文/],
    [{title:' ',markdown:'本文',status:'published'}, /標題/],
  ]) {
    const response = await worker.fetch(request(JSON.stringify(body)), env)
    assert.equal(response.status, 400)
    assert.match(response.headers.get('content-type'), /^application\/json/)
    assert.match((await response.json()).error, error)
  }
  const preview = await worker.fetch(request(JSON.stringify({markdown:'這一行不能當標題'}), '/notes/api/admin/preview'), env)
  assert.deepEqual(await preview.json(),{title:'隨筆',html:'<p>這一行不能當標題</p>\n'})
  assert.equal(prepareCalls, 0)
})
