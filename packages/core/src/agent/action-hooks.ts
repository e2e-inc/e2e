import type { ActionEvent, ActionHook, BeforeActionHook } from '../types.ts';
import { ActionHookError, toAgentError } from './error.ts';
import { RUNTIME_CODES } from './executor.ts';
import type { StepAccounting } from './step-accounting.ts';

export interface ActionHookOptions {
  readonly onAction?: ActionHook | undefined;
  readonly onBeforeAction?: BeforeActionHook | undefined;
}

export class ActionHooks {
  constructor(
    private readonly accounting: StepAccounting,
    private readonly options: ActionHookOptions,
  ) {}

  async before(): Promise<void> {
    const hook = this.options.onBeforeAction;
    if (hook === undefined || this.accounting.closed) return;
    await this.invoke('onBeforeAction', async () => {
      await hook(this.fields);
      this.accounting.checkpoint();
    });
  }

  async after(settle: () => Promise<void>, event: (fields: Pick<ActionEvent, 'index' | 'source'>) => ActionEvent): Promise<void> {
    const hook = this.options.onAction;
    if (hook === undefined || this.accounting.closed) return;
    await this.invoke('onAction', async () => {
      await settle();
      await hook(event(this.fields));
    });
  }

  private get fields(): Pick<ActionEvent, 'index' | 'source'> {
    return { index: this.accounting.metrics.actionSteps, source: this.accounting.replayingTrace ? 'replay' : 'model' };
  }

  private async invoke(name: 'onAction' | 'onBeforeAction', body: () => Promise<void>): Promise<void> {
    try {
      await body();
    } catch (cause) {
      if (cause === this.accounting.hardStop || this.accounting.signal.aborted) throw cause;
      const error = toAgentError(cause);
      const code = RUNTIME_CODES.has(error.code) ? 'ACTION_FAILED' : error.code;
      throw this.accounting.fatalize(new ActionHookError(code, `${this.accounting.api} ${name} failed: ${error.message}`, { cause }));
    }
  }
}
