import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MultiplayerError,
  MultiplayerService,
  pointsForRegion,
  scoreToWin,
  type MultiplayerUser,
  type RoomSnapshot,
} from "../multiplayer.js";

const users: MultiplayerUser[] = Array.from({ length: 7 }, (_, index) => ({
  id: `player-${index + 1}`,
  name: `Jugador ${index + 1}`,
}));
let commandSequence = 0;

function createService(now: () => number = Date.now): MultiplayerService {
  let value = 0;
  return new MultiplayerService(now, (max) => value++ % max);
}

function startAndConfigure(
  service: MultiplayerService,
  host: MultiplayerUser,
  code: string,
  players: MultiplayerUser[],
  mapId: number,
): RoomSnapshot {
  for (const player of players) service.setReady(player, code, true);
  service.startRoom(host, code);
  const values = mapId === 4 ? [4, 1, 2, 6, 5, 3] : [1, 2, 3, 4, 5, 6];
  let room: RoomSnapshot | undefined;
  for (const player of players) {
    room = service.submitInitialBoard(player, code, values);
  }
  assert.ok(room);
  return room;
}

function expectCode(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) =>
    error instanceof MultiplayerError && error.code === code,
  );
}

function makeFirstValidMove(
  service: MultiplayerService,
  user: MultiplayerUser,
  room: RoomSnapshot,
): RoomSnapshot {
  assert.ok(room.dice);
  const indexes = [0, 1];
  for (const anchorDieIndex of indexes) {
    const anchorValue = room.dice[anchorDieIndex];
    for (let row = 0; row < 7; row++) {
      for (let column = 0; column < 7; column++) {
        if (room.board[row][column] !== anchorValue) continue;
        const destinations = [
          { row: row - 1, column },
          { row: row + 1, column },
          { row, column: column - 1 },
          { row, column: column + 1 },
        ];
        for (const destination of destinations) {
          if (
            destination.row < 0 ||
            destination.row >= 7 ||
            destination.column < 0 ||
            destination.column >= 7 ||
            room.board[destination.row][destination.column] !== null
          ) {
            continue;
          }
          try {
            return service.playMove(user, room.code, {
              round: room.round,
              anchorDieIndex,
              anchor: { row, column },
              destination,
              commandId: `00000000-0000-4000-8000-${String(++commandSequence).padStart(12, "0")}`,
            });
          } catch (error) {
            if (!(error instanceof MultiplayerError) || error.code !== "INVALID_MOVE") {
              throw error;
            }
          }
        }
      }
    }
  }
  assert.fail("El servidor entregó dados sin una jugada legal.");
}

const map4BluePath: Array<{
  anchor: { row: number; column: number };
  destination: { row: number; column: number };
}> = [
  { anchor: { row: 2, column: 2 }, destination: { row: 1, column: 2 } },
  { anchor: { row: 2, column: 2 }, destination: { row: 3, column: 2 } },
  { anchor: { row: 3, column: 2 }, destination: { row: 4, column: 2 } },
  { anchor: { row: 4, column: 2 }, destination: { row: 5, column: 2 } },
];

function createMap4ScoringRoom(
  players: MultiplayerUser[],
): { service: MultiplayerService; code: string } {
  let codeValue = 0;
  const service = new MultiplayerService(
    Date.now,
    (max) => (max === 6 ? 0 : codeValue++ % max),
  );
  const waiting = service.createRoom(players[0], 4);
  for (const player of players.slice(1)) service.joinRoom(player, waiting.code);
  startAndConfigure(service, players[0], waiting.code, players, 4);
  return { service, code: waiting.code };
}

function performMap4RoundAction(
  service: MultiplayerService,
  user: MultiplayerUser,
  code: string,
  move: (typeof map4BluePath)[number] | null,
): RoomSnapshot {
  const room = service.getRoom(user, code);
  const updated = move === null ? service.skipRound(user, code, room.round) : service.playMove(user, code, {
    round: room.round,
    anchorDieIndex: 0,
    anchor: move.anchor,
    destination: move.destination,
    commandId: `00000000-0000-4000-8000-${String(++commandSequence).padStart(12, "0")}`,
  });
  if (updated.roundSettled && updated.nextRoundAt !== null) {
    service.sweep(updated.nextRoundAt);
    return service.getRoom(user, code);
  }
  return updated;
}

test("uses the requested score thresholds for rooms of two through six players", () => {
  assert.deepEqual([2, 3, 4, 5, 6].map(scoreToWin), [26, 24, 22, 20, 18]);
  expectCode(() => scoreToWin(1), "INVALID_PLAYER_COUNT");
  expectCode(() => scoreToWin(7), "INVALID_PLAYER_COUNT");
});

