// Turns the game's .dds pictures into small WebP files the page can show, only for what the baked
// games actually use. Needs ImageMagick (magick.exe).
//   node extract-icons.js                         -> everything every game uses
//   node extract-icons.js ENG                     -> only the UK, in every game (test run)
//   node extract-icons.js --game incomplete ENG   -> only the UK in that one game
// Writes icons/<kind>/<GFX name>.webp plus icons/<kind>/index.json for each kind:
//   focus   - focus tree icons            index: list of GFX names (focus icons are named in the tree data)
//             plus icons/focus/latest.json: { focus id: GFX name } for focuses whose picture changed
//             since a game was played (the mod swapped it) — every
//             game shows the newest picture.
//   advisor - advisor portraits           index: { character token: GFX name }
//   tech    - research icons              index: { tech id: GFX name }
//   mio     - MIO + MIO upgrade icons     index: { org id, or "org id|upgrade token": GFX name }
//   law     - law pictures                index: { law id: GFX name }
//   trait   - advisor trait corner icons  index: { trait token: "frame_N" } (frames of GFX_idea_traits_strip)
//   doctrine - grand + subdoctrine icons  index: { doctrine id: GFX name }
// Pictures are stored once per GFX name, so icons shared by several things aren't duplicated.
// MIO icons: as named by the mod version the game was played on (baked into the game by
// game-trees.js), falling back to the current mod's.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");

const GAME = "C:/Program Files (x86)/Steam/steamapps/common/Hearts of Iron IV";
const MOD = "C:/Users/tengg/OneDrive/Documents/Paradox Interactive/Hearts of Iron IV/mod/TPMP";
// DLC pictures (many portraits, for one) live in their own folders, each laid out like the game's.
// Older DLCs made part of the base game (Together for Victory, ...) live in integrated_dlc/ instead.
const DLCS = ["dlc", "integrated_dlc"].filter((top) => fs.existsSync(path.join(GAME, top))).flatMap((top) =>
	fs.readdirSync(path.join(GAME, top)).map((d) => path.join(GAME, top, d)).filter((d) => fs.existsSync(path.join(d, "interface")) || fs.existsSync(path.join(d, "gfx"))));
const MAGICK = findMagick();
const ICONS = path.join(__dirname, "icons");
// Largest size kept per kind (bigger pictures are shrunk; smaller ones are left alone).
const MAX_SIZE = { focus: 100, advisor: 68, tech: 192, mio: 192, law: 68, trait: 32, doctrine: 100, decision: 68 };
const TRAIT_STRIP = "GFX_idea_traits_strip", TRAIT_FRAMES = 18;

function findMagick() {
	const base = "C:/Program Files";
	const dir = fs.readdirSync(base).find((d) => /^ImageMagick/i.test(d));
	if (!dir) throw new Error("ImageMagick not found in C:/Program Files");
	return path.join(base, dir, "magick.exe");
}

// GFX_name -> texture file, from every .gfx under interface/ (subfolders too) of the game, its DLCs
// and the mod; the mod's own definitions win.
// Sprite names are case-insensitive in the game (GFX_Portrait_x and GFX_portrait_x are the same).
class NoCaseMap extends Map {
	set(k, v) { return super.set(k.toLowerCase(), v); }
	get(k) { return super.get(k.toLowerCase()); }
	has(k) { return super.has(k.toLowerCase()); }
}
function spriteMap() {
	const map = new NoCaseMap();
	for (const root of [GAME, ...DLCS, MOD]) {
		const dir = path.join(root, "interface");
		if (!fs.existsSync(dir)) continue;
		for (const f of fs.readdirSync(dir, { recursive: true }).filter((x) => x.endsWith(".gfx"))) {
			const text = fs.readFileSync(path.join(dir, f), "latin1");
			const re = /name\s*=\s*"?(GFX_[\w.-]+)"?[^}]*?texturefile\s*=\s*"([^"]+)"/gi; // mod files also write textureFile
			let m;
			while ((m = re.exec(text))) {
				// A later definition wins, unless its picture file doesn't exist and the earlier one's does
				// (the mod defines GFX_idea_Kharkiv_Tractor_Plant twice, once pointing at a missing file).
				const tex = m[2].replace(/\\/g, "/");
				if (!map.has(m[1]) || findTexture(tex) || !findTexture(map.get(m[1]))) map.set(m[1], tex);
			}
		}
	}
	return map;
}

