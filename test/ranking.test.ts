import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { RatingStore } from "../elo.js";

const day = 24 * 60 * 60 * 1000;

function fixture(count: number) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON; CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT '2020-01-01T00:00:00.000Z')");
  let time = 2_000_000_000_000;
  const store = new RatingStore(db, 32, () => time);
  store.initialize();
  const user = db.prepare("INSERT INTO user (id, name) VALUES (?, ?)");
  const rating = db.prepare("INSERT INTO player_rating (user_id, rating, games) VALUES (?, ?, ?)");
  const milestone = db.prepare("INSERT INTO rating_milestone (user_id, rating_tenths, reached_at) VALUES (?, ?, ?)");
  const activity = db.prepare("INSERT INTO ranking_activity (user_id, last_active_at) VALUES (?, ?)");
  for (let position = 1; position <= count; position++) {
    const id = `p${String(position).padStart(2, "0")}`;
    user.run(id, `Jugador ${position}`);
    rating.run(id, 2000 - position, 5);
    milestone.run(id, (2000 - position) * 10, time);
    activity.run(id, time);
  }
  return { db, store, get time() { return time; }, set time(value: number) { time = value; } };
}

test("devuelve diez puestos y la posición real sin duplicar al jugador actual", () => {
  const { db, store } = fixture(27);
  try {
    for (const position of [4, 10, 11, 27]) {
      const id = `p${String(position).padStart(2, "0")}`;
      const result = store.ranking(id);
      assert.equal(result.top.length, 10);
      assert.equal(result.currentPlayer?.position, position);
      assert.equal(result.top.some((entry) => entry.id === id), position <= 10);
    }
  } finally {
    db.close();
  }
});

test("ordena empates por partidas, primer logro e id, con puestos únicos", () => {
  const { db, store, time } = fixture(6);
  try {
    db.exec("UPDATE player_rating SET rating = 1500, games = 5");
    db.exec("UPDATE player_rating SET games = 6 WHERE user_id = 'p06'");
    db.exec("DELETE FROM rating_milestone");
    const insert = db.prepare("INSERT INTO rating_milestone VALUES (?, 15000, ?)");
    for (let i = 1; i <= 6; i++) insert.run(`p0${i}`, i <= 2 ? time - day : time);
    const result = store.ranking("p03");
    assert.deepEqual(result.top.map((entry) => entry.id), ["p06", "p01", "p02", "p03", "p04", "p05"]);
    assert.deepEqual(result.top.map((entry) => entry.position), [1, 2, 3, 4, 5, 6]);
  } finally {
    db.close();
  }
});

test("excluye cuentas eliminadas, inactivas y sin partidas y reactiva al volver", () => {
  const f = fixture(6);
  try {
    f.db.exec("INSERT INTO user (id, name) VALUES ('new', 'Sin partidas')");
    f.db.exec("UPDATE ranking_activity SET last_active_at = last_active_at - 7776000001 WHERE user_id = 'p01'");
    f.db.exec("DELETE FROM user WHERE id = 'p02'");
    assert.equal(f.store.ranking("new").currentPlayer, null);
    assert.equal(f.store.ranking("new").top.length, 4);
    f.store.touchActivity("p01");
    assert.equal(f.store.ranking("p01").currentPlayer?.position, 1);
    assert.equal(f.store.ranking("p01").top.length, 5);
    f.db.exec("UPDATE ranking_activity SET last_active_at = last_active_at - 7776000000 WHERE user_id = 'p03'");
    assert.ok(f.store.ranking("p03").currentPlayer);
    f.time++;
    assert.equal(f.store.ranking("p03").currentPlayer, null);
  } finally {
    f.db.close();
  }
});

test("migra ratings anteriores sin reiniciar fechas al arrancar de nuevo", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT '2020-01-01T00:00:00.000Z');
      INSERT INTO user (id, name) VALUES ('a', 'Alfa');
      CREATE TABLE player_rating (user_id TEXT PRIMARY KEY REFERENCES user(id), rating REAL NOT NULL, games INTEGER NOT NULL);
      INSERT INTO player_rating VALUES ('a', 1300, 3);
    `);
    let time = 2_000_000_000_000;
    const store = new RatingStore(db, 32, () => time);
    store.initialize();
    assert.equal(store.ranking("a").currentPlayer?.rating, 1300);
    time += 91 * day;
    store.initialize();
    assert.equal(store.ranking("a").currentPlayer, null);
    const milestone = db.prepare("SELECT reached_at FROM rating_milestone WHERE user_id = ? AND rating_tenths = 13000").get("a");
    assert.equal(milestone?.reached_at, time - 91 * day);
    const initial = db.prepare("SELECT reached_at FROM rating_milestone WHERE user_id = ? AND rating_tenths = 12000").get("a");
    assert.equal(initial?.reached_at, Date.parse("2020-01-01T00:00:00.000Z"));
  } finally {
    db.close();
  }
});

test("desempata el rating inicial según la creación de cada cuenta", () => {
  const f = fixture(2);
  try {
    f.db.exec(`
      UPDATE user SET createdAt = '2021-01-01T00:00:00.000Z' WHERE id = 'p01';
      UPDATE player_rating SET rating = 1200;
      DELETE FROM rating_milestone;
    `);
    f.store.initialize();
    assert.deepEqual(f.store.ranking("p01").top.map((entry) => entry.id), ["p02", "p01"]);
  } finally {
    f.db.close();
  }
});

test("guarda la primera vez que se alcanza cada rating sin reemplazarla", () => {
  const f = fixture(2);
  try {
    const first = f.time;
    f.time += day;
    const result = f.store.finish("partida", [
      { id: "p01", rating: 1999, games: 5, position: 1 },
      { id: "p02", rating: 1998, games: 5, position: 2 },
    ]);
    const original = f.db.prepare(
      "SELECT reached_at FROM rating_milestone WHERE user_id = ? AND rating_tenths = ?",
    ).get("p01", 19990);
    const latest = f.db.prepare(
      "SELECT reached_at FROM rating_milestone WHERE user_id = ? AND rating_tenths = ?",
    ).get("p01", Math.round(result[0].rating * 10));
    assert.equal(original?.reached_at, first);
    assert.equal(latest?.reached_at, f.time);
  } finally {
    f.db.close();
  }
});
