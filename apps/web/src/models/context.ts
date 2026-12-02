import type { ContextResult, Snapshot } from '@qiyi/contracts';

export function contextSource({ profile, memories }: Pick<Snapshot, 'profile' | 'memories'>) {
  const available = memories.filter(
    (memory) => memory.status === 'confirmed' && !memory.evidenceStale,
  );
  return {
    // Snapshot order breaks ties when the service ranks memories with equal scores and confidence.
    version: JSON.stringify([
      [profile.revision, profile.updatedAt],
      available.map(({ id, revision, updatedAt }) => [id, revision, updatedAt]),
    ]),
    memoryCount: available.length,
  };
}

export type ContextOutcome =
  { status: 'ready'; context: ContextResult } | { status: 'failed'; error: string };

export type ContextGeneration = {
  request: { query: string; sourceVersion: string };
  outcome: ContextOutcome | null;
};

export function beginContextGeneration(query: string, sourceVersion: string): ContextGeneration {
  return { request: { query, sourceVersion }, outcome: null };
}

export function refreshContextSource(
  generation: ContextGeneration,
  sourceVersion: string,
): ContextGeneration {
  return generation.request.sourceVersion === sourceVersion
    ? generation
    : beginContextGeneration(generation.request.query, sourceVersion);
}

export function finishContextGeneration(
  generation: ContextGeneration,
  request: ContextGeneration['request'],
  outcome: ContextOutcome,
): ContextGeneration {
  return generation.request === request ? { request, outcome } : generation;
}
