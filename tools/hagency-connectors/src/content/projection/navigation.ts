import { PRODUCT_NAME } from '../../contracts/identity.mjs';
import type { Registry } from '../../contracts/registry.js';
import { authoredDirectory } from '../authored.js';
import { collectionTabs } from '../collections.js';
import { topicTagAliases } from '../topics.js';
import { frontmatter } from './render.js';

type Locale = 'en' | 'zh-CN';
interface SourceLabel { id: string; name?: string }
interface LocaleManifest {
  [key: string]: unknown;
  messages?: Record<string, string>;
  tag_labels?: Record<string, string>;
  hidden_tags?: string[];
  tag_aliases?: Record<string, string>;
}

const retiredThemeMessages = new Set(['close_search', 'graph_linked_notes', 'graph_too_large']);

/** Both projections share the theme format; callers choose which sources and
 * existing files belong in their private snapshot or public worktree. */
export function localeManifest(defaults: LocaleManifest, previous: LocaleManifest | undefined, sources: readonly SourceLabel[], registry: Registry, locale: Locale): LocaleManifest & { tag_labels: Record<string, string> } {
  const authoredTag = 'source/' + authoredDirectory;
  const labels = Object.fromEntries(sources.map(source => ['source/' + source.id,
    defaults.tag_labels?.['source/' + source.id] ?? source.name ?? previous?.tag_labels?.['source/' + source.id] ?? source.id]));
  const messages = defaults.messages || previous?.messages
    ? Object.fromEntries(
        Object.entries({ ...defaults.messages, ...previous?.messages }).filter(
          ([key]) => !retiredThemeMessages.has(key),
        ),
      )
    : undefined;
  return {
    ...defaults, ...previous,
    ...(messages ? { messages } : {}),
    tag_labels: {
      ...defaults.tag_labels, ...previous?.tag_labels,
      [authoredTag]: defaults.tag_labels?.[authoredTag] ?? previous?.tag_labels?.[authoredTag] ?? 'Clippings',
      ...labels, ...Object.fromEntries(registry.topics.map(topic => ['topics/' + topic.id, topic.name[locale]])),
    },
    hidden_tags: [...new Set([
      ...[...(defaults.hidden_tags ?? []), ...(previous?.hidden_tags ?? [])].filter(tag => !tag.startsWith('topics/')),
      ...registry.topics.filter(topic => topic.hidden).map(topic => 'topics/' + topic.id),
    ])].sort(),
    tag_aliases: { ...defaults.tag_aliases, ...previous?.tag_aliases, ...topicTagAliases(registry) },
  };
}

export function indexPage(locale: Locale, source?: SourceLabel): string {
  if (!source) return frontmatter({ publish: true, content_type: 'page', title: PRODUCT_NAME });
  const tab = collectionTabs([source])[0], title = tab?.title[locale] ?? source.name ?? source.id;
  return frontmatter({
    publish: true, content_type: 'page', title,
    ...(tab ? { tab: locale === 'en' ? { id: tab.id, order: tab.order, topics: ['source/' + source.id], layout: 'archive' } : { label: title } } : {}),
  }) + '# ' + title + '\n';
}
