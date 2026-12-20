import {displayDate} from './display-date.js';
import { allTags } from './data.js';
import { renderMathTitle } from './math-content.js';
import { htmlEscape as esc, notePath, noteTitle, renderPublicMarkdown } from './markdown.js';

const names = new Map(allTags.map(t=>[t.id,t.displayName]));

export const displayTag = id => names.get(id)||id;

// Reuse the same body on mixed timelines, note lists, detail pages and feeds.
export function noteBodyHtml(note,siteUrl,bookmarkHtml='',{asReference=false,mathMode='web'}={}) {
  const bookmark=!asReference && note.bookmark_id
    ? '<aside class="mt-3 min-w-0 rounded-r-lg border-l-4 border-primary-500 bg-gray-50/60 px-3 py-2 dark:bg-gray-800/40" aria-label="引用書籤">'+
      '<hr><p><strong>引用書籤</strong></p>'+(bookmarkHtml || '<p class="text-sm">引用書籤：<a class="text-primary-500" href="/bookmarks/view/?id='+
        encodeURIComponent(note.bookmark_id)+'">查看目前內容</a></p>')+'</aside>' : '';
  const markdown=renderPublicMarkdown(note.markdown,siteUrl,mathMode);
  return bookmark+'<div class="mt-3 prose max-w-none text-sm dark:prose-invert">'+markdown+'</div>';
}

// Canonical full-content HTML shared by the public note page and both RSS feeds.
export function noteArticleHtml(note,siteUrl,bookmarkHtml='',{asReference=false,mathMode='web',layout='detail',showKind=false}={}) {
  const timestamp=note.published_at||note.created_at;
  const date=timestamp.slice(0,10);
  const rssDate=mathMode==='rss'&&!asReference?displayDate(timestamp):null;
  const web=mathMode==='web'&&!asReference;
  const topMeta=!asReference;
  const tags=note.tags.map(id=>
    '<a class="text-primary-500" href="'+esc(siteUrl)+(topMeta?'/notes/tags/':'/notes/?tag=')+encodeURIComponent(id)+(topMeta?'/':'')+'">#'+
      esc(displayTag(id))+'</a>').join(' ');
  const title=renderMathTitle(noteTitle(note),mathMode);
  const heading=asReference
    ? '<h2 class="mt-2 text-xl leading-snug font-bold"><a class="text-primary-500" href="'+
      esc(siteUrl+notePath(note))+'">'+title+'</a></h2>'
    : '<'+(web&&layout==='list'?'h2':'h1')+' class="'+(web?(layout==='list'?'entry-list-title ':'entry-title '):'')+'mt-2 text-xl leading-snug font-bold"><a class="text-primary-500 hover:text-primary-600 dark:hover:text-primary-400" href="'+esc(siteUrl+notePath(note))+'">'+title+'</a></'+(web&&layout==='list'?'h2':'h1')+'>';
  const time='<time class="text-xs text-gray-500" datetime="'+esc(rssDate?.datetime??date)+'">'+esc(rssDate?.date??date)+'</time>';
  const meta=topMeta?'<div class="entry-meta">'+time+(tags?' <span class="entry-tags">'+tags+'</span>':'')+(web&&showKind?' <span class="story-kind">隨筆</span>':'')+'</div>':time;
  return '<article class="border-b border-gray-300/40 py-4 dark:border-gray-700">'+
    meta+
    heading+
    noteBodyHtml(note,siteUrl,bookmarkHtml,{asReference,mathMode})+
    (topMeta?'':'<div class="mt-3 flex flex-wrap gap-2 text-sm">'+tags+'</div>')+'</article>';
}
