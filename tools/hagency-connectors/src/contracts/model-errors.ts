import { ConnectorError } from './errors.js';
export class ModelError extends ConnectorError {
  constructor(
    code: string,
    message: string,
    retryAt?: string,
    readonly scope: 'model' | 'account' = 'account',
  ) {
    super(code, message, retryAt);
  }
}
