import * as React from 'react';
import { PanelApp } from '../../panel-ui/src/panel-entry.js';
import { createDshClient, type DshAppClient, type DshViewContext } from './adapter.js';
import cssText from 'virtual:extra-harness-css';

export interface ExtraHarnessFrameProps {
  readonly view: DshViewContext;
  readonly hidden?: boolean;
}

const MAX_DRAFT_CACHE_ENTRIES = 64;
let sharedStyleSheet: CSSStyleSheet | null | undefined;

function createBoundedDraftMap(): Map<string, string> {
  const map = new Map<string, string>();
  const origSet = map.set.bind(map);
  map.set = (key: string, value: string) => {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= MAX_DRAFT_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    return origSet(key, value);
  };
  return map;
}

function applyShadowStyles(shadow: ShadowRoot, doc: Document): void {
  if (sharedStyleSheet === undefined) {
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(cssText);
        sharedStyleSheet = sheet;
      } else {
        sharedStyleSheet = null;
      }
    } catch {
      sharedStyleSheet = null;
    }
  }
  if (sharedStyleSheet && 'adoptedStyleSheets' in shadow) {
    if (!shadow.adoptedStyleSheets.includes(sharedStyleSheet)) {
      shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sharedStyleSheet];
    }
    return;
  }
  if (!shadow.querySelector('style[data-extra-harness="theme"]')) {
    const style = doc.createElement('style');
    style.textContent = cssText;
    style.dataset.extraHarness = 'theme';
    shadow.append(style);
  }
}

export function ExtraHarnessFrame(props: ExtraHarnessFrameProps): React.ReactElement {
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const clientRef = React.useRef<DshAppClient | null>(null);
  const panelRef = React.useRef<ReturnType<typeof PanelApp> | null>(null);
  const draftTexts = React.useRef<Map<string, string> | null>(null);
  if (!draftTexts.current) {
    draftTexts.current = createBoundedDraftMap();
  }
  const { surface, sessionId } = props.view;
  const propHidden = Boolean(props.hidden);

  React.useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const doc = host.ownerDocument;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    applyShadowStyles(shadow, doc);

    const container = doc.createElement('div');
    container.className = 'dsh-extra-harness-host';
    shadow.append(container);

    const client = createDshClient({ surface, ...(sessionId ? { sessionId } : {}) });
    clientRef.current = client;
    const panel = PanelApp(container, client, {
      hideAttachToMainChat: true,
      draftCache: {
        scope: surface,
        texts: draftTexts.current!,
      },
    });
    panelRef.current = panel;

    let io: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === 'function') {
      io = new IntersectionObserver((entries) => {
        const latest = entries.at(-1);
        if (latest) {
          panel.setExternalHidden?.(propHidden || !latest.isIntersecting);
        }
      });
      io.observe(host);
    }

    return () => {
      io?.disconnect();
      panelRef.current = null;
      clientRef.current = null;
      panel.destroy();
      client.dispose();
      container.remove();
    };
  }, [surface]);

  React.useEffect(() => {
    void clientRef.current?.setView({
      surface,
      ...(sessionId ? { sessionId } : {}),
    });
  }, [surface, sessionId]);

  React.useEffect(() => {
    panelRef.current?.setExternalHidden?.(propHidden);
  }, [propHidden]);

  return React.createElement('div', {
    ref: hostRef,
    hidden: propHidden,
    className: 'dsh-extra-harness-slot',
    style: {
      display: propHidden ? 'none' : 'flex',
      flex: '1 1 auto',
      flexDirection: 'column',
      blockSize: '100%',
      minBlockSize: 0,
      minInlineSize: 0,
      inlineSize: '100%',
    },
  });
}