test("waits and rolls another round when both dice are unusable but other rolls remain possible", () => {
  let now = 0;
  let dice = [0, 0];
  let dieIndex = 0;
  const service = new MultiplayerService(() => now, (max) => max === 6 ? dice[dieIndex++ % 2] : 0);
  const waiting = service.createRoom(users[0], 4);
  service.joinRoom(users[1], waiting.code);
  let room = startAndConfigure(service, users[0], waiting.code, users.slice(0, 2), 4);
  for (let count = 0; count < 49 && room.phase === "playing"; count++) {
    if (room.players.every((player) => player.noLegalMove)) break;
    for (const user of users.slice(0, 2)) {
      room = service.getRoom(user, waiting.code);
      if (!room.players.find((player) => player.id === user.id)!.playedThisRound) {
        room = makeFirstValidMove(service, user, room);
      }
    }
    if (room.roundSettled) {
      now += 20_000;
      room = service.getRoom(users[0], waiting.code);
    }
  }
  assert.equal(room.phase, "playing");
  assert.ok(room.players.every((player) => player.noLegalMove));
  const skippedRound = room.round;
  now += 2_999;
  assert.equal(service.getRoom(users[0], waiting.code).round, skippedRound);
  now += 1;
  room = service.getRoom(users[0], waiting.code);
  assert.equal(room.phase, "playing");
  assert.equal(room.round, skippedRound + 1);
  for (let first = 0; first < 6 && room.players.every((player) => player.noLegalMove); first++) {
    for (let second = 0; second < 6 && room.players.every((player) => player.noLegalMove); second++) {
      service.getRoom(users[1], waiting.code);
      dice = [first, second];
      now += 3_000;
      room = service.getRoom(users[0], waiting.code);
    }
  }
  assert.ok(room.players.some((player) => !player.noLegalMove));
});

test("keeps multiplayer region scoring aligned with all four board maps", () => {
  const scoreTables: Record<number, Record<string, number[]>> = {
    1: {
      y: [8, 6, 4],
      g: [4, 3, 2],
      b: [7, 5, 3],
      p: [6, 4, 2],
      r: [6, 4, 2],
    },
    2: {
      y: [6, 4, 2],
      g: [4, 3, 2],
      b: [7, 5, 3],
      p: [6, 4, 2],
      r: [6, 4, 2],
      w: [3, 2, 1],
    },
    3: {
      y: [7, 5, 3],
      g: [6, 5, 4],
      b: [7, 5, 3],
      p: [7, 5, 3],
      r: [6, 4, 2],
      w: [8, 6, 4],
    },
    4: {
      y: [8, 6, 4],
      g: [3, 2, 1],
      b: [8, 6, 4],
      p: [7, 5, 3],
      r: [6, 4, 2],
      o: [6, 4, 3],
      t: [6, 4, 3],
    },
  };

  for (const [mapId, regions] of Object.entries(scoreTables)) {
    for (const [region, scores] of Object.entries(regions)) {
      for (const [index, points] of scores.entries()) {
        assert.equal(pointsForRegion(Number(mapId), region, index + 1), points);
      }
    }
  }
  assert.equal(pointsForRegion(1, "unscored", 1), 0);
  expectCode(() => pointsForRegion(5, "y", 1), "INVALID_MAP");
  expectCode(() => pointsForRegion(1, "y", 0), "INVALID_SCORE_POSITION");
});

test("map 1 scores each green region only after all six of its cells are filled", () => {
  let dieIndex = 0;
  const service = new MultiplayerService(
    Date.now,
    (max) => max === 6 ? (dieIndex++ === 0 ? 3 : 0) : 0,
  );
  const room = service.createRoom(users[0], 1);
  service.joinRoom(users[1], room.code);
  startAndConfigure(service, users[0], room.code, users.slice(0, 2), 1);

  const right = [
    [[3, 4], [3, 5]],
    [[3, 5], [3, 6]],
    [[3, 6], [2, 6]],
    [[2, 6], [2, 5]],
    [[2, 6], [1, 6]],
  ];
  const left = [
    [[0, 2], [0, 1]],
    [[0, 1], [1, 1]],
    [[1, 1], [1, 0]],
    [[1, 0], [2, 0]],
    [[2, 0], [3, 0]],
    [[3, 0], [4, 0]],
  ];
  const play = (user: MultiplayerUser, move: number[][] | undefined): RoomSnapshot => {
    const current = service.getRoom(user, room.code);
    if (!move) return service.skipRound(user, room.code, current.round);
    return service.playMove(user, room.code, {
      round: current.round,
      anchorDieIndex: 0,
      anchor: { row: move[0][0], column: move[0][1] },
      destination: { row: move[1][0], column: move[1][1] },
      commandId: `00000000-0000-4000-8000-${String(++commandSequence).padStart(12, "0")}`,
    });
  };
  for (let round = 0; round < 7; round++) {
    const beforeSettlement = play(users[0], right[round]);
    if (round === 4) assert.equal(beforeSettlement.regionCounters.verde2, undefined);
    const settled = play(users[1], left[round - 1]);
    if (round < 4) {
      assert.equal(settled.regionCounters.verde2, undefined);
      assert.equal(settled.events.some((event) => event.region === "verde2"), false);
      assert.equal(settled.players[0].score, 0);
    } else {
      assert.equal(settled.regionCounters.verde2, 1);
      assert.equal(settled.players[0].score, 4);
    }
    if (round < 6) {
      assert.equal(settled.regionCounters.verde1, undefined);
      assert.equal(settled.players[1].score, 0);
    } else {
      assert.equal(settled.regionCounters.verde1, 1);
      assert.equal(settled.players[1].score, 4);
    }
    assert.equal(settled.roundSettled, true);
    service.sweep(settled.nextRoundAt!);
  }
});

