import { randomUUID } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  RESOURCE_MIME_TYPE,
  registerAppResource
} from '@modelcontextprotocol/ext-apps/server';
import { consentRecordSchema, type Tool, type ToolContext } from '@conversokit/shared';

export interface WidgetResource {
  uri: string;
  name: string;
  /** Read on demand so development rebuilds do not require a server restart. */
  html: () => string | Promise<string>;
  domain?: string;
  linkDomains?: string[];
  csp?: {
    connectDomains?: string[];
    resourceDomains?: string[];
    frameDomains?: string[];
  };
}
export interface McpOptions {
  name: string;
  version: string;
  tools: Tool[];
  widgets?: WidgetResource[];
  context?: (req: Request) => ToolContext | Promise<ToolContext>;
  /** Browser origins allowed to POST; requests without Origin (MCP clients) are accepted. */
  allowedOrigins?: string[];
}
export class ToolExecutionError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message);
  }
}

/** Shared by MCP and REST; annotations never replace these permission checks. */
export async function executeTool(tool: Tool, input: unknown, ctx: ToolContext) {
  if (tool.permissions.requiresAuth && (!ctx.auth || ctx.auth.type === 'anonymous')) {
    throw new ToolExecutionError('Authentication required for this tool', 401);
  }
  if (tool.permissions.requiresConsent) {
    const record = consentRecordSchema.safeParse(ctx.consent);
    if (
      !record.success ||
      !record.data.scopes.length ||
      tool.permissions.consentScopes?.some((scope) => !record.data.scopes.includes(scope))
    ) {
      throw new ToolExecutionError('Consent required for this tool', 412);
    }
  }
  const output = await tool.handler(tool.inputSchema.parse(input), ctx);
  return tool.outputSchema.parse(output);
}

const clientContextSchema = z.object({
  sessionId: z.string().min(1).max(200).optional(),
  consent: consentRecordSchema.optional()
});
function withClientContext(
  ctx: ToolContext,
  meta?: Record<string, unknown>
): ToolContext {
  const parsed = clientContextSchema.safeParse(meta?.['conversokit/context']);
  const hostSession = z.string().min(1).max(200).safeParse(meta?.['openai/session']);
  // Client identifiers are for correlation only. Authentication stays server-owned.
  return {
    ...ctx,
    meta,
    sessionId: parsed.data?.sessionId ?? hostSession.data ?? ctx.sessionId,
    consent: ctx.consent ?? parsed.data?.consent
  };
}

function widgetMetadata({ domain, csp = {}, linkDomains }: WidgetResource) {
  return {
    ui: { csp, ...(domain ? { domain } : {}) },
    ...(domain ? { 'openai/widgetDomain': domain } : {}),
    'openai/widgetCSP': {
      resource_domains: csp.resourceDomains ?? [],
      connect_domains: csp.connectDomains ?? [],
      ...(csp.frameDomains ? { frame_domains: csp.frameDomains } : {}),
      ...(linkDomains ? { redirect_domains: linkDomains } : {})
    }
  };
}

function toolMetadata(tool: Tool) {
  if (!tool.widget && !tool.status && !tool.meta) return undefined;
  const meta = { ...tool.meta };
  if (tool.widget) {
    const ui = meta.ui;
    meta.ui = { resourceUri: tool.widget, ...(ui && typeof ui === 'object' ? ui : {}) };
    meta['openai/outputTemplate'] ??= tool.widget;
  }
  if (tool.status) {
    for (const key of ['invoking', 'invoked'] as const)
      meta['openai/toolInvocation/' + key] ??= Array.from(tool.status[key])
        .slice(0, 64)
        .join('');
  }
  return meta;
}

export function createMcpServer(options: McpOptions, context: ToolContext) {
  const server = new McpServer({ name: options.name, version: options.version });
  const resources = new Set(options.widgets?.map((w) => w.uri));
  for (const widget of options.widgets ?? []) {
    registerAppResource(server, widget.name, widget.uri, {}, async () => ({
      contents: [
        {
          uri: widget.uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: await widget.html(),
          _meta: widgetMetadata(widget)
        }
      ]
    }));
  }
  for (const tool of options.tools) {
    if (
      !(tool.inputSchema instanceof z.ZodObject) ||
      !(tool.outputSchema instanceof z.ZodObject)
    ) {
      throw new Error(`MCP tool ${tool.name} must have object input and output schemas`);
    }
    if (tool.widget && !resources.has(tool.widget))
      throw new Error(`Missing widget resource: ${tool.widget}`);
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: tool.title
          ? { ...tool.annotations, title: tool.annotations?.title ?? tool.title }
          : tool.annotations,
        _meta: toolMetadata(tool)
      },
      async (input, extra) => {
        try {
          const ctx = withClientContext(context, extra._meta);
          let widgetMeta = {};
          ctx.setWidgetMeta = (fields) => {
            widgetMeta = { ...widgetMeta, ...fields };
          };
          const output = (await executeTool(tool, input, ctx)) as Record<string, unknown>;
          const model = tool.toModel ? await tool.toModel(output) : output;
          const text =
            typeof model === 'string' ? model : (JSON.stringify(model) ?? 'null');
          return {
            structuredContent: output,
            content: [{ type: 'text' as const, text }],
            _meta: { ...widgetMeta, 'conversokit/toolName': tool.name }
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: error instanceof Error ? error.message : 'Tool execution failed'
              }
            ]
          };
        }
      }
    );
  }
  return server;
}

/** Stateless transport: one server per request, no shared authentication/context. */
export function createMcpRouter(options: McpOptions): Router {
  const router = Router();
  router.all('/mcp', async (req, res) => {
    const origin = req.header('origin');
    if (origin && !(options.allowedOrigins ?? []).includes(origin)) {
      res.status(403).json({ error: 'Origin not allowed' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method not allowed' }
      });
      return;
    }
    let server: McpServer | undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    res.on('close', () => {
      void transport.close();
      void server?.close();
    });
    try {
      const context = (await options.context?.(req)) ?? {
        sessionId: randomUUID(),
        logger: console
      };
      server = createMcpServer(options, context);
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('MCP request failed', error);
      if (!res.headersSent)
        res.status(500).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: 'Internal server error' }
        });
    }
  });
  return router;
}
