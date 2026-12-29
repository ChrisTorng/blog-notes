import { test } from 'node:test'
import assert from 'node:assert/strict'
import { XMLValidator } from 'fast-xml-parser'
import { noteArticleHtml, noteBodyHtml } from '../src/public-content.js'
import { rssXml, allRssXml } from '../src/feeds.js'
import { renderPublicMarkdown } from '../src/markdown.js'

const note={
  id:'20261107-1234567890',slug:'wo-de-xue-xi-xin-de',title:'我的學習心得',
  markdown:'[文章](/blog/example/)\n\n**重點**\n\n![圖片](/picture.png)\n\n<script>bad()</script>',
  tags:['ai'],status:'published',
  created_at:'2026-11-07T08:00:00.000Z',
  published_at:'2026-11-07T08:00:00.000Z',
  updated_at:'2026-11-07T08:00:00.000Z',
  bookmark_id:'7b746260-8314-48ac-87f1-541426562c35'
}

test('Notes public page, own RSS and combined RSS use identical complete HTML',()=>{
  const html=noteArticleHtml(note,'https://example.org','',{mathMode:'rss'})
  const feed=rssXml([note],'https://example.org')
  const combined=allRssXml([note],[],'https://example.org')
  for(const xml of [feed,combined]){
    assert.equal(XMLValidator.validate(xml),true)
    assert.ok(xml.includes('<content:encoded><![CDATA['+html+']]></content:encoded>'))
    assert.ok(xml.includes('<description>&lt;article'))
    assert.ok(xml.includes('<category>AI</category>'))
    assert.match(xml, /<div class="entry-meta"><time[^>]*>2026\/11\/7<\/time> <span class="entry-tags"><a[^>]*href="https:\/\/example\.org\/notes\/tags\/ai\/">#AI<\/a>/)
  }
  assert.ok(html.includes('<a href="https://example.org/blog/example/">文章</a>'))
  assert.ok(html.includes('<img src="https://example.org/picture.png"'))
  assert.ok(html.includes('<strong>重點</strong>'))
  assert.ok(html.includes('引用書籤'))
  assert.match(html, /<p class="entry-reference-label"[^>]*><strong>引用書籤<\/strong><\/p>/)
  assert.ok(html.includes('/bookmarks/view/?id='))
  assert.ok(html.includes('#AI'))
  assert.ok(!html.includes('<script>'))
})

test('Notes Markdown relative URLs share root-based resolution and reject scripts',()=>{
  assert.ok(renderPublicMarkdown('[link](./test)','https://example.org/notes/slug/')
    .includes('href="https://example.org/test"'))
  assert.doesNotMatch(renderPublicMarkdown('[bad](javascript:alert(1))','https://example.org/'),/href="javascript:/)
  assert.match(renderPublicMarkdown('![圖片](/blog-assets/images/a.png)','https://christorng.idv.tw'),/src="https:\/\/assets.christorng.idv.tw\/images\/a.png"/)
})

test('Notes RSS preserves original GUID after changing its public permalink',()=>{
  const old='https://christorng.idv.tw/notes/wo-de-xue-xi-xin-de/';
  const changed={...note,slug:'my-learning-experience',rss_guid:old};
  const rss=rssXml([changed],'https://christorng.idv.tw');
  const combined=allRssXml([changed],[],'https://christorng.idv.tw');
  for(const xml of [rss,combined]){
    assert.ok(xml.includes('<link>https://christorng.idv.tw/notes/my-learning-experience/</link>'));
    assert.ok(xml.includes('<guid isPermaLink="true">'+old+'</guid>'));
    assert.equal(XMLValidator.validate(xml),true);
  }
});


test('note title itself is the permanent link in page and RSS',()=>{
  const html=noteArticleHtml(note,'https://example.org');
  assert.match(html,/<h1[^>]*><a[^>]*href="https:\/\/example\.org\/notes\/wo-de-xue-xi-xin-de\/"/);
  assert.doesNotMatch(html,/隨筆永久連結/);
});


test('mixed timeline shares note body without duplicating its heading or tags',()=>{
  const body=noteBodyHtml(note,'https://example.org','<article>短摘要</article>');
  assert.match(body,/引用書籤/);
  assert.match(body,/短摘要/);
  assert.match(body,/<strong>重點<\/strong>/);
  assert.doesNotMatch(body,/隨筆永久連結|我的學習心得|#AI/);
});
test('combined article feed shows visible hashtags while retaining category metadata',()=>{
  const feed=allRssXml([], [{kind:'blog',date:'2026-11-07',title:'Article',url:'https://example.org/blog/article/',summary:'摘要',tags:['ai']}], 'https://example.org');
  assert.equal(XMLValidator.validate(feed),true);
  assert.match(feed, /#AI/);
  assert.match(feed, /<category>AI<\/category>/);
  assert.match(feed, /https:\/\/example\.org\/tags\/ai\//);
});

test('web Notes uses one metadata row, localized canonical tags, and optional homepage kind',()=>{
 const html=noteArticleHtml(note,'https://example.org','',{layout:'list',showKind:true});
 assert.match(html,/<div class="entry-meta"><time[^>]*>2026\/11\/7<\/time> <span class="entry-tags"><a[^>]*href="https:\/\/example\.org\/notes\/tags\/ai\/">#AI<\/a><\/span> <span class="story-kind">隨筆<\/span><\/div><h2 class="entry-list-title /);
 assert.equal((html.match(/#AI/g)||[]).length,1);
 assert.match(noteArticleHtml(note,'https://example.org'),/<h1 class="entry-title /);
 const ref=noteArticleHtml(note,'https://example.org','',{asReference:true});
 assert.match(ref,/<div class="entry-meta"[^>]*><time[^>]*>2026\/11\/7<\/time> <span class="entry-tags"><a[^>]*href="https:\/\/example\.org\/notes\/tags\/ai\/">#AI<\/a>/);
 assert.match(ref,/<h2 class="entry-reference-title/);
 assert.doesNotMatch(ref,/entry-title|<hr>/);
});


test('rich Notes RSS uses Taipei date across UTC midnight boundary, without changing metadata',()=>{
 for(const [instant,visible] of [['2026-11-26T15:59:59.000Z','2026/11/26'],['2026-11-26T16:00:00.000Z','2026/11/27'],['2026-12-31T23:45:00.000Z','2027/1/1'],['2026-11-27T00:00:00+08:00','2026/11/27']]){
  const published={...note,published_at:instant};
  const rich=noteArticleHtml(published,'https://example.org','',{mathMode:'rss'});
  const web=noteArticleHtml(published,'https://example.org');
  assert.ok(web.includes('datetime="'+instant+'">'+visible+'</time>'));
  assert.doesNotMatch(noteArticleHtml(published,'https://example.org','',{asReference:true}),new RegExp('>'+visible+'</time>'));
  assert.ok(rich.includes('datetime="'+instant+'">'+visible+'</time>'));
  assert.doesNotMatch(noteArticleHtml(published,'https://example.org','',{asReference:true,mathMode:'rss'}),new RegExp('>'+visible+'</time>'));
  for(const xml of [rssXml([published],'https://example.org'),allRssXml([published],[],'https://example.org')]){
   assert.equal(XMLValidator.validate(xml),true);
   assert.ok(xml.includes('<pubDate>'+new Date(instant).toUTCString()+'</pubDate>'));
   assert.ok(xml.includes('<category>AI</category>'));
   assert.ok(xml.includes('<![CDATA['+rich+']]>'));
  }
 }
});
