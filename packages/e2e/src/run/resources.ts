import { EngineError } from '@e2e-dev/core/engine';
import { errorMessage, translateProvisioningError } from '@e2e-dev/core/lib/internal/errors';
import { validateJsonEntries } from '@e2e-dev/core/lib/internal/json-value';
import { cancelledError, withAbort } from '@e2e-dev/core/lib/internal/time';
import type { PreparedEngines, PrepareScope } from '@e2e-dev/core/lib/run/provision';
import type { ResolvedTarget } from '../config/project.ts';

/** Only the runner sends resource descriptors across process boundaries. */
export async function prepareResources(engines: PreparedEngines, target: ResolvedTarget, slots: number, scope: PrepareScope) {
  const { engine } = target;
  const label = ` while preparing engine ${engine.name} for target "${target.name}"`;
  const invalid = (message: string) => translateProvisioningError(new EngineError('ENGINE_FAILURE', message, { retryable: false }), label);
  let demand = slots;
  if (slots > 0 && engine.capacity !== undefined) {
    let capacity: number;
    try {
      capacity = await withAbort(engine.capacity(), scope.signal, cancelledError);
    } catch (cause) {
      throw translateProvisioningError(cause, label);
    }
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw invalid('capacity() must return a non-negative integer');
    if (capacity === 0) throw invalid('no capacity available for this target. Release a resource or select a different target');
    demand = Math.min(slots, capacity);
  }
  const resources = await engines.prepare(target, demand, scope);
  if (resources === undefined) return { limit: demand, resources };
  try {
    validateJsonEntries(resources, (index) => `prepare() resource ${index}`);
  } catch (cause) {
    throw invalid(errorMessage(cause));
  }
  if (resources.length > demand && demand > 0) {
    scope.notice(target.name, `engine ${engine.name} prepared ${resources.length} resources for a demand of ${demand}. Using the first ${demand}`);
  }
  const limit = Math.min(demand, resources.length);
  return { limit, resources: resources.slice(0, limit) };
}