// The texture file can live in the mod, a DLC or the game; the mod's copy wins.
function findTexture(rel) {
	for (const root of [MOD, ...DLCS, GAME]) {
		const p = path.join(root, rel);
		if (fs.existsSync(p)) return p;
	}
	return null;
}

// ImageMagick can't read some old uncompressed .dds files (16-bit 5-5-5 colour, used by many
// leader portraits). Those are simple enough to unpack here: returns raw RGBA bytes, or null.
function readUncompressedDds(file) {
	const b = fs.readFileSync(file);
	if (b.toString("latin1", 0, 4) !== "DDS ") return null;
	const height = b.readUInt32LE(12), width = b.readUInt32LE(16);
	const flags = b.readUInt32LE(80), bits = b.readUInt32LE(88);
	if (!(flags & 0x40) || ![16, 24, 32].includes(bits)) return null; // only plain RGB(A), no compression
	const masks = [92, 96, 100, 104].map((o) => b.readUInt32LE(o)); // R, G, B, A
	if (!(flags & 0x1)) masks[3] = 0;
	const bytes = bits / 8, pitch = width * bytes, out = Buffer.alloc(width * height * 4);
	const chan = (v, m) => {
		if (!m) return 255;
		let shift = 0;
		while (!((m >>> shift) & 1)) shift++;
		const max = m >>> shift;
		return Math.round((((v & m) >>> shift) / max) * 255);
	};
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const o = 128 + y * pitch + x * bytes;
			const v = bytes === 2 ? b.readUInt16LE(o) : bytes === 3 ? b.readUIntLE(o, 3) : b.readUInt32LE(o);
			const p = (y * width + x) * 4;
			out[p] = chan(v, masks[0]); out[p + 1] = chan(v, masks[1]); out[p + 2] = chan(v, masks[2]); out[p + 3] = chan(v, masks[3]);
		}
	}
	return { width, height, rgba: out };
}

// Top-level "key = { ... }" blocks of a script file, one level below `depth`, as [key, body] pairs.
// Comments are dropped unless keepComments is set.
function blocks(text, depth = 0, keepComments = false) {
	// A # starts a comment, except inside "quotes" (e.g. a colour code), where cutting the rest of the line could take a closing brace with it.
	if (!keepComments) text = text.replace(/("[^"\n]*")|#[^\n]*/g, (m, quoted) => quoted || "");
	const out = [];
	let d = 0, start = -1, key = null;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "{") {
			if (d === depth) {
				const m = /([\w.]+)\s*=\s*$/.exec(text.slice(Math.max(0, i - 120), i));
				key = m && m[1];
				start = i + 1;
			}
			d++;
		} else if (ch === "}") {
			d--;
			if (d === depth && key) { out.push([key, text.slice(start, i)]); key = null; }
		}
	}
	// A file missing its last closing brace (the mod's SOV ideas file is): the game reads it anyway, so do the same.
	if (key && d > depth) out.push([key, text.slice(start)]);
	return out;
}
const scriptFiles = (rel) => [GAME, MOD].flatMap((root) => {
	const dir = path.join(root, rel);
	return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".txt")).map((f) => path.join(dir, f)) : [];
});

