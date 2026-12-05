// The mod's focus trees and MIO upgrade trees change between games, so each baked game carries
// them as they were when it was played, taken from the mod's own git history (read-only; the mod
// folder isn't touched). bake-game.js does this automatically. To redo it for every baked game:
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

const MAX_VERSIONS_TRIED = 20;

// Versions of the mod's main branch up to the moment the game was played, newest first. Goes by
// merges rather than plain dates, so work in progress on a side branch isn't mistaken for what
// was being played: where a side branch had main merged into it, main is the second parent.
function* mainLineVersions(git, played) {
	const info = new Map();
	for (const line of git("log", "--format=%H%x09%ct%x09%P%x09%s", "HEAD").split("\n")) {
		const [hash, time, parents, subject] = line.split("\t");
		info.set(hash, { time: Number(time), parents: parents.split(" ").filter(Boolean), subject: subject || "" });
	}
	let hash = git("rev-parse", "HEAD");
	while (hash && info.has(hash)) {
		const c = info.get(hash);
		if (c.time * 1000 <= played) yield hash;
		const tookInMain = c.parents.length > 1 && /^Merge (remote-tracking )?branch '(origin\/)?main'.* into (?!main\b)/.test(c.subject);
		hash = c.parents[tookInMain ? 1 : 0];
	}
}

// The focus trees and MIOs of one version of the mod.
function extractVersion(git, commit, gameDir) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hoi4-trees-"));
	try {
		git("archive", "-o", path.join(tmp, "mod.tar"), commit, "common/national_focus", "common/military_industrial_organization", "common/scripted_localisation", "localisation");
		execFileSync("tar", ["-xf", "mod.tar"], { cwd: tmp });
		const run = (script, ...args) => {
			const out = path.join(tmp, "out.json");
			execFileSync(process.execPath, [path.join(__dirname, script), tmp, ...args, out], { stdio: "ignore" });
			return JSON.parse(fs.readFileSync(out, "utf8"));
		};
		return { focus: run("extract-focus-trees.js", gameDir), mio: run("extract-mio-traits.js", gameDir) };
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

// Returns { focusTrees, mioTraits, missing, commit } for the saves of one game: only the trees
// its countries actually used. Takes the newest version of the mod that has every focus and MIO
// upgrade the players picked; if none does, the closest one, with what's absent in `missing`.
function modDataForGame(saves, modDir = DEFAULT_MOD, gameDir = DEFAULT_GAME) {
	if (!modDir) throw new Error("mod folder not found");
	const git = (...args) => execFileSync("git", ["-C", modDir, ...args], { encoding: "utf8", maxBuffer: 1 << 28 }).trim();
	const played = Math.min(...saves.map((s) => s.fileLastModified));
	const { countries } = TimelineBuilder.buildAllTimelines(saves, HOI4Parser.TARGET_TAGS);
	const mioPicks = new Map(); // org id -> every upgrade picked in it at any point
	for (const save of saves) {
		for (const c of Object.values(save.countries)) {
			for (const org of (c && c.mios) || []) {
				if (!mioPicks.has(org.id)) mioPicks.set(org.id, new Set());
				for (const t of org.traits || []) mioPicks.get(org.id).add(t);
			}
		}
	}

	let best = null;
	let tried = 0;
	for (const commit of mainLineVersions(git, played)) {
		if (tried++ >= MAX_VERSIONS_TRIED) break;
		const { focus, mio } = extractVersion(git, commit, gameDir);
		const focusTrees = {};
		const mioTraits = { orgs: {}, orgTrees: {}, policies: mio.policies };
		const missing = [];
		for (const [tag, t] of Object.entries(countries)) {
			const known = new Set();
			for (const { treeId } of t.focusTreeEras || []) {
				if (!focus[treeId]) { missing.push(`${tag}: whole tree ${treeId}`); continue; }
				focusTrees[treeId] = focus[treeId];
				for (const f of focus[treeId].focuses) known.add(f.id);
			}
			for (const id of t.completedFocuses || []) if (!known.has(id)) missing.push(`${tag}: ${id}`);
		}
		for (const [orgId, picks] of mioPicks) {
			const tree = mio.orgTrees[orgId];
			if (!tree || !tree.length) { missing.push(`MIO ${orgId}`); continue; }
			mioTraits.orgs[orgId] = mio.orgs[orgId];
			mioTraits.orgTrees[orgId] = tree;
			const known = new Set(tree.map((n) => n.id));
			for (const t of picks) if (!known.has(t)) missing.push(`MIO ${orgId}: ${t}`);
		}
		if (!best || missing.length < best.missing.length) best = { focusTrees, mioTraits, missing, commit };
		if (!missing.length) break;
	}
	if (!best) throw new Error("the mod's git history doesn't go back that far");
	return best;
}

function main() {
	const dir = path.join(__dirname, "games");
	const listPath = path.join(dir, "games.json");
	const list = JSON.parse(fs.readFileSync(listPath, "utf8"));
	for (const g of list) {
		const file = path.join(dir, `${g.id}.json.gz`);
		const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
		const { focusTrees, mioTraits, missing, commit } = modDataForGame(payload.saves, process.argv[2], process.argv[3]);
		payload.focusTrees = focusTrees;
		payload.mioTraits = mioTraits;
		fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(payload), { level: 9 }));
		g.bakedAt = Date.now();
		console.log(`${g.title}: ${Object.keys(focusTrees).length} focus trees, ${Object.keys(mioTraits.orgTrees).length} MIOs from mod version ${commit.slice(0, 8)}${missing.length ? `, NOT FOUND: ${missing.join(", ")}` : ""}`);
	}
	fs.writeFileSync(listPath, JSON.stringify(list, null, "\t") + "\n");
}

module.exports = { modDataForGame };
if (require.main === module) main();
