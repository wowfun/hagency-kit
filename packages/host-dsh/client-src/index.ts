import * as React from 'react';
import type { DshViewContext } from './adapter.js';
import { ExtraHarnessFrame } from './frame.js';
import { selectDshSessionWorkspace } from './session-workspace.js';

const NS = 'extraHarness';
const PANEL_ID = 'extra-harness';
const SIDE_CHAT_ACTION_ID = 'extra-harness-side-chat';
const SIDE_CHAT_TAB_ID = 'dsh-extra-harness-side-chat';
const SIDE_CHAT_TAB_KIND = 'extra-harness-side-chat';
const FILES_TAB_ID = 'dsh-extra-harness-files';
const FILES_TAB_KIND = 'extra-harness-files';

const en = {
  nav: 'Extra Harness',
  sideChat: 'Extra Side Chat',
  sideChatDescription:
    "An independent Extra Harness chat with extra agents, inheriting this session's context",
  files: 'Extra Files',
  filesDescription: "Open the Extra Harness file view for this DSH session",
  filesNoWorkspace: 'This session has no workspace directory.',
  openSideChat: 'Open Extra Side Chat',
};

const zh = {
  nav: 'Extra Harness',
  sideChat: 'Extra Side Chat',
  sideChatDescription: '与额外 Agent 独立对话，继承当前 DSH 会话上下文',
  files: 'Extra Files',
  filesDescription: '打开 Extra Harness 文件视图，浏览当前 DSH 会话工作区',
  filesNoWorkspace: '这个会话没有工作区目录。',
  openSideChat: '打开 Extra Side Chat',
};

export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'];

function ExtraIcon(props: { readonly size?: number; readonly className?: string } = {}): React.ReactElement {
  const size = props.size ?? 16;
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.35,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: props.className,
      'aria-hidden': true,
      style: { display: 'block', flex: 'none' },
    },
    React.createElement('path', { d: 'M8 1.75 9.15 5.9 13.25 7 9.15 8.1 8 12.25 6.85 8.1 2.75 7 6.85 5.9Z' }),
    React.createElement('path', { d: 'M12.6 11.4v2.1M11.55 12.45h2.1' }),
  );
}

function ExtraFilesIcon(props: { readonly size?: number; readonly className?: string } = {}): React.ReactElement {
  const size = props.size ?? 16;
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.35,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: props.className,
      'aria-hidden': true,
      style: { display: 'block', flex: 'none' },
    },
    React.createElement('path', { d: 'M2.25 4.4h3.5l1.1 1.35h6.9v6.75a1 1 0 0 1-1 1H3.25a1 1 0 0 1-1-1Z' }),
    React.createElement('path', { d: 'M7.75 8.1v2.7M6.4 9.45h2.7' }),
  );
}

function ExtraHarnessNavIcon(): React.ReactElement {
  return React.createElement(ExtraIcon, { size: 16 });
}

function ExtraHarnessPage(): React.ReactElement {
  return React.createElement(ExtraHarnessFrame, { view: { surface: 'page' } });
}

function ExtraSideChatTab(props: { readonly sessionId?: string }): React.ReactElement {
  const view: DshViewContext = {
    surface: 'side-chat',
    ...(typeof props.sessionId === 'string' ? { sessionId: props.sessionId } : {}),
  };
  return React.createElement(ExtraHarnessFrame, { view });
}

function ExtraSideChatTabTitle(props: { readonly t?: (key: string) => string }): React.ReactElement {
  return React.createElement(
    'span',
    { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
    React.createElement(ExtraIcon, { size: 16 }),
    React.createElement('span', undefined, props.t?.('sideChat') ?? 'Extra Side Chat'),
  );
}

function ExtraFilesTab(props: {
  readonly sessionId?: string;
  readonly t?: (key: string) => string;
  readonly useSessions: (
    selector: (sessions: unknown) => string | undefined,
  ) => string | undefined;
}): React.ReactElement {
  const sessionDirectory = props.useSessions((sessions) =>
    selectDshSessionWorkspace(sessions, props.sessionId),
  );
  const mountedSessionRef = React.useRef<string | undefined>(undefined);
  if (sessionDirectory && typeof props.sessionId === 'string') {
    mountedSessionRef.current = props.sessionId;
  }
  const effectiveSessionId =
    typeof props.sessionId === 'string' ? props.sessionId : mountedSessionRef.current;
  const hasMountedOnce = Boolean(mountedSessionRef.current);

  const emptyState = !sessionDirectory
    ? React.createElement(
        'div',
        {
          role: 'status',
          'data-dsh-extra-harness-state': 'no-workspace',
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            padding: '24px',
            boxSizing: 'border-box',
            color: 'var(--dsw-alias-label-tertiary)',
            fontSize: '13px',
            lineHeight: 1.5,
            textAlign: 'center',
          },
        },
        props.t?.('filesNoWorkspace') ?? 'This session has no workspace directory.',
      )
    : null;

  if (!sessionDirectory && !hasMountedOnce) {
    return emptyState!;
  }

  const view: DshViewContext = {
    surface: 'files',
    ...(typeof effectiveSessionId === 'string' ? { sessionId: effectiveSessionId } : {}),
  };
  return React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        flex: '1 1 auto',
        flexDirection: 'column',
        blockSize: '100%',
        minBlockSize: 0,
        minInlineSize: 0,
        inlineSize: '100%',
      },
    },
    emptyState,
    React.createElement(ExtraHarnessFrame, {
      view,
      hidden: !sessionDirectory,
    }),
  );
}

