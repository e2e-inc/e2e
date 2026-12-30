import { BASE_RULES, createProjectTools } from '@e2e-dev/core/lib/agent/default-agent';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { interactiveNodeCount } from '@e2e-dev/core/lib/agent/observation';
import { grammarTools } from '@e2e-dev/core/lib/agent/primitives';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import type { AgentTool, ModelInstance } from '@e2e-dev/core/lib/types';

export function grammarAgent(model: ModelInstance, tools: Readonly<Record<string, AgentTool>> = {}): { readonly model: ModelInstance; readonly executor: StepExecutor } {
  const loop = (screen: ScreenPresenter): StepExecutor => createToolLoopExecutor({
    name: 'grammar',
    system: BASE_RULES,
    buildPrompt: async (context) => {
      const { step, ledger } = context;
      let observation = await context.observe();
      if (observation.pixels === undefined && interactiveNodeCount(observation) === 0) observation = await context.observe({ pixels: true });
      const opening = screen.open(observation);
      const lead = [
        `Execute this test step: ${step.instruction}`,
        ...(step.params === undefined ? [] : [`Step parameters:\n${JSON.stringify(step.params)}`]),
        ...(ledger === '' ? [] : [`Previously completed steps:\n${ledger}`]),
      ].join('\n\n');
      if (typeof opening === 'string') return `${lead}\n\n${opening}`;
      return [{ role: 'user', content: [
        { type: 'text', text: `${lead}\n\n${opening.text}` },
        { type: 'file', data: opening.pixels.data, mediaType: opening.pixels.mediaType },
      ] }];
    },
    tools: (context, helpers) => ({
      ...createProjectTools(context, { ...tools, ...context.step.tools }),
      ...grammarTools(context, { guard: helpers.guard.bind(helpers), screen }),
    }),
  });
  return { model, executor: { name: 'grammar', version: '1', runStep: (context) => loop(new ScreenPresenter()).runStep(context) } };
}
