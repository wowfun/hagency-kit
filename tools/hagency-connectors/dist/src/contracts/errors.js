export class ConnectorError extends Error {
    code;
    retryAt;
    details;
    constructor(code, message, retryAt, details) {
        super(message);
        this.code = code;
        this.retryAt = retryAt;
        this.details = details;
        this.name = 'ConnectorError';
    }
}
export function issue(error) {
    if (error instanceof ConnectorError)
        return {
            code: error.code,
            message: error.message,
            ...(error.retryAt ? { retryAt: error.retryAt } : {}),
            ...(error.details
                ? { evidence: { trust: 'untrusted', text: redact(JSON.stringify(error.details)) } }
                : {}),
        };
    return {
        code: 'UNKNOWN',
        message: 'Operation failed; inspect diagnostic evidence',
        evidence: { trust: 'untrusted', text: redact(error instanceof Error ? error.message : String(error)) },
    };
}
export function redact(text) {
    for (const [key, value] of Object.entries(process.env))
        if (value && value.length >= 6 && /TOKEN|SECRET|PASSWORD|API_KEY|COOKIE|CT0/i.test(key))
            text = text.split(value).join('[REDACTED]');
    return text.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@');
}
//# sourceMappingURL=errors.js.map