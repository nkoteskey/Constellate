import { describe, it, expect } from 'vitest';
import { SPECIALISTS, specialistsFor, suggest, familyOf } from '../../src/web/public/js/models.js';
import { REALMS } from '../../src/work/problems.js';
import { scrub } from '../../src/privacy/scrub.js';

/**
 * Specialist models by field (src/web/public/js/models.js): each states its licence, source, what it's good at and
 * its limits, and whether it answers steps or is a tool needing its own pipeline. Suggestions respect a computer's
 * memory, and specialists built on another model count as that model's family, so they never check their own kind.
 */
describe('specialist models', () => {
  it('each entry is complete, sourced and free of personal data', () => {
    for (const m of SPECIALISTS) {
      expect(REALMS, m.id).toContain(m.realm);
      expect(['llm', 'tool']).toContain(m.kind);
      expect(m.licence.length, m.id).toBeGreaterThan(2);
      expect(m.source, m.id).toMatch(/^https:\/\//);
      expect(m.needGB, m.id).toBeGreaterThan(0);
      expect(m.good.length).toBeGreaterThan(5);
      if (m.kind === 'tool') expect(m.limits, m.id).toBeTruthy(); // a tool always says what input it needs
      expect(scrub(m, { level: 'standard' }).findings, m.id).toEqual([]);
    }
    expect(new Set(SPECIALISTS.map((m) => m.id)).size).toBe(SPECIALISTS.length);
  });

  it('CellGemma is listed for the life sciences, as a tool, not a chat model', () => {
    expect(specialistsFor('life_sciences').find((m) => m.id === 'cellgemma-e4b')).toMatchObject({ kind: 'tool', licence: 'Apache-2.0', hf: 'google/cellgemma-e4b' });
    expect(specialistsFor('philosophy_ethics')).toEqual([]); // general models are the right choice there
    // Amazon's 1.1-trillion-parameter Ergo is listed, but never first where no computer's size is known.
    expect(specialistsFor('tech_infrastructure').at(-1)).toMatchObject({ id: 'amazon-ergo', family: 'amazon' });
    expect(familyOf('Amazon-FMR/Ergo')).toBe('amazon');
  });

  it('suggestions fit the computer, models that answer steps first', () => {
    const small = suggest({ memGB: 8, appleSilicon: true }); // about 5 GB to spare
    for (const list of Object.values(small.specialists)) for (const m of list) expect(m.needGB).toBeLessThanOrEqual(small.budgetGB + 0.5);
    const big = suggest({ memGB: 64, appleSilicon: true });
    expect(big.specialists.life_sciences[0].kind).toBe('llm');
    expect(big.specialists.maths_physics.map((m) => m.id)).toContain('goedel-prover-v2-32b');
  });

  it('a specialist counts as the family it was built on', () => {
    expect(familyOf('Goedel-Prover-V2-8B')).toBe('qwen');
    expect(familyOf('devstral-small-2')).toBe('mistral');
    expect(familyOf('medgemma:27b')).toBe('gemma');
    expect(familyOf('ChemDFM-v1.5-8B')).toBe('llama');
  });
});
