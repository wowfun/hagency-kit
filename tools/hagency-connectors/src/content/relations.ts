import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontmatter, type Frontmatter } from './frontmatter.js';
import { configuredAgent, resolveAgent } from '../agent/index.js';
import { type AgentResolver, type ModelRoute, type ResolvedAgent } from '../contracts/agent.js';
import { ConnectorError } from '../contracts/errors.js';
import type { InstanceContext } from '../instance/index.js';
import { agentRuntime } from '../instance/index.js';

import { DateTime } from 'luxon';
import { fixedTask, reportTaskSkill, type TaskGenerator } from '../agent/index.js';
import { errorText } from '../platform/errors.js';
import { hash } from '../platform/hash.js';
import { nowIso } from '../platform/time.js';
import { safeUrl } from '../platform/url.js';
import { type Storage } from '../storage/index.js';
import { itemPath, iterateAcceptedItems } from './processing/summaries.js';
import { renderArchivedMedia, renderItem } from './projection/render.js';
import { archivedPublications } from './publications.js';
import { isAuthoredPath } from './authored.js';

const WINDOW = 72 * 3600_000;
export interface Publication {
  path: string;
  title: string;
  text: string;
  url: string;
  date: number;
  hash: string;
  identity?: string;
  item?: { source: string; id: string };
}
interface Verdict { id: string; verdict: string; reason?: string; evidence?: [string, string] }
interface Pair { id: string; texts: [string, string]; left: Publication; right: Publication; score: number }
export interface RecommendationManifest { version: 1; items: Record<string, { path: string; expires_at: string }[]> }
export function recentPublication(date: string | number, at = nowIso()): boolean {
  const value = typeof date === 'number' ? date : Date.parse(date), now = Date.parse(at);
  return Number.isFinite(value) && value <= now && value > now - WINDOW;
}
export function publication(path: string, markdown: string, at: string | null = nowIso(), parsed?: Frontmatter): Publication | undefined {
  if (!path.endsWith('.md') || path.split('/').some(part => part.startsWith('_') || part.startsWith('.'))) return;
  try {
    const front = parsed ?? parseFrontmatter(markdown);
    if (!front) return;
    const { fields } = front;
    if (fields.publish !== true || fields.content_type !== 'post' || typeof fields.title !== 'string') return;
    const date = Date.parse(String(fields.date));
    if (!Number.isFinite(date) || at !== null && !recentPublication(date, at)) return;
    const body = markdown.slice(front.end).split(/\n## (?:Media|媒体|HN discussion|HN 热门讨论)\r?\n/)[0]!;
    if (!/[\p{L}\p{N}]/u.test(body)) return;
    const text = (fields.title + '\n' + body).normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, 1200);
    const url = typeof fields.source_url === 'string' ? safeUrl(fields.source_url) : '';
    const item = typeof fields.feed_source === 'string' && typeof fields.feed_source_id === 'string'
      ? { source: fields.feed_source, id: fields.feed_source_id }
      : undefined;
    const identity = item ? JSON.stringify([item.source, item.id]) : url || path;
    return { path, title: fields.title, text, url, date, identity, item, hash: hash({ text, identity }) };
  } catch { /* Malformed retained archives remain opaque, not model inputs. */ }
}
export async function publications(root: string, at = nowIso()): Promise<Publication[]> {
  const posts: Publication[] = [];
  async function walk(dir: string, prefix = ''): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e; })) {
      if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
      const path = prefix + entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { await walk(join(dir, entry.name), path + '/'); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const post = publication(path, await readFile(join(dir, entry.name), 'utf8'), at);
      if (post) posts.push(post);
    }
  }
  await walk(root); return posts.sort((a, b) => a.path.localeCompare(b.path));
}

/** Canonical evidence is derived from accepted core records, independent of any export tree. */
export function corePublications(config: InstanceContext, store: Storage, at = nowIso()): Publication[] {
  const posts = new Map<string, Publication>();
  for (const post of coreEvidence(config, store, at)) if (!posts.has(post.path)) posts.set(post.path, post);
  return [...posts.values()].sort((a, b) => a.path.localeCompare(b.path));
}
function* coreEvidence(config: InstanceContext, store: Storage, at: string): IterableIterator<Publication> {
  const zones = new Map(config.sources.map(source => [source.id, source.timezone]));
  for (const record of iterateAcceptedItems(store)) {
    if (!recentPublication(record.date, at)) continue;
    const day = DateTime.fromISO(record.date).setZone(zones.get(record.item.source) ?? 'Asia/Shanghai').toISODate()!;
    const path = itemPath(record.item.source, day, store.itemNumber(record.item.source, record.item.id, day));
    const post = publication(path, renderItem(record, 'en'), at);
    if (post) yield post;
  }
  for (const row of archivedPublications(store)) {
    const post = publication(row.path, renderArchivedMedia(row.en, 'en'), at); if (post) yield post;
  }
  for (const row of store.projections.archiveMarkdown()) {
    if (isAuthoredPath(row.path) || row.path.split('/').some(part => part.startsWith('_') || part.startsWith('.'))) continue;
    const post = publication(row.path, renderArchivedMedia(Buffer.from(row.body).toString('utf8'), 'en'), at); if (post) yield post;
  }
}

