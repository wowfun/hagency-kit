/**
 * Single-pass O(N) newline-delimited frame extractor shared across daemon IPC,
 * MCP stdio, ACP stdio, and Codex `app-server` stdio streams.
 *
 * - Scans each incoming `Buffer` chunk strictly once via native `memchr` (`buf.indexOf(0x0a)`).
 * - Queues zero-copy `subarray` slices until `\n` arrives — eliminating V8 `ConsString`
 *   rope flattening and quadratic rescans on multi-MiB JSON-RPC payloads.
 * - Enforces a strict byte-length ceiling (`maxLineBytes`) and discards the remainder of
 *   any oversized line up to its terminating `\n` so non-closing callers resync cleanly.
 */
export class NdjsonLineFramer {
  private pendingChunks: Buffer[] = [];
  private pendingBytes = 0;
  private discardingOversizedLine = false;

  constructor(
    private readonly maxLineBytes: number,
    private readonly onLine: (line: string) => void,
    private readonly onOversizedFrame: (err: Error) => void,
  ) {}

  push(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) return;

    let offset = 0;
    while (offset < buf.length) {
      if (this.discardingOversizedLine) {
        const resyncNl = buf.indexOf(0x0a, offset);
        if (resyncNl === -1) {
          return;
        }
        this.discardingOversizedLine = false;
        offset = resyncNl + 1;
        continue;
      }

      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        const rem = offset === 0 ? buf : buf.subarray(offset);
        if (this.pendingBytes + rem.length > this.maxLineBytes) {
          this.clearPending();
          this.discardingOversizedLine = true;
          this.onOversizedFrame(
            new Error(`NDJSON line exceeded maximum frame size (${this.maxLineBytes} bytes)`),
          );
          return;
        }
        this.pendingChunks.push(rem);
        this.pendingBytes += rem.length;
        return;
      }

      const head = buf.subarray(offset, nl);
      offset = nl + 1;

      if (this.pendingBytes + head.length > this.maxLineBytes) {
        this.clearPending();
        this.onOversizedFrame(
          new Error(`NDJSON line exceeded maximum frame size (${this.maxLineBytes} bytes)`),
        );
        continue;
      }

      let rawLine: string;
      if (this.pendingChunks.length === 0) {
        rawLine = head.toString('utf8');
      } else {
        if (head.length > 0) {
          this.pendingChunks.push(head);
          this.pendingBytes += head.length;
        }
        const full =
          this.pendingChunks.length === 1
            ? this.pendingChunks[0]!
            : Buffer.concat(this.pendingChunks, this.pendingBytes);
        this.clearPending();
        rawLine = full.toString('utf8');
      }

      const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      this.onLine(cleanLine);
    }
  }

  flush(): void {
    if (this.discardingOversizedLine) {
      this.discardingOversizedLine = false;
      this.clearPending();
      return;
    }
    if (this.pendingBytes === 0) return;
    const full =
      this.pendingChunks.length === 1
        ? this.pendingChunks[0]!
        : Buffer.concat(this.pendingChunks, this.pendingBytes);
    this.clearPending();
    const rawLine = full.toString('utf8');
    const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    this.onLine(cleanLine);
  }

  clear(): void {
    this.discardingOversizedLine = false;
    this.clearPending();
  }

  private clearPending(): void {
    this.pendingChunks = [];
    this.pendingBytes = 0;
  }
}
