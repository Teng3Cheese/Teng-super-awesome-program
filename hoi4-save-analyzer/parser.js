// HOI4 save (.hoi4, plain-text Clausewitz/PDS format) extraction engine.
// Pure JS, no browser/Node-specific APIs — runs identically in a Worker or under Node for tests.
//
// Design: rather than building a full AST of a ~64MB file (most of which is division/
// character/equipment data we don't need), this walks the text once with cheap brace-depth
// tracking, and only materializes substrings for the specific keys we care about. Skipped
// values are never copied into memory.

const TARGET_TAGS = [
	// Majors
	"ENG", "FRA", "USA", "GER", "ITA", "JAP", "SOV",
	// Others (hardcoded, fixed list — never derived from major=yes or otherwise dynamic)
	"CAN", "SAF", "RAJ", "AST", "UKR", "MAN", "HUN", "ROM", "BUL", "SPR",
];

const COUNTRY_FIELD_KEYS = new Set(["focus", "politics", "technology", "production", "decision_status", "characters", "focus_tree", "units", "deployment", "intelligence_agency", "diplomacy"]);
const PRODUCTION_LINE_KEYS = new Set(["military_lines", "naval_lines", "ship_refit_lines", "general_lines"]);

// The scanning loops below are where almost all parse time goes (profiled: ~80%), so they
// compare charCodeAt() integers rather than one-character strings — same logic, much cheaper
// per character over a 60MB+ save.
const CH_SPACE = 32, CH_TAB = 9, CH_LF = 10, CH_CR = 13;
const CH_QUOTE = 34, CH_EQUALS = 61, CH_OPEN = 123, CH_CLOSE = 125;

function isWsCode(c) {
	return c === CH_SPACE || c === CH_TAB || c === CH_LF || c === CH_CR;
}

// Advances past one PDS "value" starting at index i (a `{...}` block, a "quoted string",
// or a bare token), returning the index just past it. Does not allocate substrings.
function skipValue(text, i) {
	const n = text.length;
	while (i < n && isWsCode(text.charCodeAt(i))) i++;
	if (i >= n) return i;
	const ch = text.charCodeAt(i);
	if (ch === CH_OPEN) {
		let depth = 0;
		const switchAt = i + FAST_SKIP_AFTER;
		for (; i < n; i++) {
			// Still open after FAST_SKIP_AFTER chars: it's a big block (e.g. a whole country) —
			// finish it with indexOf jumps instead. Never mid-quote here: quotes are consumed
			// whole within one iteration below.
			if (i >= switchAt) return skipBlockTail(text, i, depth);
			const c = text.charCodeAt(i);
			if (c === CH_QUOTE) {
				// Skip the whole quoted string: braces inside it don't count. The loop's own i++
				// then steps past the closing quote.
				i++;
				while (i < n && text.charCodeAt(i) !== CH_QUOTE) i++;
				if (i >= n) break; // unterminated quote: runs to the end, as before
				continue;
			}
			if (c === CH_OPEN) depth++;
			else if (c === CH_CLOSE) {
				depth--;
				if (depth === 0) {
					i++;
					break;
				}
			}
		}
		return i;
	}
	if (ch === CH_QUOTE) {
		i++;
		while (i < n && text.charCodeAt(i) !== CH_QUOTE) i++;
		return i + 1;
	}
	while (i < n) {
		const c = text.charCodeAt(i);
		if (isWsCode(c) || c === CH_OPEN || c === CH_CLOSE) break;
		i++;
	}
	return i;
}

// skipValue's char loop handles small blocks; past this many chars it hands off to
// skipBlockTail. Small blocks must stay on the char loop: indexOf may search well past a tiny
// block's end for the next brace/quote, which would cost more than it saves.
const FAST_SKIP_AFTER = 4096;

// Finishes skipping a `{...}` block from index i, already `depth` braces deep (i is not inside
// a quoted string), returning the index just past its closing brace — exactly what continuing
// skipValue's char loop would return, including the unterminated cases (end of text). Instead
// of looking at every char, it jumps between the next `{`, `}` and `"` using indexOf (native
// search), which is ~3-4x faster on the 50MB countries block. Each of the three positions only
// ever moves forward, so the total searching stays linear in the block's size.
function skipBlockTail(text, i, depth) {
	const n = text.length;
	let nOpen = text.indexOf("{", i);
	let nClose = text.indexOf("}", i);
	let nQuote = text.indexOf('"', i);
	if (nOpen < 0) nOpen = n;
	if (nClose < 0) nClose = n;
	if (nQuote < 0) nQuote = n;
	for (;;) {
		if (nQuote < nOpen && nQuote < nClose) {
			// A quoted string comes first: braces inside it don't count, so jump past it and
			// re-find any brace position that fell inside it.
			const closeQuote = text.indexOf('"', nQuote + 1);
			if (closeQuote < 0) return n; // unterminated quote runs to the end
			const from = closeQuote + 1;
			if (nOpen < from) {
				nOpen = text.indexOf("{", from);
				if (nOpen < 0) nOpen = n;
			}
			if (nClose < from) {
				nClose = text.indexOf("}", from);
				if (nClose < 0) nClose = n;
			}
			nQuote = text.indexOf('"', from);
			if (nQuote < 0) nQuote = n;
			continue;
		}
		if (nOpen < nClose) {
			depth++;
			nOpen = text.indexOf("{", nOpen + 1);
			if (nOpen < 0) nOpen = n;
			continue;
		}
		if (nClose >= n) return n; // unterminated block runs to the end
		depth--;
		if (depth === 0) return nClose + 1;
		nClose = text.indexOf("}", nClose + 1);
		if (nClose < 0) nClose = n;
	}
}

