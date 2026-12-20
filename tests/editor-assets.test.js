import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readFile} from 'node:fs/promises'
import worker from '../src/index.js'
import {editorHtml,editorJavaScript,editorStateJavaScript} from '../src/editor-assets.generated.js'

const root = 'http://localhost'
const env = {AUTH_MODE:'local'}
const visit = (path, method='GET') => worker.fetch(new Request(root+path,{method}),env)
test('worker serves the reviewed editor HTML, not the fallback origin', async () => {
  const page = await visit('/notes/editor/?id=20261029-fc58ec9e3c')
  const text = await page.text()
  assert.equal(page.status,200)
  assert.equal(page.headers.get('cache-control'),'private, no-store')
  assert.match(text,/required placeholder="標題（必填）"/)
  assert.match(text,/editor\.js\?v=required-title-v2/)
  assert.ok(text.trimEnd().endsWith('</body></html>'))
  assert.equal(editorHtml, await readFile(new URL('../public/notes/editor/index.html',import.meta.url),'utf8'))
  const redirect = await visit('/notes/editor?id=20261029-fc58ec9e3c')
  assert.equal(redirect.status,308)
  assert.equal(redirect.headers.get('location'),root+'/notes/editor/?id=20261029-fc58ec9e3c')
  assert.equal((await visit('/notes/editor/','HEAD')).body,null)
})
test('exact same-origin editor script modules are served with JavaScript MIME', async () => {
  for (const [file, source] of [['editor.js',editorJavaScript],['editor-state.js',editorStateJavaScript]]) {
    const result = await visit('/notes/'+file+'?v=required-title-v2')
    assert.equal(result.status,200)
    assert.match(result.headers.get('content-type'),/^application\/javascript/)
    assert.equal(await result.text(),source)
    assert.equal(source,await readFile(new URL('../public/notes/'+file,import.meta.url),'utf8'))
  }
  assert.match(editorJavaScript,/readApiJson/)
  assert.match(editorStateJavaScript,/未填標題/)
})
