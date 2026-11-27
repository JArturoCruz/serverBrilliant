import type { DatabaseSync } from "node:sqlite";

export interface Rating {
  rating: number;
  games: number;
}

export interface EloPlayer extends Rating {
  id: string;
  position: number;
}

export interface EloResult {
  id: string;
  rating: number;
  change: number;
}

export interface RankingEntry {
  id: string;
  name: string;
  rating: number;
  games: number;
  position: number;
}

export interface Ranking {
  top: RankingEntry[];
  currentPlayer: RankingEntry | null;
}

const INACTIVITY_MS = 90 * 24 * 60 * 60 * 1000;
const ACTIVITY_WRITE_INTERVAL_MS = 60 * 1000;

export function calculateElo(players: EloPlayer[], establishedK = 32): EloResult[] {
  if (players.length < 2 || players.length > 6) {
    throw new Error("Una partida debe tener entre 2 y 6 jugadores.");
  }
  if (!Number.isFinite(establishedK) || establishedK < 24 || establishedK > 32) {
    throw new Error("El K establecido debe estar entre 24 y 32.");
  }
  if (new Set(players.map((player) => player.id)).size !== players.length ||
      players.some((player) => !player.id || !Number.isFinite(player.rating) ||
        !Number.isInteger(player.games) || player.games < 0 ||
        !Number.isInteger(player.position) || player.position < 1)) {
    throw new Error("Los jugadores o posiciones de la partida no son válidos.");
  }
  return players.map((player) => {
    let difference = 0;
    for (const opponent of players) {
      if (opponent.id === player.id) continue;
      const actual = player.position < opponent.position ? 1 :
        player.position === opponent.position ? 0.5 : 0;
      const expected = 1 / (1 + 10 ** ((opponent.rating - player.rating) / 400));
      difference += actual - expected;
    }
    const k = player.games < 20 ? 40 : establishedK;
    const change = k * difference / (players.length - 1);
    return { id: player.id, rating: roundRating(player.rating + change), change };
  });
}

function roundRating(value: number): number {
  return Math.round(value * 10) / 10;
}

function initialRatingTime(value: unknown): number {
  const timestamp = typeof value === "string" ? Date.parse(value) :
    typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(timestamp)) {
    throw new Error("La fecha de creación de una cuenta no es válida.");
  }
  return timestamp;
}

