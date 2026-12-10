// One-off (Node only): adds mil-days (military factories owned x days, TimelineBuilder.milDaysBy) as
// the 4th number of every IC score date in games/games.json, worked out from the already-baked
// games/<id>.json.gz, so the old games don't need re-baking from their saves. New bakes add it
// themselves (bake-game.js). Safe to run again: dates that already have it are left alone.
//   node add-mil-days.js
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const TimelineBuilder = require("./timeline-builder.js");

const listPath = path.join(__dirname, "games", "games.json");
const list = JSON.parse(fs.readFileSync(listPath, "utf8"));
let added = 0;
for (const g of list) {
	if (!g.ic) continue;
	const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, "games", `${g.id}.json.gz`))));
	const sorted = TimelineBuilder.icUsableSaves([...payload.saves].sort((a, b) => a.dateSortKey - b.dateSortKey));
	for (const [tag, entry] of Object.entries(g.ic)) {
		for (const [d, v] of Object.entries(entry.at)) {
			if (v.length >= 4) continue;
			v[3] = Math.round(TimelineBuilder.milDaysBy(sorted, tag, d));
			added++;
		}
	}
	console.log(`${g.id}: done`);
}
fs.writeFileSync(listPath, JSON.stringify(list, null, "\t") + "\n");
console.log(`${added} IC score dates got mil-days -> games/games.json`);
