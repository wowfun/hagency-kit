export function iso(value, label = 'timestamp') {
    const result = value.toISO();
    if (!result)
        throw new Error('Invalid ' + label + ': ' + (value.invalidExplanation ?? 'cannot serialize ISO timestamp'));
    return result;
}
export function isoDate(value, label = 'date') {
    const result = value.toISODate();
    if (!result)
        throw new Error('Invalid ' + label + ': ' + (value.invalidExplanation ?? 'cannot serialize ISO date'));
    return result;
}
//# sourceMappingURL=time.js.map