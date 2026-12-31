import type { FixSkyConfigV1, FlightDocumentV1, Quat4, Sim3Transform, ToolCommandRegistry, Vec3 } from '@splat-tools/contracts';
import type { History, SolidState, Spot } from '@splat-tools/io';

/** What the hub and the pages agree on. Types only, so the hub entry stays small. */

export type ExampleId = 'dam' | 'sr22' | 'bear' | 'atelier' | 'spring' | 'hill' | 'window' | 'pumpkin';

/** One step of putting a second splat on the open one. Points are in the coordinates of their files. */
export interface MergeStep {
  readonly second: File | null;
  readonly spots: readonly Spot[];
  /** The fit after Fine-Tune. Without it the spots make the fit. */
  readonly tuned: Sim3Transform | null;
  /** The step that made one splat of two. Undo opens the first one again, as it was. */
  readonly made?: { readonly before: File; readonly after: File; readonly sky: OpenSplat['work']['sky'] };
}

/** The one splat that every page works on. */
export interface OpenSplat {
  readonly id: ExampleId | 'file';
  readonly name: string;
  /** The person's own file, or what was made of an example. */
  readonly file?: File;
  /** How such a file is shown before anyone turns it. */
  readonly usual: Quat4;
  /** Turn from the file's own coordinates to how it is shown now. */
  turn: Quat4;
  /** What was made for it. Pages pick up here what other pages made. */
  readonly work: {
    solids?: History<SolidState>;
    path?: FlightDocumentV1;
    /** How the running water was left, once it ran on the Water page. What was marked is in `solids`, with its level. */
    water?: {
      /** Whether someone changed anything about it. */
      readonly changed: boolean;
      readonly sun: number;
      /** Water over the floor where none was marked. At a spring, how far the tap is open. */
      readonly depth: number | null;
      /** The marked water that ran. */
      readonly which: string | null;
    };
    /** Local experiment. Its two ends refer to the terrain in this orientation only. */
    rain?: {
      turn: Quat4;
      mmPerHour: number;
      minutes: number;
      meters: number;
      speed: number;
      culvert?: readonly [number, number];
      blocked: boolean;
    };
    sky?: {
      config: FixSkyConfigV1;
      /** Once the sky is in the splat: the splat without it. */
      applied?: { readonly source: File; readonly config: FixSkyConfigV1 };
    };
    merge?: {
      readonly steps: History<MergeStep>;
      together: boolean;
      /** The second splat that the page went to Together for by itself. */
      jumped: File | null;
    };
  };
}

export interface Look {
  readonly eye: Vec3;
  readonly target: Vec3;
}

export interface ToolHost {
  /** Always set, except for Merge, which can start with nothing open. */
  readonly splat: OpenSplat | null;
  /** Where the camera stood on the last page that showed this splat. */
  readonly look: Look | null;
  /** Makes a file the open splat. With `keep` it is the same place, and keeps its turn and what was made for it. */
  open(file: File, keep?: boolean): void;
  /** Two pages in one click: goes to another page with the splat that is open. */
  go(page: string): void;
  registerToolCommands(toolId: string, registry: ToolCommandRegistry): () => void;
  /** Water calls this once its water runs, or with what keeps it from running. */
  onStart?(problem?: unknown): void;
}

export interface SaveItem {
  readonly name: string;
  /** Null while there is nothing to save. */
  readonly make: (() => File | Promise<File>) | null;
  /** It is the open splat with something changed, in its file's own coordinates. */
  readonly splat?: boolean;
}

/** What a page gives back to the hub. */
export interface Page {
  /** What Record films. */
  canvas?(): HTMLCanvasElement | null;
  /** Pages that only draw when something changes keep drawing while this is on. The film starts once the page is ready for it. */
  recording?(on: boolean): void | Promise<void>;
  look?(): Look | null;
  /** Another splat was opened. True when the page took care of it, otherwise the hub starts the page again. */
  changed?(): boolean;
  /** The splat was turned. True when the page took care of it, otherwise the hub starts the page again. */
  turned?(by: Quat4): boolean;
  /** Shows a turn while the Straighten slider moves. */
  tryTurn?(by: Quat4 | null): void;
  /** Splat files were dropped on the page. True when the page took them, otherwise the first becomes the open splat. */
  dropped?(files: readonly File[]): boolean;
  /** More files to offer under Save. */
  saves?(): readonly SaveItem[];
  unmount(): void;
}

export type MountPage = (stage: HTMLElement, host: ToolHost) => Page;
