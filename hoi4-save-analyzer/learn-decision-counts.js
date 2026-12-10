// Build-time tool (Node only): learns from the baked games how the save counts each timed decision.
// The save's count for a decision (decision_status > random_item) goes up when it's taken, and for
// most decisions that run for a while (days_remove) it goes up AGAIN when they end, but not for all
// (Improved Worker Conditions, War Bonds, the war propaganda ones...), and nothing in the decision
// files tells them apart. So: every time a running decision ended between two saves, did the count
// go up? Writes decision-counts.json: { decision id: true (counted again when it ends) | false }.
// extract-decisions.js reads it. Re-run after baking new games: node learn-decision-counts.js
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const dir = path.join(__dirname, "games");
const stat = {}; // id -> { ends, up }
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json.gz"))) {
	const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, file))));
	const saves = [...payload.saves].sort((a, b) => a.dateSortKey - b.dateSortKey);
	const find = (c, id, kind) => (c.decisions || []).find((d) => d.decision === id && d.kind === kind);
	for (let i = 1; i < saves.length; i++) {
		for (const [tag, before] of Object.entries(saves[i - 1].countries)) {
			const after = saves[i].countries[tag];
			if (!after) continue;
			for (const d of before.decisions || []) {
				if (d.kind !== "decision_to_remove" || find(after, d.decision, "decision_to_remove")) continue; // not one that just ended
				const was = (find(before, d.decision, "random_item") || {}).count || 0;
				const now = (find(after, d.decision, "random_item") || {}).count || 0;
				const s = (stat[d.decision] = stat[d.decision] || { ends: 0, up: 0 });
				s.ends++;
				if (now > was) s.up++;
			}
		}
	}
}
const out = Object.fromEntries(Object.entries(stat).sort().map(([id, s]) => [id, s.up / s.ends > 0.5]));
fs.writeFileSync(path.join(__dirname, "decision-counts.json"), JSON.stringify(out, null, 1));
const twice = Object.values(out).filter(Boolean).length;
console.log(`${Object.keys(out).length} timed decisions seen ending: ${twice} counted again when they end, ${Object.keys(out).length - twice} not -> decision-counts.json`);
