// Frozen evaluation baseline: f3a64c8d4b646d091f46c0b7b9ebe1fe4148948c.
import { hash } from '../../../src/platform/hash.js';
import type { Publication } from '../../../src/content/relations.js';

interface Pair { id: string; texts: [string, string]; left: Publication; right: Publication; score: number }

function grams(text: string): Set<string> {
  const chars = [...text.normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g, '').replace(/[^\p{L}\p{N}]/gu, '')];
  return new Set(chars.slice(1).map((c, i) => chars[i]! + c));
}
export function candidatePairs(posts: Publication[]): Pair[] {
  const sets = new Map(posts.map(post => [post.path, grams(post.title + ' ' + post.text.slice(0, 600))]));
  const postings = new Map<string, number[]>();
  posts.forEach((post, index) => {
    for (const gram of sets.get(post.path)!) {
      const indices = postings.get(gram);
      if (indices) indices.push(index); else postings.set(gram, [index]);
    }
  });
  type Candidate = { target: Publication; score: number };
  const top: Candidate[][] = posts.map(() => []);
  const order = (a: Candidate, b: Candidate) => b.score - a.score || b.target.date - a.target.date || a.target.path.localeCompare(b.target.path);
  function retain(source: number, target: number, score: number): void {
    const candidates = top[source]!, candidate = { target: posts[target]!, score };
    if (candidates.length < 8 || order(candidate, candidates.at(-1)!) < 0) {
      candidates.push(candidate); candidates.sort(order);
      if (candidates.length > 8) candidates.pop();
    }
  }
  const counts = new Uint32Array(posts.length);
  for (let i = 0; i < posts.length; i++) {
    const source = posts[i]!, a = sets.get(source.path)!, touched: number[] = [];
    // Postings are ordered by article index. Count each unordered intersection
    // once, skipping pairs with no shared grams, then update both top-eight lists.
    for (const gram of a) {
      const indices = postings.get(gram)!;
      for (let offset = indices.length - 1; offset >= 0; offset--) {
        const j = indices[offset]!;
        if (j <= i) break;
        const common = counts[j]!;
        if (!common) touched.push(j);
        counts[j] = common + 1;
      }
    }
    for (const j of touched) {
      const common = counts[j]!, target = posts[j]!;
      counts[j] = 0;
      if (source.path === target.path || source.url && target.url === source.url) continue;
      const score = common / Math.max(1, Math.min(a.size, sets.get(target.path)!.size));
      if (common < 3 || score < 0.01) continue;
      retain(i, j, score); retain(j, i, score);
    }
  }
  const pairs = new Map<string, Pair>();
  posts.forEach((source, index) => {
    for (const { target, score } of top[index]!) {
      const [left, right] = [source, target].sort((a, b) => a.path.localeCompare(b.path)) as [Publication, Publication];
      const id = hash({ paths: [left.path, right.path], hashes: [left.hash, right.hash] });
      pairs.set(id, { id, left, right, texts: [left.text, right.text], score });
    }
  });
  // Spend the shared budget on the strongest candidates before weak new matches.
  return [...pairs.values()].sort((a, b) => b.score - a.score || Math.max(b.left.date, b.right.date) - Math.max(a.left.date, a.right.date) || a.id.localeCompare(b.id));
}