test("shares the first region reward among players who complete it in the same round", () => {
  const players = users.slice(0, 4);
  const { service, code } = createMap4ScoringRoom(players);

  for (const move of map4BluePath) {
    for (const player of players) {
      performMap4RoundAction(service, player, code, move);
    }
  }

  const room = service.getRoom(players[0], code);
  assert.equal(room.round, 5);
  assert.equal(room.regionCounters.azul1, 1);
  assert.deepEqual(
    room.players.map((player) => player.score),
    [8, 8, 8, 8],
  );
  assert.ok(room.players.every((player) => !player.playedThisRound));
});

test("awards and announces zones only after everyone finishes the round", () => {
  let time = 0;
  let codeValue = 0;
  const service = new MultiplayerService(
    () => time,
    (max) => (max === 6 ? 0 : codeValue++ % max),
  );
  const players = users.slice(0, 3);
  const waiting = service.createRoom(players[0], 4);
  service.joinRoom(players[1], waiting.code);
  service.joinRoom(players[2], waiting.code);
  startAndConfigure(service, players[0], waiting.code, players, 4);
  for (const move of map4BluePath.slice(0, 3)) {
    for (const player of players) performMap4RoundAction(service, player, waiting.code, move);
  }
  const move = map4BluePath[3];
  const submit = (player: MultiplayerUser) => service.playMove(player, waiting.code, {
    round: 4,
    anchorDieIndex: 0,
    anchor: move.anchor,
    destination: move.destination,
    commandId: `00000000-0000-4000-8000-${String(++commandSequence).padStart(12, "0")}`,
  });
  let state = submit(players[0]);
  assert.equal(state.players[0].score, 0);
  assert.equal(state.regionCounters.azul1, undefined);
  assert.equal(state.events.filter((event) => event.region === "azul1").length, 0);
  state = submit(players[1]);
  assert.deepEqual(state.players.map((player) => player.score), [0, 0, 0]);
  assert.equal(state.roundSettled, false);
  state = service.skipRound(players[2], waiting.code, 4);
  assert.equal(state.round, 4);
  assert.equal(state.roundSettled, true);
  assert.deepEqual(state.players.map((player) => player.score), [8, 8, 0]);
  assert.equal(state.regionCounters.azul1, 1);
  assert.deepEqual(state.events.filter((event) => event.region === "azul1").map((event) => event.points), [8, 8]);
  assert.ok(state.nextRoundAt! >= time + 12_000);
  expectCode(() => service.skipRound(players[0], waiting.code, 4), "ROUND_ALREADY_COMPLETED");
  time = state.nextRoundAt! - 1;
  assert.equal(service.getRoom(players[0], waiting.code).round, 4);
  time++;
  state = service.getRoom(players[0], waiting.code);
  assert.equal(state.round, 5);
  assert.equal(state.roundSettled, false);
});

test("preserves a completed move if its player leaves before settlement", () => {
  const players = users.slice(0, 3);
  const { service, code } = createMap4ScoringRoom(players);
  for (const move of map4BluePath.slice(0, 3)) {
    for (const player of players) performMap4RoundAction(service, player, code, move);
  }
  const first = performMap4RoundAction(service, players[0], code, map4BluePath[3]);
  assert.equal(first.players[0].score, 0);
  const afterLeave = service.leaveRoom(players[0], code).room!;
  assert.equal(afterLeave.players[0].score, 0);
  assert.equal(afterLeave.regionCounters.azul1, undefined);
  service.skipRound(players[1], code, afterLeave.round);
  const settled = service.skipRound(players[2], code, afterLeave.round);
  assert.equal(settled.roundSettled, true);
  assert.equal(settled.players[0].score, 8);
  assert.equal(settled.players[0].forfeited, true);
  assert.equal(settled.regionCounters.azul1, 1);
});

test("settles pending zones before awarding an immediate last-player victory", () => {
  const players = users.slice(0, 2);
  const { service, code } = createMap4ScoringRoom(players);
  for (const move of map4BluePath.slice(0, 3)) {
    for (const player of players) performMap4RoundAction(service, player, code, move);
  }
  performMap4RoundAction(service, players[0], code, map4BluePath[3]);
  const finished = service.leaveRoom(players[0], code).room!;
  assert.equal(finished.phase, "finished");
  assert.deepEqual(finished.winners, [players[1].id]);
  assert.equal(finished.players[0].score, 8);
  assert.equal(finished.regionCounters.azul1, 1);
  assert.equal(finished.events.filter((event) => event.region === "azul1").length, 1);
});

