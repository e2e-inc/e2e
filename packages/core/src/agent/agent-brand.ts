import type { AgentTool } from '../types.ts';

export const BUILT_IN_AGENT = { name: 'e2e-default-agent', version: '2' } as const;

export const BUILT_IN_CAPABILITIES = { vision: true, tools: true } as const;

type Tools = Readonly<Record<string, AgentTool>>;

const OWN_TOOLS = Symbol.for('e2e.built-in-tools.v1');

export function withOwnTools(tools: Tools | undefined): object {
  return tools === undefined ? {} : { [OWN_TOOLS]: tools };
}

export function ownToolsOf(executor: object): Tools | undefined {
  return (executor as { readonly [OWN_TOOLS]?: Tools })[OWN_TOOLS];
}
