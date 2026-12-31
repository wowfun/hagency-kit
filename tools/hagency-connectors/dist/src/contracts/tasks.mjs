import { z } from 'zod';
import { ArtifactError } from './topics.mjs';
export const taskSchemas = {
    transcript: z.object({ taskId: z.string(), inputIds: z.array(z.string()), facts: z.string().min(1).max(1500) }).strict(),
    relations: z.object({ pairs: z.array(z.discriminatedUnion('verdict', [
            ...['same-event', 'direct-followup'].map(verdict => z.object({ id: z.string(), verdict: z.literal(verdict), reason: z.string().trim().min(1).max(160), evidence: z.tuple([z.string().trim().min(1).max(160), z.string().trim().min(1).max(160)]) }).strict()),
            ...['unrelated', 'uncertain'].map(verdict => z.object({ id: z.string(), verdict: z.literal(verdict) }).strict()),
        ])) }).strict(),
};
/** @param {'transcript'|'relations'} task @param {unknown} value @param {any} input */
export function validateTask(task, value, input) {
    const parsed = taskSchemas[task].safeParse(value);
    if (!parsed.success)
        throw new ArtifactError(parsed.error.message);
    const output = parsed.data;
    if (task === 'transcript') {
        if (output.facts.length > input.maxChars)
            throw new ArtifactError('Facts exceed the requested character budget');
        if (output.taskId !== input.taskId || JSON.stringify(output.inputIds) !== JSON.stringify(input.parts.map(p => p.id)))
            throw new ArtifactError('Transcript task and ordered input IDs must match exactly');
    }
    else {
        if (!Array.isArray(input?.articles) || !Array.isArray(input?.pairs) ||
            input.articles.some(a => typeof a?.id !== 'string' || typeof a?.text !== 'string') ||
            input.pairs.some(p => typeof p?.id !== 'string' || typeof p?.left !== 'string' || typeof p?.right !== 'string')) {
            throw new ArtifactError('Relations require arrays of articles and pairs with string identities and text');
        }
        const articles = new Map(input.articles.map(a => [a.id, a.text]));
        if (articles.size !== input.articles.length || input.pairs.some(p => p.left === p.right || !articles.has(p.left) || !articles.has(p.right)))
            throw new ArtifactError('Every pair must reference two distinct supplied articles');
        if (output.pairs.length !== input.pairs.length)
            throw new ArtifactError('Return every supplied pair exactly once, in order');
        output.pairs.forEach((pair, i) => {
            const fixed = input.pairs[i];
            if (pair.id !== fixed.id)
                throw new ArtifactError('Pair identity or order changed');
            if (['same-event', 'direct-followup'].includes(pair.verdict)) {
                if (!pair.reason.trim() || pair.evidence.some((quote, side) => !articles.get(side === 0 ? fixed.left : fixed.right).includes(quote)))
                    throw new ArtifactError('Positive relations require exact evidence from BOTH supplied texts');
            }
        });
    }
    return output;
}
//# sourceMappingURL=tasks.mjs.map