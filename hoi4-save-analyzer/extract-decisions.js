// Build-time tool (Node only): reads every decision in common/decisions (mod files replace
// same-named vanilla files, like HOI4 loads them) and keeps the ones bought with a plain
// political power price, so the page can list them in the Political Power table
// (Improved Worker Conditions, Radio Propaganda, Anti-Communist Raids...).
// Writes decisions.json: { decision id: { name, cost, icon } } (icon = GFX name of its picture).
// Left out: free ones, ones paid in something else (custom_cost_trigger: command power,
// manpower...) and ones whose price is a formula.
//   node extract-decisions.js ["<mod folder>" "<base game folder>"]
const fs = require("fs");
const os = require("os");
const path = require("path");
const { walkAndCapture } = require("./parser.js");

const MOD_SUBDIR = "Paradox Interactive/Hearts of Iron IV/mod/TPMP";
const modDir = process.argv[2] || [path.join(os.homedir(), "OneDrive/Documents", MOD_SUBDIR), path.join(os.homedir(), "Documents", MOD_SUBDIR)].find((d) => fs.existsSync(d));
const gameDir = process.argv[3] || "C:/Program Files (x86)/Steam/steamapps/common/Hearts of Iron IV";

const stripComments = (text) => text.replace(/("[^"\n]*")|#[^\n]*/g, (m, quoted) => quoted || "");

function loadLocalisation(dirs) {
	const map = new Map();
	for (const dir of dirs) {
		if (!fs.existsSync(dir)) continue;
		for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".yml"))) {
			const text = fs.readFileSync(path.join(dir, file), "utf8");
			for (const m of text.matchAll(/^\s*([A-Za-z0-9_.\-]+):\d*\s*"(.*)"\s*(?:#.*)?$/gm)) map.set(m[1], m[2]);
		}
	}
	return map;
}

const loc = loadLocalisation([path.join(gameDir, "localisation", "english"), path.join(modDir, "localisation", "english")]);
const COUNTED_AT_END = fs.existsSync(path.join(__dirname, "decision-counts.json")) ? JSON.parse(fs.readFileSync(path.join(__dirname, "decision-counts.json"), "utf8")) : {};
const STATES = JSON.parse(fs.readFileSync(path.join(__dirname, "state-names.json"), "utf8"));
// Scripted texts: defined_text = { name = GetX  text = { localization_key = KEY } ... } -> first KEY's text.
const SCRIPTED = new Map();
for (const root of [gameDir, modDir]) {
	const dir = path.join(root, "common", "scripted_localisation");
	if (!fs.existsSync(dir)) continue;
	for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".txt"))) {
		const text = stripComments(fs.readFileSync(path.join(dir, file), "utf8"));
		for (const block of text.split(/defined_text\s*=\s*\{/).slice(1)) {
			const name = /^\s*name\s*=\s*(\w+)/.exec(block);
			const key = /localization_key\s*=\s*"?(\w+)/.exec(block);
			if (name && key && loc.has(key[1]) && !/[\[$]/.test(loc.get(key[1]))) SCRIPTED.set(name[1], loc.get(key[1]));
		}
	}
}
const nameOf = (id) => {
	let v = loc.get(id);
	// "$other_key$" placeholders: fill in that entry's text (a few levels deep).
	for (let i = 0; v && i < 4 && v.includes("$"); i++) v = v.replace(/\$(\w+)\$/g, (m, k) => (loc.has(k) ? loc.get(k) : m));
	// Colour codes (§Y...§!) and icons (£name) are just styling: drop them.
	if (v) v = v.replace(/§[A-Za-z!]/g, "").replace(/£\w+\s*/g, "").trim();
	// Filled in during play: [ROOT.Get...] is the country itself ({ROOT}, the page puts its name in),
	// [123.GetName] a state, anything else (FROM = the target picked) unknowable: "…".
	// Other getters are the game's own scripted texts (scripted_localisation: its first option).
	if (v) v = v.replace(/\[(\w+)\.(Get\w*)\]/g, (m, who, getter) => {
		if (!/^Get(Name|Adjective)/.test(getter) && SCRIPTED.has(getter)) return SCRIPTED.get(getter);
		if (who === "ROOT") return "{ROOT}";
		return /^\d+$/.test(who) && STATES[who] ? STATES[who] : "…";
	});
	// Names still built from scripted text ("[ROOT.Get...]") can't be shown: fall back to the id, tidied.
	if (!v || v.includes("[") || v.includes("$")) return id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
	return v;
};

const listDir = (root) => {
	const dir = path.join(root, "common", "decisions");
	return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".txt")) : [];
};
const modFiles = new Set(listDir(modDir));
const files = [
	...listDir(gameDir).filter((f) => !modFiles.has(f)).map((f) => path.join(gameDir, "common", "decisions", f)),
	...[...modFiles].map((f) => path.join(modDir, "common", "decisions", f)),
];

const out = {};
let seen = 0;
for (const file of files) {
	let categories;
	try {
		categories = walkAndCapture(stripComments(fs.readFileSync(file, "utf8")), () => true);
	} catch (err) {
		console.warn(`Couldn't read ${file}: ${err.message}`);
		continue;
	}
	for (const [, catBodies] of categories) {
		for (const catBody of catBodies) {
			for (const [id, bodies] of walkAndCapture(catBody, () => true)) {
				const body = bodies[bodies.length - 1];
				if (typeof body !== "string" || !body.includes("=")) continue;
				seen++;
				const cost = /(?:^|\n)\s*cost\s*=\s*(\d+(?:\.\d+)?)\s*(?:\n|$)/.exec(body);
				if (!cost || Number(cost[1]) <= 0 || /custom_cost_trigger/.test(body)) continue;
				// icon = name, or icon = { key = name trigger = {...} ... } (picks by condition: take the first);
				// none at all shows the game's default decision picture.
				const icon = /(?:^|\n)\s*icon\s*=\s*"?([\w.-]+)/.exec(body) || /(?:^|\n)\s*icon\s*=\s*\{[^}]*?key\s*=\s*"?([\w.-]+)/.exec(body) || [null, "GFX_decision_generic_decision"];
				out[id] = {
					name: nameOf(id),
					cost: Number(cost[1]),
					// Runs for a while (days_remove): for most of these the save's count goes up when it's
					// taken AND when it ends, so purchases = count / 2, rounded up. Not for all (Improved
					// Worker Conditions, War Bonds...): which is which comes from the baked games
					// (decision-counts.json, learn-decision-counts.js); never seen ending: the usual kind.
					...(/(?:^|\n)\s*days_remove\s*=/.test(body) && COUNTED_AT_END[id] !== false ? { timed: true } : {}),
					...(icon ? { icon: icon[1].startsWith("GFX_") ? icon[1] : `GFX_decision_${icon[1]}` } : {}),
				};
			}
		}
	}
}
fs.writeFileSync(path.join(__dirname, "decisions.json"), JSON.stringify(out));
console.log(`${files.length} decision files, ${seen} decisions, ${Object.keys(out).length} bought with political power -> decisions.json`);
