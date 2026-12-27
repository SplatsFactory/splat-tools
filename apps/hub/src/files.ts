import type { OpenSplat } from '@splat-tools/ui';

export const stem = (name: string): string => name.replace(/\.[^.]+$/, '');

/** `lake-summit-dam-water.webm`: the splat, what it is, and the kind of file. */
export function fileName(splat: OpenSplat | null, what: string, extension: string): string {
  const name = splat ? (splat.file ? stem(splat.file.name) : splat.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')) : 'splat-tools';
  return `${name}${what && `-${what}`}.${extension}`;
}

export function download(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function sizeText(bytes: number): string {
  if (bytes >= 999_500_000) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 999_500) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1000))} KB`;
}
