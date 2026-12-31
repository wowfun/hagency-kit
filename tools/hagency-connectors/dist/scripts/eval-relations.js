import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { candidatePairs as baseline } from '../tests/support/fixtures/relations-baseline.js';
import { candidatePairs, relationInput, publication } from '../src/content/relations.js';
const mode = process.argv.find(a => a.startsWith('--mode='))?.split('=')[1] ?? 'both';
if (!['baseline', 'candidate', 'both'].includes(mode))
    throw new Error('--mode=baseline|candidate|both');
const corpus = JSON.parse(await readFile(new URL('../tests/support/fixtures/relations-corpus.json', import.meta.url), 'utf8'));
for (const window of corpus.windows)
    for (const article of window.articles)
        if (createHash('sha256').update(article.markdown).digest('hex') !== article.sourceHash)
            throw new Error('Frozen corpus hash mismatch: ' + article.path);
function measure(pairs, compact = false) {
    const batches = [], degrees = new Map();
    let batch = [];
    for (const pair of pairs) {
        const next = [...batch, pair];
        const input = compact ? relationInput(next) : { pairs: next.map(p => ({ id: p.id, texts: p.texts })) };
        if (batch.length && (next.length > 10 || JSON.stringify(input).length > 24000)) {
            batches.push(batch);
            batch = [];
        }
        batch.push(pair);
        for (const p of [pair.left, pair.right])
            degrees.set(p.path, (degrees.get(p.path) ?? 0) + 1);
    }
    if (batch.length)
        batches.push(batch);
    const chars = batches.reduce((n, b) => n + JSON.stringify(compact ? relationInput(b) : { pairs: b.map(p => ({ id: p.id, texts: p.texts })) }).length, 0);
    return { pairs: pairs.length, batches: batches.length, inputChars: chars, maxDegree: Math.max(0, ...degrees.values()), meanDegree: [...degrees.values()].reduce((a, b) => a + b, 0) / Math.max(1, degrees.size) };
}
const report = { baseline: corpus.baseline, usage: 'Offline characters only; excludes agent/tool overhead, output and retries. Cold-cache full backlog.', windows: corpus.windows.map(({ asOf, articles }) => {
        const trimmed = articles.map(p => ({ ...p, text: p.text.slice(0, 1200) }));
        const normalized = articles.map(p => publication(p.path, p.markdown, null)).filter((p) => !!p);
        const before = measure(baseline(articles)), caps = measure(baseline(trimmed)), canonical = measure(baseline(normalized));
        const threshold = measure(candidatePairs(normalized, { mutual: false, limit: 8 }));
        const mutual = measure(candidatePairs(normalized));
        const dedup = measure(candidatePairs(normalized), true);
        return { asOf, articles: articles.length, baseline: mode === 'candidate' ? undefined : before, candidate: mode === 'baseline' ? undefined : dedup,
            ablations: { capOnly: caps, canonicalEvidence: canonical, weightedThreshold: threshold, mutualTop3: mutual, dedup }, reduction: 1 - dedup.inputChars / Math.max(1, before.inputChars),
            remainingCallsExample: { dailyAllowance: 80, summaryAndTranscriptAttempts: 20, relationAllowance: 60, baselineDeferred: Math.max(0, before.batches - 60), candidateDeferred: Math.max(0, dedup.batches - 60) } };
    }) };
const output = process.argv.find(a => a.startsWith('--output='))?.slice(9);
if (output)
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
//# sourceMappingURL=eval-relations.js.map