import { z } from 'zod';
import type { ZodType } from 'zod';
import type { ConsentScope } from './compliance.js';

export interface ToolPermissions {
  requiresAuth?: boolean;
  requiresConsent?: boolean;
  scopes?: string[];
  consentScopes?: ConsentScope[];
}

export interface ToolAuth {
  type: 'apiKey' | 'jwt' | 'oauth' | 'anonymous';
  user?: { id: string; email?: string };
}

export interface ToolConsent {
  scopes: string[];
  acceptedAt: string;
}

export interface ToolLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface ToolContext {
  /** Untrusted per-call MCP metadata. Never use as authentication. */
  meta?: Record<string, unknown>;
  /** Attach widget-only fields to this MCP result. REST returns only the schema output. */
  setWidgetMeta?(fields: Record<string, unknown>): void;
  userId?: string;
  sessionId: string;
  auth?: ToolAuth;
  consent?: ToolConsent;
  logger: ToolLogger;
}

export interface RateLimitConfig {
  perMinute?: number;
  perHour?: number;
}

export interface Tool<I extends ZodType = ZodType, O extends ZodType = ZodType> {
  name: string;
  title?: string;
  description: string;
  meta?: Record<string, unknown>;
  status?: { invoking: string; invoked: string };
  /** Format the model text independently of structuredContent. */
  toModel?(output: z.infer<O>): unknown;
  inputSchema: I;
  outputSchema: O;
  permissions: ToolPermissions;
  rateLimit?: RateLimitConfig;
  /** Optional MCP Apps resource URI. */
  widget?: string;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  handler(input: z.infer<I>, ctx: ToolContext): Promise<z.infer<O>>;
}

export function defineTool<I extends ZodType, O extends ZodType>(
  tool: Tool<I, O>
): Tool<I, O> {
  return tool;
}
