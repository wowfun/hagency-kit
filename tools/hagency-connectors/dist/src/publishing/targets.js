import { ConnectorError } from '../contracts/errors.js';
export function targetFor(config, id) {
    const target = id ? config.targets.find(t => t.id === id) : config.targets.length === 1 ? config.targets[0] : undefined;
    if (!target)
        throw new ConnectorError('BAD_INPUT', config.targets.length ? 'Select --target ID' : 'No publication targets configured');
    return target;
}
//# sourceMappingURL=targets.js.map