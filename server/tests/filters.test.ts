import { describe, it, expect } from 'vitest';
import { getChartFilterConditions, CHRONOLOGICAL_VERSIONS, AOMN_REMOVE_SONG_IDS } from '../utils/filters.js';

describe('getChartFilterConditions', () => {
  it('should default to JP active and exclude WE charts', () => {
    const { conditions, bindings } = getChartFilterConditions({});
    expect(conditions).toContain("charts.difficulty != 'WE'");
    expect(conditions).toContain("songs.is_jp_active = 1");
    expect(bindings).toEqual([]);
  });

  it('should filter by INT server', () => {
    const { conditions, bindings } = getChartFilterConditions({ server: 'INT' });
    expect(conditions).toContain("songs.is_intl_active = 1");
    expect(conditions).not.toContain("songs.is_jp_active = 1");
    expect(bindings).toEqual([]);
  });

  it('should filter by PL_OFFLINE server, exclude ULT charts, and cap version at PARADISE LOST', () => {
    const { conditions, bindings } = getChartFilterConditions({ server: 'PL_OFFLINE', version: 'LUMINOUS' });
    expect(conditions).toContain("songs.is_pl_offline_active = 1");
    expect(conditions).toContain("charts.difficulty != 'ULT'");
    expect(conditions).not.toContain("songs.is_jp_active = 1");
    expect(bindings).not.toContain('LUMINOUS');
    expect(bindings).toContain('PARADISE LOST');
  });

  it('should exclude AOMN_REMOVE song IDs for OMNI server', () => {
    const { conditions, bindings } = getChartFilterConditions({ server: 'OMNI' });
    expect(conditions.some(c => c.includes('songs.id NOT IN'))).toBe(true);
    expect(conditions).not.toContain("songs.is_jp_active = 1");
    expect(conditions).not.toContain("songs.is_intl_active = 1");
    expect(bindings).toEqual([]);
  });

  it('should filter by MAS_ULT difficulty', () => {
    const { conditions, bindings } = getChartFilterConditions({ diff: 'MAS_ULT' });
    expect(conditions).toContain("charts.difficulty IN (?, ?)");
    expect(bindings).toEqual(['MAS', 'ULT']);
  });

  it('should not filter difficulty if diff is ALL', () => {
    const { conditions } = getChartFilterConditions({ diff: 'ALL' });
    expect(conditions.some(c => c.includes("charts.difficulty IN"))).toBe(false);
  });

  it('should apply cumulative version filtering', () => {
    // CHUNITHM PLUS is the second version
    const { conditions, bindings } = getChartFilterConditions({ version: 'CHUNITHM PLUS' });
    
    // Should include CHUNITHM and CHUNITHM PLUS
    expect(conditions).toContain("charts.version IN (?, ?)");
    expect(bindings).toEqual(['CHUNITHM', 'CHUNITHM PLUS']);
  });

  it('should not filter versions if ALL is passed', () => {
    const { conditions, bindings } = getChartFilterConditions({ version: 'ALL' });
    expect(conditions.some(c => c.includes('version IN'))).toBe(false);
    expect(bindings).toEqual([]);
  });

  it('should handle custom aliases', () => {
    const { conditions } = getChartFilterConditions({ server: 'JP' }, 's_alias', 'c_alias');
    expect(conditions).toContain("c_alias.difficulty != 'WE'");
    expect(conditions).toContain("s_alias.is_jp_active = 1");
  });

  it('should filter cumulative version using chart-level version alias', () => {
    const { conditions, bindings } = getChartFilterConditions({ version: 'AIR' }, 'songs', 'c');
    expect(conditions).toContain("c.version IN (?, ?, ?)");
    expect(bindings).toEqual(['CHUNITHM', 'CHUNITHM PLUS', 'AIR']);
  });

  it('should return 1 = 0 condition when selecting only ULT on PL_OFFLINE', () => {
    const { conditions } = getChartFilterConditions({ server: 'PL_OFFLINE', diff: ['ULT'] });
    expect(conditions).toContain("1 = 0");
  });

  it('should add player rating min and max conditions when playersAlias is provided', () => {
    const { conditions, bindings } = getChartFilterConditions(
      { ratingMin: '15.00', ratingMax: '17.50' },
      'songs',
      'charts',
      'p'
    );
    expect(conditions).toContain('p.kamaitachi_rating >= ?');
    expect(conditions).toContain('p.kamaitachi_rating <= ?');
    expect(bindings).toEqual([15.00, 17.50]);
  });

  it('should contain all chronological versions in exact release order', () => {
    expect(CHRONOLOGICAL_VERSIONS[0]).toBe('CHUNITHM');
    expect(CHRONOLOGICAL_VERSIONS[CHRONOLOGICAL_VERSIONS.length - 2]).toBe('Mate');
    expect(CHRONOLOGICAL_VERSIONS[CHRONOLOGICAL_VERSIONS.length - 1]).toBe('Mate PLUS');
    expect(CHRONOLOGICAL_VERSIONS).toContain('PARADISE LOST');
    expect(CHRONOLOGICAL_VERSIONS).toContain('X-VERSE-X');
  });

  it('should match Mate version case-insensitively and include Mate charts', () => {
    const { bindings: upperBindings } = getChartFilterConditions({ version: 'MATE' });
    expect(upperBindings).toContain('Mate');
    expect(upperBindings).not.toContain('Mate PLUS');

    const { bindings: plusBindings } = getChartFilterConditions({ version: 'Mate PLUS' });
    expect(plusBindings).toContain('Mate');
    expect(plusBindings).toContain('Mate PLUS');
  });

  it('should verify AOMN_REMOVE_SONG_IDS is non-empty array', () => {
    expect(Array.isArray(AOMN_REMOVE_SONG_IDS)).toBe(true);
    expect(AOMN_REMOVE_SONG_IDS.length).toBeGreaterThan(50);
  });
});
