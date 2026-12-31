import { appendFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { redact } from '../contracts/errors.js';
/** CLI-only adapter for legacy diagnostic writers. Redact complete UTF-8 lines
 * and serialize asynchronous appends without blocking the heartbeat. */
export class Diagnostics extends Writable {
    output;
    logFile;
    decoder = new StringDecoder('utf8');
    pending = '';
    dropping = false;
    constructor(output, logFile) {
        super();
        this.output = output;
        this.logFile = logFile;
    }
    async accept(text, final = false) {
        this.pending += text;
        const lines = this.pending.split('\n');
        this.pending = lines.pop();
        if (final && this.pending) {
            lines.push(this.pending);
            this.pending = '';
        }
        for (const line of lines) {
            const clean = this.dropping || line.length > 65536 ? '[Oversized diagnostic line omitted]\n' : redact(line) + '\n';
            this.dropping = false;
            this.output(clean);
            const file = this.logFile();
            if (file)
                await appendFile(file, clean).catch(() => this.output('Could not append diagnostic log\n'));
        }
        if (this.pending.length > 65536) {
            this.pending = '';
            this.dropping = true;
        }
    }
    _write(chunk, _encoding, done) {
        this.accept(this.decoder.write(chunk)).then(() => done(), done);
    }
    _final(done) {
        this.accept(this.decoder.end(), true).then(() => done(), done);
    }
    async flush() { this.end(); await finished(this); }
}
//# sourceMappingURL=diagnostics.js.map