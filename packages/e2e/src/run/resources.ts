import { EngineError } from '@e2e-dev/core/engine';
import { errorMessage, translateProvisioningError } from '@e2e-dev/core/lib/internal/errors';
import { validateJsonEntries } from '@e2e-dev/core/lib/internal/json-value';
import type { EngineResources, ProvisionScope } from '@e2e-dev/core/lib/run/provision';
import type { ResolvedTarget } from '../config/project.ts';

/** Only the runner sends resource descriptors across process boundaries. */
export async function provisionResources(engines: EngineResources, target: ResolvedTarget, slots: number, scope: ProvisionScope) {
  const { engine } = target;
  const label = ` while preparing engine ${engine.name} for target "${target.name}"`;
  const invalid = (message: string) => translateProvisioningError(new EngineError('ENGINE_FAILURE', message, { retryable: false }), label);
  const { resources, limit: cap } = await engines.provision(target, slots, scope);
  const demand = cap === undefined ? slots : Math.min(slots, cap);
  if (resources === undefined) return { limit: demand, resources };
  try {
    validateJsonEntries(resources, (index) => `provision() resource ${index}`);
  } catch (cause) {
    throw invalid(errorMessage(cause));
  }
  if (resources.length > demand && demand > 0) {
    scope.notice(target.name, `engine ${engine.name} provisioned ${resources.length} resources for a demand of ${demand}. Using the first ${demand}`);
  }
  const limit = Math.min(demand, resources.length);
  return { limit, resources: resources.slice(0, limit) };
}
