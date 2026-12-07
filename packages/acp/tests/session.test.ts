import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ServedTool } from '../src/mcp.ts';
import { startSession, type AgentLaunch } from '../src/session.ts';
import { AGENT, cleanups, scriptedAgent } from './scripted.ts';

const scope = { server_name: '{server}' };
const observation = { ...scope, tool_name: 'observe', arguments: {} };
const tools: readonly ServedTool[] = [{
  name: 'observe',
  description: 'Read the current screen.',
  inputSchema: z.object({}),
  readOnly: true,
  openWorld: false,
  run: async () => ({ text: 'Current screen' }),
}];

/** Devin's identifiers for a call and its input. */
function meta(name: string, args?: unknown): Record<string, unknown> {
  return { 'cognition.ai/toolName': name, ...(args === undefined ? {} : { 'cognition.ai/toolArgs': args }) };
}

/** One turn of structured ACP updates through the same session the executor uses. */
async function turn(moves: unknown[], adapter: Pick<AgentLaunch, 'adapter'> = { adapter: 'devin' }, served = tools) {
  const { env, log } = scriptedAgent([moves]);
  const ownTool = vi.fn();
  const session = await startSession({ command: process.execPath, args: [AGENT], env, ...adapter }, served, new AbortController().signal, ownTool);
  cleanups.push(() => session.close());
  return { report: await session.prompt('Read the screen.'), log: log(), ownTool, server: session.serverName };
}

describe('Devin ACP startup errors', () => {
  const signIn = 'run `devin auth login`, or set WINDSURF_API_KEY';

  it.each([
    ['Please log in to use Devin. Use `/login` to authenticate again.', `the agent is not signed in: ${signIn}`],
    ['The model is temporarily unavailable.', 'The model is temporarily unavailable.'],
  ])('reports a startup error of %s', async (startupError, message) => {
    const launch: AgentLaunch = {
      adapter: 'devin',
      command: process.execPath,
      args: [AGENT],
      env: { ACP_SESSION_ERROR: startupError },
      signIn,
    };
    await expect(startSession(launch, tools, new AbortController().signal)).rejects.toMatchObject({ message });
  });
});