// Character -> portrait sprite (the small advisor picture; the large one if there's no small).
// Keyed by character token, by advisor idea_token, and by a plain-text name = "..." too: some
// saves store an advisor under its display name rather than its token.
// Many characters name a portrait that doesn't exist anywhere (no art was ever made, e.g. most of
// Canada's advisors); in-game they get a generic face. The game files usually leave the intended
// generic one in a comment right after it ( small="GFX_idea_CAN_c_d_howe" #small="GFX_idea_generic_..." ),
// so that is used when the real one is missing.
function portraitMap() {
	const map = new Map();
	// The small advisor card first (the real one, else the commented generic one); a large portrait
	// only if there is no small picture at all.
	const pick = (body) => {
		const of = (kind) => [...body.matchAll(new RegExp(`\\b${kind}\\s*=\\s*"?(GFX_[\\w.-]+)`, "g"))].map((m) => m[1]);
		const small = of("small"), large = of("large");
		return small.find((g) => spriteDefs.has(g)) || large.find((g) => spriteDefs.has(g)) || small[0] || large[0];
	};
	for (const f of scriptFiles("common/characters")) {
		for (const [, chars] of blocks(fs.readFileSync(f, "utf8"), 0, true)) {
			for (const [token, body] of blocks(chars, 0, true)) {
				const gfx = pick(body);
				if (!gfx) continue;
				map.set(token, gfx);
				const idea = /^[^#\n]*idea_token\s*=\s*(\w+)/m.exec(body);
				if (idea) map.set(idea[1], gfx);
				const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(body);
				if (name) map.set(name[1], gfx);
				for (const [k, inst] of blocks(body, 0, true)) {
					if (k !== "instance") continue;
					const ig = pick(inst), iname = /^\s*name\s*=\s*"?([\w.]+)/m.exec(inst);
					if (ig && iname) map.set(iname[1], ig);
					const iidea = /^[^#\n]*idea_token\s*=\s*(\w+)/m.exec(inst);
					if (ig && iidea) map.set(iidea[1], ig);
				}
			}
		}
	}
	return map;
}

// MIO org id -> its icon, and org id -> (upgrade token -> icon), from the current mod. A country's
// org copies a generic one (include) and can add or override upgrades, so each org is resolved
// through its include chain, its own upgrades winning.
function mioIconMap() {
	const orgs = new Map(), own = new Map(), includes = new Map();
	const dir = path.join(MOD, "common/military_industrial_organization/organizations");
	for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".txt"))) {
		for (const [org, body] of blocks(fs.readFileSync(path.join(dir, f), "latin1"))) {
			const head = body.split(/\b(?:initial_trait|trait|add_trait|override_trait)\s*=\s*\{/)[0];
			const icon = /\bicon\s*=\s*"?(GFX_[\w.-]+)/.exec(head);
			if (icon) orgs.set(org, icon[1]);
			const inc = /\binclude\s*=\s*(\w+)/.exec(head);
			if (inc) includes.set(org, inc[1]);
			const mine = new Map();
			for (const [k, tb] of blocks(body)) {
				if (!/^(trait|add_trait|override_trait)$/.test(k)) continue;
				const tok = /\btoken\s*=\s*(\w+)/.exec(tb), ic = /\bicon\s*=\s*"?(GFX_[\w.-]+)/.exec(tb);
				if (tok && ic) mine.set(tok[1], ic[1]);
			}
			own.set(org, mine);
		}
	}
	const traitsOf = (org, seen = new Set()) => {
		if (seen.has(org)) return new Map();
		seen.add(org);
		const all = includes.has(org) ? traitsOf(includes.get(org), seen) : new Map();
		for (const [k, v] of own.get(org) || []) all.set(k, v);
		return all;
	};
	// An org with no icon of its own shows the one it copies.
	const iconOf = (org, n = 0) => orgs.get(org) || (includes.has(org) && n < 10 ? iconOf(includes.get(org), n + 1) : undefined);
	return { iconOf, traitsOf };
}

