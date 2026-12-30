export { createBridge, BridgeError } from './createBridge.js';
export {
  BridgeProvider,
  useBridge,
  useToolOutput,
  useHostContext
} from './BridgeProvider.js';
export type {
  Bridge,
  BridgeOptions,
  BridgeSession,
  HostContext,
  BridgeEvent,
  BridgeEventHandler,
  ToolInput,
  ToolOutput,
  OpenAiHostBridge
} from './types.js';
