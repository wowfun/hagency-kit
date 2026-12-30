import { resolveDshPluginDataDir } from '@hagency/extra-host-mcp/hosts';
import { createAndStartMcpServer } from '@hagency/extra-host-mcp/mcp-server';
import {
  buildDshMainConversationSnapshot,
  resolveDshViewIdentity,
  type DshContext,
  type DshSessionLike,
} from './dsh-runtime.js';
import { createDshModelTools, type DshEngine } from './model-tools.js';
import { EXTRA_AGENTS_SKILL } from './skill.js';
import { installUiRoute } from './ui-route.js';

export const name = 'dsh-extra-harness';
export const inject = ['tools'];

function wrapEngine(server: Awaited<ReturnType<typeof createAndStartMcpServer>>): DshEngine {
  if (!server.callTool || !server.callUiTool || !server.interruptOwner) {
    throw new Error('The shared Extra Harness engine did not expose its in-process tool channel.');
  }
  return {
    close: () => server.close(),
    callTool: server.callTool.bind(server),
    callUiTool: server.callUiTool.bind(server),
    interruptOwner: server.interruptOwner.bind(server),
  };
}

export function apply(ctx: any): void {
  if (typeof ctx?.tools?.register !== 'function' || typeof ctx?.effect !== 'function') {
    throw new Error('dsh-extra-harness requires DSH host context services "tools" and "effect".');
  }
  ctx.effect(() => {
    let enginePromise: Promise<DshEngine> | undefined;
    let disposed = false;

    const getEngine = (): Promise<DshEngine> => {
      if (disposed) return Promise.reject(new Error('Extra Harness is shutting down.'));
      if (!enginePromise) {
        enginePromise = createAndStartMcpServer({
          host: 'dsh',
          mode: 'engine',
          pluginDataDir: resolveDshPluginDataDir(process.env),
          hostHooks: {
            mainContextSnapshot: (params) =>
              buildDshMainConversationSnapshot(ctx as DshContext, {
                ownerId: params.ownerId,
                ...(params.maxByteOffset !== undefined ? { maxByteOffset: params.maxByteOffset } : {}),
              }),
          },
        })
          .then(wrapEngine)
          .catch((error) => {
            enginePromise = undefined;
            throw error;
          });
      }
      return enginePromise;
    };

    const registrations: Array<() => void> = [];
    for (const tool of createDshModelTools(ctx as DshContext, getEngine)) {
      const dispose = ctx.tools.register(tool);
      if (typeof dispose === 'function') registrations.push(dispose);
    }

    ctx.inject?.(['skills'], (skillCtx: any) => {
      skillCtx.effect(
        () => skillCtx.skills.register(EXTRA_AGENTS_SKILL),
        'dsh-extra-harness: extra-agents skill',
      );
    });

    const offSessionEvent =
      typeof ctx.on === 'function'
        ? ctx.on('session/event', (session: DshSessionLike, event: any) => {
            if (event?.type !== 'turn/end') return;
            const reason = event.data?.reason;
            if (reason?.kind !== 'aborted' || reason.reason?.kind !== 'user') return;
            const pending = enginePromise;
            if (!pending) return;
            const owner = resolveDshViewIdentity(ctx as DshContext, session).identity.ownerId;
            if (!owner) return;
            void pending
              .then((engine) => engine.interruptOwner(owner))
              .catch(() => {});
          })
        : undefined;

    installUiRoute(ctx as DshContext, getEngine);

    return () => {
      disposed = true;
      if (typeof offSessionEvent === 'function') offSessionEvent();
      for (const dispose of registrations.splice(0)) {
        try {
          dispose();
        } catch {}
      }
      if (enginePromise) {
        void enginePromise
          .then((engine) => engine.close())
          .catch(() => {});
      }
      enginePromise = undefined;
    };
  }, 'dsh-extra-harness: host plugin');
}
