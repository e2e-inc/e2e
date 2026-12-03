/** The engine errors this surface raises, and the translation of a protocol failure into them. */

import { ConfigurationError, EngineError, InfrastructureError, TestError } from '@e2e-dev/core/engine';

export function stale(message: string, cause?: unknown): EngineError {
  return new EngineError('NODE_STALE', message, { retryable: true, ...(cause === undefined ? {} : { cause }) });
}

export function notActionable(message: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', message, { retryable: false });
}

export function invalidState(message: string): EngineError {
  return new EngineError('INVALID_STATE', message, { retryable: false });
}

export function unsupported(message: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', message, { retryable: false });
}

export function lostFocus(): EngineError {
  return notActionable('the element did not keep keyboard focus (the app moved it), so the input would reach another element');
}

/**
 * Failures that mean the node, or the document it was in, is gone: the
 * engine's own "detached" from a page call, and what each browser answers
 * for a call a navigation overtook. Firefox's script module can also fail
 * reading the result of a call whose document was just replaced, with
 * "right-hand side of 'in' should be an object, got null".
 */
const GONE = /Node is detached|no longer in the document|Execution context was destroyed|Cannot find context with specified id|Inspected target navigated|AbortError|Actor '.*' destroyed|was destroyed before|navigated away|DiscardedBrowsingContext|no such node|stale element|detached while handling|right-hand side of 'in' should be an object, got null/i;
/** Failures that mean the tab, or the whole browser, closed. */
const CLOSED = /browser connection closed|no such frame|Browsing context .* not found|Target closed|No target with given id|Session with given id not found/i;

/** Whether a failure means the tab, or the whole browser, closed. */
export function closedTab(cause: unknown): boolean {
  return CLOSED.test(cause instanceof Error ? cause.message : String(cause));
}

/** Whether a failure says the node, or its document, is no longer there. */
export function isGone(cause: unknown): boolean {
  return (cause instanceof EngineError && cause.code === 'NODE_STALE') || GONE.test(cause instanceof Error ? cause.message : String(cause));
}

/**
 * Translates a failure into the engine error taxonomy. `committed` says
 * input may already have reached the app: then a timeout or a vanished node
 * is `ACTION_MAY_HAVE_COMMITTED`, never something the harness retries.
 */
export function translate(cause: unknown, label: string, committed: boolean): Error {
  if (cause instanceof ConfigurationError || cause instanceof TestError || cause instanceof InfrastructureError) return cause;
  if (cause instanceof EngineError) {
    if (committed && (cause.code === 'OPERATION_TIMEOUT' || cause.code === 'CANCELLED' || cause.retryable)) {
      return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: ${cause.message}; its input may have reached the app`, { retryable: false, cause });
    }
    return cause;
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  if (GONE.test(message)) {
    if (committed) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the page changed while the input was sent`, { retryable: false, cause });
    return stale(`${label}: the node is no longer in the page`, cause);
  }
  if (CLOSED.test(message)) {
    if (committed) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the tab closed while the input was sent`, { retryable: false, cause });
    return new EngineError('INVALID_STATE', `${label}: the tab closed (${message.split('\n')[0]})`, { retryable: false, cause });
  }
  return new EngineError(committed ? 'ACTION_MAY_HAVE_COMMITTED' : 'ENGINE_FAILURE', `${label} failed: ${message.split('\n')[0]}`, { retryable: false, cause });
}