// Splits a body that's a flat sequence of anonymous `{...}` `{...}` ... entries (an array of
// objects with no key of their own) into each entry's own raw inner text, preserving object
// boundaries — unlike walkAndCapture, which (see its own comment below) FLATTENS anonymous
// entries into one shared token stream, losing which field belonged to which object. That's
// fine when every entry has the exact same fields in the same order (appointed_advisors), but
// wrong the moment entries vary in shape — e.g. a country's unit_modifiers array mixes dozens
// of differently-shaped modifier objects (from doctrines, laws, techs, traits, ...), where
// only SOME entries even have an `id=` field; flattening there would pair up `type=`/`id=`
// values that never belonged to the same object. Use this instead whenever entries aren't
// guaranteed uniform.
function splitAnonymousBlocks(text) {
	const blocks = [];
	const n = text.length;
	let i = 0;
	while (i < n) {
		while (i < n && isWsCode(text.charCodeAt(i))) i++;
		if (i >= n) break;
		if (text.charCodeAt(i) === CH_OPEN) {
			const start = i + 1;
			const end = skipValue(text, i);
			blocks.push(text.slice(start, Math.max(start, end - 1)));
			i = end;
		} else {
			// Not an anonymous block at this position — malformed for this helper's assumed
			// shape; skip defensively rather than looping forever.
			i++;
		}
	}
	return blocks;
}

// Walks a flat sequence of `key=value` / `key={...}` / `key="..."` pairs at the top level
// of `text`. For every key where shouldCapture(key) is true, records the value as a string
// (a `{...}` value's inner text, or a quoted/bare scalar with quotes stripped), pushed onto
// an array so repeated keys collect naturally. A bare anonymous `{...}` entry (no leading
// key — e.g. an array of objects) has its own opening/closing braces skipped one character
// at a time, which flattens its inner key=value pairs into this same top-level walk; that's
// intentional and relied on by appointed_advisors (array of {slot, character} objects) —
// see extractAppointedAdvisors, which zips the resulting parallel arrays back together. For
// anonymous entries that AREN'T uniform in shape, use splitAnonymousBlocks instead.
// Everything not captured is skipped without allocation. Returns a Map<key, string[]>.
function walkAndCapture(text, shouldCapture) {
	const out = new Map();
	walkEntries(text, 0, shouldCapture, out, false);
	return out;
}

// Same as walkAndCapture on the body of the `{...}` block whose opening brace sits at openIdx,
// but walks it in place inside `text` and finds the block's end in that same pass — instead of
// first running skipValue over the whole block just to slice its body out, then walking it a
// second time. Used for the top-level countries block, which is ~80% of a save (50MB+), so
// that saved pass is most of a save's parse time. Returns { entries, end } (end = just past
// the closing brace).
function walkBlock(text, openIdx, shouldCapture) {
	const out = new Map();
	const end = walkEntries(text, openIdx + 1, shouldCapture, out, true);
	return { entries: out, end };
}

// Shared walker. With stopAtClose=false it runs to the end of `text` (walkAndCapture). With
// stopAtClose=true it stops just past the `}` that closes the enclosing block — tracking stray
// anonymous `{ }` pairs at this level, which walkAndCapture flattens over (see its comment),
// so their closing braces aren't mistaken for the block's own end.
function walkEntries(text, i, shouldCapture, out, stopAtClose) {
	const n = text.length;
	let anonDepth = 0;
	while (i < n) {
		let c = text.charCodeAt(i);
		if (isWsCode(c)) {
			i++;
			continue;
		}
		if (c === CH_CLOSE || c === CH_OPEN) {
			if (stopAtClose) {
				if (c === CH_OPEN) anonDepth++;
				else if (anonDepth === 0) return i + 1;
				else anonDepth--;
			}
			// Otherwise malformed/unexpected (or an anonymous entry being flattened) — skip one
			// char defensively rather than looping forever.
			i++;
			continue;
		}
		const keyStart = i;
		while (i < n) {
			c = text.charCodeAt(i);
			if (c === CH_EQUALS || c === CH_OPEN || c === CH_CLOSE || isWsCode(c)) break;
			i++;
		}
		const key = text.slice(keyStart, i);
		while (i < n && isWsCode(text.charCodeAt(i))) i++;
		if (text.charCodeAt(i) !== CH_EQUALS) {
			// No '=' followed this token (e.g. a bare list entry) — nothing useful to key on, skip it.
			if (key.length === 0) i++;
			continue;
		}
		i++; // consume '='
		while (i < n && isWsCode(text.charCodeAt(i))) i++;
		if (key.length && shouldCapture(key)) {
			const v = text.charCodeAt(i);
			let start, end, val;
			if (v === CH_OPEN || v === CH_QUOTE) {
				// `{...}` body or "quoted string": capture the inside, without the delimiters.
				start = i + 1;
				end = skipValue(text, i);
				val = text.slice(start, Math.max(start, end - 1));
			} else {
				start = i;
				end = skipValue(text, i);
				val = text.slice(start, end);
			}
			const arr = out.get(key);
			if (arr) arr.push(val);
			else out.set(key, [val]);
			i = end;
			continue;
		}
		i = skipValue(text, i);
	}
	return i;
}

function firstMatch(re, text) {
	const m = re.exec(text);
	return m ? m[1] : undefined;
}

function allMatches(re, text) {
	const out = [];
	let m;
	re.lastIndex = 0;
	while ((m = re.exec(text)) !== null) out.push(m[1]);
	return out;
}

function parseFocus(body) {
	if (!body) return null;
	return {
		completed: allMatches(/completed="([^"]+)"/g, body),
		current: firstMatch(/current="([^"]+)"/, body) || null,
		progress: (() => {
			const v = firstMatch(/progress=([\d.]+)/, body);
			return v === undefined ? null : Number(v);
		})(),
		paused: firstMatch(/paused=(\w+)/, body) === "yes",
	};
}

function parsePolitics(body) {
	if (!body) return null;
	const ideasRaw = firstMatch(/ideas=\{([^}]*)\}/, body) || "";
	return {
		political_power: (() => {
			const v = firstMatch(/political_power=([\d.]+)/, body);
			return v === undefined ? null : Number(v);
		})(),
		ruling_party: firstMatch(/ruling_party=(\w+)/, body) || null,
		ideas: ideasRaw.split(/\s+/).map((s) => s.trim()).filter(Boolean),
	};
}