test("keeps the second region reward available for the next completion round", () => {
  const players = users.slice(0, 3);
  const { service, code } = createMap4ScoringRoom(players);

  for (const move of map4BluePath.slice(0, 3)) {
    performMap4RoundAction(service, players[0], code, move);
    performMap4RoundAction(service, players[1], code, move);
    performMap4RoundAction(service, players[2], code, null);
  }
  performMap4RoundAction(service, players[0], code, map4BluePath[3]);
  performMap4RoundAction(service, players[1], code, map4BluePath[3]);
  performMap4RoundAction(service, players[2], code, map4BluePath[0]);

  assert.equal(service.getRoom(players[0], code).regionCounters.azul1, 1);
  assert.deepEqual(
    service.getRoom(players[0], code).players.map((player) => player.score),
    [8, 8, 0],
  );

  for (const move of map4BluePath.slice(1)) {
    performMap4RoundAction(service, players[0], code, null);
    performMap4RoundAction(service, players[1], code, null);
    performMap4RoundAction(service, players[2], code, move);
  }

  const room = service.getRoom(players[0], code);
  assert.equal(room.regionCounters.azul1, 2);
  assert.deepEqual(
    room.players.map((player) => player.score),
    [8, 8, 6],
  );
  const completions = room.events.filter((event) => event.region === "azul1");
  assert.deepEqual(completions.map((event) => event.points), [8, 8, 6]);
  assert.match(completions[0].message, /en rondas posteriores quedan hasta 6 puntos/i);
  assert.match(completions[2].message, /en rondas posteriores quedan hasta 4 puntos/i);

  for (let round = 0; round < 12; round++) {
    for (const player of players) {
      performMap4RoundAction(service, player, code, null);
    }
  }
  const afterManyEvents = service.getRoom(players[0], code);
  assert.deepEqual(
    afterManyEvents.events.filter((event) => event.region === "azul1").map((event) => event.id),
    completions.map((event) => event.id),
  );
  assert.ok(afterManyEvents.events.filter((event) => event.region === undefined).length <= 30);
});

test("notifies every later completion, including the third and an exhausted reward", () => {
  const players = users.slice(0, 4);
  const { service, code } = createMap4ScoringRoom(players);
  for (let round = 0; round < 7; round++) {
    for (const [index, player] of players.entries()) {
      const moveIndex = round - index;
      performMap4RoundAction(
        service,
        player,
        code,
        moveIndex >= 0 && moveIndex < map4BluePath.length ? map4BluePath[moveIndex] : null,
      );
    }
  }
  const completions = service.getRoom(players[0], code).events.filter(
    (event) => event.region === "azul1",
  );
  assert.deepEqual(completions.map((event) => event.points), [8, 6, 4, 0]);
  assert.match(completions[2].message, /ya no quedan recompensas para rondas posteriores/i);
  assert.match(completions[3].message, /0 puntos/);
});

test("keeps an abandoned player's completed-zone reward permanently claimed", () => {
  const players = users.slice(0, 3);
  const { service, code } = createMap4ScoringRoom(players);

  for (const move of map4BluePath) {
    performMap4RoundAction(service, players[0], code, move);
    performMap4RoundAction(service, players[1], code, null);
    performMap4RoundAction(service, players[2], code, null);
  }

  const beforeLeaving = service.getRoom(players[0], code);
  assert.equal(beforeLeaving.regionCounters.azul1, 1);
  assert.equal(
    beforeLeaving.players.find((player) => player.id === players[0].id)?.score,
    8,
  );

  const result = service.leaveRoom(players[0], code);
  assert.equal(result.room?.phase, "playing");
  assert.equal(result.room?.regionCounters.azul1, 1);
  assert.equal(
    result.room?.players.find((player) => player.id === players[0].id)?.forfeited,
    true,
  );
  assert.equal(
    result.room?.players.find((player) => player.id === players[1].id)?.score,
    0,
  );

  for (const move of map4BluePath) {
    performMap4RoundAction(service, players[1], code, move);
    performMap4RoundAction(service, players[2], code, null);
  }
  const afterCompletion = service.getRoom(players[1], code);
  assert.equal(afterCompletion.phase, "playing");
  assert.equal(afterCompletion.regionCounters.azul1, 2);
  assert.equal(
    afterCompletion.players.find((player) => player.id === players[0].id)?.score,
    8,
  );
  assert.equal(
    afterCompletion.players.find((player) => player.id === players[1].id)?.score,
    6,
  );
});

test("the last player wins immediately despite a lower score and retains all final boards", () => {
  const players = users.slice(0, 2);
  const { service, code } = createMap4ScoringRoom(players);
  for (const move of map4BluePath) {
    performMap4RoundAction(service, players[0], code, move);
    performMap4RoundAction(service, players[1], code, null);
  }
  const before = service.getRoom(players[1], code);
  assert.deepEqual(before.players.map((player) => player.score), [8, 0]);

  service.leaveRoom(players[0], code);
  const finished = service.getRoom(players[1], code);
  assert.equal(finished.phase, "finished");
  assert.equal(finished.finishReason, "last_player");
  assert.deepEqual(finished.winners, [players[1].id]);
  assert.deepEqual(finished.players.map((player) => player.score), [8, 0]);
  assert.deepEqual(finished.players.map((player) => player.board), before.players.map((player) => player.board));

  const newRoom = service.createRoom(players[0], 1);
  service.leaveRoom(players[0], code);
  expectCode(() => service.createRoom(players[0], 1), "ALREADY_IN_ROOM");
  assert.equal(service.getRoom(players[0], newRoom.code).phase, "waiting");
  const left = service.leaveRoom(players[1], code).room!;
  assert.equal(left.players.find((player) => player.id === players[1].id)?.forfeited, false);
});

