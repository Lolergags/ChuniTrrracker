import { Router, type Request, type Response, type NextFunction } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import multer from 'multer';
import { default as db, DB_PATH } from './db.js';
import { syncPlayer } from './sync.js';
import { getChartFilterConditions, AOMN_REMOVE_SONG_IDS } from './utils/filters.js';
import { getCache, setCache, getLeaderboardCache, setLeaderboardCache, getTotalMaxOp, setTotalMaxOp, normalizeQueryCacheKey } from './utils/cache.js';
import { exec } from 'node:child_process';
const upload = multer({ dest: path.join(process.cwd(), 'data', 'temp') });

export const router = Router();



const MAX_CONCURRENT_IMPORTS = 5;
let activeImports = 0;

const IP_RL_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_IP = 5;
const ipRequests = new Map<string, number[]>();

function checkIpRateLimit(ip: string): boolean {
  const now = Date.now();
  let timestamps = ipRequests.get(ip) || [];
  timestamps = timestamps.filter(t => now - t < IP_RL_WINDOW_MS);
  if (timestamps.length >= MAX_REQUESTS_PER_IP) return false;
  timestamps.push(now);
  ipRequests.set(ip, timestamps);
  return true;
}

// 1. Import Player
router.post('/players/import', async (req, res) => {
  const { username } = req.body;
  if (!username) {
    return res.status(400).json({ error: 'Username is required' });
  }

  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';

  if (!checkIpRateLimit(clientIp)) {
    return res.status(429).json({ error: 'Too many requests from this IP. Please try again later.' });
  }

  if (activeImports >= MAX_CONCURRENT_IMPORTS) {
    return res.status(429).json({ error: 'Server is currently busy importing other users. Please try again in a moment.' });
  }

  try {
    const player = db.prepare(`SELECT last_synced_at FROM players WHERE username = ?`).get(username) as { last_synced_at: number } | undefined;
    if (player && Date.now() - player.last_synced_at < 5 * 60 * 1000) {
      return res.status(429).json({ error: `User ${username} was synced recently. Please wait 5 minutes between imports.` });
    }
    
    activeImports++;
    await syncPlayer(username);
    res.json({ success: true });
  } catch (err: any) {
    console.error(`Failed to import player:`, err);
    res.status(500).json({ error: err.message });
  } finally {
    activeImports--;
  }
});

