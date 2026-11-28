// Build-time tool (Node only): pulls the English display name of every tech listed in
// tech-costs.json (run extract-tech-costs.js first) out of the mod's and base game's
// localisation, into tech-names.json: { techId: "Display Name" }. Mod entries win over vanilla.
//
// Some techs (most aircraft, e.g. fighter1) have no localisation key of their own — the game
// shows the name of the equipment they unlock instead — so those fall back to the loc name of
// the first archetype in the tech's enable_equipments={...}. $KEY$ references inside a loc
// string are resolved one level deep.
//
// Re-run whenever the mod's localisation or technology files change:
//   node extract-tech-names.js "<mod folder>" "<base game folder>"
const fs = require("fs");
const path = require("path");
const { walkAndCapture, skipValue } = require("./parser.js");

function loadLoc(modDir, gameDir) {
	const loc = {};
	// Vanilla first, then the mod, so mod entries overwrite.
	for (const root of [gameDir, modDir]) {
		const dir = path.join(root, "localisation", "english");
		if (!fs.existsSync(dir)) continue;
		for (const file of fs.readdirSync(dir)) {
			if (!file.endsWith(".yml")) continue;
			const text = fs.readFileSync(path.join(dir, file), "utf8");
			const re = /^\s*([A-Za-z0-9_.\-]+):\d*\s*"(.*)"\s*$/gm;
			let m;
			while ((m = re.exec(text)) !== null) loc[m[1]] = m[2];
		}
	}
	return loc;
}

function resolveLoc(loc, key) {
	let v = loc[key];
	if (!v) return null;
	v = v.replace(/\$([A-Za-z0-9_.\-]+)\$/g, (all, ref) => (loc[ref] && !loc[ref].includes("$") ? loc[ref] : all));
	// Anything still dynamic ($VAR$, [Scope.Get...]) needs the game engine — give up on it.
	if (v.includes("$") || v.includes("[")) return null;
	v = v.replace(/§./g, "").trim(); // colour codes like §Y...§!
	return v || null;
}

// techId -> first equipment archetype it unlocks, from common/technologies (mod overrides
// vanilla files of the same name).
function loadFirstEquipment(modDir, gameDir) {
	const files = new Map();
	for (const root of [gameDir, modDir]) {
		const dir = path.join(root, "common", "technologies");
		if (!fs.existsSync(dir)) continue;
		for (const f of fs.readdirSync(dir)) if (f.endsWith(".txt")) files.set(f, path.join(dir, f));
	}
	const out = {};
	for (const abs of files.values()) {
		const raw = fs.readFileSync(abs, "utf8").replace(/#[^\n]*/g, "");
		const idx = raw.search(/(?:^|\n)\s*technologies\s*=\s*\{/);
		if (idx === -1) continue;
		const brace = raw.indexOf("{", idx);
		const body = raw.slice(brace + 1, skipValue(raw, brace) - 1);
		for (const [id, bodies] of walkAndCapture(body, () => true)) {
			const m = /enable_equipments\s*=\s*\{\s*([\w.\-]+)/.exec(bodies[0]);
			if (m) out[id] = m[1];
		}
	}
	return out;
}

function main() {
	const modDir = process.argv[2];
	const gameDir = process.argv[3];
	if (!modDir || !gameDir) {
		console.error('Usage: node extract-tech-names.js "<mod folder>" "<base game folder>"');
		process.exit(1);
	}
	const techIds = Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, "tech-costs.json"), "utf8")));
	const loc = loadLoc(modDir, gameDir);
	const firstEquip = loadFirstEquipment(modDir, gameDir);
	const out = {};
	let viaEquip = 0;
	for (const id of techIds) {
		let name = resolveLoc(loc, id);
		if (!name && firstEquip[id]) {
			name = resolveLoc(loc, firstEquip[id]);
			if (name) viaEquip++;
		}
		if (name) out[id] = name;
	}
	console.log(`Named ${Object.keys(out).length} of ${techIds.length} techs (${viaEquip} via the equipment they unlock).`);
	fs.writeFileSync(path.join(__dirname, "tech-names.json"), JSON.stringify(out));
	console.log("Wrote tech-names.json");
}

main();