function parseTechnology(body) {
	if (!body) return null;
	// The real tech-id entries live one level deeper, under a "technologies" wrapper key
	// (technology={ override_icons_tag="..." technologies={ engines_1={...} ... } }).
	const outer = walkAndCapture(body, (k) => k === "technologies" || k === "slots" || k === "limited_use_bonus");
	const inner = outer.get("technologies");
	const techBody = inner && inner.length ? inner[0] : "";
	const entries = walkAndCapture(techBody, () => true);
	// Unslotting a tech keeps its research_points, so an entry with points is only actually
	// being researched if it's also listed under slots={}; the rest are paused partial progress.
	const slotsBody = (outer.get("slots") || [])[0];
	const slottedIds = new Set(slotsBody ? walkAndCapture(slotsBody, () => true).keys() : []);
	const done = [];
	const inProgress = [];
	for (const [id, bodies] of entries) {
		for (const entryBody of bodies) {
			const level = firstMatch(/level=(\d+)/, entryBody);
			// date="1936.1.1.12" in older saves, date=1936.1.1.12 (no quotes) in saves from
			// newer HOI4 patches (confirmed directly: both forms appear across different
			// batches of real saves) — match either ([^"\n]+ can't cross into the quote or
			// the next line either way, so the trailing "? is just an optional close-quote).
			const date = firstMatch(/date="?([^"\n]+)"?/, entryBody);
			// A design team assigned to this tech's category can grant it a speed bonus (the
			// "boost" the player sees in the research slot UI) — present on both finished and
			// in-progress entries whenever one applied.
			const bonusMatch = firstMatch(/design_team_bonus=([\d.]+)/, entryBody);
			const designTeamBonus = bonusMatch === undefined ? null : Number(bonusMatch);
			if (level !== undefined) {
				done.push({ id, level: Number(level), date: date || null, designTeamBonus });
			} else {
				const points = firstMatch(/research_points=([\d.]+)/, entryBody);
				if (points !== undefined) {
					// One-time research bonus (from a focus/decision) being spent on this tech:
					// bonus=1 is +100%, and limited_use_bonus={ 2 } points at the id of the
					// country-level bonus it came from. The save drops both once the tech finishes.
					// The leading \s keeps this from matching design_team_bonus=.
					const rb = firstMatch(/(?:^|\s)bonus=([\d.]+)/, entryBody);
					const rbIds = firstMatch(/limited_use_bonus=\{([^}]*)\}/, entryBody);
					inProgress.push({
						id,
						points: Number(points),
						designTeamBonus,
						slotted: !slotsBody || slottedIds.has(id),
						researchBonus: rb === undefined ? null : Number(rb),
						researchBonusIds: rbIds ? rbIds.trim().split(/\s+/).filter(Boolean).map(Number) : [],
					});
				}
			}
		}
	}
	// The country's pool of one-time research bonuses. Each is
	// { bonus=1 [uses=1] [claim=1] id=2 name="GER_autarky_efforts" category=industry }; the name is
	// the focus/decision that granted it. One that a tech is currently spending carries claim=1.
	const researchBonuses = (outer.get("limited_use_bonus") || []).map((b) => {
		const num = (re) => {
			const v = firstMatch(re, b);
			return v === undefined ? null : Number(v);
		};
		return {
			id: num(/(?:^|\s)id=(\d+)/),
			bonus: num(/(?:^|\s)bonus=([\d.]+)/),
			uses: num(/(?:^|\s)uses=(\d+)/),
			claimed: num(/(?:^|\s)claim=(\d+)/) === 1,
			name: firstMatch(/name="([^"]*)"/, b) || "",
			category: firstMatch(/category=(\w+)/, b) || "",
		};
	});
	return { done, inProgress, researchBonuses };
}

function parseProductionLine(body) {
	const num = (re) => {
		const v = firstMatch(re, body);
		return v === undefined ? null : Number(v);
	};
	return {
		priority: num(/priority=([\d.]+)/),
		active_factories: num(/active_factories=([\d.]+)/),
		requested_factories: num(/requested_factories=([\d.]+)/),
		produced: num(/produced=([\d.]+)/),
		cost: num(/cost=([\d.]+)/),
		// IC per day this line is putting out right now (factories, efficiency and bonuses included).
		speed: num(/(?:^|\s)speed=([\d.]+)/),
		equipment_id: (() => {
			const v = firstMatch(/equipment_variant_index=\{\s*id=(\d+)\s+type=(\d+)\s*\}/, body);
			return v === undefined ? null : Number(v);
		})(),
	};
}

