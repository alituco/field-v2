import assert from "node:assert/strict";
import test from "node:test";
import { runSeasonZeroAction } from "../src/lib/season-zero-actions.ts";
import { exchange, lineupError, moved, place, rosterSnapshot, startingLineup, teamMoves, teamStats, unitFor } from "../src/lib/team-swaps.ts";

function game(size = 7) {
  const players = Array.from({ length: size * 2 }, (_, i) => ({
    id: String(i), bookingId: "booking-" + i, clanId: i < size ? "WHITE" : "BLACK",
    role: i % size === 0 ? "GK" : i % size <= 2 ? "DEF" : "ATT",
    isCheckedIn: i !== 1 && i !== 3, currentSr: 1000 + i, ratingAtTeamAssignment: 1200,
  }));
  return { players, capacity: 2 * size, minimumPlayers: 2, participationRulesVersion: "s0-configurable-v1",
    outfieldSlots: { DEF: 2, ATT: size - 3 } };
}

test("5v5 through 11v11 allow cross-position exchanges and retain booked roles", () => {
  for (let n = 5; n <= 11; n++) {
    const fixture = game(n);
    const original = startingLineup(fixture);
    const next = exchange(original, [original[1], original[n + 3]]);
    assert.equal(lineupError(next, fixture), null);
    assert.equal(teamStats(next, "WHITE").checkedIn, n - 1);
    assert.equal(teamStats(next, "BLACK").checkedIn, n - 1);
    assert.equal(teamStats(next, "WHITE").booked, n);
    assert.equal(teamStats(next, "BLACK").booked, n);
    assert.deepEqual(rosterSnapshot(next), rosterSnapshot(original));
    assert.equal(next[1].player.role, "DEF");
    assert.equal(next[n + 3].player.role, "ATT");
    assert.deepEqual(teamMoves(next, new Set(["1", String(n + 3)])), [
      { profile_id: "1", to_team: "BLACK", consented: false },
      { profile_id: String(n + 3), to_team: "WHITE", consented: true },
    ]);
    assert.deepEqual(moved(exchange(next, [next[1], next[n + 3]])), []);
  }
});

test("averages exclude absentees, fall back to assigned SR, and never invent ratings or check-ins", () => {
  const fixture = game();
  const line = startingLineup(fixture);
  assert.deepEqual(teamStats(line, "WHITE"), { checkedIn: 5, booked: 7, average: 1003 });
  line[0].player.currentSr = null;
  assert.equal(teamStats(line, "WHITE").average, 1043);
  line[0].player.ratingAtTeamAssignment = null;
  assert.equal(teamStats(line, "WHITE").average, null);
  assert.equal(teamStats(line.map(p => ({ ...p, present: false })), "WHITE").average, null);
  delete line[1].player.bookingId;
  assert.equal(rosterSnapshot(line), null);
  const missing = startingLineup(game());
  missing[2].present = undefined;
  assert.equal(rosterSnapshot(missing), null);
});

test("a real vacancy allows a move, a no-show does not, and goalkeepers retain their slots", () => {
  const fixture = game();
  const line = startingLineup(fixture);
  assert.match(lineupError(place(line, [line[8]], "WHITE"), fixture), /full/);
  assert.match(lineupError(exchange(line, [line[0], line[9]]), fixture), /keeper|outfield/);
  assert.equal(lineupError(exchange(line, [line[0], line[7]]), fixture), null);
  const noKeeper = line.slice(1);
  assert.match(lineupError(place(noKeeper, [line[8]], "WHITE"), fixture), /outfield/);
  assert.match(lineupError(place(noKeeper, [line[7]], "WHITE"), fixture), /Keepers/);
  const vacancy = line.filter(p => p !== line[2]);
  assert.equal(lineupError(place(vacancy, [line[10]], "WHITE"), fixture), null);
});

test("party units and unassigned positions are preserved without imposing DEF/ATT limits on repairs", () => {
  const fixture = game();
  fixture.players[1].partyId = fixture.players[2].partyId = "a";
  const line = startingLineup(fixture);
  assert.match(lineupError(exchange(line, [line[1], line[8]]), fixture), /party/);
  const pair = unitFor(line, line[1]);
  assert.equal(pair.length, 2);
  assert.equal(lineupError(exchange(line, [...pair, line[10], line[11]]), fixture), null);
  const fresh = game();
  fresh.players[2].clanId = fresh.players[12].clanId = "UNASSIGNED";
  const slots = startingLineup(fresh);
  assert.match(lineupError(slots, fresh), /unassigned/);
  const wrong = place(place(slots, [slots[2]], "BLACK"), [slots[12]], "WHITE");
  assert.match(lineupError(wrong, fresh), /no slot/);
  assert.equal(lineupError(exchange(wrong, [wrong[4], wrong[9]]), fresh), null);
  fresh.players[1].clanId = "BLACK";
  fresh.players[10].clanId = "WHITE";
  const retained = startingLineup(fresh);
  assert.equal(lineupError(place(place(retained, [retained[2]], "WHITE"), [retained[12]], "BLACK"), fresh), null);
});

test("reviewed moves always use the roster-checked RPC and reject incomplete snapshots before writing", async () => {
  const original = startingLineup(game());
  const next = exchange(original, [original[1], original[11]]);
  const body = { action: "rebalance", requestId: "repeat", reason: "Balance teams",
    moves: teamMoves(next, new Set(["11"])), expectedRoster: rosterSnapshot(original) };
  let writes = 0;
  const db = { rpc: async (method, args) => {
    writes++;
    assert.equal(method, "referee_swap_season_zero_match");
    assert.equal(args.actor_referee_id, "ref");
    assert.equal(args.request_id_to_use, "repeat");
    assert.deepEqual(args.expected_roster, rosterSnapshot(original));
    assert.deepEqual(args.moves_input, body.moves);
    return { data: { game_id: "game", action: "REBALANCE" }, error: null };
  } };
  for (const invalid of [null, {}, [], { player: { checked_in: 1 } }]) {
    await assert.rejects(runSeasonZeroAction(db, "ref", "game", { ...body, expectedRoster: invalid }), /Refresh/);
  }
  assert.equal(writes, 0);
  await runSeasonZeroAction(db, "ref", "game", body);
  assert.equal(writes, 1);
});
