export function checkpointStep({ checkpoint, signal, store, saveCheckpoint }) {
    return async (name, operation, revision) => {
        const prior = checkpoint[name];
        if (prior?.complete && prior.revision === revision)
            return prior.value;
        signal.throwIfAborted();
        store.assertLease();
        const value = await operation();
        const progress = value;
        const complete = Array.isArray(value) ? !value.some(row => ['failed', 'deferred', 'unavailable'].includes(row.status)) : !(progress?.pending || progress?.failed || progress?.deferred || progress?.sourceErrors?.length || progress?.jobErrors?.length || progress?.configurationError);
        saveCheckpoint(name, { value, complete, revision });
        return value;
    };
}
//# sourceMappingURL=checkpoint.js.map