// general_lines entries are NOT equipment production at all — they're the construction
// queue (factories, dockyards, infrastructure, forts, etc. being built), a totally
// different schema from military/naval/ship_refit lines: no equipment_variant_index, but a
// nested building={ template=... location=... } instead (template is the building type
// being built, e.g. "arms_factory", "industrial_complex", "infrastructure", "dockyard";
// location is the province id). Treating it like an equipment line was why it always showed
// up as "Unknown" equipment in an "Unknown" category — it was never an equipment id to begin
// with.
//
// Unlike military_lines/naval_lines/ship_refit_lines (which repeat the SAME key once per
// line — production={ military_lines={...} military_lines={...} ... }), general_lines is a
// single container that nests one "building={...}" entry per construction project inside
// it — production={ general_lines={ building={...} building={...} ... } }. Treating that
// single container as one line (the original bug here) meant every regex only ever matched
// the FIRST nested building, silently dropping every other in-progress construction project
// down to just one row.
function parseConstructionLine(body) {
	const num = (re) => {
		const v = firstMatch(re, body);
		return v === undefined ? null : Number(v);
	};
	return {
		priority: num(/priority=([\d.]+)/),
		active_factories: num(/active_factories=([\d.]+)/),
		amount: num(/amount=([\d.]+)/),
		produced: num(/produced=([\d.]+)/),
		cost: num(/cost=([\d.]+)/),
		template: firstMatch(/building=\{\s*template=(\S+)/, body) || null,
		location: (() => {
			const v = firstMatch(/building=\{\s*template=\S+\s*\n\s*location=(\d+)/, body);
			return v === undefined ? null : Number(v);
		})(),
	};
}

function parseGeneralLinesContainer(containerBody) {
	const entries = walkAndCapture(containerBody, (k) => k === "building");
	return (entries.get("building") || []).map(parseConstructionLine);
}

function parseProduction(body) {
	if (!body) return null;
	const entries = walkAndCapture(body, (k) => PRODUCTION_LINE_KEYS.has(k));
	const out = {};
	for (const key of PRODUCTION_LINE_KEYS) {
		if (key === "general_lines") {
			out[key] = (entries.get(key) || []).flatMap(parseGeneralLinesContainer);
		} else {
			out[key] = (entries.get(key) || []).map(parseProductionLine);
		}
	}
	return out;
}

// A country's own units={ division={...} division={...} ... } lists every division it
// currently has deployed, each referencing the division_template (see
// parseDivisionTemplates below, a GLOBAL top-level list, not nested per-country like this)
// it was built from via division_template_id={ id=N type=52 }. Tallying how many currently
// deployed divisions reference each template id is the only reliable way to tell an
// actively-used template from an effectively retired one — there's no explicit
// "decommissioned" flag on a template itself, it just sits there unused once nothing
// references it anymore.
function parseUnitCounts(body) {
	if (!body) return {};
	const entries = walkAndCapture(body, (k) => k === "division");
	const divisions = entries.get("division") || [];
	const counts = {};
	for (const divBody of divisions) {
		const m = /division_template_id=\{\s*id=(\d+)/.exec(divBody);
		if (!m) continue;
		counts[m[1]] = (counts[m[1]] || 0) + 1;
	}
	return counts;
}

function parseDecisionStatus(body) {
	if (!body) return null;
	const entries = walkAndCapture(body, () => true);
	const active = [];
	for (const [kind, bodies] of entries) {
		for (const entryBody of bodies) {
			const decision = firstMatch(/decision="([^"]+)"/, entryBody);
			// random_item entries are the decisions taken so far, count = how many times: a rise
			// between two saves means it was taken (again) in between.
			const count = firstMatch(/count=(\d+)/, entryBody);
			if (decision) active.push(count ? { kind, decision, count: Number(count) } : { kind, decision });
		}
	}
	return active;
}

function parseAppointedAdvisors(charactersBody) {
	if (!charactersBody) return [];
	// appointed_advisors lives under the country's "characters" block, not directly under
	// the country itself: characters={ appointed_advisors={ {slot=... character={..}} ... } }
	const outer = walkAndCapture(charactersBody, (k) => k === "appointed_advisors");
	const body = (outer.get("appointed_advisors") || [])[0];
	if (!body) return [];
	// appointed_advisors={ { slot="..." character={ id=N type=T } } { slot=... } ... } —
	// an array of anonymous objects, which walkAndCapture flattens into parallel arrays
	// (see its doc comment); zip them back together in order.
	const entries = walkAndCapture(body, (k) => k === "slot" || k === "character");
	const slots = entries.get("slot") || [];
	const chars = entries.get("character") || [];
	const out = [];
	for (let i = 0; i < slots.length; i++) {
		const m = /id=(\d+)/.exec(chars[i] || "");
		out.push({ slot: slots[i], characterId: m ? Number(m[1]) : null });
	}
	return out;
}

// deployment={ ... unit_modifiers={ {category_army={...} type=grand_doctrine number=0
// id=new_mobile_warfare} {type=sub_doctrine number=0 id=infantry_doctrine_1} ... } ... } —
// unit_modifiers is nested inside the country's `deployment` block, not top-level (confirmed
// by walking its raw brace context directly — COUNTRY_FIELD_KEYS alone won't reach it, since
// walkAndCapture only looks at the top level, not inside unrelated keys it didn't capture).
// It's an array of anonymous modifier objects from every source (doctrines, laws, techs,
// traits, ...), NOT uniform in shape (most don't even have an `id=` field), so this must use
// splitAnonymousBlocks (preserves each entry's own body) rather than walkAndCapture's
// flattening (which would pair up type/id values from entirely different objects — verified
// directly: 162 `type=` entries but only 19 `id=` entries in a real save, so a naive
// parallel-array zip is simply wrong here).
function parseDoctrines(deploymentBody) {
	if (!deploymentBody) return { grand: [], sub: [] };
	const outer = walkAndCapture(deploymentBody, (k) => k === "unit_modifiers");
	const unitModifiersBody = (outer.get("unit_modifiers") || [])[0];
	if (!unitModifiersBody) return { grand: [], sub: [] };
	const grand = [];
	const sub = [];
	for (const block of splitAnonymousBlocks(unitModifiersBody)) {
		const typeMatch = /(?:^|\n)\s*type=(\w+)/.exec(block);
		if (!typeMatch) continue;
		const idMatch = /(?:^|\n)\s*id=(\w+)/.exec(block);
		if (!idMatch) continue;
		if (typeMatch[1] === "grand_doctrine") grand.push(idMatch[1]);
		else if (typeMatch[1] === "sub_doctrine") sub.push(idMatch[1]);
	}
	return { grand, sub };
}

// The AUTHORITATIVE doctrine source (replaces parseDoctrines above wherever available — kept
// only as a fallback for a tag outside COUNTRY_DOCTRINE_INDEX). unit_modifiers only ever
// reflects doctrines that have produced an active gameplay modifier; confirmed directly against
// a real save that a country can have a Grand Doctrine assigned to a folder (e.g. Air) with
// zero matching unit_modifiers entries, which made that folder wrongly look unassigned. This
// instead reads the save's own top-level `doctrine={countries={ {folder={...}} {folder={...}}
// ... }}` array, which explicitly states `grand_doctrine=`/`folder=`/`sub_doctrine=` per
// folder — but it's POSITIONAL, not tag-keyed, so each tag's slot has to be known up front.
//
// That position was reverse-engineered and VERIFIED against a real save: it's the tag's index
// (1-based; index 0 is a reserved/unused slot) in country-tag load order — the mod's own
// common/country_tags/*.txt files (in file-then-line order), followed by the base game's
// common/country_tags/*.txt files for any tag the mod doesn't already define. Confirmed exactly:
// that ordering produces 441 total slots for 440 unique tags + 1 reserved, matching the save's
// actual doctrine.countries array length, and GER's slot at that computed index held exactly
// GER's known land doctrine (new_mobile_warfare + its known 8 subdoctrine picks).
//
// Regenerate if the mod's or base game's country_tags files change:
//   node -e "<see the derivation in extract-country-tag-order.js>"
const COUNTRY_DOCTRINE_INDEX = {
	GER: 1, ENG: 2, SOV: 3, FRA: 5, SPR: 15, ITA: 16, ROM: 17, BUL: 26, HUN: 30,
	AST: 33, CAN: 37, JAP: 48, SAF: 60, USA: 68, RAJ: 78, UKR: 100, MAN: 113,
};

function parseCountryDoctrineBlock(block) {
	const outer = walkAndCapture(block, (k) => k === "folder");
	const foldersBody = (outer.get("folder") || [])[0];
	if (!foldersBody) return { grand: [], sub: [] };
	const grand = [];
	const sub = [];
	for (const entry of splitAnonymousBlocks(foldersBody)) {
		const grandMatch = /(?:^|\n)\s*grand_doctrine="([^"]+)"/.exec(entry);
		if (grandMatch) grand.push(grandMatch[1]);
		for (const m of entry.matchAll(/(?:^|\n)\s*sub_doctrine="([^"]+)"/g)) sub.push(m[1]);
	}
	return { grand, sub };
}