test("creates private invite codes and enforces host, capacity, and membership rules", () => {
  const service = createService();
  const room = service.createRoom(users[0], 1);
  assert.match(room.code, /^[A-HJ-NP-Z2-9]{6}$/);
  expectCode(() => service.startRoom(users[0], room.code), "NOT_ENOUGH_PLAYERS");
  expectCode(() => service.joinRoom(users[0], room.code), "ALREADY_IN_ROOM");
  expectCode(() => service.startRoom(users[1], room.code), "ROOM_NOT_FOUND");

  for (const user of users.slice(1, 6)) service.joinRoom(user, room.code);
  expectCode(() => service.joinRoom(users[6], room.code), "ROOM_FULL");
  assert.equal(service.getRoom(users[0], room.code).players.length, 6);
});

test("requires every connected player, including the host, to be ready before starting", () => {
  const service = createService();
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);
  expectCode(() => service.startRoom(users[0], waiting.code), "PLAYERS_NOT_READY");
  service.setReady(users[1], waiting.code, true);
  expectCode(() => service.startRoom(users[0], waiting.code), "PLAYERS_NOT_READY");
  let room = service.setReady(users[0], waiting.code, true);
  assert.ok(room.players.every((player) => player.lobbyReady));
  room = service.setReady(users[1], waiting.code, false);
  assert.equal(room.players[1].lobbyReady, false);
  expectCode(() => service.startRoom(users[0], waiting.code), "PLAYERS_NOT_READY");
  service.setReady(users[1], waiting.code, true);
  room = service.startRoom(users[0], waiting.code);
  assert.equal(room.phase, "setup");
  assert.ok(room.players.every((player) => !player.ready));
  expectCode(() => service.setReady(users[0], waiting.code, false), "ROOM_ALREADY_STARTED");
});

test("only the host can expel or block waiting players and the third expulsion blocks reentry", () => {
  const service = createService();
  const room = service.createRoom(users[0], 1);
  service.joinRoom(users[1], room.code);
  service.setReady(users[1], room.code, true);
  expectCode(() => service.removeRoomPlayer(users[1], room.code, users[0].id, false), "HOST_ONLY");
  expectCode(() => service.removeRoomPlayer(users[0], room.code, users[0].id, false), "INVALID_TARGET");
  for (let count = 1; count <= 3; count++) {
    const updated = service.removeRoomPlayer(users[0], room.code, users[1].id, false);
    assert.equal(updated.players.length, 1);
    expectCode(() => service.getRoom(users[1], room.code), count < 3 ? "ROOM_KICKED" : "ROOM_BLOCKED");
    if (count < 3) {
      const rejoined = service.joinRoom(users[1], room.code);
      assert.equal(rejoined.players.find((player) => player.id === users[1].id)?.lobbyReady, false);
    }
  }
  expectCode(() => service.joinRoom(users[1], room.code), "ROOM_BLOCKED");
  const otherRoom = service.createRoom(users[1], 2);
  assert.notEqual(otherRoom.code, room.code);
  service.leaveRoom(users[1], otherRoom.code);
  service.joinRoom(users[2], room.code);
  service.removeRoomPlayer(users[0], room.code, users[2].id, true);
  expectCode(() => service.joinRoom(users[2], room.code), "ROOM_BLOCKED");
  expectCode(() => service.removeRoomPlayer(users[0], room.code, users[2].id, false), "PLAYER_NOT_FOUND");
  service.joinRoom(users[3], room.code);
  service.setReady(users[0], room.code, true);
  service.setReady(users[3], room.code, true);
  service.startRoom(users[0], room.code);
  expectCode(() => service.removeRoomPlayer(users[0], room.code, users[3].id, true), "ROOM_ALREADY_STARTED");
});

test("only the host starts and all four maps receive valid starting values", () => {
  for (const mapId of [1, 2, 3, 4]) {
    const service = createService();
    const host = users[mapId - 1];
    const guest = users[mapId];
    const waiting = service.createRoom(host, mapId);
    service.joinRoom(guest, waiting.code);
    if (mapId === 4) {
      expectCode(() => service.startRoom(guest, waiting.code), "HOST_ONLY");
    }

    const room = startAndConfigure(service, host, waiting.code, [host, guest], mapId);
    assert.equal(room.phase, "playing");
    assert.equal(room.scoreToWin, 26);
    const startingValues = room.board.flat().filter((value) => value !== null);
    assert.equal(startingValues.length, 6);
    assert.deepEqual([...startingValues].sort(), [1, 2, 3, 4, 5, 6]);
    assert.ok(room.dice?.every((die) => die >= 1 && die <= 6));
    if (mapId === 4) {
      assert.ok(room.board[0][4]! >= 4);
      assert.ok(room.board[6][1]! <= 3);
    }
  }
});

