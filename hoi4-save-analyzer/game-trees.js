// The mod's focus trees change between games, so each baked game carries the trees as they were
// on the day it was played, taken from the mod's own git history (read-only; the mod folder
// isn't touched). bake-game.js does this automatically. To redo it for every baked game:
//   node game-trees.js ["<mod folder>" "<base game folder>"]
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");
const HOI4Parser = require("./parser.js");
const TimelineBuilder = require("./timeline-builder.js");

const MOD_SUBDIR = "Paradox Interactive/Hearts of Iron IV/mod/TPMP";
const DEFAULT_MOD = [path.join(os.homedir(), "OneDrive/Documents", MOD_SUBDIR), path.join(os.homedir(), "Documents", MOD_SUBDIR)].find((d) => fs.existsSync(d));
const DEFAULT_GAME = "C:/Program Files (x86)/Steam/steamapps/common/Hearts of Iron IV";

// Returns { trees, missing } for the saves of one game: only the trees its countries actually
// used, plus any completed focus that still isn't in them (should be none).
function focusTreesForGame(saves, modDir = DEFAULT_MOD, gameDir = DEFAULT_GAME) {
	if (!modDir) throw new Error("mod folder not found");
	const played = Math.min(...saves.map((s) => s.fileLastModified));
	const git = (...args) => execFileSync("git", ["-C", modDir, ...args], { encoding: "utf8" }).trim();
	const commit = git("rev-list", "-1", `--before=${Math.floor(played / 1000)}`, "HEAD");
	if (!commit) throw new Error("the mod's git history doesn't go back that far");

	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hoi4-trees-"));
	try {
		const tar = path.join(tmp, "mod.tar");
		git("archive", "-o", tar, commit, "common/national_focus", "localisation/english");
		execFileSync("tar", ["-xf", "mod.tar"], { cwd: tmp });
		const out = path.join(tmp, "trees.json");
		execFileSync(process.execPath, [path.join(__dirname, "extract-focus-trees.js"), tmp, gameDir, out], { stdio: "ignore" });
		const all = JSON.parse(fs.readFileSync(out, "utf8"));

		const trees = {};
		const missing = [];
		const { countries } = TimelineBuilder.buildAllTimelines(saves, HOI4Parser.TARGET_TAGS);
		for (const [tag, t] of Object.entries(countries)) {
			const known = new Set();
			for (const { treeId } of t.focusTreeEras || []) {
				if (!all[treeId]) { missing.push(`${tag}: whole tree ${treeId}`); continue; }
				trees[treeId] = all[treeId];
				for (const f of all[treeId].focuses) known.add(f.id);
			}
			for (const id of t.completedFocuses || []) if (!known.has(id)) missing.push(`${tag}: ${id}`);
		}
		return { trees, missing, commit };
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

function main() {
	const dir = path.join(__dirname, "games");
	const listPath = path.join(dir, "games.json");
	const list = JSON.parse(fs.readFileSync(listPath, "utf8"));
	for (const g of list) {
		const file = path.join(dir, `${g.id}.json.gz`);
		const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
		const { trees, missing, commit } = focusTreesForGame(payload.saves, process.argv[2], process.argv[3]);
		payload.focusTrees = trees;
		fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(payload), { level: 9 }));
		g.bakedAt = Date.now();
		console.log(`${g.title}: ${Object.keys(trees).length} trees from mod version ${commit.slice(0, 8)}${missing.length ? `, NOT FOUND: ${missing.join(", ")}` : ""}`);
	}
	fs.writeFileSync(listPath, JSON.stringify(list, null, "\t") + "\n");
}

module.exports = { focusTreesForGame };
if (require.main === module) main();