// Parsed ONCE per save (not per-country) — the doctrine.countries array covers every tag in
// the game at once, so there's no reason to re-scan it per country the way parseDoctrines does.
function parseAllCountryDoctrines(text, tags) {
	const out = {};
	const docIdx = text.indexOf("\ndoctrine={");
	if (docIdx === -1) return out;
	const docBrace = text.indexOf("{", docIdx);
	const docEnd = skipValue(text, docBrace);
	const docBody = text.slice(docBrace + 1, Math.max(docBrace + 1, docEnd - 1));
	const ctrOuter = walkAndCapture(docBody, (k) => k === "countries");
	const ctrBody = (ctrOuter.get("countries") || [])[0];
	if (!ctrBody) return out;
	const blocks = splitAnonymousBlocks(ctrBody);
	for (const tag of tags) {
		const idx = COUNTRY_DOCTRINE_INDEX[tag];
		if (idx === undefined || !blocks[idx]) continue;
		out[tag] = parseCountryDoctrineBlock(blocks[idx]);
	}
	return out;
}

// production={ ... industrial_organisations={ TPMP_generic_assault_tank_organization={
// size=0 funds=0 ... } GER_focke_wulf_organization={ size=1 funds=686.945 policy=... } ... }
// ... } — nested inside the country's `production` block (confirmed by walking its raw
// brace context directly, same as deployment/unit_modifiers above), not top-level. Every
// country starts with ~20+ template organization slots that were never actually founded
// (size=0, blank name, no chosen policy) — those are filtered out here, not just at render
// time, since they're not real organizations, just unused options.
function parseMIOs(productionBody) {
	if (!productionBody) return [];
	const outer = walkAndCapture(productionBody, (k) => k === "industrial_organisations");
	const orgsBody = (outer.get("industrial_organisations") || [])[0];
	if (!orgsBody) return [];
	const orgs = walkAndCapture(orgsBody, () => true);
	const out = [];
	for (const [id, bodies] of orgs) {
		const orgBody = bodies[bodies.length - 1];
		const num = (re) => {
			const v = firstMatch(re, orgBody);
			return v === undefined ? null : Number(v);
		};
		const size = num(/(?:^|\n)\s*size=([\d.]+)/);
		if (!size || size < 1) continue;
		const policyMatch = /(?:^|\n)\s*policy=(\w+)/.exec(orgBody);
		// unlocked={ trait="generic_mio_trait_standard_infantry_1b" } appears once per node the
		// player has actually spent points to unlock in this MIO's upgrade tree (its own small
		// skill-tree-style grid, separate from the org's level/size) — NOT the free initial_trait
		// every org starts with, which never appears in this list.
		const traits = [...orgBody.matchAll(/unlocked=\{\s*trait="([^"]+)"\s*\}/g)].map((m) => m[1]);
		out.push({
			id,
			size,
			funds: num(/(?:^|\n)\s*funds=([\d.]+)/) || 0,
			points: num(/(?:^|\n)\s*points=([\d.]+)/) || 0,
			researchBonus: num(/(?:^|\n)\s*research_bonus=([\d.]+)/) || 0,
			policy: policyMatch ? policyMatch[1] : null,
			traits,
		});
	}
	return out;
}

// One entry from intelligence_agency's operative={...} list. Per-operative `state=` must be
// matched as a WORD specifically (on_mission/on_capture/...) — a naive first-match regex
// would instead grab the NUMERIC state=<province id> nested inside that same operative's own
// mission sub-block (mission={ quiet_network={ target="SOV" state=219 } }), which appears
// earlier in the body than the operative's own real state field — verified directly against
// a real save, where both literally use the key name "state=" for unrelated things.
function parseOperative(opBody) {
	// id={ id=N type=4713 } at the very top of the body — the stable identity to diff
	// operatives across saves by, same convention as every other id'd entity in this parser
	// (equipment, characters, templates); matching on name alone would risk collisions.
	const idMatch = /(?:^|\n)\s*id=\{\s*id=(\d+)/.exec(opBody);
	const nameToken = firstMatch(/(?:^|\n)\s*name="([^"]*)"/, opBody);
	const skill = firstMatch(/(?:^|\n)\s*skill=(\d+)/, opBody);
	const experience = firstMatch(/(?:^|\n)\s*experience=([\d.]+)/, opBody);
	const traitsMatch = /(?:^|\n)\s*traits=\{([^}]*)\}/.exec(opBody);
	const traits = traitsMatch ? traitsMatch[1].trim().split(/\s+/).filter(Boolean) : [];
	const state = firstMatch(/(?:^|\n)\s*state=([a-zA-Z_]+)/, opBody) || "available";

	let mission = null;
	const midx = opBody.search(/(?:^|\n)\s*mission\s*=\s*\{/);
	if (midx !== -1) {
		const braceIdx = opBody.indexOf("{", midx);
		const mEnd = skipValue(opBody, braceIdx);
		const missionBody = opBody.slice(braceIdx + 1, mEnd - 1);
		const missionEntries = walkAndCapture(missionBody, () => true);
		const [missionType] = missionEntries.keys();
		if (missionType) {
			const innerBody = missionEntries.get(missionType)[0];
			const target = firstMatch(/target="([^"]*)"/, innerBody);
			mission = { type: missionType, target: target || null };
		}
	}

	return {
		id: idMatch ? Number(idMatch[1]) : null,
		nameToken: nameToken || null,
		skill: skill != null ? Number(skill) : null,
		experience: experience != null ? Number(experience) : null,
		traits,
		state,
		mission,
	};
}

