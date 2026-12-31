import { createCommandRegistry, isVec3, type JsonSchemaProperty, type Vec3 } from '@splat-tools/contracts';
import type { ToolHost } from './host';

export type Args = Record<string, unknown>;

export interface PageCommand {
  readonly about: string;
  readonly schema?: JsonSchemaProperty;
  readonly readOnly?: boolean;
  run(args: Args): unknown;
}

/** Registers what a page can do, and hands back a way to do it that reports what goes wrong. */
export function pageCommands(host: ToolHost, toolId: string, commands: Readonly<Record<string, PageCommand>>, fail: (error: unknown) => void) {
  const registry = createCommandRegistry(
    toolId,
    Object.entries(commands).map(([name, { run, schema, about, readOnly }]) => ({
      name,
      title: name.replace(/([A-Z])|_/g, ' $1').replace(/^./, (c) => c.toUpperCase()),
      description: about,
      readOnly,
      inputSchema: schema ?? { type: 'object' },
      run: (args) => run(args ?? {})
    }))
  );
  return {
    unregister: host.registerToolCommands(toolId, registry),
    call: (name: string, args: Args = {}): Promise<unknown> => registry.run(name, args),
    run: (name: string, args: Args = {}): void => void registry.run(name, args).catch(fail)
  };
}

export function finite(value: unknown, name: string, min = -Infinity, max = Infinity): number {
  const n = Number(value);
  if (value === null || value === '' || !Number.isFinite(n) || n < min || n > max) throw new Error(`Invalid ${name}`);
  return n;
}

export function point3(value: unknown): Vec3 {
  if (!isVec3(value)) throw new Error('Expected [x, y, z]');
  return [...value] as Vec3;
}
