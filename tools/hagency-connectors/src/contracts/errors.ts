const SECRET_ENV_KEY_RE =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|AUTH|CREDENTIAL|COOKIE|CT0)|(?:^|_)(?:PAT|BEARER)(?:$|_)/i;

function activeSecrets(): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (value && value.length >= 6 && SECRET_ENV_KEY_RE.test(key)) {
      secrets.push(value);
    }
  }
  secrets.sort((a, b) => b.length - a.length);
  return secrets;
}

function redactStringWithSecrets(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    text = text.split(secret).join('[REDACTED]');
  }
  return text.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@');
}

export function redact(text: string): string {
  return redactStringWithSecrets(text, activeSecrets());
}

export function redactValue<T>(value: T): T {
  const secrets = activeSecrets();
  const seen = new WeakSet<object>();
  function visit(current: unknown): unknown {
    if (typeof current === 'string') {
      return redactStringWithSecrets(current, secrets);
    }
    if (!current || typeof current !== 'object') {
      return current;
    }
    if (seen.has(current)) return '[Circular]';
    seen.add(current);
    if (Array.isArray(current)) {
      return current.map(visit);
    }
    if (current instanceof Error) {
      const out: Record<string, unknown> = {
        name: current.name,
        message: redactStringWithSecrets(current.message, secrets),
      };
      for (const [k, v] of Object.entries(current)) {
        out[k] = visit(v);
      }
      return out;
    }
    const proto = Object.getPrototypeOf(current);
    if (proto !== Object.prototype && proto !== null) {
      return current;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(current)) {
      out[k] = visit(v);
    }
    return out;
  }
  return visit(value) as T;
}

export class ConnectorError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryAt?: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ConnectorError';
  }
}
export function issue(error: unknown): {
  code: string;
  message: string;
  retryAt?: string;
  evidence?: { trust: 'untrusted'; text: string };
} {
  if (error instanceof ConnectorError)
    return {
      code: error.code,
      message: redact(error.message),
      ...(error.retryAt ? { retryAt: error.retryAt } : {}),
      ...(error.details
        ? { evidence: { trust: 'untrusted' as const, text: redact(JSON.stringify(redactValue(error.details))) } }
        : {}),
    };
  return {
    code: 'UNKNOWN',
    message: 'Operation failed; inspect diagnostic evidence',
    evidence: { trust: 'untrusted', text: redact(error instanceof Error ? error.message : String(error)) },
  };
}