// intelligence_agency={ name="Abwehr" is_created=yes upgrade_progress=24 upgrades={
// upgrade_form_department=1 upgrade_passive_defense=4 ... } operative={...} operative={...}
// ... } — a top-level field of the country body (confirmed directly). is_created=no gates an
// agency that was never actually founded, even though the data structure exists either way.
function parseSpyAgency(agencyBody) {
	if (!agencyBody) return null;
	const isCreated = firstMatch(/(?:^|\n)\s*is_created=(\w+)/, agencyBody);
	if (isCreated !== "yes") return null;
	const name = firstMatch(/(?:^|\n)\s*name="([^"]*)"/, agencyBody);
	const upgradeProgress = firstMatch(/(?:^|\n)\s*upgrade_progress=([\d.]+)/, agencyBody);

	const outer = walkAndCapture(agencyBody, (k) => k === "upgrades" || k === "operative");
	const upgradesBody = (outer.get("upgrades") || [])[0] || "";
	const upgradeEntries = walkAndCapture(upgradesBody, () => true);
	const upgrades = {};
	for (const [key, bodies] of upgradeEntries) upgrades[key] = Number(bodies[0]);

	const operatives = (outer.get("operative") || []).map(parseOperative);

	return {
		name: name || null,
		upgradeProgress: upgradeProgress != null ? Number(upgradeProgress) : 0,
		upgrades,
		operatives,
	};
}

// Attachés currently posted, from diplomacy > active_relations: { from, to, since } (sender, receiver,
// the day it was sent). The block lists relations both ways, so the caller keeps the ones it sent.
function parseAttaches(diplomacyBody) {
	const out = [];
	if (!diplomacyBody) return out;
	const re = /send_attache=\{\s*first="?(\w+)"?\s*second="?(\w+)"?\s*start_date="?([\d.]+)"?/g;
	let m;
	while ((m = re.exec(diplomacyBody)) !== null) out.push({ from: m[1], to: m[2], since: m[3] });
	return out;
}

function extractCountryFields(body) {
	const captured = walkAndCapture(body, (k) => COUNTRY_FIELD_KEYS.has(k));
	const get = (k) => {
		const arr = captured.get(k);
		return arr && arr.length ? arr[0] : undefined;
	};
	return {
		focus: parseFocus(get("focus")),
		politics: parsePolitics(get("politics")),
		technology: parseTechnology(get("technology")),
		production: parseProduction(get("production")),
		decisions: parseDecisionStatus(get("decision_status")),
		advisors: parseAppointedAdvisors(get("characters")),
		focusTreeId: get("focus_tree") || null,
		unitCounts: parseUnitCounts(get("units")),
		doctrines: parseDoctrines(get("deployment")),
		mios: parseMIOs(get("production")),
		spyAgency: parseSpyAgency(get("intelligence_agency")),
		attaches: parseAttaches(get("diplomacy")),
	};
}

// Builds a lookup of every named character who can hold an advisor slot, keyed by their
// numeric character id (as referenced from appointed_advisors). Character definitions are
// static for the life of a game, so callers should only do this once (e.g. for the first
// loaded save), not per save — it's the one part of the save worth treating as a shared
// reference table rather than re-parsing per file.
function extractAdvisorRoster(text) {
	const idx = text.indexOf("\ncharacter_manager={");
	if (idx === -1) return new Map();
	const braceIdx = text.indexOf("{", idx);
	const end = skipValue(text, braceIdx);
	const body = text.slice(braceIdx + 1, end - 1);

	const top = walkAndCapture(body, (k) => k === "historical" || k === "dynamic");
	const roster = new Map();
	for (const groupBody of [...(top.get("historical") || []), ...(top.get("dynamic") || [])]) {
		const chars = walkAndCapture(groupBody, (k) => k === "character");
		for (const charBody of chars.get("character") || []) {
			const idMatch = /(?:^|\n)\s*id=\{\s*id=(\d+)/.exec(charBody);
			if (!idMatch) continue;
			const charFields = walkAndCapture(charBody, (k) => k === "advisors");
			const advisorsBody = (charFields.get("advisors") || [])[0];
			if (!advisorsBody) continue; // not an advisor-capable character, skip — most aren't
			const advisorFields = walkAndCapture(advisorsBody, (k) => k === "advisor");
			const advisorBody = (advisorFields.get("advisor") || [])[0];
			if (!advisorBody) continue;
			const slot = firstMatch(/slot="([^"]+)"/, advisorBody);
			const ideaToken = firstMatch(/idea_token="([^"]+)"/, advisorBody);
			const cost = firstMatch(/political_power=([\d.]+)/, advisorBody);
			const name = firstMatch(/(?:^|\n)\s*name="([^"]+)"/, charBody);
			// The advisor's own flavor tagline (e.g. "navy_screen_2" -> "Screens (Expert)",
			// "silent_workhorse") — a SEPARATE traits={} field inside advisor={}, not to be
			// confused with a military leader's own combat traits (navy_leader={ traits={...} }
			// elsewhere in the same character, a different concept entirely).
			const traitsMatch = /(?:^|\n)\s*traits=\{([^}]*)\}/.exec(advisorBody);
			const traits = traitsMatch ? allMatches(/"([^"]+)"/g, traitsMatch[1]) : [];
			roster.set(Number(idMatch[1]), {
				name: name || ideaToken || "unknown",
				slot: slot || null,
				ideaToken: ideaToken || null,
				cost: cost === undefined ? null : Number(cost),
				traits,
			});
		}
	}
	// Force real, independent string copies before returning. Every string value above came
	// from `.slice()`/regex-capture on `text` (possibly 60-90MB), and V8 represents those as
	// SlicedStrings that keep the ENTIRE parent buffer alive for as long as this tiny
	// extracted piece is referenced anywhere — see the longer comment on parseSave's return
	// below for the full story. Without this, a roster built once from one save still pins
	// that whole file's raw text in memory for the rest of the session.
	return new Map([...roster.entries()].map(([id, info]) => [id, JSON.parse(JSON.stringify(info))]));
}

