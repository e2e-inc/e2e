import type { ToolCallUpdate } from '@agentclientprotocol/sdk/unstable';

/** Tool kinds that need an explicit MCP marker. */
const BUILT_IN_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'think', 'switch_mode']);

/**
 * Whether a tool call is one of ours. ACP has no standard field for the MCP
 * server behind a call. Agents report it in extension metadata, a
 * namespaced tool name, or a structured input envelope.
 */
export function allowsStepTool(
  toolCall: Partial<ToolCallUpdate>,
  requestMeta: Record<string, unknown> | undefined,
  serverName: string,
  ours: ReadonlySet<string>,
): boolean {
  const wrapped = wrappedMcpCallAllowed(toolCall, requestMeta, serverName, ours);
  if (wrapped !== undefined) return wrapped;
  const meta = toolCall['_meta'];
  const claudeCode = meta?.['claudeCode'];
  if (claudeCode !== undefined) {
    return recordOf(claudeCode) && isNamedTool(claudeCode['toolName'], `mcp__${serverName}__`, ours);
  }
  const address = mcpAddressOf(toolCall.rawInput);
  const addressedToUs = address?.server === serverName && typeof address.tool === 'string' && ours.has(address.tool);
  const addressedEnvelope = addressedToUs && recordOf(toolCall.rawInput) && Object.keys(toolCall.rawInput).every((key) => MCP_CALL_FIELDS.has(key));
  if (meta?.['is_mcp_tool_call'] === true || requestMeta?.['is_mcp_tool_approval'] === true) return addressedEnvelope;
  if (toolCall.kind != null && BUILT_IN_KINDS.has(toolCall.kind)) return false;
  const name = toolCall.name;
  if (name?.startsWith('mcp_')) {
    const prefix = `mcp_${serverName}_`;
    return toolCall.kind === 'other' && isNamedTool(name, prefix, ours)
      && (address === undefined || (addressedToUs && address.tool === name.slice(prefix.length)));
  }
  return addressedEnvelope;
}

/** Checks a programmatic MCP name against the injected server and tool catalog. */
function isNamedTool(name: unknown, prefix: string, ours: ReadonlySet<string>): boolean {
  return typeof name === 'string' && name.startsWith(prefix) && ours.has(name.slice(prefix.length));
}

const COGNITION_TOOL_NAME = 'cognition.ai/toolName';
const COGNITION_INFERENCE_TOOL_NAME = 'cognition.ai/inferenceToolName';
const COGNITION_TOOL_ARGS = 'cognition.ai/toolArgs';

/** Reads the Cognition extension. An invalid claim denies the call without falling back to another format. */
function wrappedMcpCallAllowed(
  call: Partial<ToolCallUpdate>,
  requestMeta: Record<string, unknown> | undefined,
  serverName: string,
  ours: ReadonlySet<string>,
): boolean | undefined {
  const meta = call['_meta'];
  const names = [meta?.[COGNITION_TOOL_NAME], meta?.[COGNITION_INFERENCE_TOOL_NAME], requestMeta?.[COGNITION_TOOL_NAME], requestMeta?.[COGNITION_INFERENCE_TOOL_NAME]]
    .filter((name) => name !== undefined);
  const explicitArgs = [meta?.[COGNITION_TOOL_ARGS], requestMeta?.[COGNITION_TOOL_ARGS]].filter((input) => input != null);
  if (names.length === 0 && explicitArgs.length === 0) return undefined;
  const name = names[0];
  if (ours.size === 0 || names.some((reported) => reported !== name)) return false;
  if (isNamedTool(name, `mcp__${serverName}__`, ours)) return true;
  const inputs = [call.rawInput, ...explicitArgs].filter((input) => input != null);
  if (name === 'mcp_list_servers') return inputs.every((input) => recordOf(input) && Object.keys(input).length === 0);
  return inputs.length > 0 && inputs.every((input) => wrapperInputAllowed(name, input, serverName, ours));
}

/** The routing fields of the server-scoped MCP wrappers. */
function wrapperInputAllowed(name: unknown, input: unknown, serverName: string, ours: ReadonlySet<string>): boolean {
  if (!recordOf(input) || input['server_name'] !== serverName) return false;
  const keys = Object.keys(input);
  switch (name) {
    case 'mcp_list_tools':
      return keys.length === 1;
    case 'mcp_read_resource':
      return keys.length === 2 && typeof input['resource_uri'] === 'string';
    case 'mcp_call_tool':
      return typeof input['tool_name'] === 'string'
        && ours.has(input['tool_name'])
        && keys.every((key) => key === 'server_name' || key === 'tool_name' || key === 'arguments');
    default:
      return false;
  }
}

/** Whether a protocol field is a JSON object. */
function recordOf(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

/** Reads the address from a raw input containing MCP routing fields and arguments. */
function mcpAddressOf(input: unknown): { server: string; tool: string } | null | undefined {
  if (!recordOf(input)) return undefined;
  const servers = [input['server'], input['serverName'], input['server_name']].filter((value) => value !== undefined);
  const tools = [input['tool'], input['toolName'], input['tool_name']].filter((value) => value !== undefined);
  if (servers.length === 0 && tools.length === 0) return undefined;
  const [server] = servers;
  const [tool] = tools;
  if (typeof server !== 'string' || typeof tool !== 'string'
      || !servers.every((value) => value === server) || !tools.every((value) => value === tool)) return null;
  return { server, tool };
}

/** The fields of an MCP call's raw input as adapters report it. */
const MCP_CALL_FIELDS = new Set(['server', 'serverName', 'server_name', 'tool', 'toolName', 'tool_name', 'arguments', 'args', 'input']);
