import db from './db.js';
import { calculateOp } from '../src/lib/calc/overpower.js';
import type { LampType } from '../src/lib/types/index.js';
import { clearAllCaches } from './utils/cache.js';

// Map Kamaitachi lamps to internal lamps
// Kamaitachi NONE = CLEAR, since it just means cleared without special lamps
const KAMAITACHI_LAMP_MAP: Record<string, LampType> = {
  'NONE': 'CLEAR',
  'CLEAR': 'CLEAR',
  'FULL COMBO': 'FC',
  'ALL JUSTICE': 'AJ',
  'ALL JUSTICE CRITICAL': 'AJC',
};

const LAMP_VALUES: Record<LampType, number> = {
  'FAILED': 0,
  'CLEAR': 1,
  'FC': 2,
  'AJ': 3,
  'AJC': 4
};

const KAMAITACHI_DIFF_MAP: Record<string, string> = {
  'BASIC': 'BAS',
  'ADVANCED': 'ADV',
  'EXPERT': 'EXP',
  'MASTER': 'MAS',
  'ULTIMA': 'ULT'
};

export async function syncSongs() {
  console.log('Fetching songs from Beerpsi...');
  const res = await fetch('https://chunithm.beerpsi.cc/songs');
  if (!res.ok) throw new Error('Failed to fetch songs from Beerpsi');
  const data = await res.json();

  console.log('Fetching Paradise Lost Offline songlist...');
  let plOfflineSongIds = new Set<number>();
  let plData: any[] = [];
  try {
    const plRes = await fetch('https://raw.githubusercontent.com/Lolergags/Paradise_Lost_Offline_Songlist/main/paradiselost_offline_songs.json');
    if (plRes.ok) {
      plData = await plRes.json();
      plOfflineSongIds = new Set(plData.map((s: any) => s.id));
      console.log(`Received ${plOfflineSongIds.size} Paradise Lost Offline songs.`);
    }
  } catch (e: any) {
    console.warn(`Failed to fetch Paradise Lost Offline songlist: ${e.message}`);
  }

  console.log(`Received ${data.length} songs from Beerpsi. Syncing to DB...`);

  const insertSong = db.prepare(`
    INSERT INTO songs (id, title, artist, genre, version, jacket_url, is_jp_active, is_intl_active, is_pl_offline_active)
    VALUES (@id, @title, @artist, @genre, @version, @jacket_url, @is_jp_active, @is_intl_active, @is_pl_offline_active)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      artist = excluded.artist,
      genre = excluded.genre,
      version = excluded.version,
      jacket_url = excluded.jacket_url,
      is_jp_active = excluded.is_jp_active,
      is_intl_active = excluded.is_intl_active,
      is_pl_offline_active = excluded.is_pl_offline_active
  `);

  const insertChart = db.prepare(`
    INSERT INTO charts (song_id, difficulty, constant, level, note_count, charter, version)
    VALUES (@song_id, @difficulty, @constant, @level, @note_count, @charter, @version)
    ON CONFLICT(song_id, difficulty) DO UPDATE SET
      constant=excluded.constant,
      level=excluded.level,
      note_count=excluded.note_count,
      charter=excluded.charter,
      version=excluded.version
  `);

  let songCount = 0;
  let chartCount = 0;
  const changedChartKeys: { songId: number; difficulty: string }[] = [];
  const getExistingChartConst = db.prepare(`SELECT constant FROM charts WHERE song_id = ? AND difficulty = ?`);

  const transaction = db.transaction((songs: any[]) => {
    const processedIds = new Set<number>();

    for (const song of songs) {
      processedIds.add(song.id);
      insertSong.run({
        id: song.id,
        title: song.title,
        artist: song.artist,
        genre: song.genre,
        version: song.version,
        jacket_url: song.jacket_url || '',
        is_jp_active: (song.availability && song.availability.jp) ? 1 : 0,
        is_intl_active: (song.availability && song.availability.intl) ? 1 : 0,
        is_pl_offline_active: plOfflineSongIds.has(song.id) ? 1 : 0
      });
      songCount++;

      for (const chart of song.charts) {
        if (chart.difficulty === 'WE') continue;

        const existingChart = getExistingChartConst.get(song.id, chart.difficulty) as { constant: number } | undefined;
        if (existingChart && existingChart.constant !== chart.const) {
          changedChartKeys.push({ songId: song.id, difficulty: chart.difficulty });
        }

        insertChart.run({
          song_id: song.id,
          difficulty: chart.difficulty,
          constant: chart.const,
          level: chart.level,
          note_count: chart.notecounts?.total || 0,
          charter: chart.charter || '',
          version: chart.version || song.version
        });
        chartCount++;
      }
    }

    // Process any additional songs in Paradise Lost Offline songlist that were not in Beerpsi's list
    for (const plSong of plData) {
      if (processedIds.has(plSong.id)) continue;
      processedIds.add(plSong.id);

      insertSong.run({
        id: plSong.id,
        title: plSong.title,
        artist: plSong.artist,
        genre: plSong.genre || '',
        version: plSong.version || '',
        jacket_url: plSong.jacket_url || '',
        is_jp_active: 0,
        is_intl_active: 0,
        is_pl_offline_active: 1
      });
      songCount++;

      if (plSong.charts) {
        for (const chart of plSong.charts) {
          if (chart.difficulty === 'WE') continue;

          const existingChart = getExistingChartConst.get(plSong.id, chart.difficulty) as { constant: number } | undefined;
          if (existingChart && existingChart.constant !== chart.const) {
            changedChartKeys.push({ songId: plSong.id, difficulty: chart.difficulty });
          }

          insertChart.run({
            song_id: plSong.id,
            difficulty: chart.difficulty,
            constant: chart.const,
            level: chart.level,
            note_count: chart.notecounts?.total || 0,
            charter: chart.charter || '',
            version: chart.version || plSong.version || ''
          });
          chartCount++;
        }
      }
    }
  });

  transaction(data);
  const recalculatedCount = recalculateStaleScoresOp(db, changedChartKeys);
  if (recalculatedCount > 0) {
    console.log(`Recalculated OP for ${recalculatedCount} score(s) after chart constant changes.`);
    clearAllCaches();
  }
  console.log(`Synced ${songCount} songs and ${chartCount} charts.`);
  return { songCount, chartCount, recalculatedCount };
}