function ExtraFilesTabTitle(props: { readonly t?: (key: string) => string }): React.ReactElement {
  return React.createElement(
    'span',
    { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
    React.createElement(ExtraFilesIcon, { size: 16 }),
    React.createElement('span', undefined, props.t?.('files') ?? 'Extra Files'),
  );
}

function ExtraSideChatButton(props: {
  readonly onOpen?: () => void;
  readonly t?: (key: string) => string;
}): React.ReactElement {
  const [hovered, setHovered] = React.useState(false);
  const label = props.t?.('openSideChat') ?? 'Open Extra Side Chat';
  return React.createElement(
    'button',
    {
      type: 'button',
      onClick: props.onOpen,
      title: label,
      'aria-label': label,
      onMouseEnter: () => setHovered(true),
      onMouseLeave: () => setHovered(false),
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '28px',
        height: '28px',
        padding: 0,
        border: 0,
        borderRadius: '8px',
        color: 'var(--dsw-alias-label-secondary)',
        background: hovered ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
        cursor: 'pointer',
        flex: 'none',
      },
    },
    React.createElement(ExtraIcon, { size: 16 }),
  );
}

export function apply(ctx: any): void {
  ctx.effect(() => {
    const offEn = ctx.locale.register(NS, 'en', en);
    const offZh = ctx.locale.register(NS, 'zh', zh);
    return () => {
      offEn?.();
      offZh?.();
    };
  }, 'dsh-extra-harness: locale dictionaries');

  const t = ctx.locale.bind(NS);

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: SIDE_CHAT_TAB_ID,
        kind: SIDE_CHAT_TAB_KIND,
        priority: 'extension',
        keepMounted: true,
        title: () => t('sideChat'),
        guide: [
          {
            id: 'side-chat',
            order: 40,
            title: () => t('sideChat'),
            description: () => t('sideChatDescription'),
            icon: ExtraIcon,
          },
        ],
      }),
    'dsh-extra-harness: Extra Side Chat tab type',
  );

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: FILES_TAB_ID,
        kind: FILES_TAB_KIND,
        priority: 'extension',
        keepMounted: true,
        title: () => t('files'),
        guide: [
          {
            id: 'files',
            order: 50,
            title: () => t('files'),
            description: () => t('filesDescription'),
            icon: ExtraFilesIcon,
          },
        ],
      }),
    'dsh-extra-harness: Extra Files tab type',
  );

  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 30,
        locale: NS,
        label: () => t('nav'),
      },
      ExtraHarnessNavIcon,
    ),
  );

  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: PANEL_ID,
      },
      ExtraHarnessPage,
    ),
  );

  ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: SIDE_CHAT_TAB_ID,
        locale: NS,
      },
      ExtraSideChatTab,
    ),
  );

  ctx.slots.inject('sidebar.right.pane.tab.title', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab.title',
        key: SIDE_CHAT_TAB_ID,
        locale: NS,
      },
      ExtraSideChatTabTitle,
    ),
  );

  ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: FILES_TAB_ID,
        locale: NS,
      },
      ExtraFilesTab,
    ),
  );

  ctx.slots.inject('sidebar.right.pane.tab.title', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab.title',
        key: FILES_TAB_ID,
        locale: NS,
      },
      ExtraFilesTabTitle,
    ),
  );

  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: SIDE_CHAT_ACTION_ID,
        order: 30,
        locale: NS,
        inject: () => ({
          onOpen: () => ctx.sidebarRight.openTab(SIDE_CHAT_TAB_KIND),
        }),
      },
      ExtraSideChatButton,
    ),
  );
}