test("validates map-specific starting-cell rules without partially saving an invalid board", () => {
  const service = createService();
  const waiting = service.createRoom(users[0], 4);
  service.joinRoom(users[1], waiting.code);
  service.setReady(users[0], waiting.code, true);
  service.setReady(users[1], waiting.code, true);
  service.startRoom(users[0], waiting.code);

  expectCode(
    () => service.submitInitialBoard(users[0], waiting.code, [3, 1, 2, 5, 4, 6]),
    "INVALID_INITIAL_BOARD",
  );
  expectCode(
    () => service.submitInitialBoard(users[0], waiting.code, [4, 1, 2, 5, 3, 6]),
    "INVALID_INITIAL_BOARD",
  );
  const unchanged = service.getRoom(users[0], waiting.code);
  assert.equal(unchanged.players[0].ready, false);
  assert.ok(unchanged.board.flat().every((value) => value === null));

  service.submitInitialBoard(users[0], waiting.code, [4, 1, 2, 6, 5, 3]);
  const configured = service.submitInitialBoard(
    users[1],
    waiting.code,
    [4, 1, 2, 6, 5, 3],
  );
  assert.equal(configured.phase, "playing");
});

test("keeps player boards separate and advances shared dice after every player completes the round", () => {
  let dieValue = 0;
  const service = new MultiplayerService(
    () => 0,
    (max) => (max === 6 ? dieValue++ % max : 0),
  );
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);
  service.setReady(users[0], waiting.code, true);
  service.setReady(users[1], waiting.code, true);
  service.startRoom(users[0], waiting.code);
  service.submitInitialBoard(users[0], waiting.code, [1, 2, 3, 4, 5, 6]);
  const started = service.submitInitialBoard(
    users[1],
    waiting.code,
    [6, 5, 4, 3, 2, 1],
  );

  assert.deepEqual(started.dice, [1, 2]);
  assert.equal(started.round, 1);
  assert.ok(started.players.every((player) => !player.playedThisRound));
  const firstPlayerBoard = service.getRoom(users[0], waiting.code).board;
  const secondPlayerBoard = service.getRoom(users[1], waiting.code).board;
  assert.notDeepEqual(firstPlayerBoard, secondPlayerBoard);
  assert.deepEqual(started.players.find((player) => player.id === users[0].id)?.board, firstPlayerBoard);
  assert.deepEqual(started.players.find((player) => player.id === users[1].id)?.board, secondPlayerBoard);
  started.players[0].board![0][0] = 6;
  assert.deepEqual(service.getRoom(users[0], waiting.code).board, firstPlayerBoard);

  const afterFirstMove = makeFirstValidMove(
    service,
    users[0],
    service.getRoom(users[0], waiting.code),
  );
  assert.equal(afterFirstMove.round, 1);
  assert.deepEqual(afterFirstMove.dice, [1, 2]);
  assert.equal(
    afterFirstMove.players.find((player) => player.id === users[0].id)?.playedThisRound,
    true,
  );
  assert.equal(
    afterFirstMove.players.find((player) => player.id === users[1].id)?.playedThisRound,
    false,
  );
  assert.deepEqual(service.getRoom(users[1], waiting.code).dice, [1, 2]);

  const afterSecondMove = makeFirstValidMove(
    service,
    users[1],
    started,
  );
  assert.equal(afterSecondMove.round, 1);
  assert.equal(afterSecondMove.roundSettled, true);
  service.sweep(afterSecondMove.nextRoundAt!);
  const nextRound = service.getRoom(users[0], waiting.code);
  assert.equal(nextRound.round, 2);
  assert.deepEqual(nextRound.dice, [3, 4]);
  assert.deepEqual(service.getRoom(users[0], waiting.code).dice, [3, 4]);
  assert.ok(nextRound.players.every((player) => !player.playedThisRound));
  assert.notDeepEqual(
    service.getRoom(users[0], waiting.code).board,
    service.getRoom(users[1], waiting.code).board,
  );
});