/**
 * Recalculates stored `scores.op` for any charts whose constant changed during a song sync,
 * and self-heals any existing scores whose stored OP exceeds the current chart's maximum possible OP.
 */
export function recalculateStaleScoresOp(
  database: typeof db = db,
  changedChartKeys: { songId: number; difficulty: string }[] = []
): number {
  const updateOp = database.prepare(`UPDATE scores SET op = ? WHERE id = ?`);
  const getChartScores = database.prepare(`
    SELECT s.id, s.score, s.lamp, s.op, c.constant
    FROM scores s
    JOIN charts c ON s.chart_id = c.id
    WHERE c.song_id = ? AND c.difficulty = ?
  `);
  const getOverMaxScores = database.prepare(`
    SELECT s.id, s.score, s.lamp, s.op, c.constant
    FROM scores s
    JOIN charts c ON s.chart_id = c.id
    WHERE s.op > (((c.constant * 5000 + 15000) / 5) * 5)
  `);

  let updatedCount = 0;
  const seenScoreIds = new Set<number>();

  const runRecalc = database.transaction(() => {
    for (const key of changedChartKeys) {
      const rows = getChartScores.all(key.songId, key.difficulty) as { id: number; score: number; lamp: LampType; op: number; constant: number }[];
      for (const row of rows) {
        if (seenScoreIds.has(row.id)) continue;
        seenScoreIds.add(row.id);
        const newOp = calculateOp(row.score, row.constant, row.lamp);
        if (newOp !== row.op) {
          updateOp.run(newOp, row.id);
          updatedCount++;
        }
      }
    }

    const overMaxRows = getOverMaxScores.all() as { id: number; score: number; lamp: LampType; op: number; constant: number }[];
    for (const row of overMaxRows) {
      if (seenScoreIds.has(row.id)) continue;
      seenScoreIds.add(row.id);
      const newOp = calculateOp(row.score, row.constant, row.lamp);
      if (newOp !== row.op) {
        updateOp.run(newOp, row.id);
        updatedCount++;
      }
    }
  });

  runRecalc();
  return updatedCount;
}