// Builds a lookup of every equipment variant instance ever created in the game, keyed by
// the numeric id referenced from a production line's equipment_variant_index, to the
// archetype name it was built from (e.g. "light_tank_chassis_1936") — which category-extract
// tooling (see extract-equipment-categories.js) can resolve to a human category like "Tanks".
// Equipment ids only ever get added, never reused/removed, so — like the advisor roster —
// this only needs building once per batch, from whichever save has the most complete set
// (in practice, the latest one), not once per file.
function extractEquipmentRoster(text) {
	const idx = text.indexOf("\nequipments={");
	if (idx === -1) return new Map();
	const braceIdx = text.indexOf("{", idx);
	const end = skipValue(text, braceIdx);
	const body = text.slice(braceIdx + 1, end - 1);

	const entries = walkAndCapture(body, () => true);
	const roster = new Map();
	for (const [archetypeKey, bodies] of entries) {
		for (const entryBody of bodies) {
			const idMatch = /(?:^|\n)\s*id=\{\s*id=(\d+)/.exec(entryBody);
			if (idMatch) roster.set(Number(idMatch[1]), archetypeKey);
		}
	}
	return new Map([...roster.entries()].map(([id, key]) => [id, JSON.parse(JSON.stringify(key))]));
}

// player_countries={ ENG={ user="Some Name" country_leader=yes id=5 } ENG={ user="Other" ... } ... }
// — a tag can legitimately appear more than once (a co-op second player, or a replacement
// mid-campaign taking over from a previous one); this collects every distinct username seen
// against each tracked tag, in save order, and leaves ordering/aggregation ACROSS saves to
// the caller (a country's actual player(s) can also change from one save to the next).
function parsePlayerCountries(text, tags) {
	const idx = text.indexOf("\nplayer_countries={");
	if (idx === -1) return {};
	const braceIdx = text.indexOf("{", idx);
	const end = skipValue(text, braceIdx);
	const body = text.slice(braceIdx + 1, end - 1);

	const entries = walkAndCapture(body, (tag) => tags.has(tag));
	const out = {};
	for (const [tag, bodies] of entries) {
		const names = [];
		for (const entryBody of bodies) {
			const m = /user="([^"]*)"/.exec(entryBody);
			if (m && m[1] && !names.includes(m[1])) names.push(m[1]);
		}
		if (names.length) out[tag] = names;
	}
	return out;
}

// states={ 1={ buildings={ arms_factory={level=N ...} industrial_complex={level=M ...} ... }
//   owner="TAG" ... } 2={ ... } ... } — a country's actual current military/civilian
// factory count isn't stored as a single field anywhere; it only exists as the sum of
// arms_factory/industrial_complex building levels across every state it currently holds.
// Uses `controller` (who currently holds/runs the state) over `owner` (original legal
// owner) when they differ — an occupied enemy state's factories count toward whoever
// actually controls them, same as the in-game top-bar factory count works; `controller` is
// only present in the save at all when it differs from `owner`, so this falls back cleanly.
// How many of one building a state has. Newer saves: arms_factory={ level=7 ... }. Older saves
// (the 2025 games): arms_factory={ level={ 100.000 100.000 ... } }, one health value per building.
function buildingLevel(stateBody, key) {
	const m = new RegExp(`(?:^|\\s)${key}=\\{\\s*level=(\\d+|\\{[^}]*\\})`).exec(stateBody);
	if (!m) return 0;
	return m[1].startsWith("{") ? (m[1].match(/[\d.]+/g) || []).length : Number(m[1]);
}

function parseStateFactories(text, tags) {
	const idx = text.indexOf("\nstates={");
	if (idx === -1) return {};
	const braceIdx = text.indexOf("{", idx);
	const end = skipValue(text, braceIdx);
	const body = text.slice(braceIdx + 1, end - 1);

	const entries = walkAndCapture(body, () => true);
	const totals = {};
	for (const bodies of entries.values()) {
		for (const stateBody of bodies) {
			const controllerMatch = /(?:^|\n)\s*controller="([A-Za-z]{2,4})"/.exec(stateBody);
			const ownerMatch = /(?:^|\n)\s*owner="([A-Za-z]{2,4})"/.exec(stateBody);
			const tag = ((controllerMatch || ownerMatch || [])[1] || "").toUpperCase();
			if (!tag || !tags.has(tag)) continue;
			if (!totals[tag]) totals[tag] = { mil: 0, civ: 0, dockyard: 0 };
			totals[tag].mil += buildingLevel(stateBody, "arms_factory");
			totals[tag].civ += buildingLevel(stateBody, "industrial_complex");
			totals[tag].dockyard += buildingLevel(stateBody, "dockyard");
		}
	}
	return totals;
}

// Tallies unit-type occurrences within one named sub-block of a division_template body
// (e.g. its `regiments={ infantry={..} infantry={..} artillery_brigade={..} }`) into
// [{type, count}, ...] — each entry inside is one battalion/company slot, so counting
// occurrences of each key IS the composition.
function tallyUnitTypes(sectionBody) {
	if (!sectionBody) return [];
	const entries = walkAndCapture(sectionBody, () => true);
	return [...entries.entries()].map(([type, bodies]) => ({ type, count: bodies.length }));
}

