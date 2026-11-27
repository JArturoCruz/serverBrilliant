import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { calculateElo, RatingStore, type EloPlayer } from "../elo.js";
import { MultiplayerService } from "../multiplayer.js";

function players(ratings: number[], positions: number[], games = 20): EloPlayer[] {
  return ratings.map((rating, index) => ({
    id: String(index),
    rating,
    position: positions[index],
    games,
  }));
}

test("calcula los ejemplos ELO y los empates con K=32", () => {
  for (const [ratings, positions, expected] of [
    [[1600, 1500], [1, 2], [1611.5, 1488.5]],
    [[1600, 1500, 1400], [1, 2, 3], [1609.6, 1500, 1390.4]],
    [[1600, 1500, 1400], [1, 2, 2], [1609.6, 1492, 1398.4]],
  ]) {
    const result = calculateElo(players(ratings, positions));
    assert.deepEqual(result.map((entry) => entry.rating), expected);
    assert.ok(Math.abs(result.reduce((sum, entry) => sum + entry.change, 0)) < 1e-10);
  }
});

test("aplica el K individual y cambia de K tras 20 partidas", () => {
  const entries = players([1200, 1200], [1, 2]);
  entries[0].games = 19;
  assert.deepEqual(calculateElo(entries).map((entry) => entry.rating), [1220, 1184]);
  entries[0].games = 20;
  assert.deepEqual(calculateElo(entries, 24).map((entry) => entry.rating), [1212, 1188]);
});

test("distribuye los cambios en seis jugadores y valida entradas", () => {
  const entries = players(Array(6).fill(1200), [1, 2, 3, 4, 5, 6]);
  const result = calculateElo(entries);
  assert.deepEqual(result.map((entry) => entry.rating), [1216, 1209.6, 1203.2, 1196.8, 1190.4, 1184]);
  assert.ok(Math.abs(result.reduce((sum, entry) => sum + entry.change, 0)) < 1e-10);
  assert.throws(() => calculateElo(entries.slice(0, 1)));
  assert.throws(() => calculateElo([...entries, { ...entries[0], id: "6" }]));
  assert.throws(() => calculateElo([entries[0], entries[0]]));
  assert.throws(() => calculateElo(entries, 23));
});

test("persiste resultados atómicos una sola vez y conserva cambios de partidas concurrentes", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON; CREATE TABLE user (id TEXT PRIMARY KEY, createdAt TEXT NOT NULL DEFAULT '2020-01-01T00:00:00.000Z'); INSERT INTO user (id) VALUES ('0'), ('1'), ('2');");
    const store = new RatingStore(db);
    store.initialize();
    assert.deepEqual(store.get("0"), { rating: 1200, games: 0 });
    const first = players([1200, 1200], [1, 2], 0);
    const concurrent = players([1200, 1200], [1, 2], 0);
    concurrent[1].id = "2";
    assert.deepEqual(store.finish("first", first).map((entry) => entry.rating), [1220, 1180]);
    assert.deepEqual(store.finish("first", first).map((entry) => entry.rating), [1220, 1180]);
    assert.deepEqual(store.finish("concurrent", concurrent).map((entry) => entry.rating), [1240, 1180]);
    assert.deepEqual(store.get("0"), { rating: 1240, games: 2 });
    db.exec("CREATE TRIGGER fail_result BEFORE INSERT ON rating_result BEGIN SELECT RAISE(ABORT, 'fail'); END;");
    assert.throws(() => store.finish("bad", first));
    assert.deepEqual(store.get("0"), { rating: 1240, games: 2 });
    db.exec("DROP TRIGGER fail_result");
    db.exec("DELETE FROM user WHERE id = '1'");
    assert.deepEqual(store.finish("deleted", first), [{ id: "0", rating: 1260, change: 20 }]);
    assert.deepEqual(store.finish("deleted", first), [{ id: "0", rating: 1260, change: 20 }]);
    assert.deepEqual(store.get("0"), { rating: 1260, games: 3 });
  } finally {
    db.close();
  }
});

test("liquida el abandono al finalizar y reintenta un fallo sin duplicar la partida", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON; CREATE TABLE user (id TEXT PRIMARY KEY, createdAt TEXT NOT NULL DEFAULT '2020-01-01T00:00:00.000Z'); INSERT INTO user (id) VALUES ('0'), ('1'), ('2');");
    const store = new RatingStore(db);
    store.initialize();
    let random = 0;
    const service = new MultiplayerService(Date.now, (max) => random++ % max, store);
    const users = [0, 1, 2].map((id) => ({ id: String(id), name: `Jugador ${id}` }));
    const room = service.createRoom(users[0], 1);
    for (const user of users.slice(1)) service.joinRoom(user, room.code);
    for (const user of users) service.setReady(user, room.code, true);
    service.startRoom(users[0], room.code);
    for (const user of users) service.submitInitialBoard(user, room.code, [1, 2, 3, 4, 5, 6]);
    service.leaveRoom(users[2], room.code);
    db.exec("CREATE TRIGGER fail_rating BEFORE INSERT ON player_rating BEGIN SELECT RAISE(ABORT, 'fail'); END;");
    assert.throws(() => service.leaveRoom(users[1], room.code));
    assert.deepEqual(store.get("0"), { rating: 1200, games: 0 });
    db.exec("DROP TRIGGER fail_rating");
    const finished = service.getRoom(users[0], room.code);
    assert.equal(finished.phase, "finished");
    assert.deepEqual(finished.players.map((player) => player.position), [1, 2, 2]);
    assert.deepEqual(finished.players.map((player) => player.elo), [1220, 1190, 1190]);
    service.sweep();
    assert.deepEqual(store.get("0"), { rating: 1220, games: 1 });
  } finally {
    db.close();
  }
});

test("no califica a quien sale durante la configuración ni salas canceladas", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON; CREATE TABLE user (id TEXT PRIMARY KEY, createdAt TEXT NOT NULL DEFAULT '2020-01-01T00:00:00.000Z'); INSERT INTO user (id) VALUES ('0'), ('1'), ('2');");
    const store = new RatingStore(db);
    store.initialize();
    let random = 0;
    const service = new MultiplayerService(Date.now, (max) => random++ % max, store);
    const users = [0, 1, 2].map((id) => ({ id: String(id), name: `Jugador ${id}` }));
    const room = service.createRoom(users[0], 1);
    for (const user of users.slice(1)) service.joinRoom(user, room.code);
    for (const user of users) service.setReady(user, room.code, true);
    service.startRoom(users[0], room.code);
    service.leaveRoom(users[2], room.code);
    for (const user of users.slice(0, 2)) {
      service.submitInitialBoard(user, room.code, [1, 2, 3, 4, 5, 6]);
    }
    service.leaveRoom(users[1], room.code);
    assert.deepEqual(store.get("2"), { rating: 1200, games: 0 });
    assert.deepEqual(store.get("0"), { rating: 1220, games: 1 });

    const cancelled = service.createRoom(users[0], 1);
    service.joinRoom(users[1], cancelled.code);
    for (const user of users.slice(0, 2)) service.setReady(user, cancelled.code, true);
    service.startRoom(users[0], cancelled.code);
    service.leaveRoom(users[0], cancelled.code);
    assert.deepEqual(store.get("0"), { rating: 1220, games: 1 });
    assert.deepEqual(store.get("1"), { rating: 1180, games: 1 });
  } finally {
    db.close();
  }
});