test("validates round ownership, adjacency, duplicate actions and game rules", () => {
  const service = createService();
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);
  const room = startAndConfigure(service, users[0], waiting.code, users.slice(0, 2), 1);
  assert.equal(room.board.flat().filter((value) => value !== null).length, 6);

  expectCode(
    () => service.playMove(users[0], room.code, {
      round: room.round - 1,
      anchorDieIndex: 0,
      anchor: { row: 0, column: 0 },
      destination: { row: 0, column: 1 },
      commandId: "00000000-0000-4000-8000-000000000001",
    }),
    "STALE_ROUND",
  );
  expectCode(
    () => service.playMove(users[0], room.code, {
      round: room.round,
      anchorDieIndex: 0,
      anchor: { row: 0, column: 0 },
      destination: { row: 0, column: 1 },
      commandId: "00000000-0000-4000-8000-000000000002",
    }),
    "INVALID_MOVE",
  );

  const afterMove = makeFirstValidMove(service, users[0], room);
  assert.equal(afterMove.board.flat().filter((value) => value !== null).length, 7);
  assert.ok(afterMove.revision > room.revision);
  assert.equal(afterMove.round, room.round);
  expectCode(
    () => service.skipRound(users[0], room.code, room.round),
    "ROUND_ALREADY_COMPLETED",
  );
  expectCode(
    () => service.skipRound(users[1], room.code, room.round - 1),
    "STALE_ROUND",
  );
  const afterOtherPlayerSkips = service.skipRound(
    users[1],
    room.code,
    room.round,
  );
  assert.equal(afterOtherPlayerSkips.round, room.round);
  assert.equal(afterOtherPlayerSkips.roundSettled, true);
  service.sweep(afterOtherPlayerSkips.nextRoundAt!);
  assert.equal(service.getRoom(users[0], room.code).round, room.round + 1);
});

test("a host leaving before start dissolves the room for all invitees", () => {
  const service = createService();
  const room = service.createRoom(users[0], 2);
  service.joinRoom(users[1], room.code);

  assert.equal(service.leaveRoom(users[0], room.code).dissolved, true);
  expectCode(() => service.getRoom(users[1], room.code), "ROOM_DISSOLVED");
});

test("a host leaving during setup dissolves the room for all players", () => {
  const service = createService();
  const room = service.createRoom(users[0], 2);
  service.joinRoom(users[1], room.code);
  service.setReady(users[0], room.code, true);
  service.setReady(users[1], room.code, true);
  service.startRoom(users[0], room.code);

  const result = service.leaveRoom(users[0], room.code);

  assert.equal(result.dissolved, true);
  assert.match(result.message ?? "", /anfitrión abandonó/);
  expectCode(() => service.getRoom(users[1], room.code), "ROOM_DISSOLVED");
});

test("a non-host leaving setup closes a room that no longer has enough players", () => {
  const service = createService();
  const room = service.createRoom(users[0], 1);
  service.joinRoom(users[1], room.code);
  service.setReady(users[0], room.code, true);
  service.setReady(users[1], room.code, true);
  service.startRoom(users[0], room.code);

  const result = service.leaveRoom(users[1], room.code);

  assert.equal(result.dissolved, true);
  assert.match(result.message ?? "", /suficientes jugadores/);
  expectCode(() => service.getRoom(users[0], room.code), "ROOM_DISSOLVED");
});

test("a host or player leaving during a game is removed while the game continues", () => {
  const service = createService();
  const waiting = service.createRoom(users[0], 3);
  service.joinRoom(users[1], waiting.code);
  service.joinRoom(users[2], waiting.code);
  startAndConfigure(service, users[0], waiting.code, users.slice(0, 3), 3);

  const result = service.leaveRoom(users[0], waiting.code).room!;
  assert.equal(result.phase, "playing");
  assert.deepEqual(result.winners, []);
  assert.equal(result.players.find((player) => player.id === users[0].id)?.forfeited, true);
  assert.equal(result.players.filter((player) => !player.forfeited).length, 2);
  assert.equal(makeFirstValidMove(service, users[1], result).phase, "playing");
});

test("advances the round when the last player awaiting a move leaves and two players remain", () => {
  const service = createService();
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);
  service.joinRoom(users[2], waiting.code);
  const playing = startAndConfigure(service, users[0], waiting.code, users.slice(0, 3), 1);
  service.skipRound(users[0], waiting.code, playing.round);
  service.skipRound(users[1], waiting.code, playing.round);
  const afterLeave = service.leaveRoom(users[2], waiting.code).room!;
  assert.equal(afterLeave.phase, "playing");
  assert.equal(afterLeave.round, playing.round);
  assert.equal(afterLeave.roundSettled, true);
  service.sweep(afterLeave.nextRoundAt!);
  assert.equal(service.getRoom(users[0], waiting.code).round, playing.round + 1);
  assert.deepEqual(afterLeave.winners, []);
});

test("a host disconnecting awards the game to the remaining player", () => {
  let time = 0;
  let codeValue = 0;
  const service = new MultiplayerService(
    () => time,
    (max) => (max === 6 ? 0 : codeValue++ % max),
  );
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);

  time = 59_999;
  service.sweep();
  assert.equal(service.getRoom(users[1], waiting.code).phase, "waiting");

  time = 60_000;
  service.sweep();
  expectCode(() => service.getRoom(users[1], waiting.code), "ROOM_DISSOLVED");

  time = 100_000;
  const game = service.createRoom(users[0], 1);
  service.joinRoom(users[1], game.code);
  startAndConfigure(service, users[0], game.code, users.slice(0, 2), 1);
  time = 150_000;
  service.getRoom(users[1], game.code);
  time = 160_000;
  service.sweep();
  const state = service.getRoom(users[1], game.code);
  assert.equal(state.phase, "finished");
  assert.equal(state.finishReason, "last_player");
  assert.deepEqual(state.winners, [users[1].id]);
  assert.equal(state.players.find((player) => player.id === users[0].id)?.forfeited, true);
  assert.equal(state.players.find((player) => player.id === users[1].id)?.forfeited, false);
});