// division_templates={ division_template={ id={id=N type=52} name="..." country="TAG"
// regiments={...} regimental_support={...} support={...} ... } ... } — a GLOBAL top-level
// list of every division template ever created by every country in the game (not nested
// per-country, unlike most other country data), matched to its owner via the template's own
// `country=` field. Paired with parseUnitCounts (which tallies how many CURRENT divisions
// reference each template id) by the caller to tell which templates are still in active use.
//
// A template's actual composition lives in three separate sub-blocks: `regiments` (the main
// combat battalions/brigades, arranged in the designer's grid), `regimental_support`
// (artillery attached directly to regiments — a different slot from the classic support
// company row), and `support` (support companies, normally at most one of each type). A
// template's NAME alone (often a player-chosen label like "2w" or "Slopper") says nothing
// about what's actually in it, so this pulls all three so the UI can show real composition.
function parseDivisionTemplates(text, tags) {
	const idx = text.indexOf("\ndivision_templates={");
	if (idx === -1) return {};
	const braceIdx = text.indexOf("{", idx);
	const end = skipValue(text, braceIdx);
	const body = text.slice(braceIdx + 1, end - 1);

	const entries = walkAndCapture(body, (k) => k === "division_template");
	const bodies = entries.get("division_template") || [];
	const out = {};
	for (const templateBody of bodies) {
		const tag = ((/(?:^|\n)\s*country="([A-Za-z]{2,4})"/.exec(templateBody) || [])[1] || "").toUpperCase();
		if (!tag || !tags.has(tag)) continue;
		const idMatch = /(?:^|\n)\s*id=\{\s*id=(\d+)/.exec(templateBody);
		if (!idMatch) continue;
		const name = (/(?:^|\n)\s*name="([^"]*)"/.exec(templateBody) || [])[1] || `Template #${idMatch[1]}`;

		const sections = walkAndCapture(templateBody, (k) => k === "regiments" || k === "regimental_support" || k === "support");
		const combat = tallyUnitTypes((sections.get("regiments") || [])[0]);
		const regimentalSupport = tallyUnitTypes((sections.get("regimental_support") || [])[0]);
		const support = tallyUnitTypes((sections.get("support") || [])[0]);

		if (!out[tag]) out[tag] = [];
		out[tag].push({ id: Number(idMatch[1]), name, combat, regimentalSupport, support });
	}
	return out;
}

function dateSortKey(dateStr) {
	if (!dateStr) return 0;
	const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(dateStr);
	if (!m) return 0;
	const [, y, mo, d, h] = m.map(Number);
	return y * 1e6 + mo * 1e4 + d * 1e2 + h;
}

// Main entry point. text: full contents of a .hoi4 save file (string).
function parseSave(text, targetTags) {
	// Only plain-text saves can be read. Binary ones (the game's default save format) and
	// compressed ones would otherwise "parse" into an empty save without any error.
	const kind = String(text.slice(0, 8)).replace(/^﻿/, "");
	if (!kind.startsWith("HOI4txt")) {
		throw new Error(kind.startsWith("HOI4bin") ? "binary save (only text saves can be read)"
			: kind.startsWith("PK") ? "compressed save (only uncompressed text saves can be read)"
			: "not a HOI4 save file");
	}
	const tags = new Set(targetTags || TARGET_TAGS);

	// Wide enough to survive a long player_countries list (large MP games) pushing
	// start_date/game_unique_id further down than the first ~1-2KB.
	const header = text.slice(0, 20000);
	// date="1936.2.1.1" in older saves, date=1936.2.1.1 (no quotes) in saves from newer HOI4
	// patches (confirmed directly against a real "melted" save from this week: date and
	// start_date came through unquoted while game_unique_id/version stayed quoted) — match
	// either form, here and everywhere else a date gets pulled out of the save text.
	const date = firstMatch(/^date="?([^"\n]+)"?/m, header) || null;
	const startDate = firstMatch(/^start_date="?([^"\n]+)"?/m, header) || null;
	const gameUniqueId = firstMatch(/^game_unique_id="([^"]+)"/m, header) || null;
	const version = firstMatch(/^version="([^"]+)"/m, header) || null;

	const playerCountries = parsePlayerCountries(text, tags);
	const stateFactories = parseStateFactories(text, tags);
	const divisionTemplates = parseDivisionTemplates(text, tags);
	const countryDoctrines = parseAllCountryDoctrines(text, tags);

	const countriesIdx = text.indexOf("\ncountries={");
	const countries = {};
	if (countriesIdx !== -1) {
		// One pass over the ~50MB countries block (see walkBlock), not two.
		const braceIdx = text.indexOf("{", countriesIdx);
		const { entries: tagEntries } = walkBlock(text, braceIdx, (tag) => tags.has(tag));
		for (const [tag, bodies] of tagEntries) {
			// A tag could legitimately appear more than once across the file's lifetime in
			// edge cases (e.g. re-tagged nations); keep the last body, matching save order.
			const body = bodies[bodies.length - 1];
			countries[tag] = extractCountryFields(body);
			if (countryDoctrines[tag]) countries[tag].doctrines = countryDoctrines[tag];
			countries[tag].attaches = countries[tag].attaches.filter((a) => a.from === tag).map(({ to, since }) => ({ to, since }));
			countries[tag].factories = stateFactories[tag] || { mil: 0, civ: 0, dockyard: 0 };
			const templates = divisionTemplates[tag] || [];
			const unitCounts = countries[tag].unitCounts || {};
			countries[tag].armyTemplates = templates.map((tpl) => ({
				id: tpl.id,
				name: tpl.name,
				count: unitCounts[tpl.id] || 0,
				combat: tpl.combat,
				regimentalSupport: tpl.regimentalSupport,
				support: tpl.support,
			}));
			delete countries[tag].unitCounts;
		}
	}

	// Force a real, independent copy before returning. Every string field above (down
	// through every focus id, idea token, character name, etc.) came from `.slice()` or a
	// regex capture group against `text`, which for a large save is 60-90MB+. V8 represents
	// those as SlicedStrings — cheap to create, but they keep a strong reference to the
	// ENTIRE PARENT BUFFER alive for as long as even one tiny extracted piece is still
	// referenced anywhere. Concretely: without this, holding onto the small `result` object
	// from one parsed save was silently keeping that save's full ~80MB raw text pinned in
	// memory for the rest of the session — across a real ~90-file weekly batch (many 70MB+),
	// that's 6-7GB of dead weight, enough to crash a tab or a Node process outright (verified
	// via validate-batch.js: heap grew unboundedly with cumulative file size processed until
	// this fix was added, after which it stayed flat regardless of batch size). JSON
	// round-tripping a small object is effectively free, so there's no reason not to always
	// do this.
	return JSON.parse(JSON.stringify({
		date,
		dateSortKey: dateSortKey(date),
		startDate,
		gameUniqueId,
		version,
		countries,
		playerCountries,
	}));
}

const HOI4Parser = { parseSave, TARGET_TAGS, dateSortKey, walkAndCapture, skipValue, splitAnonymousBlocks, extractAdvisorRoster, extractEquipmentRoster };

if (typeof module !== "undefined" && module.exports) {
	module.exports = HOI4Parser;
}
if (typeof self !== "undefined") {
	self.HOI4Parser = HOI4Parser;
}
