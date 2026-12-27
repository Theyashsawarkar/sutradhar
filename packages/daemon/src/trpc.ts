import { initTRPC, TRPCError } from '@trpc/server';
import { made, within } from './scope.ts';
import { log, type Conn } from './state.ts';

export interface Ctx { conn: Conn }

export interface Meta {
  /** Shown to agents as the MCP tool's description. */
  description?: string;
  /** The result holds page content: wrap it in <untrusted>. */
  untrusted?: boolean;
}

export const t = initTRPC.context<Ctx>().meta<Meta>().create({ isServer: true });

/** Only a browser connection (after hello) may call the hub. */
export const browserProc = t.procedure.use(({ ctx, next, path }) => {
  if (path === 'hub.hello') return next();
  if (ctx.conn.role !== 'browser') throw new TRPCError({ code: 'FORBIDDEN', message: 'only a browser may call this' });
  return next();
});

/** What an answer costs the agent that reads it: its characters. (A picture's go by its size, not its bytes.) */
export function answerSize(data: unknown): { chars: number; px?: number } {
  if (typeof data === 'string') return { chars: data.length };
  const { image, ...rest } = (data ?? {}) as { image?: { width?: number; height?: number } };
  return { ...(image?.width && image.height ? { px: image.width * image.height } : {}), chars: Object.values(rest).some((v) => v !== undefined) ? JSON.stringify(rest).length : 0 };
}

/** Only an agent connection may call the agent API. */
export const agentProc = t.procedure.use(({ ctx, next, signal }) => {
  if (ctx.conn.role === 'browser') throw new TRPCError({ code: 'FORBIDDEN', message: 'browsers may not call agent tools' });
  ctx.conn.role = 'agent';
  return within(ctx.conn, async () => {
    const m = made()!, r = await next();
    if (m.entry) log({ ...m.entry, ...(r.ok ? answerSize(r.data) : {}) });
    return r;
  }, signal);
});