// 1. Get Players
router.get('/players', (req, res) => {
  const cacheKey = 'players_list';
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  try {
    const players = db.prepare(`
      SELECT p.id, p.username, p.kamaitachi_id, p.kamaitachi_rating, p.last_synced_at, COUNT(s.id) as score_count
      FROM players p
      LEFT JOIN scores s ON p.id = s.player_id
      GROUP BY p.id
      ORDER BY p.username ASC
    `).all();
    setCache(cacheKey, players);
    res.json(players);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Get Global Leaderboard
router.get('/leaderboard', (req, res) => {
  const { page = 1, limit = 50, server = 'jp', version = 'X-VERSE-X' } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  // Map server query to db column
  let serverCondition = '';
  const sUpper = (server as string).toUpperCase();
  if (sUpper === 'JP') serverCondition = 'AND songs.is_jp_active = 1';
  else if (sUpper === 'INTL' || sUpper === 'INT') serverCondition = 'AND songs.is_intl_active = 1';
  else if (sUpper === 'PL_OFFLINE' || sUpper === 'PARADISE_LOST_OFFLINE' || sUpper === 'PARADISE') serverCondition = "AND songs.is_pl_offline_active = 1 AND c.difficulty != 'ULT'";
  else if (sUpper === 'OMNI') serverCondition = `AND songs.id NOT IN (${AOMN_REMOVE_SONG_IDS.join(',')})`;

  const cacheKey = `leaderboard:${sUpper}:${version}:${page}:${limit}`;
  const cached = getLeaderboardCache(cacheKey);
  if (cached) return res.json(cached);
  
  const VERSION_ORDER = [
    'CHUNITHM', 'CHUNITHM PLUS', 'AIR', 'AIR PLUS', 'STAR', 'STAR PLUS',
    'AMAZON', 'AMAZON PLUS', 'CRYSTAL', 'CRYSTAL PLUS', 'PARADISE', 'PARADISE LOST',
    'NEW', 'NEW PLUS', 'SUN', 'SUN PLUS', 'LUMINOUS', 'LUMINOUS PLUS',
    'VERSE', 'X-VERSE', 'X-VERSE-X', 'Mate', 'Mate PLUS',
  ];

  let versionFilter = '';
  const versionParams: any[] = [];
  let selectedVersionIdx = VERSION_ORDER.findIndex(v => v.toUpperCase() === String(version).toUpperCase());
  const plMaxIdx = VERSION_ORDER.indexOf('PARADISE LOST');
  const isPl = sUpper === 'PL_OFFLINE' || sUpper === 'PARADISE_LOST_OFFLINE' || sUpper === 'PARADISE';

  if (selectedVersionIdx < 0 || (isPl && selectedVersionIdx > plMaxIdx)) {
    selectedVersionIdx = isPl ? plMaxIdx : VERSION_ORDER.length - 1;
  }
  
  const includedVersions = VERSION_ORDER.slice(0, selectedVersionIdx + 1);
  const placeholders = includedVersions.map(() => '?').join(',');
  versionFilter = `AND c.version IN (${placeholders})`;
  versionParams.push(...includedVersions);

  // Determine total max OP for denominator (raw total ratio per reference notebook)
  const opCacheKey = `totalMaxOp:${sUpper}:${includedVersions.join(',')}`;
  let totalMaxOp = getTotalMaxOp(opCacheKey);
  if (totalMaxOp === null) {
    totalMaxOp = (db.prepare(`
      SELECT IFNULL(SUM(song_max_op), 0) as total_max_op FROM (
        SELECT ((MAX(c.constant) * 5000 + 15000) / 5) * 5 as song_max_op
        FROM charts c
        JOIN songs ON c.song_id = songs.id
        WHERE c.difficulty != 'WE' AND (c.song_id NOT IN (50, 81) AND c.id != 239116) ${serverCondition}
        ${versionFilter}
        GROUP BY c.song_id
      )
    `).get(...versionParams) as any).total_max_op || 1;
    setTotalMaxOp(opCacheKey, totalMaxOp!);
  }

  const playersQuery = `
    SELECT p.id, p.username, 
           IFNULL(SUM(max_scores.max_op), 0) as total_op,
           IFNULL(ROUND(CAST(SUM(max_scores.max_op) AS REAL) / ? * 100, 2), 0) as op_percent
    FROM players p
    JOIN (
      SELECT s.player_id, c.song_id, MAX(s.op) as max_op
      FROM scores s
      JOIN charts c ON s.chart_id = c.id
      JOIN songs on c.song_id = songs.id
      WHERE c.difficulty != 'WE' AND (c.song_id NOT IN (50, 81) AND c.id != 239116) ${serverCondition} ${versionFilter}
      GROUP BY s.player_id, c.song_id
    ) max_scores ON p.id = max_scores.player_id
    GROUP BY p.id, p.username
    HAVING total_op > 0
    ORDER BY total_op DESC
    LIMIT ? OFFSET ?
  `;
  
  const queryParams = [totalMaxOp, ...versionParams, Number(limit), Number(offset)];
  const topPlayers = db.prepare(playersQuery).all(...queryParams) as any[];

  // Fast count computation for totalPlayers
  let totalPlayers = 0;
  if (offset === 0 && topPlayers.length < Number(limit)) {
    totalPlayers = topPlayers.length;
  } else {
    totalPlayers = (db.prepare(`SELECT COUNT(*) as count FROM players`).get() as any).count || topPlayers.length;
  }

  // Pre-calculate total MAS/ULT charts and Max OP for the target version set
  const masUltTotal = (db.prepare(`SELECT COUNT(*) as count FROM charts c JOIN songs ON c.song_id = songs.id WHERE c.difficulty IN ('MAS', 'ULT') ${serverCondition} AND c.version IN (${placeholders}) AND (c.song_id NOT IN (50, 81) AND c.id != 239116)`).get(...includedVersions) as any).count;

  // Batch query possession statistics for ALL top players on current page in ONE SQL statement
  const topPlayerIds = topPlayers.map(p => p.id);
  const playerScoresMap = new Map<number, { sss: number; ss: number; sPlus: number; s: number }>();

  if (topPlayerIds.length > 0 && masUltTotal > 0) {
    const playerPlaceholders = topPlayerIds.map(() => '?').join(',');
    const batchPossessionQuery = `
      SELECT 
        s.player_id,
        COUNT(*) FILTER (WHERE s.score >= 1007500) as sss,
        COUNT(*) FILTER (WHERE s.score >= 1000000) as ss,
        COUNT(*) FILTER (WHERE s.score >= 990000) as sPlus,
        COUNT(*) FILTER (WHERE s.score >= 975000) as s
      FROM scores s
      JOIN charts c ON s.chart_id = c.id
      JOIN songs ON c.song_id = songs.id
      WHERE s.player_id IN (${playerPlaceholders}) 
        AND c.difficulty IN ('MAS', 'ULT') 
        AND c.version IN (${placeholders}) 
        AND (c.song_id NOT IN (50, 81) AND c.id != 239116) 
        ${serverCondition}
      GROUP BY s.player_id
    `;

    const possessionRows = db.prepare(batchPossessionQuery).all(...topPlayerIds, ...includedVersions) as any[];
    for (const r of possessionRows) {
      playerScoresMap.set(r.player_id, {
        sss: r.sss || 0,
        ss: r.ss || 0,
        sPlus: r.sPlus || 0,
        s: r.s || 0
      });
    }
  }

  // Determine possession for each top player using the O(1) dictionary lookup
  const tiers = ['Silver', 'Gold', 'Platinum', 'Rainbow'];
  const result = topPlayers.map(player => {
    let possessionStr = 'None';

    if (masUltTotal > 0) {
      const masUltScores = playerScoresMap.get(player.id) || { sss: 0, ss: 0, sPlus: 0, s: 0 };
      const sssCount = masUltScores.sss;
      const ssCount = masUltScores.ss;
      const sPlusCount = masUltScores.sPlus;
      const sCount = masUltScores.s;

      const opPercent = player.op_percent || 0;

      let currentTier = -1;
      if (sssCount >= masUltTotal && opPercent >= 99.5) currentTier = 3;
      else if (ssCount >= masUltTotal && opPercent >= 99.0) currentTier = 2;
      else if (sPlusCount >= masUltTotal && opPercent >= 97.5) currentTier = 1;
      else if (sCount >= masUltTotal) currentTier = 0;

      possessionStr = currentTier >= 0 ? tiers[currentTier] : 'None';
    }

    return {
      username: player.username,
      totalOp: (player.total_op || 0) / 1000,
      opPercent: player.op_percent || 0,
      possession: possessionStr
    };
  });

  const responsePayload = {
    data: result,
    total: totalPlayers,
    page,
    limit,
    totalPages: Math.ceil(totalPlayers / Number(limit))
  };

  setLeaderboardCache(cacheKey, responsePayload);
  res.json(responsePayload);
});

// 3. Get Player Dashboard Data
router.get('/players/:username', (req, res) => {
  const { username } = req.params;

  const cacheKey = `dashboard:${username.toLowerCase()}:${JSON.stringify(req.query)}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  const player = db.prepare(`SELECT id, last_synced_at FROM players WHERE username = ?`).get(username) as any;
  if (!player) return res.status(404).json({ error: 'Player not found' });

  const { conditions, bindings } = getChartFilterConditions(req.query, 'songs', 'c');
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // Get total max OP for the selected filters (raw total ratio per reference notebook)
  const opCacheKey = normalizeQueryCacheKey('totalMaxOp', req.query);
  let totalMaxOp = getTotalMaxOp(opCacheKey);
  if (totalMaxOp === null) {
    totalMaxOp = (db.prepare(`
      SELECT IFNULL(SUM(song_max_op), 0) as total_max_op FROM (
        SELECT ((MAX(c.constant) * 5000 + 15000) / 5) * 5 as song_max_op
        FROM charts c
        JOIN songs ON c.song_id = songs.id
        ${whereClause}
        GROUP BY c.song_id
      )
    `).get(...bindings) as any).total_max_op;
    setTotalMaxOp(opCacheKey, totalMaxOp!);
  }

  // Get MAX OP per song to sum
  const opData = (db.prepare(`
    SELECT 
      IFNULL(SUM(max_op), 0) as total_op_raw
    FROM (
      SELECT c.song_id, MAX(s.op) as max_op
      FROM scores s
      JOIN charts c ON s.chart_id = c.id
      JOIN songs ON c.song_id = songs.id
      WHERE s.player_id = ? AND ${conditions.join(' AND ')}
      GROUP BY c.song_id
    )
  `).get(player.id, ...bindings) as any);

  const totalOp = opData.total_op_raw / 1000;
  const totalPossibleOp = totalMaxOp / 1000;
  const opPercent = totalMaxOp > 0 ? parseFloat((opData.total_op_raw / totalMaxOp * 100).toFixed(2)) : 0;


  // Get other stats directly from scores
  const stats = db.prepare(`
    SELECT 
      COUNT(s.id) as scoreCount,
      AVG(s.score) as averageScore,
      COUNT(*) FILTER (WHERE s.lamp = 'AJC') as ajcCount,
      COUNT(*) FILTER (WHERE s.lamp = 'AJ') as ajCount,
      COUNT(*) FILTER (WHERE s.lamp = 'FC') as fcCount,
      COUNT(*) FILTER (WHERE s.clear_lamp != 'FAILED') as clearCount
    FROM scores s
    JOIN charts c ON s.chart_id = c.id
    JOIN songs ON c.song_id = songs.id
    WHERE s.player_id = ? AND ${conditions.join(' AND ')}
  `).get(player.id, ...bindings) as any;

  // Get lamp distribution grouped by chart level
  const lampQuery = db.prepare(`
    SELECT 
      c.level,
      CASE 
        WHEN s.lamp IN ('AJC', 'AJ', 'FC') THEN s.lamp
        WHEN s.clear_lamp = 'FAILED' THEN 'FAILED'
        ELSE 'CLEAR'
      END as display_lamp,
      COUNT(*) as count
    FROM scores s
    JOIN charts c ON s.chart_id = c.id
    JOIN songs ON c.song_id = songs.id
    WHERE s.player_id = ? AND ${conditions.join(' AND ')}
    GROUP BY c.level, display_lamp
  `).all(player.id, ...bindings) as any[];

  const totalChartsQuery = db.prepare(`
    SELECT level, COUNT(*) as count
    FROM charts c
    JOIN songs ON c.song_id = songs.id
    ${whereClause}
    GROUP BY level
  `).all(...bindings) as any[];

  const levelStats: Record<string, any> = {};
  totalChartsQuery.forEach(row => {
    levelStats[row.level] = { level: row.level, AJC: 0, AJ: 0, FC: 0, CLEAR: 0, FAILED: 0, UNPLAYED: row.count };
  });

  lampQuery.forEach(row => {
    if (levelStats[row.level]) {
      levelStats[row.level][row.display_lamp] += row.count;
      levelStats[row.level].UNPLAYED -= row.count;
    }
  });
  
  // Sort the levels logically
  const sortedLevelStats = Object.values(levelStats).sort((a, b) => {
    const parseLevel = (lvl: string) => {
      let num = parseFloat(lvl.replace(/[^0-9.]/g, ''));
      if (lvl.includes('+')) num += 0.5;
      return num;
    };
    return parseLevel(a.level) - parseLevel(b.level);
  });

  const responsePayload = {
    username,
    totalOp: Number(totalOp.toFixed(2)),
    totalPossibleOp: Number(totalPossibleOp.toFixed(2)),
    opPercent,
    averageScore: Math.round(stats.averageScore || 0),
    ajcCount: stats.ajcCount || 0,
    ajCount: stats.ajCount || 0,
    fcCount: stats.fcCount || 0,
    clearCount: stats.clearCount || 0,
    scoreCount: stats.scoreCount || 0,
    lastSynced: player.last_synced_at,
    levelStats: sortedLevelStats
  };

  setCache(cacheKey, responsePayload);
  res.json(responsePayload);
});

// 4. Get Player Scores (Top 500 by OP)
router.get('/players/:username/scores', (req, res) => {
  const { username } = req.params;
  const limit = parseInt(req.query.limit as string) || 500;

  const cacheKey = `dashboard_scores:${username.toLowerCase()}:${limit}:${JSON.stringify(req.query)}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);
  
  const player = db.prepare(`SELECT id FROM players WHERE username = ? OR kamaitachi_id = ?`).get(username, username) as { id: number } | undefined;
  if (!player) return res.json([]);

  const { conditions, bindings } = getChartFilterConditions(req.query, 'so', 'c');

  const scores = db.prepare(`
    SELECT 
      so.id as songId,
      so.title as songTitle,
      so.artist,
      c.id as chartId,
      c.difficulty,
      c.constant,
      c.level,
      s.score,
      s.lamp,
      s.op,
      ROUND((CAST(s.op AS REAL) / (((c.constant * 5000 + 15000) / 5) * 5)) * 100, 2) as opPercent,
      s.time_achieved as timeAchieved
    FROM scores s
    JOIN charts c ON s.chart_id = c.id
    JOIN songs so ON c.song_id = so.id
    WHERE s.player_id = ? AND ${conditions.join(' AND ')}
    ORDER BY s.op DESC
    LIMIT ?
  `).all(player.id, ...bindings, limit) as any[];

  if (scores.length > 0) {
    const chartIds = [...new Set(scores.map(s => s.chartId))];
    const placeholders = chartIds.map(() => '?').join(',');
    const counts = db.prepare(`
      SELECT s.chart_id, COUNT(*) as playCount
      FROM scores s
      WHERE s.chart_id IN (${placeholders})
      GROUP BY s.chart_id
    `).all(...chartIds) as { chart_id: number, playCount: number }[];
    
    const countMap = new Map<number, number>();
    for (const row of counts) {
      countMap.set(row.chart_id, row.playCount);
    }
    
    for (const score of scores) {
      score.playCount = countMap.get(score.chartId) || 1;
    }
  }

  setCache(cacheKey, scores);
  res.json(scores);
});

// 5. Get Songs List
router.get('/songs', (req, res) => {
  // Fetch all songs
  const songs = db.prepare(`SELECT id, title, artist, genre, version, jacket_url, is_jp_active, is_intl_active, is_pl_offline_active FROM songs`).all() as any[];
  
  // Fetch all charts and attach to songs, excluding ghost charts
  const charts = db.prepare(`SELECT id, song_id, difficulty, constant, level, note_count FROM charts WHERE (song_id NOT IN (50, 81) AND id != 239116)`).all() as any[];
  
  const songMap = new Map();
  songs.forEach(s => {
    s.charts = [];
    songMap.set(s.id, s);
  });

  charts.forEach(c => {
    const song = songMap.get(c.song_id);
    if (song) {
      song.charts.push({
        difficulty: c.difficulty,
        constant: c.constant,
        level: c.level,
        noteCount: c.note_count
      });
    }
  });

  res.json(songs);
});

// 6. Get Chart Leaderboard
router.get('/songs/:songId/charts/:difficulty/leaderboard', (req, res) => {
  const { songId, difficulty } = req.params;
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 10;
  const offset = (page - 1) * limit;
  const playerQuery = (req.query.player as string) || (req.query.username as string) || '';

  const cacheKey = `song_lb:${songId}:${difficulty}:${page}:${limit}:${playerQuery.toLowerCase()}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  // Fetch all scores for calculating accurate distributions and player rank
  const allScoresQuery = db.prepare(`
    SELECT p.username, s.score
    FROM scores s
    JOIN players p ON s.player_id = p.id
    JOIN charts c ON s.chart_id = c.id
    WHERE c.song_id = ? AND c.difficulty = ?
    ORDER BY s.score DESC, s.time_achieved ASC
  `).all(songId, difficulty) as { username: string; score: number }[];

  let userRank: number | null = null;
  let userPage: number | null = null;

  if (playerQuery) {
    const userIndex = allScoresQuery.findIndex(row => row.username.toLowerCase() === playerQuery.toLowerCase());
    if (userIndex !== -1) {
      userRank = userIndex + 1;
      userPage = Math.floor(userIndex / limit) + 1;
    }
  }

  const leaderboard = db.prepare(`
    SELECT p.username, s.score, s.lamp, s.op, s.time_achieved as timeAchieved,
           ROUND((CAST(s.op AS REAL) / (((c.constant * 5000 + 15000) / 5) * 5)) * 100, 2) as opPercent
    FROM scores s
    JOIN players p ON s.player_id = p.id
    JOIN charts c ON s.chart_id = c.id
    WHERE c.song_id = ? AND c.difficulty = ?
    ORDER BY s.score DESC, s.time_achieved ASC
    LIMIT ? OFFSET ?
  `).all(songId, difficulty, limit, offset);

  // Compute Grade Distribution (Bar Chart)
  const gradeBins = [
    { name: 'SSS+', min: 1009000, count: 0 },
    { name: 'SSS', min: 1007500, count: 0 },
    { name: 'SS+', min: 1005000, count: 0 },
    { name: 'SS', min: 1000000, count: 0 },
    { name: 'S+', min: 990000, count: 0 },
    { name: 'S', min: 975000, count: 0 },
    { name: '< S', min: 0, count: 0 },
  ];

  allScoresQuery.forEach(row => {
    for (let i = 0; i < gradeBins.length; i++) {
      if (row.score >= gradeBins[i].min) {
        gradeBins[i].count++;
        break;
      }
    }
  });
  const gradeDistribution = gradeBins.reverse();

  // Compute Normal Distribution (Line Chart) with extra granularity for SSS, SSS+, 99AJ, and AJC
  const normalBins = [
    { min: 0, max: 974999, label: '< 975k', count: 0 },
    { min: 975000, max: 979999, label: '975k', count: 0 },
    { min: 980000, max: 984999, label: '980k', count: 0 },
    { min: 985000, max: 989999, label: '985k', count: 0 },
    { min: 990000, max: 994999, label: '990k', count: 0 },
    { min: 995000, max: 999999, label: '995k', count: 0 },
    { min: 1000000, max: 1004999, label: '1000k', count: 0 },
    { min: 1005000, max: 1007499, label: '1005k', count: 0 },
    { min: 1007500, max: 1008999, label: '1007.5k', count: 0 },
    { min: 1009000, max: 1009799, label: '1009k', count: 0 },
    { min: 1009800, max: 1009999, label: '1009.8k', count: 0 },
    { min: 1010000, max: 1010000, label: '1010k', count: 0 }
  ];

  allScoresQuery.forEach(row => {
    for (let i = 0; i < normalBins.length; i++) {
      if (row.score >= normalBins[i].min && row.score <= normalBins[i].max) {
        normalBins[i].count++;
        break;
      }
    }
  });

  const normalDistribution = normalBins.map(b => ({
    bucket: b.label,
    count: b.count
  }));

  const responsePayload = {
    data: leaderboard,
    total: allScoresQuery.length,
    page,
    limit,
    totalPages: Math.ceil(allScoresQuery.length / limit),
    gradeDistribution,
    normalDistribution,
    userRank,
    userPage
  };

  setCache(cacheKey, responsePayload);
  res.json(responsePayload);
});

// 5. Get Aggregate Performance Heatmap Data
router.get('/performance/heatmap', (req, res) => {
  const cacheKey = normalizeQueryCacheKey('perf_heatmap', req.query);
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  const hasRatingFilter = !!(req.query.ratingMin || req.query.ratingMax);
  const { conditions, bindings } = getChartFilterConditions(req.query, 'songs', 'c', hasRatingFilter ? 'p' : undefined);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const groupByCol = 'c.constant';

  const playerJoin = hasRatingFilter ? `JOIN players p ON s.player_id = p.id` : '';

  const data = db.prepare(`
    SELECT 
      ${groupByCol} as constant,
      CASE 
        WHEN s.score >= 1009000 THEN 'SSS+'
        WHEN s.score >= 1007500 THEN 'SSS'
        WHEN s.score >= 1005000 THEN 'SS+'
        WHEN s.score >= 1000000 THEN 'SS'
        WHEN s.score >= 990000 THEN 'S+'
        WHEN s.score >= 975000 THEN 'S'
        ELSE '< S'
      END as grade,
      COUNT(*) as count
    FROM scores s
    ${playerJoin}
    JOIN charts c ON s.chart_id = c.id
    JOIN songs ON c.song_id = songs.id
    ${whereClause}
    GROUP BY ${groupByCol}, grade
  `).all(...bindings);

  setCache(cacheKey, data);
  res.json(data);
});

// 6. Get Aggregate Global Chart Meta (Popularity vs Average Score)
router.get('/performance/meta', (req, res) => {
  const cacheKey = normalizeQueryCacheKey('perf_meta', req.query);
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  const hasRatingFilter = !!(req.query.ratingMin || req.query.ratingMax);
  const { conditions, bindings } = getChartFilterConditions(req.query, 'so', 'c', hasRatingFilter ? 'p' : undefined);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const playerJoin = hasRatingFilter ? `JOIN players p ON s.player_id = p.id` : '';

  const data = db.prepare(`
    SELECT 
      c.song_id,
      c.difficulty,
      c.constant,
      so.title,
      COUNT(s.player_id) as playCount,
      AVG(s.score) as avgScore
    FROM scores s
    ${playerJoin}
    JOIN charts c ON s.chart_id = c.id
    JOIN songs so ON c.song_id = so.id
    ${whereClause}
    GROUP BY c.id
  `).all(...bindings);

  setCache(cacheKey, data);
  res.json(data);
});

// 7. Get Global Server Lamp Distribution by Constant
router.get('/performance/lamps', (req, res) => {
  const cacheKey = normalizeQueryCacheKey('perf_lamps', req.query);
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  const hasRatingFilter = !!(req.query.ratingMin || req.query.ratingMax);
  const { conditions, bindings } = getChartFilterConditions(req.query, 'songs', 'c', hasRatingFilter ? 'p' : undefined);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const isMasUltOnly = typeof req.query.diff === 'string' ? req.query.diff.split(',').every(d => d === 'MAS' || d === 'ULT') : false;
  const groupByCol = isMasUltOnly ? 'c.constant' : 'CAST((c.constant * 2) AS INTEGER) / 2.0';

  const playerJoin = hasRatingFilter ? `JOIN players p ON s.player_id = p.id` : '';

  const data = db.prepare(`
    SELECT 
      ${groupByCol} as constant,
      COUNT(*) FILTER (WHERE s.lamp = 'AJC') as ajc,
      COUNT(*) FILTER (WHERE s.lamp = 'AJ') as aj,
      COUNT(*) FILTER (WHERE s.lamp = 'FC') as fc,
      COUNT(*) FILTER (WHERE s.lamp = 'CLEAR') as clear,
      COUNT(*) FILTER (WHERE s.lamp = 'FAILED') as failed,
      COUNT(*) as total
    FROM scores s
    ${playerJoin}
    JOIN charts c ON s.chart_id = c.id
    JOIN songs ON c.song_id = songs.id
    ${whereClause}
    GROUP BY ${groupByCol}
  `).all(...bindings);

  setCache(cacheKey, data);
  res.json(data);
});

// 8. Get Average OP Yield by Constant
router.get('/performance/op', (req, res) => {
  const cacheKey = normalizeQueryCacheKey('perf_op', req.query);
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  const hasRatingFilter = !!(req.query.ratingMin || req.query.ratingMax);
  const { conditions, bindings } = getChartFilterConditions(req.query, 'songs', 'c', hasRatingFilter ? 'p' : undefined);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const isMasUltOnly = typeof req.query.diff === 'string' ? req.query.diff.split(',').every(d => d === 'MAS' || d === 'ULT') : false;
  const groupByCol = isMasUltOnly ? 'c.constant' : 'CAST((c.constant * 2) AS INTEGER) / 2.0';

  const playerJoin = hasRatingFilter ? `JOIN players p ON s.player_id = p.id` : '';

  const data = db.prepare(`
    SELECT 
      ${groupByCol} as constant,
      AVG(s.op * 100.0 / (((c.constant * 5000 + 15000) / 5) * 5)) as avgOp,
      MAX(s.op) as maxOp,
      COUNT(*) as playCount
    FROM scores s
    ${playerJoin}
    JOIN charts c ON s.chart_id = c.id
    JOIN songs ON c.song_id = songs.id
    ${whereClause}
    GROUP BY ${groupByCol}
  `).all(...bindings);

  setCache(cacheKey, data);
  res.json(data);
});

// 9. Get Player OP Percent Distribution
router.get('/performance/players', (req, res) => {
  const cacheKey = normalizeQueryCacheKey('perf_players', req.query);
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  const { conditions, bindings } = getChartFilterConditions(req.query, 'songs', 'c');
  const chartWhereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  let pWhere = '';
  const pBindings: any[] = [];
  if (req.query.ratingMin || req.query.ratingMax) {
    const pConds = [];
    if (req.query.ratingMin) { pConds.push(`p.kamaitachi_rating >= ?`); pBindings.push(parseFloat(req.query.ratingMin as string)); }
    if (req.query.ratingMax) { pConds.push(`p.kamaitachi_rating <= ?`); pBindings.push(parseFloat(req.query.ratingMax as string)); }
    pWhere = `WHERE ${pConds.join(' AND ')}`;
  }

  const opCacheKey = normalizeQueryCacheKey('totalMaxOp', req.query);
  let totalMaxOp = getTotalMaxOp(opCacheKey);
  if (totalMaxOp === null) {
    totalMaxOp = (db.prepare(`
      SELECT IFNULL(SUM(song_max_op), 0) as total_max_op FROM (
        SELECT ((MAX(c.constant) * 5000 + 15000) / 5) * 5 as song_max_op
        FROM charts c
        JOIN songs ON c.song_id = songs.id
        ${chartWhereClause}
        GROUP BY c.song_id
      )
    `).get(...bindings) as any).total_max_op || 1;
    setTotalMaxOp(opCacheKey, totalMaxOp!);
  }

  const rawData = db.prepare(`
    SELECT 
      p.username,
      IFNULL(SUM(max_scores.max_op), 0) as totalOp,
      IFNULL(ROUND(CAST(SUM(max_scores.max_op) AS REAL) / ? * 100, 2), 0) as opPercent
    FROM players p
    JOIN (
      SELECT s.player_id, c.song_id, MAX(s.op) as max_op
      FROM scores s
      JOIN charts c ON s.chart_id = c.id
      JOIN songs ON c.song_id = songs.id
      ${chartWhereClause}
      GROUP BY s.player_id, c.song_id
    ) max_scores ON p.id = max_scores.player_id
    ${pWhere}
    GROUP BY p.id, p.username
    HAVING totalOp > 0
    ORDER BY totalOp DESC
  `).all(totalMaxOp, ...bindings, ...pBindings) as any[];

  const data = rawData.map(row => {
    return {
      username: row.username,
      totalOp: row.totalOp / 1000,
      opPercent: row.opPercent
    };
  });

  setCache(cacheKey, data);
  res.json(data);
});

// 10. Admin & Scraper Controls
import { runGlobalScrape, stopGlobalScrape, getScraperStatus, runGlobalSync, getSyncAllStatus, globalSyncState } from './scraper.js';
import { getSchedulerStatus, startScheduler, stopScheduler, updateScrapeBounds } from './scheduler.js';

const adminAuth = (req: Request, res: Response, next: NextFunction) => {
  const token = req.headers.authorization;
  if (!process.env.ADMIN_API_KEY) {
    res.status(500).json({ error: 'Server missing ADMIN_API_KEY configuration.' });
    return;
  }
  if (token !== process.env.ADMIN_API_KEY) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
};

router.get('/admin/verify', adminAuth, (req, res) => {
  res.json({ success: true });
});

router.delete('/admin/players/:username', adminAuth, (req, res) => {
  const { username } = req.params;
  try {
    const player = db.prepare(`SELECT id FROM players WHERE username = ?`).get(username) as { id: number } | undefined;
    if (!player) {
      res.status(404).json({ error: 'Player not found' });
      return;
    }
    db.prepare(`DELETE FROM scores WHERE player_id = ?`).run(player.id);
    db.prepare(`DELETE FROM players WHERE id = ?`).run(player.id);
    res.json({ success: true, message: `Deleted ${username} and all their scores.` });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/backup', adminAuth, async (req, res) => {
  try {
    const backupPath = path.join(process.cwd(), 'data', `backup-${Date.now()}.sqlite`);
    await db.backup(backupPath);
    res.download(backupPath, 'chunitrrracker_backup.sqlite', (err) => {
      if (!err && fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/restore', adminAuth, upload.single('database'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  
  try {
    // 1. Force checkpoint and truncate WAL before closing so it doesn't corrupt the restored DB
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (e) {
      console.error('Failed to checkpoint WAL:', e);
    }

    // 2. Close current DB
    db.close();
    
    // 3. Overwrite file
    fs.copyFileSync(req.file.path, DB_PATH);
    
    // 4. Delete WAL and SHM to prevent corruption if they exist
    // On Windows, these files may remain locked by the OS for a few milliseconds after closing.
    // If we checkpointed successfully, it is safe if they fail to delete because they are 0 bytes.
    try { if (fs.existsSync(DB_PATH + '-wal')) fs.unlinkSync(DB_PATH + '-wal'); } catch (e) { console.warn('Could not delete WAL', e); }
    try { if (fs.existsSync(DB_PATH + '-shm')) fs.unlinkSync(DB_PATH + '-shm'); } catch (e) { console.warn('Could not delete SHM', e); }
    
    // 5. Delete temp file
    try { fs.unlinkSync(req.file.path); } catch (e) {}
    
    res.json({ success: true, message: 'Database restored successfully. Server is restarting...' });
    
    // 5. Force restart the server
    setTimeout(() => {
      process.exit(0); 
    }, 1000);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});


router.get('/admin/sync-all/status', adminAuth, (req, res) => {
  res.json(getSyncAllStatus());
});

router.post('/admin/sync-all', adminAuth, async (req, res) => {
  if (globalSyncState.isSyncing) {
    return res.status(400).json({ error: 'A global sync is already in progress.' });
  }

  const players = db.prepare(`SELECT COUNT(*) as count FROM players`).get() as { count: number };
  res.json({ success: true, message: `Started background sync for ${players.count} players.` });
  
  // Fire and forget
  runGlobalSync().catch(err => console.error("Global sync error:", err));
});

router.post('/scraper/start', adminAuth, (req, res) => {
  const { startId = 1, endId = 5000 } = req.body;
  runGlobalScrape(startId, endId)
    .then((lastValidId) => {
      if (lastValidId !== undefined) {
        updateScrapeBounds(lastValidId);
      }
    })
    .catch(console.error);
  res.json({ success: true, message: `Scraper started from ID ${startId} to ${endId}` });
});

router.post('/scraper/stop', adminAuth, (req, res) => {
  stopGlobalScrape();
  res.json({ success: true, message: 'Scraper stopping.' });
});

router.get('/scraper/status', adminAuth, (req, res) => {
  res.json(getScraperStatus());
});

router.get('/admin/scheduler', adminAuth, (req, res) => {
  res.json(getSchedulerStatus());
});

router.post('/admin/scheduler/start', adminAuth, (req, res) => {
  const { syncCron, scrapeCron, scrapeStartId, scrapeEndId } = req.body;
  startScheduler(syncCron, scrapeCron, scrapeStartId, scrapeEndId);
  res.json({ success: true, message: 'Scheduler started.', status: getSchedulerStatus() });
});

router.post('/admin/scheduler/stop', adminAuth, (req, res) => {
  stopScheduler();
  res.json({ success: true, message: 'Scheduler stopped.', status: getSchedulerStatus() });
});

router.get('/admin/blacklist', adminAuth, (req, res) => {
  const users = db.prepare(`SELECT kamaitachi_id, username, added_at FROM blacklisted_users ORDER BY added_at DESC`).all();
  res.json(users);
});

router.post('/admin/blacklist', adminAuth, async (req, res) => {
  const { identifier } = req.body;
  if (!identifier) return res.status(400).json({ error: 'identifier is required' });

  try {
    const response = await fetch(`https://kamai.tachi.ac/api/v1/users/${encodeURIComponent(identifier)}`);
    if (!response.ok) {
      if (response.status === 404) return res.status(404).json({ error: 'User not found on Kamaitachi.' });
      throw new Error(`Kamaitachi API error: ${response.status}`);
    }
    const data = await response.json();
    const resolvedKamaitachiId = data.body.id;
    const username = data.body.username;

    db.prepare(`INSERT OR REPLACE INTO blacklisted_users (kamaitachi_id, username, added_at) VALUES (?, ?, ?)`).run(
      resolvedKamaitachiId, username, Date.now()
    );

    // Purge existing data
    const existingPlayer = db.prepare('SELECT id FROM players WHERE kamaitachi_id = ? OR username = ?').get(resolvedKamaitachiId, username) as {id: number} | undefined;
    if (existingPlayer) {
      db.prepare('DELETE FROM scores WHERE player_id = ?').run(existingPlayer.id);
      db.prepare('DELETE FROM players WHERE id = ?').run(existingPlayer.id);
    }

    res.json({ success: true, message: `Added ${username} to blacklist and purged their data.` });
  } catch (err: any) {
    console.error('Error adding to blacklist:', err);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/admin/blacklist/:id', adminAuth, (req, res) => {
  const id = parseInt(req.params.id, 10);
  db.prepare(`DELETE FROM blacklisted_users WHERE kamaitachi_id = ?`).run(id);
  res.json({ success: true, message: 'Removed from blacklist.' });
});

router.get('/admin/update/check', adminAuth, async (req, res) => {
  try {
    const isProd = process.env.NODE_ENV === 'production';
    let latestVersion = 'Unknown';
    let url = '';
    let branches: string[] = ['main'];

    const configRow = db.prepare(`SELECT value FROM config WHERE key = 'target_branch'`).get() as { value: string } | undefined;
    let targetBranch = configRow?.value || 'main';

    if (isProd) {
      const response = await fetch('https://api.github.com/repos/Lolergags/ChuniTrrracker/releases');
      if (response.ok) {
        const data = await response.json();
        if (data && data.length > 0) {
          latestVersion = data[0].tag_name;
          url = data[0].html_url;
        }
      }
    }
    
    // Fetch branches from GitHub
    try {
      const branchesRes = await fetch('https://api.github.com/repos/Lolergags/ChuniTrrracker/branches');
      if (branchesRes.ok) {
        const bData = await branchesRes.json();
        if (bData && Array.isArray(bData)) {
          branches = bData.map((b: any) => b.name);
        }
      }
    } catch (e) {
      // ignore
    }

    // Fallback to commits if not prod or no releases exist yet
    if (latestVersion === 'Unknown') {
      const response = await fetch(`https://api.github.com/repos/Lolergags/ChuniTrrracker/commits/${targetBranch}`);
      if (!response.ok) {
        if (targetBranch !== 'main') {
           // fallback to main if target branch fails
           const mainResponse = await fetch(`https://api.github.com/repos/Lolergags/ChuniTrrracker/commits/main`);
           if (mainResponse.ok) {
             const data = await mainResponse.json();
             latestVersion = data ? data.sha.substring(0, 7) : 'Unknown';
             url = data ? data.html_url : '';
           }
        } else {
           throw new Error(`GitHub API error: ${response.status}`);
        }
      } else {
        const data = await response.json();
        latestVersion = data ? data.sha.substring(0, 7) : 'Unknown';
        url = data ? data.html_url : '';
      }
    }
    
    const lastStatus = (db.prepare(`SELECT value FROM config WHERE key = 'update_status'`).get() as any)?.value || 'idle';
    const lastError = (db.prepare(`SELECT value FROM config WHERE key = 'update_error'`).get() as any)?.value || null;

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
    };

    exec('git config --global --add safe.directory "*" 2>/dev/null; git branch --show-current', { env: gitEnv }, (err, stdout) => {
      let currentBranch = 'main';
      if (!err && stdout.trim()) {
        currentBranch = stdout.trim();
      }
      
      if (!configRow && currentBranch !== 'main') {
        targetBranch = currentBranch;
      }
      
      const checkCmd = isProd ? 'git describe --tags --exact-match || git rev-parse --short HEAD' : 'git rev-parse --short HEAD';
      exec(checkCmd, { env: gitEnv }, (error, commitOut) => {
        let currentCommit = 'Unknown';
        if (!error) {
          currentCommit = commitOut.trim();
        }
        res.json({ latestVersion, url, currentCommit, isProd, currentBranch, branches, targetBranch, lastUpdateStatus: lastStatus, lastUpdateError: lastError });
      });
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin/update/target', adminAuth, (req, res) => {
  const { branch } = req.body;
  if (!branch) return res.status(400).json({ error: 'Branch is required' });
  db.prepare(`INSERT OR REPLACE INTO config (key, value) VALUES ('target_branch', ?)`).run(branch);
  res.json({ success: true, message: 'Target branch saved' });
});

router.post('/admin/update/apply', adminAuth, (req, res) => {
  const { branch } = req.body;
  const configRow = db.prepare(`SELECT value FROM config WHERE key = 'target_branch'`).get() as { value: string } | undefined;
  const targetBranch = branch || configRow?.value || 'main';
  
  // Save to config so it is persistent across reboots
  db.prepare(`INSERT OR REPLACE INTO config (key, value) VALUES ('target_branch', ?)`).run(targetBranch);
  db.prepare(`INSERT OR REPLACE INTO config (key, value) VALUES ('update_status', 'in_progress')`).run();
  db.prepare(`DELETE FROM config WHERE key = 'update_error'`).run();
  
  res.json({ success: true, message: `Update process started for branch ${targetBranch}. Server will restart shortly.` });
  
  setTimeout(() => {
    const safeGit = 'git config --global --add safe.directory "*" 2>/dev/null || true';
    const repoUrl = 'https://github.com/Lolergags/ChuniTrrracker.git';
    const gitCmd = `${safeGit} && git fetch ${repoUrl} ${targetBranch} && git reset --hard FETCH_HEAD && npm install --include=dev && npm run build`;
    const tarballCmd = `(curl -sL https://codeload.github.com/Lolergags/ChuniTrrracker/tar.gz/refs/heads/${targetBranch} 2>/dev/null || wget -qO- https://codeload.github.com/Lolergags/ChuniTrrracker/tar.gz/refs/heads/${targetBranch}) | tar -xz --strip-components=1 -C ${process.cwd()} && npm install --include=dev && npm run build`;
      
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
    };

    exec(gitCmd, { env: gitEnv, maxBuffer: 1024 * 1024 * 10 }, (error, stdout, stderr) => {
      if (error) {
        console.warn(`Git fetch update failed (${error.message || stderr}). Attempting direct tarball download fallback...`);
        exec(tarballCmd, { env: gitEnv, maxBuffer: 1024 * 1024 * 10 }, (fallbackErr, fbStdout, fbStderr) => {
          if (fallbackErr) {
            const errMsg = fallbackErr.message || fbStderr || 'Unknown update execution failure';
            console.error(`Update error (tarball fallback): ${errMsg}`);
            db.prepare(`INSERT OR REPLACE INTO config (key, value) VALUES ('update_status', 'failed')`).run();
            db.prepare(`INSERT OR REPLACE INTO config (key, value) VALUES ('update_error', ?)`).run(errMsg);
            return;
          }
          console.log(`Update stdout (tarball fallback): ${fbStdout}`);
          db.prepare(`INSERT OR REPLACE INTO config (key, value) VALUES ('update_status', 'success')`).run();
          db.prepare(`DELETE FROM config WHERE key = 'update_error'`).run();
          console.log('[Update Manager] Update completed successfully (tarball). Triggering supervisor/container restart (exit 100)...');
          process.exit(100);
        });
        return;
      }
      console.log(`Update stdout: ${stdout}`);
      console.error(`Update stderr: ${stderr}`);
      db.prepare(`INSERT OR REPLACE INTO config (key, value) VALUES ('update_status', 'success')`).run();
      db.prepare(`DELETE FROM config WHERE key = 'update_error'`).run();
      console.log('[Update Manager] Update completed successfully. Triggering supervisor/container restart (exit 100)...');
      process.exit(100);
    });
  }, 1000);
});

export default router;
