import type { credentialBrand, secretBrand } from '../internal/brands.ts';
import { ConfigurationError } from '../internal/error-classes.ts';

/**
 * What a secret is for, which decides where it may be filled: a `password`
 * goes only into a password field; a `generic-secret` (an API key, a token,
 * any value from the environment) goes into any editable input.
 */
export type SecretPurpose = 'password' | 'generic-secret';

/** Opaque host-side value accepted only by sensitive input sinks. */
export interface Secret {
  /** The entry's name in `secrets`, or `<credential>.password` for a credential's password. */
  readonly name: string;
  /** Where the value may be filled. */
  readonly purpose: SecretPurpose;
  readonly [secretBrand]: true;
}

/** Named test identity. The password remains an opaque Secret. */
export interface Credential {
  /** The entry's name in `credentials`. */
  readonly name: string;
  /** Plain username. */
  readonly username: string;
  /** Opaque; test code cannot read it. */
  readonly password: Secret;
  readonly [credentialBrand]: true;
}

export interface Credentials {
  /** Resolves a named credential without exposing its password. */
  user(name: string): Credential;
}

export interface Secrets {
  /**
   * Returns an opaque `Secret` reference by name for an entry declared under
   * `config.secrets`. A credential's password is not one of them: it is
   * `credentials.user(name).password`. Test code cannot read the value;
   * `locator.fill`, `agent.act` params, and `server()` env resolve the
   * reference against the active run's `config.secrets`. `agent.assert` and
   * `agent.waitFor` params check that the name is configured; their secrets
   * are never filled. An unconfigured name fails the step with
   * `SECRET_UNAVAILABLE` when used during a run.
   */
  get(name: string): Secret & { readonly purpose: 'generic-secret' };
}

/**
 * Called for each authorized fill or to supply an explicitly configured
 * server environment variable. The process that resolves the value registers
 * it for text redaction before passing it to the driver or child process.
 * Test workers load the provider separately. They do not automatically know
 * values resolved only at server startup.
 */
export type SecretProvider = () => string | Promise<string>;

export function credentialSecretName(credential: string): string {
  return `${credential}.password`;
}

export function credentialNamed<C extends { readonly name: string; readonly password: { readonly name: string } }>(
  name: string,
  credentials: ReadonlyMap<string, C>,
): C | undefined {
  return [...credentials.values()].find((credential) => credential.name === name || credential.password.name === name);
}

/** One `config.credentials` entry: an account whose password is a secret named `<entry>.password`. */
export interface CredentialConfig {
  username: string;
  password: string | SecretProvider;
}

/** One `config.secrets` entry: the value itself, or a provider called for a fill or a server environment. */
export type SecretConfig = string | SecretProvider;

export const MIN_SECRET_LENGTH = 6;

export function secretLength(value: string): number {
  return [...value].length;
}

/** Check an engine credential before use without including its contents in errors. */
export function validateRedactionValue(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || secretLength(value) < MIN_SECRET_LENGTH) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string of at least ${MIN_SECRET_LENGTH} characters (code points)`);
  }
}

export function isSecretValue(value: unknown): value is string | SecretProvider {
  return (typeof value === 'string' && secretLength(value) >= MIN_SECRET_LENGTH) || typeof value === 'function';
}

export function secretValueProblem(value: unknown): string {
  return typeof value === 'string' && value !== ''
    ? `must be at least ${MIN_SECRET_LENGTH} characters (code points), not ${secretLength(value)}; a shorter value cannot be redacted without rewriting unrelated text`
    : 'must be a non-empty string or a provider function';
}

export function envName(prefix: 'E2E_USER' | 'E2E_SECRET', name: string): string {
  return `${prefix}_${name.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')}`;
}

