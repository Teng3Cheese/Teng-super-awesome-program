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
const gz = zlib.gzipSync(JSON.stringify(payload), { level: 9 });
const outDir = path.join(__dirname, "games");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${id}.json.gz`), gz);

const listPath = path.join(outDir, "games.json");
const list = fs.existsSync(listPath) ? JSON.parse(fs.readFileSync(listPath, "utf8")) : [];
const old = list.find((g) => g.id === id);
const entry = {
	id,
	title: process.argv[3] || (old && old.title) || folderName.replace(/^[0-9]{4}-(?=[0-9]{2}-[0-9]{2}$)/, ""), // 2026-07-25 -> 07-25
	saves: saves.length,
	from: saves[0].date,
	to: saves[saves.length - 1].date,
	played: Math.round(Math.min(...saves.map((s) => s.fileLastModified))),
	bakedAt: Date.now(),
};
const next = [...list.filter((g) => g.id !== id), entry].sort((a, b) => b.played - a.played);
fs.writeFileSync(listPath, JSON.stringify(next, null, "\t") + "\n");
console.log(`${entry.title}: ${saves.length} saves, ${entry.from} -> ${entry.to}, ${(gz.length / 1e6).toFixed(2)}MB -> games/${id}.json.gz`);
