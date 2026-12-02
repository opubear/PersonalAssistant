import { defaultImportRegistry } from '@qiyi/adapters';
import type { Source, SourceInput } from '@qiyi/contracts';
export const sourceInput = (source: Source): SourceInput => ({
  name: source.name,
  kind: source.kind,
  enabled: source.enabled,
  autoAnalyze: source.autoAnalyze,
});

export const sourceKinds: Record<string, string> = Object.fromEntries([
  ...defaultImportRegistry.list().map(({ id, title }) => [id, title]),
  ['manual', '手动记录'],
]);
export const supportsImport = (kind: string): boolean => defaultImportRegistry.has(kind);
