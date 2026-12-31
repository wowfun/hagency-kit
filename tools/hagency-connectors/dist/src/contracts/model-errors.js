import { ConnectorError } from './errors.js';
export class ModelError extends ConnectorError {
    scope;
    constructor(code, message, retryAt, scope = 'account') {
        super(code, message, retryAt);
        this.scope = scope;
    }
}
//# sourceMappingURL=model-errors.js.map