import path from 'node:path';

export function posixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}
