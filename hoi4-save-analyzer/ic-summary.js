// The IC comparison numbers kept per game in games/games.json ("ic"), shared by bake-game.js and
// backfill-ic.js. For each player country, at each compared date: TimelineBuilder.scoreRowAt's
// [total, military, dockyards, mil-days, civs, mils], so the page can show a % against the
// country's other games and mark its best and worst game.
const HOI4Parser = require("./parser.js");
const TimelineBuilder = require("./timeline-builder.js");

// USA and Romania got new focus trees partway through the campaign; games on the old tree are
// marked "pre" and only compared with each other.
const REWORKED = new Set(["USA", "ROM"]);

function icSummary(sorted, trees, dates = TimelineBuilder.IC_SCORE_DATES) {
	const out = {};
	const players = new Set(sorted.flatMap((s) => Object.keys(s.playerCountries || {})));
	for (const tag of players) {
		const lastKey = sorted[sorted.length - 1].dateSortKey;
		const at = {};
		// The month before it collapsed (if it did): kept here, and every other game gets its numbers
		// on that date too (comparedDates), so it can be put against them.
		const before = TimelineBuilder.icBeforeCollapse(sorted, tag);
		for (const d of before && !dates.includes(before) ? [...dates, before] : dates) {
			if (HOI4Parser.dateSortKey(d) <= lastKey && TimelineBuilder.icProducingAt(sorted, tag, d)) at[d] = TimelineBuilder.scoreRowAt(sorted, tag, d);
		}
		const entry = { at };
		if (before) entry.before = before;
		// Dates where it had lost most of its industry: the number is shown, but not compared.
		const collapsed = Object.keys(at).filter((d) => TimelineBuilder.icCollapsedAt(sorted, tag, d));
		if (collapsed.length) entry.collapsed = collapsed;
		if (REWORKED.has(tag)) {
			const lastSeen = [...sorted].reverse().find((s) => s.countries[tag]);
			const tree = trees[lastSeen && lastSeen.countries[tag].focusTreeId];
			// The old trees borrow a few TPMP_ focuses too, so go by most of the tree being the reworked one.
			entry.era = tree && tree.focuses.filter((f) => f.id.startsWith(`TPMP_${tag}_`)).length > tree.focuses.length / 2 ? "post" : "pre";
		}
		out[tag] = entry;
	}
	// Nobody on Bulgaria by Sep 1939 (no player, or not producing): Romania annexed it. That Romania
	// is a different beast, so it's only compared with other such games and can't get stars.
	if (out.ROM && out.ROM.at["1939.9.1.1"] && !(out.BUL && out.BUL.at["1939.9.1.1"])) out.ROM.annex = "BUL";
	return out;
}

// Every date some game wants compared: the usual ones, each game's last save before missing saves
// ("hole"), each game's "5 months before the end" and each collapsed country's month before ("before"). Each game keeps its numbers on all of them
// (where it lasted that long), so any game's odd date can be put against the rest.
function comparedDates(list) {
	const withIc = list.filter((g) => g.ic);
	return [...new Set([
		...TimelineBuilder.IC_SCORE_DATES,
		...withIc.filter((g) => g.hole).map((g) => g.hole),
		...withIc.filter((g) => g.to).map((g) => TimelineBuilder.icEndDate(g.to)),
		...withIc.flatMap((g) => Object.values(g.ic).map((e) => e.before).filter(Boolean)),
	])];
}

module.exports = { icSummary, comparedDates, REWORKED };