export async function syncPlayer(username: string, apiKey?: string) {
  console.log(`Syncing player: ${username}`);

  let targetUserId = username;
  let headers: Record<string, string> = {};

  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
    const meRes = await fetch('https://kamai.tachi.ac/api/v1/users/me', { headers });
    if (!meRes.ok) throw new Error('Invalid API Key or unable to authenticate');
    const meData = await meRes.json();
    targetUserId = meData.body.id.toString();
    username = meData.body.username;
  }

  // Check blacklist before proceeding
  try {
    const userRes = await fetch(`https://kamai.tachi.ac/api/v1/users/${encodeURIComponent(targetUserId)}`);
    if (userRes.ok) {
      const userData = await userRes.json();
      const kamaitachiId = userData.body.id;
      const isBlacklisted = db.prepare('SELECT kamaitachi_id FROM blacklisted_users WHERE kamaitachi_id = ?').get(kamaitachiId);
      if (isBlacklisted) {
        throw new Error(`User ${username} is blacklisted and cannot be synced.`);
      }
      targetUserId = kamaitachiId.toString();
      username = userData.body.username;
    }
  } catch (err: any) {
    if (err.message.includes('blacklisted')) throw err;
    console.warn(`Could not verify blacklist status before syncing ${username}:`, err.message);
  }

  let rawScores: any[] = [];
  let rawCharts: any[] = [];
  let rawSongs: any[] = [];
  let player: { id: number };

  try {
    const scoresUrl = `https://kamai.tachi.ac/api/v1/users/${encodeURIComponent(targetUserId)}/games/chunithm/pbs/all`;
    const scoresRes = await fetch(scoresUrl, { headers });
    
    if (!scoresRes.ok) {
      if (scoresRes.status === 404) {
        throw new Error(`User not found or has no Chunithm scores on Kamaitachi.`);
      }
      throw new Error(`Failed to fetch scores: ${scoresRes.status} ${scoresRes.statusText}`);
    }
    
    const scoresDataJson = await scoresRes.json();
    rawScores = scoresDataJson.body.pbs || [];
    rawCharts = scoresDataJson.body.charts || [];
    rawSongs = scoresDataJson.body.songs || [];

    // Fetch or create player only after we've confirmed they exist and have scores
    let kamaitachiRating = 0;
    try {
      const statsUrl = `https://kamai.tachi.ac/api/v1/users/${encodeURIComponent(targetUserId)}/games/chunithm`;
      const statsRes = await fetch(statsUrl, { headers });
      if (statsRes.ok) {
        const statsData = await statsRes.json();
        kamaitachiRating = statsData.body?.gameStats?.ratings?.naiveRating || 0;
      }
    } catch (e) {
      console.warn(`Failed to fetch kamaitachi rating for user ${targetUserId}`, e);
    }

    const insertPlayer = db.prepare(`
      INSERT INTO players (username, kamaitachi_id, kamaitachi_rating, last_synced_at)
      VALUES (@username, @kamaitachi_id, @kamaitachi_rating, @now)
      ON CONFLICT(username) DO UPDATE SET
        kamaitachi_id=COALESCE(excluded.kamaitachi_id, players.kamaitachi_id),
        kamaitachi_rating=excluded.kamaitachi_rating,
        last_synced_at=@now
    `);
    insertPlayer.run({ username, kamaitachi_id: parseInt(targetUserId) || null, kamaitachi_rating: kamaitachiRating, now: Date.now() });
    player = db.prepare(`SELECT id FROM players WHERE username = ?`).get(username) as { id: number };
  } catch (err: any) {
    if (username.toLowerCase() === 'mock') {
      console.warn('Kamaitachi API failed, falling back to mock data:', err.message);
      
      // Get 250 random MAS/ULT/EXP charts from the DB
      const randomCharts = db.prepare(`
        SELECT id, song_id as songId, difficulty 
        FROM charts 
        WHERE difficulty IN ('MAS', 'ULT', 'EXP') 
        ORDER BY RANDOM() 
        LIMIT 250
      `).all() as any[];
      
      for (const c of randomCharts) {
        const mockChartId = `mock-${c.id}`;
        // Map internal difficulty back to Kamaitachi format
        const ktDiff = Object.keys(KAMAITACHI_DIFF_MAP).find(k => KAMAITACHI_DIFF_MAP[k] === c.difficulty) || 'MASTER';
        
        rawCharts.push({ chartID: mockChartId, difficulty: ktDiff });
        
        // Random score between 950,000 and 1,010,000
        const scoreVal = Math.floor(Math.random() * 60000) + 950000;
        let lamp = 'CLEAR';
        if (scoreVal >= 1009000) lamp = Math.random() > 0.5 ? 'ALL JUSTICE CRITICAL' : 'ALL JUSTICE';
        else if (scoreVal >= 1000000) lamp = Math.random() > 0.4 ? 'ALL JUSTICE' : 'FULL COMBO';
        else if (scoreVal >= 980000) lamp = Math.random() > 0.6 ? 'FULL COMBO' : 'CLEAR';
        
        rawScores.push({
          chartID: mockChartId,
          songID: c.songId,
          scoreData: { score: scoreVal, noteLamp: lamp },
          timeAchieved: Date.now() - Math.floor(Math.random() * 30 * 24 * 60 * 60 * 1000)
        });
      }
    } else {
      throw err;
    }
  }

  // Create chart lookup map
  const chartInfoMap = new Map<string, string>();
  for (const c of rawCharts) {
    if (KAMAITACHI_DIFF_MAP[c.difficulty]) {
      chartInfoMap.set(c.chartID, KAMAITACHI_DIFF_MAP[c.difficulty]);
    }
  }

  // Map Kamaitachi Song ID -> Title
  const kamaiSongMap = new Map<string, string>();
  for (const s of rawSongs) {
    kamaiSongMap.set(s.id, s.title);
  }

  // Pre-fetch all local songs for faster title matching
  const allLocalSongs = db.prepare('SELECT id, title FROM songs').all() as { id: number, title: string }[];
  const localSongTitleMap = new Map<string, number>();
  for (const s of allLocalSongs) {
    localSongTitleMap.set(s.title.toLowerCase().trim(), s.id);
  }

  // Pre-fetch all local song IDs into a Set for O(1) existence checks (avoids N+1 queries)
  const allLocalSongIds = new Set(
    (db.prepare('SELECT id FROM songs').all() as { id: number }[]).map(s => s.id)
  );

  const getExistingScore = db.prepare(`SELECT score, lamp, clear_lamp, op, time_achieved FROM scores WHERE player_id = ? AND chart_id = ?`);

  const insertScore = db.prepare(`
    INSERT INTO scores (player_id, chart_id, score, lamp, clear_lamp, op, time_achieved)
    VALUES (@player_id, @chart_id, @score, @lamp, @clear_lamp, @op, @time_achieved)
    ON CONFLICT(player_id, chart_id) DO UPDATE SET
      score = excluded.score,
      lamp = excluded.lamp,
      clear_lamp = excluded.clear_lamp,
      op = excluded.op,
      time_achieved = excluded.time_achieved
  `);

  const getChart = db.prepare(`SELECT id, constant FROM charts WHERE song_id = ? AND difficulty = ?`);

  // Aggregate best scores
  type AggregatedScore = { songId: number; diff: string; score: number; lamp: LampType; clearLamp: string; timeAchieved: number };
  const bestScores = new Map<string, AggregatedScore>();

  for (const score of rawScores) {
    const diff = chartInfoMap.get(score.chartID);
    if (!diff) continue;

    // Use chart.data.inGameID to perfectly match Kamaitachi charts with Beerpsi's DB
    // Fall back to title matching only if inGameID is missing or 0
    let localSongId = 0;
    
    // Kamaitachi includes chart info in the root `body.charts` array.
    // We can look it up by chartID to find the inGameID.
    const kamaiChart = rawCharts.find((c: any) => c.chartID === score.chartID);
    if (kamaiChart && kamaiChart.data && kamaiChart.data.inGameID) {
      localSongId = kamaiChart.data.inGameID;
    } else {
      const kamaiTitle = kamaiSongMap.get(score.songID);
      if (kamaiTitle) {
        localSongId = localSongTitleMap.get(kamaiTitle.toLowerCase().trim()) || 0;
      }
    }

    if (!localSongId) {
      console.warn(`Could not find local DB match for Kamaitachi chart: ${score.chartID}`);
      continue;
    }

    const songId = localSongId;
    
    // Check if the song is active in our local database (O(1) Set lookup)
    if (!allLocalSongIds.has(songId)) {
      console.log(`Skipping unknown chart for song ID: ${songId}`);
      continue;
    }
    const scoreVal = score.scoreData.score;
    const lampStr = score.scoreData.noteLamp;
    let lamp: LampType = KAMAITACHI_LAMP_MAP[lampStr] || 'CLEAR';
    const clearLamp = score.scoreData.clearLamp || 'CLEAR';
    if (lamp === 'CLEAR' && clearLamp === 'FAILED') {
      lamp = 'FAILED';
    }
    const timeAchieved = score.timeAchieved || score.timeAdded || Date.now();

    const key = `${songId}-${diff}`;
    const existing = bestScores.get(key);

    if (!existing) {
      bestScores.set(key, { songId, diff, score: scoreVal, lamp, clearLamp, timeAchieved });
    } else {
      const newMaxScore = Math.max(existing.score, scoreVal);
      const existingLampVal = LAMP_VALUES[existing.lamp];
      const newLampVal = LAMP_VALUES[lamp];
      const newMaxLamp = newLampVal > existingLampVal ? lamp : existing.lamp;
      
      bestScores.set(key, {
        songId,
        diff,
        score: newMaxScore,
        lamp: newMaxLamp,
        clearLamp: newMaxScore === scoreVal ? clearLamp : existing.clearLamp,
        timeAchieved: newMaxScore === scoreVal ? timeAchieved : existing.timeAchieved
      });
    }
  }

  let scoreCount = 0;
  const transaction = db.transaction((scores: IterableIterator<AggregatedScore>) => {
    for (const score of scores) {
      const chart = getChart.get(score.songId, score.diff) as { id: number, constant: number } | undefined;
      if (!chart) continue; // Chart not found

      const existing = getExistingScore.get(player.id, chart.id) as { score: number; lamp: LampType; clear_lamp: string; op: number; time_achieved: number } | undefined;

      const bestScore = existing ? Math.max(score.score, existing.score) : score.score;
      const incomingLampVal = LAMP_VALUES[score.lamp] ?? 0;
      const existingLampVal = existing ? (LAMP_VALUES[existing.lamp] ?? 0) : -1;
      const bestLamp = existing && existingLampVal > incomingLampVal ? existing.lamp : score.lamp;
      const bestClearLamp = existing && existing.score > score.score && existingLampVal >= incomingLampVal ? existing.clear_lamp : score.clearLamp;
      const bestTimeAchieved = existing && score.score <= existing.score ? existing.time_achieved : score.timeAchieved;

      // Always recompute OP against the current chart constant so constant drops never leave stale OP > 100%
      const op = calculateOp(bestScore, chart.constant, bestLamp);

      const result = insertScore.run({
        player_id: player.id,
        chart_id: chart.id,
        score: bestScore,
        lamp: bestLamp,
        clear_lamp: bestClearLamp,
        op: op,
        time_achieved: bestTimeAchieved
      });

      if (result.changes > 0) scoreCount++;
    }
  });

  transaction(bestScores.values());
  clearAllCaches();
  console.log(`Synced ${scoreCount} scores for ${username}`);
  return { scoreCount };
}
