import { bound } from './text.ts';

export interface LabeledTarget {
  readonly role?: string;
  readonly name?: string;
  readonly text?: string;
  readonly placeholder?: string;
  readonly testId?: string;
}

export function targetLabel(target: LabeledTarget): string {
  const label = target.name ?? target.text ?? target.placeholder ?? target.testId ?? '';
  const role = target.role ?? 'node';
  return label === '' ? role : `${role} ${JSON.stringify(bound(label, 40))}`;
}
