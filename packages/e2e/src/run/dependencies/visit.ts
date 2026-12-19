/**
 * Walks a parsed program with handlers for the node types the module
 * graph and the middleware reader look at, as oxc's `Visitor` does.
 */

import type { Program, VisitorObject } from 'oxc-parser';
import { oxcParser } from '../../config/typescript.ts';

/** The handlers a walk may have. */
type Handlers = Pick<VisitorObject, 'CallExpression' | 'ExportNamedDeclaration' | 'Identifier' | 'ImportExpression' | 'Literal' | 'MemberExpression' | 'NewExpression' | 'ObjectExpression' | 'TemplateLiteral' | 'TSImportEqualsDeclaration'>;

// FIXME: oxc-parser 0.163.0 caches the handlers of every `Visitor` it
// constructs in a module-level cache it never clears, so a `Visitor` per
// walk keeps each walk's closures, and all they capture, for the life of
// the process. One `Visitor` serves every walk instead: its handlers
// forward to those of the walk in progress, which are let go when it ends.
let current: Handlers = {};
let visitor: InstanceType<ReturnType<typeof oxcParser>['Visitor']> | undefined;

/** Walks `program`, calling each of `handlers` for the nodes its name matches, as `new Visitor(handlers).visit(program)` does. */
export function visit(program: Program, handlers: Handlers): void {
  visitor ??= new (oxcParser().Visitor)({
    CallExpression: (node) => current.CallExpression?.(node),
    ExportNamedDeclaration: (node) => current.ExportNamedDeclaration?.(node),
    Identifier: (node) => current.Identifier?.(node),
    ImportExpression: (node) => current.ImportExpression?.(node),
    Literal: (node) => current.Literal?.(node),
    MemberExpression: (node) => current.MemberExpression?.(node),
    NewExpression: (node) => current.NewExpression?.(node),
    ObjectExpression: (node) => current.ObjectExpression?.(node),
    TemplateLiteral: (node) => current.TemplateLiteral?.(node),
    TSImportEqualsDeclaration: (node) => current.TSImportEqualsDeclaration?.(node),
  });
  current = handlers;

  try {
    visitor.visit(program);
  } finally {
    current = {};
  }
}
