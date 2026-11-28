// Build-time tool (Node only): finds every `set_technology = { some_tech = 1 ... }` in the mod
// and base game (focuses, events, decisions, scripted effects, ...) and writes
// tech-grants.json: { techId: [{ type, id }, ...] } — what can hand a country that tech for free.
//
// Why: the save can't tell a researched tech from a granted one. The analyser uses this to
// label a finished tech that was never seen in a research slot as "granted by <focus>" when
// the country actually completed a focus that grants it (see renderResearchPanel).
//
// Re-run whenever the mod's files change:
//   node extract-tech-grants.js "<mod folder>" "<base game folder>"
const fs = require("fs");
const path = require("path");
const { stripComments, listFiles, classify, findBlocks } = require("./extract-tech-bonus-sources.js");

// Keys inside set_technology={} that are options, not tech ids.
const NON_TECH_KEYS = new Set(["popup"]);

function main() {
	const modDir = process.argv[2];
	const gameDir = process.argv[3];
	if (!modDir || !gameDir) {
		console.error('Usage: node extract-tech-grants.js "<mod folder>" "<base game folder>"');
		process.exit(1);
	}
	const files = listFiles(modDir, gameDir);
	const out = {};
	const seen = new Set();
	let blocks = 0;
	for (const [relPath, abs] of files) {
		let text;
		try {
			text = stripComments(fs.readFileSync(abs, "utf8"));
		} catch (err) {
			console.warn(`Failed to read ${abs}: ${err.message}`);
			continue;
		}
		if (!/set_technology/i.test(text)) continue;
		findBlocks(text, "set_technology", (body, stack) => {
			blocks++;
			const src = classify(relPath, text, stack);
			if (!src || !src.id) return;
			for (const m of body.matchAll(/([\w.\-]+)\s*=\s*1\b/g)) {
				const tech = m[1];
				if (NON_TECH_KEYS.has(tech)) continue;
				const k = `${tech}|${src.type}|${src.id}`;
				if (seen.has(k)) continue;
				seen.add(k);
				(out[tech] = out[tech] || []).push({ type: src.type, id: src.id });
			}
		});
	}
	console.log(`Scanned ${blocks} set_technology blocks; ${Object.keys(out).length} techs can be granted.`);
	fs.writeFileSync(path.join(__dirname, "tech-grants.json"), JSON.stringify(out));
	console.log("Wrote tech-grants.json");
}

main();