// Idea id -> its picture sprite: GFX_idea_<picture> if it sets one, else GFX_idea_<id>.
function ideaPictureMap() {
	const map = new Map();
	for (const f of scriptFiles("common/ideas")) {
		for (const [, cats] of blocks(fs.readFileSync(f, "latin1"))) {
			for (const [, ideas] of blocks(cats)) {
				for (const [id, body] of blocks(ideas)) {
					const pic = /^\s*picture\s*=\s*"?([\w.-]+)/m.exec(body);
					map.set(id, `GFX_idea_${pic ? pic[1] : id}`);
				}
			}
		}
	}
	return map;
}

// Advisor trait token -> its frame in the trait strip (sprite = N, counted from 1).
function traitFrameMap() {
	const map = new Map();
	for (const f of scriptFiles("common/country_leader")) {
		for (const [, traits] of blocks(fs.readFileSync(f, "latin1"))) {
			for (const [token, body] of blocks(traits)) {
				const m = /^\s*sprite\s*=\s*(\d+)/m.exec(body);
				if (m) map.set(token, `frame_${m[1]}`);
			}
		}
	}
	return map;
}

// Grand doctrine / subdoctrine id -> its icon (game first, the mod's definitions win).
function doctrineIconMap() {
	const map = new Map();
	for (const root of [GAME, MOD]) {
		for (const sub of ["grand_doctrines", "subdoctrines"]) {
			const dir = path.join(root, "common/doctrines", sub);
			if (!fs.existsSync(dir)) continue;
			for (const file of fs.readdirSync(dir, { recursive: true }).filter((x) => x.endsWith(".txt"))) {
				for (const [id, body] of blocks(fs.readFileSync(path.join(dir, file), "latin1"))) {
					const m = /^\s*icon\s*=\s*"?(GFX_[\w.-]+)/m.exec(body);
					if (m) map.set(id, m[1]);
				}
			}
		}
	}
	return map;
}

// ---- What the games need ----
const args = process.argv.slice(2);
const onlyGames = [], onlyTags = [];
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--game") onlyGames.push(args[++i]);
	else onlyTags.push(args[i]);
}
const sprites = spriteMap();
const spriteDefs = sprites;
const portraits = portraitMap();
const mioIcons = mioIconMap();
const ideaPictures = ideaPictureMap();
const traitFrames = traitFrameMap();
const doctrineIcons = doctrineIconMap();
const LAWS = JSON.parse(fs.readFileSync(path.join(__dirname, "law-ideas.json"), "utf8"));
const DECISIONS = JSON.parse(fs.readFileSync(path.join(__dirname, "decisions.json"), "utf8"));

const want = { focus: new Map(), advisor: new Map(), tech: new Map(), mio: new Map(), law: new Map(), trait: new Map(), doctrine: new Map(), decision: new Map() }; // key -> GFX name
const missing = { focus: [], advisor: [], tech: [], mio: [], law: [], trait: [], doctrine: [], decision: [] };
const add = (kind, key, gfx) => { if (gfx) want[kind].set(key, gfx); else missing[kind].push(key); };
let skippedMioGames = [];

const allGames = JSON.parse(fs.readFileSync(path.join(__dirname, "games", "games.json"), "utf8"));
const loadPayload = (g) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, "games", `${g.id}.json.gz`))));
const usedTreeIds = (payload, tagOk) => [...new Set(payload.saves.flatMap((s) => Object.entries(s.countries).filter(([t]) => tagOk(t)).map(([, c]) => c.focusTreeId)).filter(Boolean))];

// Newest picture of every focus: games.json lists the newest game first, so the first game that
// has a focus decides its picture. Matched by exact focus id only, so an old pre-rework tree keeps its own pictures.
const latestFocusIcon = new Map();
for (const g of allGames) {
	const payload = loadPayload(g);
	for (const id of usedTreeIds(payload, () => true)) {
		for (const f of ((payload.focusTrees || {})[id] || { focuses: [] }).focuses) if (f.icon && !latestFocusIcon.has(f.id)) latestFocusIcon.set(f.id, f.icon);
	}
}
const newestIcon = (f) => latestFocusIcon.get(f.id) || f.icon;
const focusOverrides = {};

