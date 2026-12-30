import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { defineTool, type ToolContext } from '@conversokit/shared';
import { createMcpServer, executeTool } from '../index.js';

const context: ToolContext = { sessionId: 'test', logger: console };
const tool = defineTool({
  name: 'echo',
  description: 'Echo a value',
  inputSchema: z.object({ value: z.string() }),
  outputSchema: z.object({ value: z.string() }),
  permissions: {},
  annotations: { readOnlyHint: true },
  widget: 'ui://test/app.html',
  async handler(input) {
    return input;
  }
});
describe('MCP adapter', () => {
  it('initializes, lists/calls tools and reads the HTML resource using the official client', async () => {
    const server = createMcpServer(
      {
        name: 'test',
        version: '1',
        tools: [tool],
        widgets: [{ uri: tool.widget!, name: 'app', html: () => '<html>App</html>' }]
      },
      context
    );
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const listed = await client.listTools();
      expect(listed.tools[0].annotations?.readOnlyHint).toBe(true);
      expect(listed.tools[0]._meta?.ui).toEqual({ resourceUri: tool.widget });
      expect(
        (await client.callTool({ name: 'echo', arguments: { value: 'hello' } }))
          .structuredContent
      ).toEqual({ value: 'hello' });
      expect(
        (await client.callTool({ name: 'echo', arguments: { value: 2 } })).isError
      ).toBe(true);
      expect((await client.listResources()).resources).toHaveLength(1);
      const resource = await client.readResource({ uri: tool.widget! });
      expect(resource.contents[0].mimeType).toBe('text/html;profile=mcp-app');
      expect(resource.contents[0].text).toContain('App');
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('keeps registration, per-call and widget-only metadata separate', async () => {
    const domain = 'https://shop.example';
    const csp = { connectDomains: [domain], resourceDomains: ['https://images.example'] };
    const custom = defineTool({
      ...tool,
      title: 'Repeat',
      status: { invoking: 'x'.repeat(70), invoked: 'Done' },
      meta: { ui: { visibility: ['model'] }, custom: true },
      async handler(input, ctx) {
        ctx.setWidgetMeta?.({ image: 'widget-only', session: ctx.sessionId });
        return { value: String(ctx.meta?.['openai/locale'] ?? input.value) };
      },
      toModel: (output) => output.value
    });
    const server = createMcpServer(
      {
        name: 'test',
        version: '1',
        widgets: [
          {
            name: 'shop',
            uri: tool.widget!,
            html: () => '',
            domain,
            csp,
            linkDomains: [domain]
          }
        ],
        tools: [
          custom,
          {
            ...custom,
            name: 'json',
            widget: undefined,
            annotations: { title: 'Override' },
            toModel: () => ({ ok: true })
          }
        ]
      },
      context
    );
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const { tools } = await client.listTools();
      expect(tools[0]).toMatchObject({
        title: 'Repeat',
        annotations: { title: 'Repeat', readOnlyHint: true },
        _meta: {
          ui: { resourceUri: tool.widget, visibility: ['model'] },
          'openai/outputTemplate': tool.widget,
          custom: true,
          'openai/toolInvocation/invoking': 'x'.repeat(64),
          'openai/toolInvocation/invoked': 'Done'
        }
      });
      expect(tools[1]).toMatchObject({
        annotations: { title: 'Override' },
        _meta: { custom: true }
      });
      const resource = await client.readResource({ uri: tool.widget! });
      expect(resource.contents[0]._meta).toEqual({
        ui: { domain, csp },
        'openai/widgetDomain': domain,
        'openai/widgetCSP': {
          connect_domains: [domain],
          resource_domains: csp.resourceDomains,
          redirect_domains: [domain]
        }
      });
      const result = await client.callTool({
        name: 'echo',
        arguments: { value: 'x' },
        _meta: { 'openai/locale': 'es', 'openai/session': 'host' }
      });
      expect(result.structuredContent).toEqual({ value: 'es' });
      expect(result.content).toEqual([{ type: 'text', text: 'es' }]);
      expect(result._meta).toEqual({
        image: 'widget-only',
        session: 'host',
        'conversokit/toolName': 'echo'
      });
      const second = await client.callTool({
        name: 'json',
        arguments: { value: 'other' }
      });
      expect(second).toMatchObject({
        structuredContent: { value: 'other' },
        _meta: { session: 'test' },
        content: [{ type: 'text', text: '{"ok":true}' }]
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('enforces auth, consent scopes, input and output schemas for both transports', async () => {
    await expect(
      executeTool(
        { ...tool, permissions: { requiresAuth: true } },
        { value: 'x' },
        context
      )
    ).rejects.toThrow('Authentication');
    await expect(
      executeTool(
        { ...tool, permissions: { requiresAuth: true } },
        { value: 'x' },
        { ...context, auth: { type: 'anonymous' } }
      )
    ).rejects.toThrow('Authentication');
    const protectedTool = {
      ...tool,
      permissions: { requiresConsent: true, consentScopes: ['personalData' as const] }
    };
    await expect(executeTool(protectedTool, { value: 'x' }, context)).rejects.toThrow(
      'Consent'
    );
    await expect(
      executeTool(
        protectedTool,
        { value: 'x' },
        { ...context, consent: { scopes: ['analytics'], acceptedAt: 'now' } }
      )
    ).rejects.toThrow('Consent');
    await expect(
      executeTool(
        protectedTool,
        { value: 'x' },
        { ...context, consent: { scopes: ['personalData'], acceptedAt: 'now' } }
      )
    ).resolves.toEqual({ value: 'x' });
    await expect(
      executeTool(
        { ...tool, handler: async () => ({ invalid: true }) },
        { value: 'x' },
        context
      )
    ).rejects.toThrow();
  });
  it('carries session and consent metadata without accepting client-supplied authentication', async () => {
    const protectedTool = {
      ...tool,
      widget: undefined,
      permissions: { requiresAuth: true }
    };
    const server = createMcpServer(
      { name: 'test', version: '1', tools: [protectedTool] },
      context
    );
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const result = await client.callTool({
        name: 'echo',
        arguments: { value: 'x' },
        _meta: { 'conversokit/context': { auth: { type: 'jwt' }, sessionId: 'other' } }
      });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
