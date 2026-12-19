import type { Player, RefereeFixture } from "./types.ts";
import { soloGameReadiness } from "./solo-game-readiness.ts";

export const teams = ["WHITE", "BLACK"] as const;
export type Side = typeof teams[number];
export const teamName = (side: Side | null) => side === "WHITE" ? "White" : side === "BLACK" ? "Black" : "Unassigned";
export const opposite = (side: Side) => side === "WHITE" ? "BLACK" : "WHITE";
export const assigned = (player: Player) => player.clanId === "WHITE" || player.clanId === "BLACK" ? player.clanId : null;

export type Slot = {
  player: Player;
  side: Side | null;
  present: boolean | undefined;
};
export type Lineup = Slot[];

export function startingLineup(fixture: RefereeFixture): Lineup {
  const presence = new Map(fixture.reliabilityContext?.players.map(row => [row.profileId, row.isCheckedIn]));
  return fixture.players.map(player => ({
    player, side: assigned(player), present: player.isCheckedIn ?? presence.get(player.id),
  }));
}

export function rosterSnapshot(line: Lineup) {
  if (line.some(slot => !slot.player.bookingId || typeof slot.present !== "boolean")) return null;
  return Object.fromEntries(line.map(({player, present}) => [player.id, {
    booking_id: player.bookingId, team: assigned(player), role: player.role, checked_in: present,
  }]));
}

export function teamStats(line: Lineup, side: Side) {
  const booked = line.filter(p => p.side === side);
  const here = booked.filter(p => p.present);
  const sr = here.map(({player}) => player.currentSr ?? player.ratingAtTeamAssignment);
  // An unknown rating isn't a zero. Don't display a partial team average.
  const average = sr.length && sr.every(value => typeof value === "number" && Number.isFinite(value))
    ? Math.round(sr.reduce<number>((sum, value) => sum + Number(value), 0) / sr.length) : null;
  return { booked: booked.length, checkedIn: here.length, average };
}

export function sameUnit(a: Slot, b: Slot) {
  return a.player.id === b.player.id || Boolean(a.player.partyId && a.player.partyId === b.player.partyId);
}

export function unitFor(line: Lineup, slot: Slot) {
  // A newly accepted party may span two previously assigned sides. Move
  // its teammates from the selected side together to repair the split.
  return line.filter(p => p.side === slot.side && sameUnit(p, slot));
}

export function lineupError(line: Lineup, fixture: RefereeFixture, complete = true) {
  const rules = soloGameReadiness(fixture, line.length);
  const unassigned = line.filter(p => !p.side).length;
  if (complete && unassigned) return "Choose a team for every unassigned player.";
  const minimum = rules.configurable ? 1 : 5;
  for (const side of teams) {
    const members = line.filter(slot => slot.side === side);
    if (members.length > rules.capacity / 2) return teamName(side) + " is full. Swap with a player on that team.";
    if (members.length + unassigned < minimum) return teamName(side) + " needs at least " + minimum + (minimum === 1 ? " booking." : " bookings.");
    if (members.filter(p => p.player.role === "GK").length > 1) return teamName(side) + " already has a goalkeeper. Swap keepers instead.";
    if (members.filter(p => p.player.role !== "GK").length >= rules.capacity / 2) return teamName(side) + " has no free outfield slots.";
    if (complete) {
      const split = members.find(p => p.player.partyId && line.some(q => sameUnit(p, q) && q.side === opposite(side)));
      if (split) {
        const names = line.filter(q => sameUnit(q, split)).map(q => q.player.displayName).join(", ");
        return "Keep these party members together (" + names + ").";
      }
    }
  }
  const transfers = line.filter(p => assigned(p.player) && p.side !== assigned(p.player));
  if (transfers.filter(p => p.player.role === "GK").length === 1) return "Keepers can only swap with each other.";
  // Filling new bookings alone preserves the formation. Existing manual
  // splits must remain fillable, including after a cancellation.
  if (complete && fixture.outfieldSlots && transfers.every(p => p.player.role === "GK")) {
    const limits = fixture.outfieldSlots;
    const over = (side: Side, original: boolean) => (["DEF", "ATT"] as const).some(role =>
      line.filter(p => (original ? assigned(p.player) : p.side) === side && p.player.role === role).length > limits[role]);
    const overflow = teams.find(side => over(side, false));
    if (overflow && !teams.some(side => over(side, true))) {
      return teamName(overflow) + " has no slot for that position. Undo the placement or swap an outfielder.";
    }
  }
  return null;
}

// Never edit the original booking, its position or check-in. Only the final
// team changes are sent to the server, even after several overlapping swaps.
export function place(line: Lineup, unit: Lineup, side: Side): Lineup {
  return line.map(p => unit.includes(p) ? { ...p, side } : p);
}

export function exchange(line: Lineup, selection: Lineup): Lineup {
  return line.map(p => p.side && selection.includes(p) ? { ...p, side: opposite(p.side) } : p);
}

export const moved = (line: Lineup) => line.filter(p => p.side && assigned(p.player) !== p.side);
export const requiresAgreement = (slot: Slot) => Boolean(slot.present && assigned(slot.player));

export function teamMoves(line: Lineup, agreed: ReadonlySet<string>) {
  return moved(line).map(p => ({
    profile_id: p.player.id,
    to_team: p.side!,
    consented: requiresAgreement(p) && agreed.has(p.player.id),
  }));
}

export function reviewLabel(changes: Lineup) {
  const white = changes.filter(p => p.side === "WHITE").length;
  const swaps = white === changes.length - white && changes.every(p => assigned(p.player)) ? white : 0;
  if (swaps) return "Review " + swaps + (swaps === 1 ? " swap" : " swaps");
  return changes.length ? "Review " + changes.length + (changes.length === 1 ? " move" : " moves") : "Review swaps";
}