const stop = new Set('a an the and or but if of to in on at for from by with as is are was were be been being this that these those it its into about not no new how what when where who why will can could would should has have had more most than then also over under their they them we our you your'.split(' '));
export function relationTerms(text: string): Set<string> {
  const words=text.normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g,'').match(/[\p{L}\p{N}]+(?:[.-][\p{L}\p{N}]+)*/gu)??[];
  const terms=new Set<string>();
  for(const word of words) {
    if(/\p{Script=Han}/u.test(word)) {const chars=[...word]; for(let i=0;i+1<chars.length;i++)terms.add(chars[i]!+chars[i+1]!);}
    else if(word.length>=2&&!stop.has(word))terms.add(word);
  }
  return terms;
}
export function candidatePairs(posts: Publication[], options: { mutual?: boolean; limit?: number } = {}): Pair[] {
  posts=[...posts].sort((a,b)=>a.path.localeCompare(b.path));
  const sets=posts.map(p=>relationTerms(p.title+' '+p.text.slice(0,600))), df=new Map<string,number>();
  const postings=new Map<string,number[]>();
  sets.forEach((set,index)=>{for(const t of set){df.set(t,(df.get(t)??0)+1); const list=postings.get(t)??[]; list.push(index);postings.set(t,list);}});
  const weights=new Map([...df].map(([t,n])=>[t,(Math.log((posts.length+1)/(n+1))+1)**2]));
  const norms=sets.map(set=>Math.sqrt([...set].reduce((sum,t)=>sum+weights.get(t)!,0)));
  const top:{index:number;score:number}[][]=posts.map(()=>[]), limit=options.limit??3;
  const retain=(i:number,j:number,score:number)=>{const list=top[i]!;list.push({index:j,score});list.sort((a,b)=>b.score-a.score||posts[b.index]!.date-posts[a.index]!.date||posts[a.index]!.path.localeCompare(posts[b.index]!.path));if(list.length>limit)list.pop();};
  for(let i=0;i<posts.length;i++) {
    const matches=new Map<number,{common:number;dot:number}>();
    for(const term of sets[i]!)for(const j of postings.get(term)!) if(j>i){const m=matches.get(j)??{common:0,dot:0};m.common++;m.dot+=weights.get(term)!;matches.set(j,m);}
    for(const [j,{common,dot}] of matches) {
      if(posts[i]!.url&&posts[i]!.url===posts[j]!.url)continue;
      const score=dot/Math.max(1,norms[i]!*norms[j]!);
      if(common<2||score<0.25)continue;
      retain(i,j,score);retain(j,i,score);
    }
  }
  const pairs=new Map<string,Pair>();
  top.forEach((list,i)=>{for(const {index:j,score} of list){if(options.mutual!==false&&!top[j]!.some(c=>c.index===i))continue;
    const [left,right]=[posts[i]!,posts[j]!].sort((a,b)=>(a.identity??a.path).localeCompare(b.identity??b.path)) as [Publication,Publication];
    const id=hash({identities:[left.identity??left.path,right.identity??right.path],hashes:[left.hash,right.hash]});
    pairs.set(id,{id,left,right,texts:[left.text,right.text],score});
  }});
  return [...pairs.values()].sort((a,b)=>b.score-a.score||Math.max(b.left.date,b.right.date)-Math.max(a.left.date,a.right.date)||a.id.localeCompare(b.id));
}
/** Short references and one copy of each article; pair order stays strongest first. */
export function relationInput(batch: Pair[]) {
  const articles:{id:string;text:string}[]=[], ids=new Map<string,string>();
  const ref=(post:Publication)=>{const key=(post.identity??post.path)+':'+post.hash;let id=ids.get(key);if(!id){id='a'+articles.length;ids.set(key,id);articles.push({id,text:post.text});}return id;};
  const pairs=batch.map((p,i)=>({id:'p'+i,left:ref(p.left),right:ref(p.right)}));
  return {articles,pairs};
}

