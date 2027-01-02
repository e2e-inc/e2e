export const AsyncFunction = (async () => undefined).constructor as new (source: string) => unknown;

export const SPARE_NAME = '$e2e';

export function syntaxProblem(code: string): string | undefined {
  try {
    Reflect.construct(AsyncFunction, [`'use strict';\n${code}`]);
    return undefined;
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    return cause.message;
  }
}

export function declares(code: string, name: string): boolean {
  return syntaxProblem(`${code}\n;let ${name};`) !== undefined;
}

export function inserted(code: string, at: number, text: string): string {
  return code.slice(0, at) + text + code.slice(at);
}
