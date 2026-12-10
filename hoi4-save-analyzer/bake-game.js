// Turns a folder of .hoi4 saves into one small file the website can offer in its "pick a game"
// list, so visitors never need the saves themselves.
//
//   node bake-game.js "D:/Hoi4 saves/711" ["Name shown on the site"]
//
// Writes games/<id>.json.gz (same contents as "Save analysis", gzipped) and updates
// games/games.json, the list the page reads (a static site can't list a folder by itself).
// Running it again on the same folder replaces that game. Keep the original saves: if the parser
// ever starts reading something new, games have to be re-baked from them.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const HOI4Parser = require("./parser.js");
const TimelineBuilder = require("./timeline-builder.js");
const { modDataForGame } = require("./game-trees.js");

const folder = process.argv[2];
if (!folder) {
	console.error('Usage: node bake-game.js "<folder of saves>" ["Name shown on the site"]');
	process.exit(1);
}
const folderName = path.basename(path.resolve(folder));
const id = folderName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
if (!id) {
	console.error(`Can't make a file name out of "${folderName}".`);
	process.exit(1);
}

const isSave = (f) => f.toLowerCase().endsWith(".hoi4");
// Binary saves can't be read; if they've been melted, the readable copies are in <folder>/melted.
const melted = path.join(folder, "melted");
const dir = fs.existsSync(melted) && fs.readdirSync(melted).some(isSave) ? melted : folder;
const files = fs.readdirSync(dir).filter(isSave).map((name) => {
	const full = path.join(dir, name);
	const st = fs.statSync(full);
	// Melting rewrites the file, so take the real-world date from the original when it exists.
	const original = path.join(folder, name);
	const mtime = dir === melted && fs.existsSync(original) ? fs.statSync(original).mtimeMs : st.mtimeMs;
	return { name, full, size: st.size, mtime };
});

const saves = [];
const skipped = [];
let roster = null;
const bySize = [...files].sort((a, b) => b.size - a.size); // rosters come from the largest usable save
bySize.forEach((file, i) => {
	if (process.stdout.isTTY) process.stdout.write(`\r${i + 1} / ${files.length}  `);
	try {
		const text = fs.readFileSync(file.full, "utf8");
		if (text.startsWith("HOI4bin")) throw new Error("binary save");
		const save = HOI4Parser.parseSave(text);
		if (!save.date) throw new Error("no date in save");
		if (new Set(Object.values(save.playerCountries || {}).flat()).size <= 1) throw new Error("not a multiplayer save");
		save.fileLastModified = file.mtime;
		save.fileName = file.name;
		if (!roster) roster = { advisors: HOI4Parser.extractAdvisorRoster(text), equipment: HOI4Parser.extractEquipmentRoster(text) };
		saves.push(save);
	} catch (err) {
		skipped.push(`${file.name}: ${err.message}`);
	}
});
if (process.stdout.isTTY) process.stdout.write("\r");
for (const s of skipped) console.log("skipped", s);
if (!saves.length) {
	console.error("No usable saves found, nothing written.");
	process.exit(1);
}
saves.sort((a, b) => a.dateSortKey - b.dateSortKey || a.fileLastModified - b.fileLastModified);

const games = {};
for (const s of saves) (games[s.gameUniqueId] ??= []).push(s.fileName);
// A stray save or two from another game (e.g. a lobby that got restarted) is left out.
const biggest = Math.max(...Object.values(games).map((n) => n.length));
for (const [g, names] of Object.entries(games)) {
	if (names.length > 3 || names.length === biggest) continue;
	console.log(`skipped ${names.join(", ")}: from a different game`);
	for (let k = saves.length - 1; k >= 0; k--) if (saves[k].gameUniqueId === g) saves.splice(k, 1);
	delete games[g];
}
if (Object.keys(games).length > 1) {
	console.log("WARNING: saves from several different games in this folder:");
	for (const [g, names] of Object.entries(games)) console.log(`  ${g}: ${names.length} save(s), e.g. ${names.slice(0, 3).join(", ")}`);
}

const listPath = path.join(__dirname, "games", "games.json");
const list = fs.existsSync(listPath) ? JSON.parse(fs.readFileSync(listPath, "utf8")) : [];
const old = list.find((g) => g.id === id);

// A player's name stays on a country in every save even when the AI is running it (they dropped
// or never really loaded in), so it can't be told from the player list. Countries marked by hand
// as AI-run ("ai": ["USA"] on the game in games.json) lose the name: no player, no IC score.
const aiTags = (old && old.ai) || [];
for (const s of saves) for (const tag of aiTags) if (s.playerCountries) delete s.playerCountries[tag];
// Spotting one: by Jan 1937 a real player has made a division template of their own. The AI only
// adds its own "Infantry 1936 B" style ones and leaves the starting divisions alone.
{
	const AI_TEMPLATE = / 19\d\d [A-Z]$/;
	const first = saves[0], s37 = saves.find((s) => s.dateSortKey >= HOI4Parser.dateSortKey("1937.1.1.1"));
	const divs = (ts) => ts.reduce((n, t) => n + (t.count || 0), 0);
	for (const [tag, names] of Object.entries((s37 && s37.playerCountries) || {})) {
		const a = first.countries[tag], b = s37.countries[tag];
		if (!a || !b) continue;
		const t0 = a.armyTemplates || [], t1 = b.armyTemplates || [];
		const ownTemplate = t1.some((t) => !AI_TEMPLATE.test(t.name) && !t0.some((x) => x.name === t.name));
		if (ownTemplate || divs(t1) < divs(t0) || t1.filter((t) => AI_TEMPLATE.test(t.name)).length < 3) continue;
		console.log(`WARNING: ${tag} (${names.join(", ")}) looks AI-run: no division template of their own by ${s37.date}, starting army untouched, only AI-made templates. If so, add "ai": ["${tag}"] to this game in games/games.json and bake again.`);
	}
}

