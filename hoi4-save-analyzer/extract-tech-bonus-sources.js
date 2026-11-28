// Build-time tool (Node only): finds every `add_tech_bonus = { ... }` block that has NO
// `name =` and records where it lives (which focus / doctrine / decision / event / scripted
// effect / starting history grants it). Writes tech-bonus-sources.json.
//
// Why: a research bonus granted without a name is saved as
//   limited_use_bonus={ bonus=1 id=4 name="" category=cat_armour_tech }
// so the save alone can't say where it came from. The analyser matches those against this
// list by category + bonus size, then narrows to the focuses/doctrines that country actually
// took (see describeBonusSource in index.template.html).
//
// Re-run whenever the mod's files change:
//   node extract-tech-bonus-sources.js "<mod folder>" "<base game folder>"
const fs = require("fs");
const path = require("path");

// Folders that can contain add_tech_bonus effects. Mod files override vanilla files with the
// same relative path (how HOI4 loads mods).
const DIRS = [
	"common/national_focus",
	"common/decisions",
	"common/doctrines",
	"common/scripted_effects",
	"common/special_projects",
	"common/factions",
	"common/military_industrial_organization",
	"common/on_actions",
	"events",
	"history/countries",
];

function stripComments(text) {
	return text
		.split("\n")
		.map((line) => {
			let inQuote = false;
			for (let i = 0; i < line.length; i++) {
				const c = line[i];
				if (c === '"') inQuote = !inQuote;
				else if (c === "#" && !inQuote) return line.slice(0, i);
			}
			return line;
		})
		.join("\n");
}

function walkTxt(dir, rel = "") {
	const out = [];
	if (!fs.existsSync(dir)) return out;
	for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
		const r = rel ? `${rel}/${ent.name}` : ent.name;
		if (ent.isDirectory()) out.push(...walkTxt(path.join(dir, ent.name), r));
		else if (ent.name.endsWith(".txt")) out.push(r);
	}
	return out;
}

function listFiles(modDir, gameDir) {
	const chosen = new Map(); // "dir/relpath" -> absolute path, mod wins
	for (const root of [gameDir, modDir]) {
		for (const d of DIRS) {
			for (const r of walkTxt(path.join(root, d))) chosen.set(`${d}/${r}`, path.join(root, d, r));
		}
	}
	return [...chosen.entries()];
}

const num = (re, body) => {
	const m = re.exec(body);
	return m ? Number(m[1]) : null;
};

// Walks the file once, tracking the stack of `key = {` frames, and reports every `wantKey = {...}`
// block (e.g. add_tech_bonus, set_technology) together with the stack it sits in.
function findBlocks(text, wantKey, onBlock) {
	const stack = [];
	let i = 0;
	const n = text.length;
	let lastKey = null;
	let lastKeyEnd = -1;
	while (i < n) {
		const c = text[i];
		if (c === '"') {
			const j = text.indexOf('"', i + 1);
			i = j === -1 ? n : j + 1;
			lastKey = null;
			continue;
		}
		if (c === "{") {
			// Only a `key = {` opens a named frame; anonymous { } blocks get a null key.
			const between = lastKey !== null ? text.slice(lastKeyEnd, i) : null;
			const key = between !== null && /^\s*=\s*$/.test(between) ? lastKey : null;
			stack.push({ key, start: i });
			lastKey = null;
			i++;
			continue;
		}
		if (c === "}") {
			const frame = stack.pop();
			if (frame && frame.key && frame.key.toLowerCase() === wantKey) onBlock(text.slice(frame.start + 1, i), stack);
			lastKey = null;
			i++;
			continue;
		}
		if (/[\w.:@\-]/.test(c)) {
			let j = i;
			while (j < n && /[\w.:@\-]/.test(text[j])) j++;
			lastKey = text.slice(i, j);
			lastKeyEnd = j;
			i = j;
			continue;
		}
		i++;
	}
}

// The `id = X` written inside a frame (focus / event blocks put it near the top).
function frameId(text, frame) {
	const m = /\bid\s*=\s*"?([\w.\-]+)"?/.exec(text.slice(frame.start, frame.start + 4000));
	return m ? m[1] : null;
}

function classify(relPath, text, stack) {
	const keys = stack.map((f) => f.key);
	if (relPath.startsWith("common/national_focus/")) {
		const f = [...stack].reverse().find((fr) => fr.key === "focus" || fr.key === "shared_focus");
		return f ? { type: "focus", id: frameId(text, f) } : null;
	}
	if (relPath.startsWith("events/")) {
		const f = [...stack].reverse().find((fr) => fr.key && /_event$/.test(fr.key));
		return f ? { type: "event", id: frameId(text, f) } : null;
	}
	if (relPath.startsWith("common/doctrines/")) {
		const ri = keys.indexOf("rewards");
		return { type: "doctrine", id: keys[0], option: ri !== -1 ? keys[ri + 1] || null : null };
	}
	if (relPath.startsWith("common/decisions/")) return { type: "decision", id: keys[1] || keys[0] };
	if (relPath.startsWith("history/countries/")) {
		const tag = path.basename(relPath).slice(0, 3).toUpperCase();
		return { type: "history", id: tag };
	}
	if (relPath.startsWith("common/scripted_effects/")) return { type: "effect", id: keys[0] };
	if (relPath.startsWith("common/military_industrial_organization/")) return { type: "mio", id: keys[0] };
	if (relPath.startsWith("common/special_projects/")) return { type: "special_project", id: keys[0] };
	if (relPath.startsWith("common/factions/")) return { type: "faction_goal", id: keys[0] };
	return { type: "other", id: keys[0] || path.basename(relPath, ".txt") };
}

function main() {
	const modDir = process.argv[2];
	const gameDir = process.argv[3];
	if (!modDir || !gameDir) {
		console.error('Usage: node extract-tech-bonus-sources.js "<mod folder>" "<base game folder>"');
		process.exit(1);
	}
	const files = listFiles(modDir, gameDir);
	console.log(`Scanning ${files.length} files...`);
	const seen = new Set();
	const out = [];
	for (const [relPath, abs] of files) {
		let text;
		try {
			text = stripComments(fs.readFileSync(abs, "utf8"));
		} catch (err) {
			console.warn(`Failed to read ${abs}: ${err.message}`);
			continue;
		}
		if (!/add_tech_bonus/i.test(text)) continue;
		findBlocks(text, "add_tech_bonus", (body, stack) => {
			if (/\bname\s*=/.test(body)) return; // named ones resolve straight from the save
			const bonus = num(/\bbonus\s*=\s*([\d.]+)/, body);
			if (bonus === null) return;
			const categories = [...body.matchAll(/\bcategory\s*=\s*([\w]+)/g)].map((m) => m[1]);
			const technologies = [...body.matchAll(/\btechnology\s*=\s*([\w]+)/g)].map((m) => m[1]);
			const src = classify(relPath, text, stack);
			if (!src || !src.id) return;
			const entry = { ...src, bonus, uses: num(/\buses\s*=\s*(\d+)/, body), categories, technologies };
			const k = JSON.stringify(entry);
			if (seen.has(k)) return;
			seen.add(k);
			out.push(entry);
		});
	}
	const byType = {};
	for (const e of out) byType[e.type] = (byType[e.type] || 0) + 1;
	console.log(`Found ${out.length} unnamed research bonus sources:`, byType);
	fs.writeFileSync(path.join(__dirname, "tech-bonus-sources.json"), JSON.stringify(out));
	console.log("Wrote tech-bonus-sources.json");
}

if (require.main === module) main();
module.exports = { stripComments, walkTxt, listFiles, classify, findBlocks };
