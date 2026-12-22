// Reads posts and comments out of Reddit's own web pages, for when the .json and RSS feeds are
// closed (Reddit refuses .json since 2026 and ended RSS on November 13, 2026). The pages are
// fetched by the Reddit tab relay, so they come back as the logged-in user sees them.
//
// Two layouts are understood:
//   - old.reddit.com: <div class="thing link" data-fullname="t3_..." data-author=... data-score=...>
//   - www.reddit.com: <shreddit-post id="t3_..." author=... score=... post-title=...> and
//     <shreddit-comment thingid="t1_..." author=... score=... depth=... parentid=...>
// The page is parsed with DOMParser, which never runs its scripts.

// ---- Small DOM helpers ------------------------------------------------------------------

const num = (v) => {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

const seconds = (v) => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t / 1000 : null;
};

function absolute(href, base = 'https://www.reddit.com') {
  if (!href) return '';
  try {
    return new URL(href, base).href;
  } catch {
    return href;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

// First element matching `sel` inside `el` that belongs to `el` itself, not to a nested element of
// the same tag (e.g. a comment's own body, not a reply's).
function own(el, sel, tag) {
  for (const found of el.querySelectorAll(sel)) {
    if (found.parentElement?.closest(tag) === el) return found;
  }
  return null;
}

function pageTitle(doc) {
  return (doc.querySelector('title')?.textContent || '').trim();
}

export function parseHtml(text) {
  return new DOMParser().parseFromString(text, 'text/html');
}

const isNew = (doc) => !!doc.querySelector('shreddit-post, shreddit-comment');
const isOld = (doc) => !!doc.querySelector('.thing.link, .commentarea');

export function layoutOf(doc) {
  if (isNew(doc)) return 'new';
  if (isOld(doc)) return 'old';
  return null;
}

function notAPage(doc, what) {
  const title = pageTitle(doc);
  return `The page has no ${what}${title ? ` (its title is "${title.slice(0, 80)}")` : ''}: usually a block, login or "are you human" page`;
}

// ---- Validation -------------------------------------------------------------------------------

export const validateHtmlListing = (doc) => (doc.querySelector('shreddit-post, .thing.link') ? null : notAPage(doc, 'posts'));
export const validateHtmlThread = (doc) => (layoutOf(doc) ? null : notAPage(doc, 'post or replies'));

// ---- Listings -----------------------------------------------------------------------------------

// Posts come back shaped like Reddit's JSON `data` objects, so the rest of the app treats them the same.
function newPost(el) {
  const id = (el.getAttribute('id') || '').replace(/^t3_/, '');
  const permalink = el.getAttribute('permalink') || '';
  const type = el.getAttribute('post-type') || '';
  const href = absolute(el.getAttribute('content-href') || '');
  const self = type === 'text' || !href || (permalink && href.includes(`/comments/${id}`));
  const body = el.querySelector('[slot="text-body"]');
  const md = body?.querySelector('.md') || body;
  return {
    id,
    subreddit: el.getAttribute('subreddit-name') || (el.getAttribute('subreddit-prefixed-name') || '').replace(/^r\//, ''),
    author: el.getAttribute('author') || '[deleted]',
    title: el.getAttribute('post-title') || el.querySelector('[slot="title"]')?.textContent.trim() || '(no subject)',
    selftext_html: md ? md.innerHTML.trim() : '',
    selftext: md ? md.textContent.trim() : '',
    url: self ? undefined : href,
    is_self: self,
    // The feed can leave a text post's body out; it arrives with the thread page.
    body_unknown: self && !md,
    domain: el.getAttribute('domain') || (self ? '' : hostOf(href)),
    post_hint: type === 'image' ? 'image' : undefined,
    score: num(el.getAttribute('score')),
    num_comments: num(el.getAttribute('comment-count')),
    created_utc: seconds(el.getAttribute('created-timestamp')),
    over_18: el.hasAttribute('nsfw'),
    stickied: el.hasAttribute('stickied') || el.hasAttribute('pinned'),
    permalink,
  };
}

function oldBody(thing) {
  let md = thing.querySelector('.usertext-body .md');
  if (!md) {
    // Listings keep a self post's text in the expando's data-cachedhtml until it is opened.
    const cached = thing.querySelector('.expando[data-cachedhtml]')?.getAttribute('data-cachedhtml');
    if (cached) md = parseHtml(cached).querySelector('.md');
  }
  return md;
}

function oldPost(thing) {
  const id = (thing.getAttribute('data-fullname') || '').replace(/^t3_/, '');
  const rawUrl = thing.getAttribute('data-url') || '';
  const self = thing.classList.contains('self') || rawUrl.startsWith('/r/') || rawUrl.includes(`/comments/${id}`);
  const ts = num(thing.getAttribute('data-timestamp'));
  const md = oldBody(thing);
  const url = self ? undefined : absolute(rawUrl);
  return {
    id,
    subreddit: thing.getAttribute('data-subreddit') || '',
    author: thing.getAttribute('data-author') || '[deleted]',
    title: thing.querySelector('a.title')?.textContent.trim() || '(no subject)',
    selftext_html: md ? md.innerHTML.trim() : '',
    selftext: md ? md.textContent.trim() : '',
    url,
    is_self: self,
    // old.reddit.com listings usually leave a text post's body out; it arrives with the thread page.
    body_unknown: self && !md,
    domain: self ? '' : thing.getAttribute('data-domain') || hostOf(url),
    score: num(thing.getAttribute('data-score')),
    num_comments: num(thing.getAttribute('data-comments-count')),
    created_utc: ts ? ts / 1000 : null,
    over_18: thing.getAttribute('data-nsfw') === 'true' || thing.classList.contains('over18'),
    stickied: thing.classList.contains('stickied'),
    permalink: thing.getAttribute('data-permalink') || '',
  };
}

// The cursor for the next page: on old.reddit.com the "after" id; on www.reddit.com the address of
// the "more posts" fragment that infinite scroll would load (a /svc/shreddit/... path).
function nextCursor(doc, layout) {
  if (layout === 'old') {
    const href = doc.querySelector('.nav-buttons .next-button a, .next-button a')?.getAttribute('href');
    if (!href) return null;
    try {
      return new URL(href, 'https://old.reddit.com').searchParams.get('after');
    } catch {
      return null;
    }
  }
  const partial = [...doc.querySelectorAll('faceplate-partial[src], [src*="/svc/shreddit/"]')]
    .map((p) => p.getAttribute('src'))
    .find((src) => src && src.includes('/svc/shreddit/') && /[?&]after=/.test(src) && !src.includes('comment'));
  return partial || null;
}

// Returns { posts, after } with posts as JSON-like `data` objects.
export function readHtmlListing(doc) {
  const layout = layoutOf(doc);
  const seen = new Set();
  const els = layout === 'new'
    ? [...doc.querySelectorAll('shreddit-post')]
    : [...doc.querySelectorAll('.thing.link')].filter((t) => !t.classList.contains('promoted') && !t.classList.contains('promotedlink'));
  const posts = els.map(layout === 'new' ? newPost : oldPost).filter((p) => {
    if (!p.id || seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
  return { posts, after: nextCursor(doc, layout) };
}

// ---- Threads -----------------------------------------------------------------------------------------

// A placeholder for replies the page left out. Loading it fetches `htmlUrl` and keeps the replies of
// `parentName` found there, minus the ones already shown (`skip`).
function more({ parentName, htmlUrl, skip = [], label, key }) {
  return {
    type: 'more',
    key: key || `more:${parentName}:${htmlUrl}`,
    parentName,
    children: [],
    count: 0,
    isContinue: true,
    label,
    htmlUrl,
    skip,
  };
}

function comment({ name, author, bodyHtml, score, created, isOp }) {
  return {
    type: 'comment',
    key: name,
    id: name.replace(/^t1_/, ''),
    name,
    author: author || '[deleted]',
    bodyHtml: bodyHtml || '<p>[deleted]</p>',
    score,
    created,
    isOp,
    replies: [],
  };
}

const keysOf = (nodes) => nodes.filter((n) => n.type === 'comment').map((n) => n.key);

// www.reddit.com: comments may be nested in the DOM or listed flat with parentid, so both are used.
function readNewThread(doc, post, pageUrl) {
  const opAuthor = post?.author;
  const top = [];
  const byName = new Map();
  for (const el of doc.querySelectorAll('shreddit-comment')) {
    const name = el.getAttribute('thingid') || el.getAttribute('id') || '';
    if (!name.startsWith('t1_') || byName.has(name)) continue;
    const body = own(el, '[slot="comment"]', 'shreddit-comment');
    const time = own(el, 'faceplate-timeago[ts], time[datetime]', 'shreddit-comment');
    const author = el.getAttribute('author') || '[deleted]';
    const node = comment({
      name,
      author,
      bodyHtml: body ? body.innerHTML.trim() : '',
      score: num(el.getAttribute('score')),
      created: seconds(el.getAttribute('created') || time?.getAttribute('ts') || time?.getAttribute('datetime')),
      isOp: el.hasAttribute('is-submitter') || (!!opAuthor && author === opAuthor && author !== '[deleted]'),
    });
    node.permalink = el.getAttribute('permalink') || '';
    byName.set(name, node);
    const domParent = el.parentElement?.closest('shreddit-comment');
    const parentName = (domParent && (domParent.getAttribute('thingid') || domParent.getAttribute('id'))) || el.getAttribute('parentid') || '';
    const holder = byName.get(parentName);
    if (holder) holder.replies.push(node);
    else top.push(node);
  }

  // "More replies" buttons. GET fragments can be fetched as they are; the others (loading="action")
  // need a form post, so the comment's own page stands in for them.
  const placed = new Set();
  for (const p of doc.querySelectorAll('faceplate-partial[src]')) {
    const src = p.getAttribute('src') || '';
    if (!src.includes('/svc/shreddit/') || !src.includes('comment')) continue;
    const owner = p.closest('shreddit-comment');
    const ownerName = owner && (owner.getAttribute('thingid') || owner.getAttribute('id'));
    const holder = ownerName ? byName.get(ownerName) : null;
    const parentName = holder ? holder.name : `t3_${post?.id || ''}`;
    if (placed.has(parentName)) continue;
    const siblings = holder ? holder.replies : top;
    const get = p.getAttribute('loading') !== 'action';
    const htmlUrl = get ? absolute(src) : holder?.permalink ? absolute(holder.permalink) : pageUrl;
    if (!htmlUrl) continue;
    placed.add(parentName);
    siblings.push(more({ parentName, htmlUrl, skip: keysOf(siblings), label: 'Load more replies' }));
  }
  return top;
}

// old.reddit.com: comments nest as .thing > .child > .sitetable > .thing.
// The same thread page asking for as many replies as old.reddit.com gives (500).
function biggerPage(pageUrl) {
  try {
    const u = new URL(pageUrl);
    u.searchParams.set('limit', '500');
    return u.href;
  } catch {
    return pageUrl;
  }
}

function readOldComments(table, post, parentName, pageUrl) {
  const nodes = [];
  if (!table) return nodes;
  for (const thing of table.querySelectorAll(':scope > .thing')) {
    if (thing.classList.contains('morechildren')) {
      // "load more comments" posts to /api/morechildren; the parent's own page lists them instead.
      const parentLink = parentName.startsWith('t1_') ? table.closest('.thing.comment')?.getAttribute('data-permalink') : null;
      nodes.push(more({
        parentName,
        htmlUrl: parentLink ? absolute(parentLink, 'https://old.reddit.com') : biggerPage(pageUrl),
        skip: keysOf(nodes),
        label: 'Load more replies',
      }));
      continue;
    }
    if (thing.classList.contains('morerecursion')) {
      const href = thing.querySelector('a')?.getAttribute('href');
      if (href) nodes.push(more({ parentName, htmlUrl: absolute(href, 'https://old.reddit.com') }));
      continue;
    }
    if (!thing.classList.contains('comment')) continue;
    const name = thing.getAttribute('data-fullname') || '';
    if (!name.startsWith('t1_')) continue;
    const entry = thing.querySelector(':scope > .entry');
    const md = entry?.querySelector('.usertext-body .md');
    const scoreEl = entry?.querySelector('.score.unvoted');
    const time = entry?.querySelector('time[datetime]');
    const node = comment({
      name,
      author: thing.getAttribute('data-author') || '[deleted]',
      bodyHtml: md ? md.innerHTML.trim() : '',
      score: num(scoreEl?.getAttribute('title') ?? scoreEl?.textContent),
      created: seconds(time?.getAttribute('datetime')),
      isOp: !!entry?.querySelector('.tagline .submitter'),
    });
    node.permalink = thing.getAttribute('data-permalink') || '';
    node.replies = readOldComments(thing.querySelector(':scope > .child > .sitetable'), post, name, pageUrl);
    nodes.push(node);
  }
  return nodes;
}

function findNode(nodes, name) {
  for (const n of nodes) {
    if (n.type !== 'comment') continue;
    if (n.name === name) return n;
    const found = findNode(n.replies, name);
    if (found) return found;
  }
  return null;
}

// Returns { nodes, post } where post is the thread's own post (for its full text), if the page has it.
export function readHtmlThread(doc, post, pageUrl) {
  const layout = layoutOf(doc);
  if (layout === 'new') {
    const el = doc.querySelector('shreddit-post');
    return { nodes: readNewThread(doc, post, pageUrl), post: el ? newPost(el) : null };
  }
  const thing = doc.querySelector('#siteTable .thing.link, .thing.link');
  const table = doc.querySelector('.commentarea > .sitetable, .commentarea .sitetable.nestedlisting');
  return { nodes: readOldComments(table, post, `t3_${post?.id || ''}`, pageUrl), post: thing ? oldPost(thing) : null };
}

// For a "load more" placeholder: the replies of `parentName` on the fetched page (or its top-level
// comments when the parent isn't there), without the ones already shown.
export function readHtmlMore(doc, post, placeholder) {
  const { nodes } = readHtmlThread(doc, post, placeholder.htmlUrl);
  const parent = placeholder.parentName.startsWith('t1_') ? findNode(nodes, placeholder.parentName) : null;
  const list = parent ? parent.replies : nodes;
  const skip = new Set(placeholder.skip || []);
  // Don't offer the same placeholder again: drop "more" nodes that point back at the page just loaded.
  return list.filter((n) => !skip.has(n.key) && !(n.type === 'more' && n.htmlUrl === placeholder.htmlUrl));
}

// Counts for the debug log.
export const htmlCount = (nodes) => nodes.reduce((s, n) => s + (n.type === 'comment' ? 1 + htmlCount(n.replies) : 0), 0);
