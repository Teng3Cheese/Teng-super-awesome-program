// Build-time helper (Node only): looks up the display name the game itself would show for a
// localisation key, from the base game's files plus the mod's on top.
//
// Handles what a plain lookup gets wrong:
//  - localisation/replace overrides everything else
//  - a mod file with the same name as a base-game file replaces it completely
//  - $OTHER_KEY$ references
//  - [GER.GetAdjective], [Root.GetName], [664.GetName]
//  - [GetAutobahnName]-style scripted names, which have several variants: takes the one sharing the
//    most words with the focus's own id (GER_construct_the_reichsautobahn -> "Reichsautobahn").
//    The Soviets are always communist in this mod, so their non-communist variants are ignored.
const fs = require("fs");
const path = require("path");
const { walkAndCapture } = require("./parser.js");

function listFiles(dir, ext) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const full = path.join(dir, e.name);
		return e.isDirectory() ? listFiles(full, ext) : e.name.endsWith(ext) ? [full] : [];
	});
}

// Base-game files, minus those the mod replaces by having one at the same path, then the mod's.
function layeredFiles(gameDir, modDir, sub, ext) {
	const rel = (root) => listFiles(path.join(root, sub), ext).map((f) => path.relative(root, f));
	const mod = modDir ? rel(modDir) : [];
	const overridden = new Set(mod.map((f) => f.toLowerCase()));
	return [
		...rel(gameDir).filter((f) => !overridden.has(f.toLowerCase())).map((f) => path.join(gameDir, f)),
		...mod.map((f) => path.join(modDir, f)),
	];
}

const words = (s) => new Set(s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter((w) => w.length > 2));

function createNamer(gameDir, modDir) {
	const loc = new Map();
	const isReplace = (f) => /[\\/]replace[\\/]/.test(f);
	const locFiles = layeredFiles(gameDir, modDir, "localisation", ".yml").filter((f) => /_l_english\.yml$/i.test(f));
	for (const file of [...locFiles.filter((f) => !isReplace(f)), ...locFiles.filter(isReplace)]) {
		for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
			const m = /^\s*([^\s:#"]+):\d*\s*"(.*)"[^"]*$/.exec(line);
			if (m) loc.set(m[1], m[2]);
		}
	}

	const scripted = new Map(); // lowercased name -> [{ key, trigger }], in order
	for (const file of layeredFiles(gameDir, modDir, path.join("common", "scripted_localisation"), ".txt")) {
		const text = fs.readFileSync(file, "utf8").replace(/#.*$/gm, "");
		for (const body of walkAndCapture(text, (k) => k === "defined_text").get("defined_text") || []) {
			const name = (/(?:^|\s)name\s*=\s*"?([\w.]+)/.exec(body) || [])[1];
			const variants = (walkAndCapture(body, (k) => k === "text").get("text") || []).map((t) => {
				const m = /localization_key\s*=\s*(?:"([^"]*)"|(\S+))/.exec(t);
				return { key: m ? m[1] ?? m[2] : "", trigger: (walkAndCapture(t, (k) => k === "trigger").get("trigger") || [])[0] };
			});
			if (name) scripted.set(name.toLowerCase(), variants);
		}
	}

	// Returns null if any part can't be worked out.
	function expand(text, ctx, depth) {
		if (depth > 8) return null;
		let ok = true;
		const sub = (v) => { if (v === null || v === undefined) { ok = false; return ""; } return v; };
		let out = text
			.replace(/\$([^$|]+)(?:\|[^$]*)?\$/g, (_, key) => sub(lookup(key, ctx, depth + 1)))
			.replace(/\[([^\]]+)\]/g, (_, cmd) => sub(command(cmd, ctx, depth + 1)));
		if (!ok) return null;
		out = out.replace(/\u00a7./g, "").replace(/\u00a3\S+\s*/g, "").replace(/\\n/g, " ").replace(/\s+/g, " ").trim();
		return out || null;
	}

	function lookup(key, ctx, depth) {
		return loc.has(key) ? expand(loc.get(key), ctx, depth) : null;
	}

	function command(cmd, ctx, depth) {
		const parts = cmd.replace(/^\?/, "").split("|")[0].split(".");
		const fn = parts.pop();
		const scope = parts.pop() || "ROOT";
		if (scripted.has(fn.toLowerCase())) {
			const hint = words(ctx.id || "");
			let best = null, bestScore = -1;
			for (const { key, trigger } of scripted.get(fn.toLowerCase())) {
				if (ctx.tag === "SOV" && (trigger || "").split(/[^A-Za-z_]+/).join(" ").includes("NOT has_government communism")) continue;
				const value = lookup(key, ctx, depth) ?? (/[\s\[$]/.test(key) ? expand(key, ctx, depth) : null);
				if (value === null) continue;
				let score = 0;
				for (const w of words(value)) if (hint.has(w)) score++;
				if (score > bestScore) { best = value; bestScore = score; }
			}
			return best;
		}
		if (/^\d+$/.test(scope)) return /^GetName/i.test(fn) ? lookup(`STATE_${scope}`, ctx, depth) : null;
		const tag = /^[A-Z][A-Z0-9]{2}$/.test(scope) ? scope : /^(root|this)$/i.test(scope) ? ctx.tag : null;
		if (!tag) return null;
		const suffix = /^GetAdjective/i.test(fn) ? "_ADJ" : /^GetNameDef/i.test(fn) ? "_DEF" : /^GetName/i.test(fn) ? "" : null;
		if (suffix === null) return null;
		for (const base of [...(tag === "SOV" ? ["SOV_communism"] : []), tag, `${tag}_neutrality`, `${tag}_democratic`, `${tag}_fascism`, `${tag}_communism`]) {
			const v = lookup(base + suffix, ctx, depth);
			if (v) return v;
		}
		return suffix === "_DEF" ? lookup(tag, ctx, depth) : null;
	}

	// key: localisation key. ctx.id: the focus/MIO it names, ctx.tag: the country it belongs to.
	return (key, ctx = {}) => lookup(key, { id: key, ...ctx }, 0);
}

module.exports = { createNamer };
