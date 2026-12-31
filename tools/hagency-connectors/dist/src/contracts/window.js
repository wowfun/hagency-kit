import { DateTime } from 'luxon';
import { iso } from './time.js';
export function resolveItemWindow(options, cutoff, at) {
    const normalize = (value, name) => iso(DateTime.fromISO(value).toUTC(), name);
    const since = options.since === undefined ? cutoff : normalize(options.since, '--since');
    const until = options.until === undefined ? undefined : normalize(options.until, '--until');
    if (until && !options.since)
        throw new Error('--until requires --since');
    if (until && Date.parse(until) <= Date.parse(since))
        throw new Error('--until must be later than --since');
    if (options.observedDays !== undefined && (!Number.isSafeInteger(options.observedDays) || options.observedDays < 1 || !until))
        throw new Error('--observed-days requires a positive integer and a --since/--until window');
    const later = (a, b) => new Date(Math.max(Date.parse(a), Date.parse(b))).toISOString();
    if (until && Date.parse(until) <= Date.parse(cutoff))
        throw new Error('--until must be later than the durable cutoff');
    return {
        since: later(cutoff, since), until,
        observedSince: later(cutoff, options.observedDays === undefined ? since : new Date(Date.parse(at) - options.observedDays * 86400_000).toISOString()),
        observedUntil: options.observedDays === undefined ? until : normalize(at, 'observation time'),
        observedInclusive: options.observedDays !== undefined,
    };
}
export function inItemWindow(item, firstSeen, window) {
    const observed = item.basis === 'observed', value = Date.parse(observed ? firstSeen : item.publishedAt);
    const lower = Date.parse(observed ? window.observedSince : window.since), upper = observed ? window.observedUntil : window.until;
    return Number.isFinite(value) && value >= lower && (!upper || (observed && window.observedInclusive ? value <= Date.parse(upper) : value < Date.parse(upper)));
}
//# sourceMappingURL=window.js.map