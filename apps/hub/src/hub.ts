import type { Quat4, ToolCommandRegistry } from '@splat-tools/contracts';
import type { ExampleId, Look, OpenSplat, Page } from '@splat-tools/ui';

/** What the menus in the bar need from the hub. Types only. */
export interface Hub {
  readonly splat: OpenSplat | null;
  readonly page: Page | null;
  readonly route: string;
  /** How a file is shown at first, here and in other viewers. */
  readonly usual: Quat4;
  readonly examples: readonly (readonly [ExampleId, string])[];
  example(id: ExampleId): void;
  open(file: File, keep?: boolean): void;
  /** Shows the splat after its turn was changed. */
  turned(by: Quat4, look: Look | null): void;
  /** Shows the splat after something was opened for it. */
  restart(): void;
  go(route: string): void;
  /** Writes one of the things under Save, and hands back its file. */
  save(what: string, download: boolean): Promise<File>;
  record(on: boolean): Promise<unknown>;
  register(toolId: string, registry: ToolCommandRegistry): () => void;
}