const payload = {
	version: 3, savedAt: new Date().toISOString(), saves,
	advisorRoster: [...roster.advisors.entries()], equipmentRoster: [...roster.equipment.entries()],
};
try {
	const { focusTrees, mioTraits, missing } = modDataForGame(saves);
	payload.focusTrees = focusTrees;
	payload.mioTraits = mioTraits;
	if (missing.length) console.log("WARNING: not found in any mod version from around that day:", missing.join(", "));
} catch (err) {
	console.log("WARNING: couldn't get the focus trees and MIOs from that day, the site will use the current ones:", err.message);
}
// IC score of each player country at the compared dates, [total, military, dockyards], so the page
// can mark the best and worst game for each country. USA and Romania got new focus trees partway
// through the campaign; games on the old tree are marked "pre" and left out of that.
const REWORKED = new Set(["USA", "ROM"]);
function icSummary(sorted, trees, dates = TimelineBuilder.IC_SCORE_DATES) {
	const out = {};
	const players = new Set(sorted.flatMap((s) => Object.keys(s.playerCountries || {})));
	for (const tag of players) {
		const lastKey = sorted[sorted.length - 1].dateSortKey;
		const at = {};
		for (const d of dates) {
			if (HOI4Parser.dateSortKey(d) <= lastKey && TimelineBuilder.icProducingAt(sorted, tag, d)) at[d] = [...TimelineBuilder.icSplitBy(sorted, tag, d), TimelineBuilder.milDaysBy(sorted, tag, d)].map(Math.round); // [total, mil, dock, mil-days]
		}
		const entry = { at };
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

const gz = zlib.gzipSync(JSON.stringify(payload), { level: 9 });
const outDir = path.join(__dirname, "games");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${id}.json.gz`), gz);

// Saves missing partway (the host lost them): IC stops at the last save before the hole, and that
// date gets a % against every other game on the same date (worked out for them further down).
const usableIc = TimelineBuilder.icUsableSaves(saves);
const hole = usableIc.length < saves.length ? usableIc[usableIc.length - 1].date : null;
const icDates = [...new Set([...TimelineBuilder.IC_SCORE_DATES, ...list.filter((g) => g.hole && g.id !== id).map((g) => g.hole), ...(hole ? [hole] : [])])];

const entry = {
	id,
	date: (old && old.date) || folderName.replace(/^[0-9]{4}-(?=[0-9]{2}-[0-9]{2}$)/, ""),
	title: process.argv[3] || (old && old.title) || folderName.replace(/^[0-9]{4}-(?=[0-9]{2}-[0-9]{2}$)/, ""), // 2026-07-25 -> 07-25
	saves: saves.length,
	from: saves[0].date,
	to: saves[saves.length - 1].date,
	played: Math.round(Math.min(...saves.map((s) => s.fileLastModified))),
	ic: icSummary(usableIc, payload.focusTrees || {}, icDates),
	bakedAt: Date.now(),
};
// Hand-picked tab stars and skulls (edited in games.json) survive a re-bake.
if (old && old.marks) entry.marks = old.marks;
if (old && old.ai) entry.ai = old.ai;
// "noIc": true (by hand in games.json) keeps a game out of the IC comparison: no %, no ★/💀, and it
// doesn't count toward other games' averages. For games from a different balance (2025: IC inflation).
if (old && old.noIc) { entry.noIc = true; delete entry.ic; }
// The other games' IC on the hole's date, from their baked files (they only store the usual dates).
if (hole) {
	entry.hole = hole;
	for (const g of list) {
		if (g.id === id || !g.ic || Object.values(g.ic).some((e) => hole in e.at)) continue;
		const p = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(outDir, `${g.id}.json.gz`))));
		const add = icSummary(TimelineBuilder.icUsableSaves([...p.saves].sort((a, b) => a.dateSortKey - b.dateSortKey)), p.focusTrees || {}, [hole]);
		for (const [tag, e] of Object.entries(g.ic)) {
			if (!add[tag] || !(hole in add[tag].at)) continue;
			e.at[hole] = add[tag].at[hole];
			if (add[tag].collapsed) e.collapsed = [...(e.collapsed || []), ...add[tag].collapsed];
		}
	}
}
const next = [...list.filter((g) => g.id !== id), entry].sort((a, b) => b.played - a.played);
fs.writeFileSync(listPath, JSON.stringify(next, null, "\t") + "\n");
console.log(`${entry.title}: ${saves.length} saves, ${entry.from} -> ${entry.to}, ${(gz.length / 1e6).toFixed(2)}MB -> games/${id}.json.gz`);
