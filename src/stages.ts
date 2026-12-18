/** The 9 stages. Mirrors the `stages` table seeded in migration 001. */
export const STAGES = [
  { id: 1, key: 'in_box', name: 'In box / printed', weight: 1 },
  { id: 2, key: 'parts_cleaned', name: 'Parts cleaned', weight: 1 },
  { id: 3, key: 'assembled', name: 'Assembled', weight: 2 },
  { id: 4, key: 'bases_textured', name: 'Bases textured', weight: 2 },
  { id: 5, key: 'bases_playable', name: 'Bases playable', weight: 3 },
  { id: 6, key: 'primed', name: 'Primed', weight: 3 },
  { id: 7, key: 'base_coated', name: 'Base coated', weight: 4 },
  { id: 8, key: 'playable', name: 'Playable', weight: 5 },
  { id: 9, key: 'display_ready', name: 'Display ready', weight: 6 },
] as const;

export type StageId = (typeof STAGES)[number]['id'];

export const DISPLAY_READY: StageId = 9;

/** Weight earned by one model that has reached `stage` (counts every stage reached). */
export function cumulativeWeight(stage: StageId): number {
  return STAGES.filter((s) => s.id <= stage).reduce((sum, s) => sum + s.weight, 0);
}

/** 27: the most one model can earn. */
export const MAX_WEIGHT_PER_MODEL = cumulativeWeight(DISPLAY_READY);
