import { describe, expect, it } from 'vitest';
import { STAGES, cumulativeWeight, MAX_WEIGHT_PER_MODEL } from '../src/stages.js';

describe('stages', () => {
  it('has 9 stages weighted 1,1,2,2,3,3,4,5,6', () => {
    expect(STAGES.map((s) => s.weight)).toEqual([1, 1, 2, 2, 3, 3, 4, 5, 6]);
  });
  it('counts every stage reached', () => {
    expect(cumulativeWeight(1)).toBe(1);
    expect(cumulativeWeight(6)).toBe(12);
    expect(MAX_WEIGHT_PER_MODEL).toBe(27);
  });
});
