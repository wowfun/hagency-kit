import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
export function inspectFooter(html, file, config) {
    const dom = new JSDOM(html);
    try {
        const document = dom.window.document, footers = document.querySelectorAll('footer.site-footer');
        const refresh = [...document.querySelectorAll('meta[http-equiv]')].find(node => node.getAttribute('http-equiv')?.toLowerCase() === 'refresh');
        // Only the theme's bare redirect document is exempt; a themed page with a
        // refresh tag must still have its footer. Raw HTML is allowlisted separately.
        if (!footers.length && !document.querySelector('body[class], .site-header, .note-header') &&
            /^0;\s*url=.+/.test(refresh?.getAttribute('content') ?? '') && document.querySelector('meta[name="robots"]')?.getAttribute('content') === 'noindex' &&
            document.querySelectorAll('link[rel="canonical"]').length === 1 && document.querySelectorAll('body > main > p > a[href]').length === 1)
            return { kind: 'redirect' };
        assert.equal(footers.length, 1, 'Expected one theme footer: ' + file);
        const footer = footers[0], contacts = config.website.contacts ?? [], links = config.website.footer?.links ?? [];
        const locale = document.documentElement.getAttribute('lang');
        assert.ok(locale, 'Missing page language: ' + file);
        assert.equal(document.querySelectorAll('.site-footer__contacts').length, contacts.length ? 1 : 0, file);
        assert.equal(footer.querySelectorAll('.site-footer__contacts a').length, contacts.length, file);
        [...footer.querySelectorAll('.site-footer__contacts a')].forEach((node, index) => {
            assert.equal(node.getAttribute('href'), contacts[index].url, file);
            assert.equal(node.getAttribute('aria-label') ?? node.textContent, contacts[index].label, file);
        });
        assert.equal(footer.querySelectorAll('.site-footer__links a').length, links.length, file);
        if (links.length && ['en', 'zh-CN'].includes(locale))
            assert.equal(footer.querySelector('#footer-sites-title')?.textContent, locale === 'en' ? 'Sites' : '站点', file);
        [...footer.querySelectorAll('.site-footer__links a')].forEach((node, index) => {
            const expected = links[index], localized = Object.entries(expected.locale_urls ?? {}).find(([key]) => key.toLowerCase() === locale.toLowerCase())?.[1];
            assert.equal(node.textContent, expected.label, file);
            assert.equal(node.getAttribute('href'), localized ?? expected.url, file);
            assert.equal(node.getAttribute('target'), null, file);
        });
        assert.equal(footer.querySelectorAll('.site-footer__github').length, 1, file);
        assert.equal(footer.querySelector('.site-footer__github')?.getAttribute('href'), 'https://github.com/wowfun/jekyll-obsidian', file);
        assert.equal(document.querySelectorAll('[class*="minimal-contact"]').length, 0, file);
        return { kind: 'page', locale, article: !!document.querySelector('.note-header') };
    }
    finally {
        dom.window.close();
    }
}
const rawManifest = z.object({ schema_version: z.literal(1), files: z.array(z.string()), documents: z.array(z.object({ route: z.string(), output: z.string() }).strict()) }).strict();
export async function checkFooterPages(output, config) {
    const manifest = await readFile(join(output, 'assets/website/raw-html.v1.json'), 'utf8').catch(error => {
        if (error.code === 'ENOENT')
            return undefined;
        throw error;
    });
    const raw = new Set();
    if (manifest !== undefined) {
        const parsed = rawManifest.parse(JSON.parse(manifest));
        for (const { output: path } of parsed.documents) {
            assert.ok(path.startsWith('/') && path.endsWith('.html') && !path.includes('\\') && path.slice(1).split('/').every(part => part && part !== '.' && part !== '..') && parsed.files.includes(path), 'Invalid raw HTML output: ' + path);
            raw.add(path.slice(1));
        }
    }
    const pages = [];
    const exemptions = [];
    async function walk(directory) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const file = join(directory, entry.name);
            if (entry.isDirectory())
                await walk(file);
            else if (entry.name.endsWith('.html')) {
                const path = relative(output, file).split(sep).join('/');
                if (raw.has(path)) {
                    exemptions.push({ path, reason: 'raw-html' });
                    continue;
                }
                const result = inspectFooter(await readFile(file, 'utf8'), file, config);
                if (result.kind === 'redirect')
                    exemptions.push({ path, reason: 'redirect' });
                else
                    pages.push({ file, relative: path, locale: result.locale, article: result.article });
            }
        }
    }
    await walk(output);
    assert.ok(pages.length, 'No generated theme pages found: ' + output);
    return { pages, exemptions };
}
//# sourceMappingURL=footer-check.js.map