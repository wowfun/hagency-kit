import type { Item, Media, RawResponse } from '../contracts/items.js';
import { errorText } from '../platform/errors.js';
import { hash } from '../platform/hash.js';
import { Http } from '../platform/http/client.js';
import { nowIso } from '../platform/time.js';
import { type Storage } from '../storage/index.js';
import { enrichHackerNews } from './hackernews.js';
import { htmlFragment } from './html.js';
import { ARTICLE_ENRICHMENT_INTERVAL_MS, HN_ENRICHMENT_INTERVAL_MS } from './intervals.js';
import { extractMedia } from './media.js';
import { enrichPodcast } from './podcasts.js';
import { parseProductHuntRepository, productHuntPage, repositoryUrl } from './producthunt.js';

const officialArticleHosts = new Map([
  ['openai', ['openai.com']],
  ['anthropic', ['www.anthropic.com', 'anthropic.com']],
]);
function isOfficialArticle(item: Item): boolean {
  return officialArticleHosts.get(item.source)?.includes(new URL(item.url).hostname) ?? false;
}

function storedItem(raw: string | undefined): Item | undefined {
  return raw ? (JSON.parse(raw) as { item?: Item }).item : undefined;
}

// Only recent enriched items receive periodic refreshes; changed items and
// explicit --refresh remain eligible regardless of age.
export function enrichmentInterval(item: Item): number {
  if (item.source === 'podcast') return ARTICLE_ENRICHMENT_INTERVAL_MS;
  if (item.source === 'hackernews' && /^\d+$/.test(item.id)) return HN_ENRICHMENT_INTERVAL_MS;
  if (item.source === 'producthunt' && productHuntPage(item.url)) return ARTICLE_ENRICHMENT_INTERVAL_MS;
  return isOfficialArticle(item) ? ARTICLE_ENRICHMENT_INTERVAL_MS : 0;
}