export class RatingStore {
  constructor(
    private readonly database: DatabaseSync,
    private readonly establishedK = 32,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(establishedK) || establishedK < 24 || establishedK > 32) {
      throw new Error("ELO_ESTABLISHED_K debe estar entre 24 y 32.");
    }
  }

  initialize(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS player_rating (
        user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
        rating REAL NOT NULL DEFAULT 1200,
        games INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS rating_result (
        match_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        rating REAL NOT NULL,
        change REAL NOT NULL,
        PRIMARY KEY (match_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS rated_match (
        match_id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS rating_milestone (
        user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        rating_tenths INTEGER NOT NULL,
        reached_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, rating_tenths)
      );
      CREATE TABLE IF NOT EXISTS ranking_activity (
        user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
        last_active_at INTEGER NOT NULL
      );
    `);
    const now = this.now();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const initial = this.database.prepare(`
        INSERT OR IGNORE INTO rating_milestone (user_id, rating_tenths, reached_at)
        VALUES (?, 12000, ?)
      `);
      for (const user of this.database.prepare(`
        SELECT u.id, u."createdAt" FROM user u
        JOIN player_rating r ON r.user_id = u.id WHERE r.games > 0
      `).all()) {
        initial.run(String(user.id), initialRatingTime(user.createdAt));
      }
      this.database.prepare(`
        INSERT OR IGNORE INTO rating_milestone (user_id, rating_tenths, reached_at)
        SELECT user_id, CAST(ROUND(rating * 10) AS INTEGER), ? FROM rating_result
      `).run(now);
      this.database.prepare(`
        INSERT OR IGNORE INTO rating_milestone (user_id, rating_tenths, reached_at)
        SELECT user_id, CAST(ROUND(rating * 10) AS INTEGER), ? FROM player_rating WHERE games > 0
      `).run(now);
      this.database.prepare(`
        INSERT OR IGNORE INTO ranking_activity (user_id, last_active_at)
        SELECT user_id, ? FROM player_rating WHERE games > 0
      `).run(now);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  get(userId: string): Rating {
    const row = this.database.prepare(
      "SELECT rating, games FROM player_rating WHERE user_id = ?",
    ).get(userId);
    return row ? { rating: Number(row.rating), games: Number(row.games) } : { rating: 1200, games: 0 };
  }

  touchActivity(userId: string): void {
    const now = this.now();
    this.database.prepare(`
      INSERT INTO ranking_activity (user_id, last_active_at)
      SELECT user_id, ? FROM player_rating WHERE user_id = ? AND games > 0
      ON CONFLICT(user_id) DO UPDATE SET last_active_at = excluded.last_active_at
      WHERE ranking_activity.last_active_at <= excluded.last_active_at - ?
    `).run(now, userId, ACTIVITY_WRITE_INTERVAL_MS);
  }

  ranking(userId: string): Ranking {
    const rows = this.database.prepare(`
      WITH ranked AS (
        SELECT u.id, u.name, r.rating, r.games,
          ROW_NUMBER() OVER (
            ORDER BY r.rating DESC, r.games DESC, m.reached_at ASC, u.id ASC
          ) AS position
        FROM player_rating r
        JOIN user u ON u.id = r.user_id
        JOIN ranking_activity a ON a.user_id = r.user_id
        JOIN rating_milestone m ON m.user_id = r.user_id
          AND m.rating_tenths = CAST(ROUND(r.rating * 10) AS INTEGER)
        WHERE r.games > 0 AND a.last_active_at >= ?
      )
      SELECT id, name, rating, games, position FROM ranked
      WHERE position <= 10 OR id = ?
      ORDER BY position
    `).all(this.now() - INACTIVITY_MS, userId);
    const entries = rows.map((row): RankingEntry => ({
      id: String(row.id),
      name: String(row.name),
      rating: Number(row.rating),
      games: Number(row.games),
      position: Number(row.position),
    }));
    return {
      top: entries.filter((entry) => entry.position <= 10),
      currentPlayer: entries.find((entry) => entry.id === userId) ?? null,
    };
  }

  finish(matchId: string, players: EloPlayer[]): EloResult[] {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const completed = this.database.prepare(
        "SELECT match_id FROM rated_match WHERE match_id = ?",
      ).get(matchId);
      if (completed) {
        const saved = this.database.prepare(
          "SELECT user_id, rating, change FROM rating_result WHERE match_id = ?",
        ).all(matchId);
        if (saved.some((row) => !players.some((player) => player.id === row.user_id))) {
          throw new Error("El resultado ELO guardado no coincide con la partida.");
        }
        this.database.exec("COMMIT");
        return saved.map((row) => ({ id: String(row.user_id), rating: Number(row.rating), change: Number(row.change) }));
      }
      const calculated = calculateElo(players, this.establishedK);
      const update = this.database.prepare(`
        INSERT INTO player_rating (user_id, rating, games) VALUES (?, ?, 1)
        ON CONFLICT(user_id) DO UPDATE SET rating = excluded.rating, games = games + 1
      `);
      const save = this.database.prepare(
        "INSERT INTO rating_result (match_id, user_id, rating, change) VALUES (?, ?, ?, ?)",
      );
      const exists = this.database.prepare('SELECT id, "createdAt" FROM user WHERE id = ?');
      const milestone = this.database.prepare(
        "INSERT OR IGNORE INTO rating_milestone (user_id, rating_tenths, reached_at) VALUES (?, ?, ?)",
      );
      const activity = this.database.prepare(
        "INSERT OR IGNORE INTO ranking_activity (user_id, last_active_at) VALUES (?, ?)",
      );
      const finishedAt = this.now();
      const results: EloResult[] = [];
      for (const result of calculated) {
        const user = exists.get(result.id);
        if (!user) {
          console.warn("No se guardó el ELO de un participante cuya cuenta fue eliminada.");
          continue;
        }
        const current = this.get(result.id).rating;
        const rating = roundRating(current + result.change);
        const change = roundRating(rating - current);
        milestone.run(result.id, 12000, initialRatingTime(user.createdAt));
        milestone.run(result.id, Math.round(current * 10), finishedAt);
        milestone.run(result.id, Math.round(rating * 10), finishedAt);
        update.run(result.id, rating);
        activity.run(result.id, finishedAt);
        save.run(matchId, result.id, rating, change);
        results.push({ id: result.id, rating, change });
      }
      this.database.prepare("INSERT INTO rated_match (match_id) VALUES (?)").run(matchId);
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}
