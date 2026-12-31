export async function mapLimit(values, limit, fn) {
    const results = new Array(values.length);
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
        while (index < values.length) {
            const i = index++;
            results[i] = await fn(values[i]);
        }
    }));
    return results;
}
//# sourceMappingURL=concurrency.js.map