const games = allGames.filter((g) => !onlyGames.length || onlyGames.includes(g.id));
for (const g of games) {
	const payload = loadPayload(g);
	const tagOk = (tag) => !onlyTags.length || onlyTags.includes(tag);
	const roster = new Map(payload.advisorRoster || []);

	// Focus trees: only the trees the (chosen) countries actually used in this game.
	const trees = payload.focusTrees || {};
	for (const id of usedTreeIds(payload, tagOk)) {
		for (const f of (trees[id] || { focuses: [] }).focuses) {
			if (!f.icon) continue;
			const gfx = newestIcon(f);
			if (gfx !== f.icon) focusOverrides[f.id] = gfx;
			add("focus", gfx, gfx);
		}
	}

	const advisorIds = new Set(), techIds = new Set(), orgIds = new Set(), lawIds = new Set(), doctrineIds = new Set();
	for (const s of payload.saves) {
		for (const [tag, c] of Object.entries(s.countries)) {
			if (!tagOk(tag)) continue;
			for (const a of c.advisors || []) advisorIds.add(a.characterId);
			const tech = c.technology || {};
			for (const x of [...(tech.done || []), ...(tech.inProgress || [])]) techIds.add(x.id);
			for (const m of c.mios || []) orgIds.add(m.id);
			for (const id of (c.politics && c.politics.ideas) || []) if (LAWS[id]) lawIds.add(id);
			const d = c.doctrines || {};
			for (const id of [...(d.grand || []), ...(d.sub || [])]) doctrineIds.add(id);
		}
	}
	for (const cid of advisorIds) {
		const info = roster.get(cid);
		if (info) add("advisor", info.name, portraits.get(info.name) || portraits.get(info.ideaToken));
		for (const tr of (info && info.traits) || []) if (traitFrames.has(tr)) add("trait", tr, traitFrames.get(tr));
	}
	for (const id of doctrineIds) add("doctrine", id, doctrineIcons.get(id));
	// Decisions bought with political power that this game's countries took (decisions.json).
	for (const s of payload.saves) {
		for (const [tag, c] of Object.entries(s.countries)) {
			if (!tagOk(tag)) continue;
			for (const d of c.decisions || []) {
				const info = DECISIONS[d.decision];
				if (d.kind === "random_item" && info) add("decision", d.decision, [info.icon, info.icon && "GFX_decision_" + info.icon.replace(/^GFX_/, ""), "GFX_decision_generic_decision"].find((g) => g && sprites.has(g)));
			}
		}
	}
	for (const id of lawIds) {
		const gfx = ideaPictures.get(id);
		// A picture whose image file is missing from the game (ROMLOC): companies get the generic company one.
		const usable = (g) => g && sprites.has(g) && findTexture(sprites.get(g));
		add("law", id, usable(gfx) ? gfx : LAWS[id] && LAWS[id].company && usable("GFX_idea_generic_industrial_concern_1") ? "GFX_idea_generic_industrial_concern_1" : null);
	}
	// Attachés sent show in the Political Power table with the "received attaché" idea picture.
	add("law", "received_attache", ideaPictures.get("received_attache") || "GFX_idea_received_attache");
	for (const id of techIds) {
		const gfx = `GFX_${id}_medium`;
		add("tech", id, sprites.has(gfx) ? gfx : null);
	}
	// MIOs: the company logo, and a picture for every node of its upgrade tree that still exists in the
	// current mod. Older games (before the MIO rework) have some upgrades the mod has since dropped:
	// those show just their name plate.
	const orgTrees = (payload.mioTraits && payload.mioTraits.orgTrees) || {};
	let gone = 0;
	const orgInfo = (payload.mioTraits && payload.mioTraits.orgs) || {};
	for (const o of orgIds) {
		const icons = mioIcons.traitsOf(o);
		add("mio", o, (orgInfo[o] && orgInfo[o].icon) || mioIcons.iconOf(o));
		for (const n of orgTrees[o] || []) {
			const gfx = n.icon || icons.get(n.id);
			if (gfx) add("mio", `${o}|${n.id}`, gfx);
			else gone++;
		}
	}
	if (gone) skippedMioGames.push(`${g.id} (${gone})`);
}