test("shows missed heartbeats and removes disconnected players after exactly 60 seconds", () => {
  let time = 0;
  const service = createService(() => time);
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);

  time = 6_001;
  const lobby = service.listLobby(users[0]);
  assert.deepEqual(lobby.activePlayers.map((player) => player.id), [users[0].id]);
  const state = service.getRoom(users[0], waiting.code);
  assert.equal(state.players.find((player) => player.id === users[1].id)?.connected, false);
  expectCode(() => service.startRoom(users[0], waiting.code), "PLAYER_RECONNECTING");
  assert.equal(service.getRoom(users[0], waiting.code).players.length, 2);

  time = 60_000;
  service.sweep();
  assert.equal(service.getRoom(users[0], waiting.code).players.length, 1);
});

test("lobby heartbeats do not keep a disconnected room player connected", () => {
  let time = 0;
  const service = createService(() => time);
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);
  startAndConfigure(service, users[0], waiting.code, users.slice(0, 2), 1);

  time = 30_000;
  service.getRoom(users[0], waiting.code);
  service.listLobby(users[1]);
  time = 60_000;
  service.getRoom(users[0], waiting.code);

  const state = service.getRoom(users[0], waiting.code);
  assert.equal(state.phase, "finished");
  assert.deepEqual(state.winners, [users[0].id]);
  assert.equal(
    state.players.find((player) => player.id === users[1].id)?.forfeited,
    true,
  );
});

test("a setup player is removed after 60 seconds and remaining players are informed", () => {
  let time = 0;
  const service = createService(() => time);
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);
  service.joinRoom(users[2], waiting.code);
  for (const player of users.slice(0, 3)) service.setReady(player, waiting.code, true);
  service.startRoom(users[0], waiting.code);
  service.submitInitialBoard(users[0], waiting.code, [1, 2, 3, 4, 5, 6]);

  time = 59_000;
  service.getRoom(users[0], waiting.code);
  service.getRoom(users[2], waiting.code);
  time = 60_000;
  const state = service.getRoom(users[0], waiting.code);

  assert.equal(state.phase, "setup");
  assert.equal(
    state.players.find((player) => player.id === users[1].id)?.forfeited,
    true,
  );
  assert.ok(
    state.events.some((event) =>
      event.message.includes("no se reconectó en 60 segundos"),
    ),
  );
});

test("holds the shared round until a disconnected player reconnects or forfeits", () => {
  let time = 0;
  let codeValue = 0;
  const service = new MultiplayerService(
    () => time,
    (max) => (max === 6 ? 0 : codeValue++ % max),
  );
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);
  const room = startAndConfigure(service, users[0], waiting.code, users.slice(0, 2), 1);
  const disconnectedPlayer = users[1];
  const connectedPlayer = users[0];

  time = 6_001;
  service.listLobby(connectedPlayer);
  const updated = service.getRoom(connectedPlayer, waiting.code);
  assert.equal(updated.phase, "playing");
  assert.equal(updated.round, room.round);
  assert.equal(updated.players.find((player) => player.id === disconnectedPlayer.id)?.connected, false);
  assert.ok(updated.dice);
  const afterConnectedPlayerMoves = makeFirstValidMove(
    service,
    connectedPlayer,
    updated,
  );
  assert.equal(afterConnectedPlayerMoves.round, room.round);
  assert.deepEqual(afterConnectedPlayerMoves.dice, room.dice);
  assert.equal(
    afterConnectedPlayerMoves.players.find((player) => player.id === disconnectedPlayer.id)?.playedThisRound,
    false,
  );
});

test("ends without winners only when every player disconnects", () => {
  let time = 0;
  const service = createService(() => time);
  const waiting = service.createRoom(users[0], 1);
  service.joinRoom(users[1], waiting.code);
  startAndConfigure(service, users[0], waiting.code, users.slice(0, 2), 1);

  time = 60_001;
  service.sweep();
  const finalState = service.getRoom(users[0], waiting.code);
  assert.equal(finalState.phase, "finished");
  assert.deepEqual(finalState.winners, []);
});

test("limits repeated invite-code guesses per authenticated account", () => {
  const service = createService();
  service.createRoom(users[0], 1);
  for (let attempt = 0; attempt < 10; attempt++) {
    expectCode(() => service.joinRoom(users[1], "ZZZZZZ"), "ROOM_NOT_FOUND");
  }
  expectCode(() => service.joinRoom(users[1], "ZZZZZZ"), "JOIN_RATE_LIMITED");
});

test("limits room creation bursts even when the host immediately dissolves rooms", () => {
  const service = createService();
  for (let attempt = 0; attempt < 3; attempt++) {
    const room = service.createRoom(users[0], 1);
    service.leaveRoom(users[0], room.code);
  }
  expectCode(() => service.createRoom(users[0], 1), "CREATE_RATE_LIMITED");
});