export function parseArticle(html: string, url: string): { text: string; media: Media[] } | undefined {
  const document = htmlFragment(html);
  for (const node of document.querySelectorAll('script,style,nav,footer,aside,form,[aria-hidden="true"],[data-testid="related-content"]')) node.remove();
  const root = document.querySelector('article') ?? document.querySelector('main');
  if (!root?.querySelector('p')) return undefined;
  const text = [...root.querySelectorAll('h1,h2,h3,p,li')].filter(element => !element.parentElement?.closest('li'))
    .map(element => (element.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n').slice(0, 100000);
  return text.length >= 200 ? { text, media: extractMedia(root.innerHTML, url) } : undefined;
}

async function enrichProductHunt(item: Item, store: Storage, http: Http, refresh: boolean, at: string): Promise<Item> {
  if (!productHuntPage(item.url)) return item;
  const { repoUrl: _oldRepo, ...rest } = item;
  const planned = storedItem(store.jobs.find(item.source, item.id)?.data);
  const accepted = storedItem((store.jobs.accepted(item.source, item.id) as { accepted: string } | undefined)?.accepted);
  const prior = [item, planned, accepted].find(candidate =>
    candidate?.url === item.url && candidate.metadata?.repositorySourceUrl === item.url && !candidate.metadata?.repositoryError
    && typeof candidate.metadata?.repositoryCheckedAt === 'string');
  if (!refresh && prior && Date.parse(at) - Date.parse(String(prior.metadata!.repositoryCheckedAt)) <= ARTICLE_ENRICHMENT_INTERVAL_MS) {
    const repo = repositoryUrl(prior.repoUrl), checkedAt = String(prior.metadata!.repositoryCheckedAt);
    const { repositoryError: _err, repositoryLastAttemptAt: _attempt, ...clean } = item.metadata ?? {};
    return { ...rest, ...(repo ? { repoUrl: repo } : {}), metadata: { ...clean, repositorySourceUrl: item.url, repositoryCheckedAt: checkedAt } };
  }
  let raw: RawResponse | undefined, failure: string | undefined;
  const attemptedAt = at;
  try { raw = await http.page(item.url); }
  catch (error) { failure = errorText(error); }
  http.signal?.throwIfAborted();
  const result = raw && store.extracted('producthunt/v1/' + item.url, raw.body, () => parseProductHuntRepository(raw!.body, item.url));
  const metadata: NonNullable<Item['metadata']> = { ...item.metadata, repositoryLastAttemptAt: attemptedAt };
  if (!result?.matched && !failure) failure = 'Product Hunt repository data unavailable';
  if (failure) {
    // A failed refresh retains only evidence belonging to the same product route.
    const retained = accepted?.url === item.url ? repositoryUrl(accepted.repoUrl) : undefined;
    const repoUrl = retained ?? repositoryUrl(item.repoUrl);
    return { ...rest, ...(repoUrl ? { repoUrl } : {}), metadata: { ...metadata, ...(retained ? { repositorySourceUrl: item.url, repositoryCheckedAt: accepted!.metadata?.repositoryCheckedAt ?? null } : {}), repositoryError: failure } };
  }
  const { repositoryError: _oldError, ...successful } = metadata;
  return { ...rest, ...(result?.repoUrl ? { repoUrl: result.repoUrl } : {}), metadata: { ...successful, repositorySourceUrl: item.url, repositoryCheckedAt: raw!.fetchedAt } };
}

// Enrichment follows official article origins, Product Hunt product pages, and
// HN's submitted public article URL and fixed comment API. Prose links aren't crawled.
export async function enrichItem(item: Item, store: Storage, http: Http, refresh = false, at = nowIso()): Promise<Item> {
  if (item.source === 'podcast') return enrichPodcast(item, store, http, refresh, at);
  if (item.source === 'hackernews') return enrichHackerNews(item, store, http, refresh, extractMedia, at);
  if (item.source === 'producthunt') return enrichProductHunt(item, store, http, refresh, at);
  if (!isOfficialArticle(item)) return item;
  const feedHash = item.metadata?.enrichment === 'article' && typeof item.metadata.feedTextHash === 'string'
    ? item.metadata.feedTextHash
    : hash(item.text);
  const planned = storedItem(store.jobs.find(item.source, item.id)?.data);
  const accepted = storedItem((store.jobs.accepted(item.source, item.id) as { accepted: string } | undefined)?.accepted);
  const prior = [item, planned, accepted].find(candidate =>
    candidate?.url === item.url && candidate.metadata?.feedTextHash === feedHash && !candidate.metadata?.articleError
    && (candidate.metadata?.enrichment === 'article' || candidate.metadata?.enrichment === 'feed')
    && typeof candidate.metadata?.articleFetchedAt === 'string');
  if (!refresh && prior && Date.parse(at) - Date.parse(String(prior.metadata!.articleFetchedAt)) <= ARTICLE_ENRICHMENT_INTERVAL_MS) {
    const { articleError: _err, ...clean } = item.metadata ?? {};
    const enrichment = String(prior.metadata!.enrichment), fetchedAt = String(prior.metadata!.articleFetchedAt);
    return {
      ...item,
      text: enrichment === 'article' ? prior.text : item.text,
      media: enrichment === 'article' ? prior.media : item.media,
      metadata: { ...clean, enrichment, feedTextHash: feedHash, articleFetchedAt: fetchedAt },
    };
  }
  let raw: RawResponse | undefined, failure: string | undefined;
  try { raw = await http.page(item.url); }
  catch (error) { failure = errorText(error); }
  http.signal?.throwIfAborted();
  const article = raw && store.extracted('official/v2/' + item.url, raw.body, () => parseArticle(raw!.body, item.url) ?? null);
  const { articleError: _oldError, ...clean } = item.metadata ?? {};
  if (article && article.text.length > item.text.length) {
    return {
      ...item,
      text: article.text,
      media: [...new Map([...article.media, ...(item.media ?? [])].map(candidate => [candidate.url, candidate])).values()].slice(0, 6),
      metadata: { ...clean, enrichment: 'article', feedTextHash: feedHash, articleFetchedAt: raw!.fetchedAt },
    };
  }
  // A transient fetch failure must not downgrade previously accepted full text.
  if (accepted?.metadata?.feedTextHash === feedHash) return { ...item, text: accepted.text, media: accepted.media, metadata: { ...clean, ...accepted.metadata, ...(failure ? { articleError: failure } : {}) } };
  return { ...item, metadata: { ...clean, enrichment: 'feed', feedTextHash: feedHash, ...(raw ? { articleFetchedAt: raw.fetchedAt } : {}), ...(failure ? { articleError: failure } : {}) } };
}