describe('Devin ACP session tools', () => {
  it('accepts discovery and tool calls on the step server', async () => {
    const { report, log, ownTool } = await turn([
      { ran: 'list servers', meta: meta('mcp_list_servers', {}) },
      { ran: 'list tools', rawInput: scope, meta: { 'cognition.ai/inferenceToolName': 'mcp_list_tools' }, updateMeta: { 'cognition.ai/mcpResultMeta': {} } },
      { ran: 'read resource', meta: meta('mcp_read_resource', { ...scope, resource_uri: 'mcp://status' }) },
      { own: 'approve observation', kind: 'execute', requestMeta: meta('mcp_call_tool', observation), status: 'completed' },
      { own: 'approve a direct MCP tool', meta: { ...meta('mcp__{server}__observe'), 'cognition.ai/inferenceToolName': 'mcp__{server}__observe' }, rawInput: {}, status: 'completed' },
      { ran: 'observe', kind: 'execute', rawInput: observation, meta: meta('mcp_call_tool') },
      { call: 'observe' },
    ]);
    expect(log).toContainEqual({ permission: 'approve observation', outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(log).toContainEqual({ permission: 'approve a direct MCP tool', outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(log).toContainEqual(expect.objectContaining({ call: 'observe', result: expect.objectContaining({ content: [{ type: 'text', text: 'Current screen' }] }) }));
    expect(report.ran).toEqual([]);
    expect(report.rejected).toEqual([]);
    expect(ownTool).not.toHaveBeenCalled();
  });

  it('flags unapproved built-ins, text claims, and discovery or calls with the wrong scope', async () => {
    const moves = [
      { ran: 'another server', meta: meta('mcp_call_tool', { ...observation, server_name: 'other' }) },
      { ran: 'unknown tool', meta: meta('mcp_call_tool', { ...observation, tool_name: 'unknown' }) },
      { ran: 'list with an argument', meta: meta('mcp_list_servers', { server_name: 'other' }) },
      { ran: 'list without a server', meta: meta('mcp_list_tools') },
      { ran: 'list another server', meta: meta('mcp_list_tools', { server_name: 'other' }) },
      { ran: 'read another server', meta: meta('mcp_read_resource', { server_name: 'other', resource_uri: 'mcp://status' }) },
      { ran: 'conflicting metadata', rawInput: observation, meta: meta('mcp_call_tool', { ...observation, server_name: 'other' }) },
      { ran: 'conflicting names', rawInput: observation, meta: { ...meta('mcp_call_tool'), 'cognition.ai/inferenceToolName': 'exec' } },
      { ran: 'read', kind: 'read', rawInput: observation, meta: meta('read') },
      { ran: 'grep', kind: 'search', meta: meta('grep') },
      { ran: 'exec', kind: 'execute', meta: meta('exec'), status: 'failed' },
      { ran: 'edit', kind: 'edit', meta: meta('edit') },
      { ran: 'unmarked call with the step server in raw input', rawInput: observation },
      { ran: 'text input', rawInput: JSON.stringify(observation), meta: meta('mcp_call_tool') },
    ];
    const { report, ownTool } = await turn(moves);
    const rejected = moves.map((move) => move.ran);
    expect(report.ran).toEqual(rejected);
    expect(ownTool.mock.calls).toEqual(rejected.map((name) => [name]));
  });

  it('rejects permission for another server and accepts the following failed update', async () => {
    const { report, log, ownTool } = await turn([
      {
        own: 'list another server',
        kind: 'read',
        meta: meta('mcp_list_tools'),
        requestMeta: meta('mcp_list_tools', { server_name: 'other' }),
        status: 'failed',
      },
    ]);
    expect(log).toContainEqual({ permission: 'list another server', outcome: { outcome: 'selected', optionId: 'no' } });
    expect(report.rejected).toEqual(['list another server']);
    expect(report.ran).toEqual([]);
    expect(ownTool).not.toHaveBeenCalled();
  });

  it('requires the Devin executable to allow Devin discovery', async () => {
    const { report } = await turn([{ ran: 'list tools', meta: meta('mcp_list_tools', scope) }], {});
    expect(report.ran).toEqual(['list tools']);
  });

  it('keeps Devin judgment sessions tool-less', async () => {
    const { report } = await turn([{ ran: 'list servers', meta: meta('mcp_list_servers', {}) }], { adapter: 'devin' }, []);
    expect(report.ran).toEqual(['list servers']);
  });
});

describe('ACP session tools with structured names', () => {
  it('allows an offered MCP tool that is reported in progress before its permission request', async () => {
    const { report, log, ownTool, server } = await turn([
      { own: 'Observe the screen', name: 'mcp_{server}_observe', kind: 'other', rawInput: { toolSummary: 'Read the screen' }, startsBeforePermission: true, status: 'completed' },
      { call: 'observe' },
    ], {});
    expect(server).toMatch(/^[a-zA-Z0-9-]+$/);
    expect(log).toContainEqual({ permission: 'Observe the screen', outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(log).toContainEqual(expect.objectContaining({ call: 'observe', result: expect.objectContaining({ content: [{ type: 'text', text: 'Current screen' }] }) }));
    expect(report.ran).toEqual([]);
    expect(report.rejected).toEqual([]);
    expect(ownTool).not.toHaveBeenCalled();
  });

  it('denies unknown, foreign, conflicting, title-only, and built-in tools', async () => {
    const { report, log, ownTool, server } = await turn([
      { own: 'Unknown tool', name: 'mcp_{server}_unknown', kind: 'other', status: 'failed' },
      { own: 'Foreign server', name: 'mcp_foreign_observe', kind: 'other', status: 'failed' },
      { own: 'Foreign name', name: 'mcp_foreign_observe', kind: 'other', rawInput: { server: '{server}', tool: 'observe' }, status: 'failed' },
      { own: 'Foreign input', name: 'mcp_{server}_observe', kind: 'other', rawInput: { server: 'foreign', tool: 'observe' }, status: 'failed' },
      { own: 'Run mcp_{server}_observe', kind: 'other', status: 'failed' },
      { own: 'Built-in read', name: 'mcp_{server}_observe', kind: 'read', status: 'failed' },
    ], {});
    const rejected = ['Unknown tool', 'Foreign server', 'Foreign name', 'Foreign input', `Run mcp_${server}_observe`, 'Built-in read'];
    expect(log.filter((entry) => 'permission' in entry)).toEqual(rejected.map((permission) => ({ permission, outcome: { outcome: 'selected', optionId: 'no' } })));
    expect(report.rejected).toEqual(rejected);
    expect(report.ran).toEqual([]);
    expect(ownTool).not.toHaveBeenCalled();
  });
});
