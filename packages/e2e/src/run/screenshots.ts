import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TestTargetPair } from '../collect/select.ts';
import type { ResolvedConfig } from '../config/project.ts';
import type { ImageTolerance } from '@e2e-dev/core/lib/internal/image';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/client';
import type { ScreenshotScale } from '@e2e-dev/core/lib/types';
import { renderSnapshotPath } from '../config/snapshot-path.ts';

export interface ScreenshotContext {
  readonly projectRoot: string;
  readonly file: (stem: string) => string;
  readonly titlePath: readonly string[];
  readonly context?: string;
  readonly update: boolean;
  readonly ci: boolean;
  readonly written: WrittenScreenshots;
  readonly ignore: boolean;
  readonly tolerance: ImageTolerance;
  readonly scale: ScreenshotScale;
}

export class WrittenScreenshots {
  private readonly directory: string;

  constructor(resultsRoot: string) {
    this.directory = path.join(resultsRoot, '.written-screenshots');
  }

  has(file: string): boolean {
    return existsSync(this.marker(file));
  }

  add(file: string): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.marker(file), '');
  }

  private marker(file: string): string {
    return path.join(this.directory, createHash('sha256').update(file).digest('hex'));
  }
}

export interface TestArtifacts extends ArtifactSink {
  readonly screenshots?: ScreenshotContext;
}

export function screenshotSettings(config: ResolvedConfig): Pick<ScreenshotContext, 'ignore' | 'tolerance'> {
  return { ignore: config.ignoreSnapshots, tolerance: config.toHaveScreenshot };
}

export function testArtifacts(config: ResolvedConfig, pair: TestTargetPair, written: WrittenScreenshots, sink: ArtifactSink): TestArtifacts {
  const file = (arg: string) => renderSnapshotPath(config.snapshotPathTemplate, {
    testFile: pair.test.file, arg, target: pair.target.name,
  });
  return {
    ...sink,
    screenshots: {
      projectRoot: config.projectRoot,
      file: (stem) => path.join(config.projectRoot, ...file(stem).split('/')),
      titlePath: pair.test.titlePath,
      update: config.updateSnapshots,
      ci: config.ci,
      written,
      ...screenshotSettings(config),
      scale: config.toHaveScreenshot.scale,
    },
  };
}