export async function relate(config: InstanceContext, store: Storage, options: { signal?: AbortSignal; retryFailed?: boolean; generator?: TaskGenerator; resolveAgent?: AgentResolver; modelRoute?: ModelRoute; at?: string } = {}): Promise<{ candidates: number; judged: number; pending: number; deferred: boolean; configurationError?: string; skipped?: 'disabled' }> {
  options.signal?.throwIfAborted();
  if (!config.relations.enabled) return { candidates:0,judged:0,pending:0,deferred:false,skipped:'disabled' };
  const at = options.at ?? nowIso();
  store.assertLease();
  const candidates = candidatePairs(corePublications(config, store, at));
  options.signal?.throwIfAborted(); store.assertLease();
  if (!candidates.length) return { candidates:0,judged:0,pending:0,deferred:false };
  const policy = hash({ revision: 2, skill: await reportTaskSkill('relations') });
  const resolvedCandidates = candidates.map(pair => ({ ...pair, id: hash({ input: pair.id, policy }) }));
  store.setMeta('relation_policy', policy);
  const known = new Set((store.projections.relationKeys(at) as { key: string }[]).map(row => row.key));
  const pending = resolvedCandidates.filter(pair => !known.has(pair.id));
  if (!pending.length) return { candidates: candidates.length, judged: 0, pending: 0, deferred: false };
  const route = options.modelRoute ? await options.modelRoute() : agentRuntime(config);
  if (!route) return { candidates: candidates.length, judged: 0, pending: pending.length, deferred: true };
  let agent: ResolvedAgent;
  try { agent = await (options.resolveAgent ?? (options.generator ? configuredAgent : resolveAgent))(route, options.signal); }
  catch (error) {
    options.signal?.throwIfAborted(); store.assertLease();
    if (error instanceof ConnectorError && error.code === 'CONFIG_CHANGED') throw error;
    return { candidates: candidates.length, judged: 0, pending: candidates.length, deferred: false, configurationError: errorText(error) };
  }
  options.signal?.throwIfAborted(); store.assertLease();
  const judgedIds = new Set<string>();
  const fixedNow = options.at ? Date.parse(options.at) : undefined;
  const active = (pair: Pair) => Math.min(pair.left.date, pair.right.date) + WINDOW > (fixedNow ?? Date.now());
  let judged = 0, deferred = false;
  for (let i = 0; i < pending.length;) {
    options.signal?.throwIfAborted();
    const batch: Pair[] = [];
    while (i < pending.length && batch.length < config.agent.maxBatchItems) {
      const candidate = pending[i]!;
      if (!active(candidate)) { i++; continue; }
      const input = relationInput([...batch,candidate]);
      if (JSON.stringify(input).length > config.agent.maxInputChars) {
        if (!batch.length) throw new Error('Relation pair exceeds input budget');
        break;
      }
      batch.push(candidate); i++;
    }
    if (!batch.length) continue;
    const items = batch.flatMap(pair => [pair.left.item, pair.right.item]).filter(item => item !== undefined);
    const task = await fixedTask(store, agent, 'relations', relationInput(batch), { ...options, items });
    if (task.state === 'deferred') { deferred = true; break; }
    if (!task.output) continue;
    const output = task.output as { pairs: Verdict[] };
    store.assertLease();
    store.replaceRelations(output.pairs.map((verdict, index) => { const pair = batch[index]!; return { key: pair.id, leftPath: pair.left.path, rightPath: pair.right.path, leftHash: pair.left.hash, rightHash: pair.right.hash, output: JSON.stringify({ ...verdict, policy }), expiresAt: new Date(Math.min(pair.left.date, pair.right.date) + WINDOW).toISOString() }; }));
    output.pairs.forEach((_verdict, index) => judgedIds.add(batch[index]!.id));
    judged += batch.length;
  }
  return { candidates: candidates.length, judged, pending: pending.filter(pair => !judgedIds.has(pair.id) && active(pair)).length, deferred };
}

export interface RelationRow { key: string; left_path: string; right_path: string; left_hash: string; right_hash: string; verdict: string; policy: string; expires_at: string }
export function activeRelations(store: Storage, at = nowIso()): RelationRow[] {
  return store.projections.relations(at);
}
export function relationRevision(store: Storage): string {
  return hash({ policy: store.meta('relation_policy'), version: store.meta('relation_version') });
}
export async function recommendationManifest(input: string | Iterable<Publication> | Map<string, Publication>, store: Storage, at = nowIso(), rows = activeRelations(store, at)): Promise<RecommendationManifest> {
  const posts = input instanceof Map ? input : new Map((typeof input === 'string' ? await publications(input, at) : [...input]).map(post => [post.path, post]));
  const items: RecommendationManifest['items'] = {};
  const policy = store.meta('relation_policy');
  for (const row of rows) {
    const left = posts.get(row.left_path), right = posts.get(row.right_path);
    if (!left || !right || left.hash !== row.left_hash || right.hash !== row.right_hash || row.policy !== policy) continue;
    if (!['same-event', 'direct-followup'].includes(row.verdict) || left.path === right.path || left.url && left.url === right.url) continue;
    for (const [source, target] of [[left, right], [right, left]] as [Publication, Publication][]) {
      const targets = items[source.path] ??= [];
      if (!targets.some(item => item.path === target.path)) targets.push({ path: target.path, expires_at: row.expires_at });
    }
  }
  for (const path of Object.keys(items)) items[path] = items[path]!.sort((a, b) => posts.get(b.path)!.date - posts.get(a.path)!.date || a.path.localeCompare(b.path)).slice(0, 6);
  return { version: 1, items };
}