// ---- Convert ----
let report = [];
for (const kind of Object.keys(want)) {
	if (!want[kind].size && !missing[kind].length) continue;
	const dir = path.join(ICONS, kind);
	fs.mkdirSync(dir, { recursive: true });
	const indexFile = path.join(dir, "index.json");
	const old = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, "utf8")) : (kind === "focus" ? [] : {});
	const index = kind === "focus" ? new Map(old.map((n) => [n, n])) : new Map(Object.entries(old));
	let made = 0;
	for (const [key, gfx] of want[kind]) {
		const out = path.join(dir, `${gfx}.webp`);
		if (!fs.existsSync(out)) {
			const sprite = kind === "trait" ? TRAIT_STRIP : gfx;
			const src = sprites.has(sprite) && findTexture(sprites.get(sprite));
			if (!src) { missing[kind].push(key); continue; }
			const n = MAX_SIZE[kind];
			const crop = [];
			if (kind === "trait") {
				const [w, h] = execFileSync(MAGICK, ["identify", "-format", "%w %h", src]).toString().split(" ").map(Number);
				const fw = w / TRAIT_FRAMES, frame = Number(gfx.split("_")[1]) - 1;
				crop.push("-crop", `${fw}x${h}+${Math.round(frame * fw)}+0`, "+repage");
			}
			const opts = ["-alpha", "on", "-resize", `${n}x${n}>`, "-strip", "-quality", "85", out];
			try {
				execFileSync(MAGICK, [src, ...crop, ...opts], { stdio: "pipe" });
			} catch (err) {
				const raw = readUncompressedDds(src);
				if (!raw) { missing[kind].push(`${key} (unreadable picture)`); continue; }
				execFileSync(MAGICK, ["-size", `${raw.width}x${raw.height}`, "-depth", "8", "rgba:-", ...crop, ...opts], { input: raw.rgba, stdio: ["pipe", "pipe", "pipe"] });
			}
			made++;
		}
		index.set(key, gfx);
	}
	const sorted = [...index.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
	fs.writeFileSync(indexFile, JSON.stringify(kind === "focus" ? sorted.map((e) => e[0]) : Object.fromEntries(sorted)));
	const files = new Set(sorted.map((e) => e[1]));
	const bytes = [...files].reduce((a, n) => a + (fs.existsSync(path.join(dir, `${n}.webp`)) ? fs.statSync(path.join(dir, `${n}.webp`)).size : 0), 0);
	const miss = [...new Set(missing[kind])];
	report.push(`${kind}: ${want[kind].size} wanted, ${made} converted now, ${files.size} pictures on disk (${(bytes / 1024).toFixed(0)} KB), ${miss.length} without a picture${miss.length ? ": " + miss.slice(0, 8).join(", ") + (miss.length > 8 ? " ..." : "") : ""}`);
}
// Which focuses show a newer picture than the one their game was baked with.
{
	const file = path.join(ICONS, "focus", "latest.json");
	const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
	const merged = { ...old, ...focusOverrides };
	fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(merged).sort())));
	report.push(`focus: ${Object.keys(merged).length} focuses use a newer picture than their game had`);
}
console.log(report.join("\n"));
if (skippedMioGames.length) console.log(`MIO upgrades with no picture: ${skippedMioGames.join(", ")}.`);
