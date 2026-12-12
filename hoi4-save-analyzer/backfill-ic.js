// Works out every baked game's "ic" numbers again from its own games/<id>.json.gz (the parsed saves
// are in there, so the original .hoi4 files aren't needed), on every compared date: the usual ones,
// every game's hole and every game's "5 months before the end". Use it when the numbers kept per
// date change (e.g. civs and mils were added), instead of baking every game again.
//
//   node backfill-ic.js [output file]
//
// Writes to the output file (default games/games.backfilled.json) and leaves games.json alone, so
// it can be checked first. Pass games/games.json to write over it. Games marked "noIc" are skipped.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const TimelineBuilder = require("./timeline-builder.js");
const { icSummary, comparedDates } = require("./ic-summary.js");

const gamesDir = path.join(__dirname, "games");
const listPath = path.join(gamesDir, "games.json");
const outPath = path.resolve(process.argv[2] || path.join(gamesDir, "games.backfilled.json"));
const list = JSON.parse(fs.readFileSync(listPath, "utf8"));
const loadSorted = (g) => {
	const p = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(gamesDir, `${g.id}.json.gz`))));
	return { p, sorted: TimelineBuilder.icUsableSaves([...p.saves].sort((a, b) => a.dateSortKey - b.dateSortKey)) };
};
// First pass: each collapsed country's month before ("before"), so every game gets numbers on those dates too.
for (const g of list) {
	if (!g.ic) continue;
	const { sorted } = loadSorted(g);
	for (const [tag, e] of Object.entries(g.ic)) {
		const b = TimelineBuilder.icBeforeCollapse(sorted, tag);
		if (b) e.before = b; else delete e.before;
	}
}
const dates = comparedDates(list);
console.log(`Compared dates: ${dates.join(", ")}`);

for (const g of list) {
	if (!g.ic) { console.log(`${g.id}: no IC comparison (noIc), skipped`); continue; }
	const { p, sorted } = loadSorted(g);
	const fresh = icSummary(sorted, p.focusTrees || {}, dates);
	// The first four numbers (IC and mil-days) must come out as before: same saves, same sums.
	for (const [tag, e] of Object.entries(g.ic)) {
		for (const [d, v] of Object.entries(e.at)) {
			const now = fresh[tag] && fresh[tag].at[d];
			if (!now || v.some((x, i) => x !== now[i])) console.log(`  WARNING ${g.id} ${tag} ${d}: was ${JSON.stringify(v)}, now ${JSON.stringify(now)}`);
		}
	}
	g.ic = fresh;
	console.log(`${g.id}: ${Object.keys(fresh).length} countries`);
}
fs.writeFileSync(outPath, JSON.stringify(list, null, "\t") + "\n");
console.log(`Wrote ${outPath}`);
