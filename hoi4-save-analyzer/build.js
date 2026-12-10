// Regenerates index.html from index.template.html by inlining:
//   - WORKER_BLOB_SOURCE: parser.js + worker.js, so the app's background Worker can be
//     built from a Blob (works even when index.html is opened via file://, see the
//     comment above its usage in the template for why that's necessary).
//   - PARSER_SOURCE / TIMELINE_BUILDER_SOURCE: parser.js and timeline-builder.js, inlined
//     directly as <script> bodies so the main thread has window.HOI4Parser/TimelineBuilder
//     without a separate <script src>. index.html must stay openable on its own (double
//     click, no server) — external <script src="parser.js"> tags would 404 the moment
//     someone shares just the .html file, so these get baked in exactly like everything else.
//   - FOCUS_TREES: focus-trees.json (from extract-focus-trees.js)
//   - LAW_IDEAS: law-ideas.json (from extract-idea-metadata.js)
//   - CHARACTER_NAMES: character-names.json (from extract-character-names.js)
//   - TECH_YEARS: tech-years.json (from extract-tech-years.js)
//   - TECH_COSTS: tech-costs.json (from extract-tech-costs.js)
//   - TECH_BONUS_SOURCES: tech-bonus-sources.json (from extract-tech-bonus-sources.js)
//   - TECH_NAMES: tech-names.json (from extract-tech-names.js)
//   - TECH_GRANTS: tech-grants.json (from extract-tech-grants.js)
//   - EQUIPMENT_CATEGORIES: equipment-categories.json (from extract-equipment-categories.js)
//   - TECH_CATEGORIES: tech-categories.json (from extract-tech-categories.js)
//
// Edit index.template.html (not index.html directly — it gets overwritten here) for any
// HTML/CSS/JS changes, then run: node build.js
const fs = require("fs");

let html = fs.readFileSync("index.template.html", "utf8");

const parserSrc = fs.readFileSync("parser.js", "utf8");
const timelineBuilderSrc = fs.readFileSync("timeline-builder.js", "utf8");
const workerWrapper = fs.readFileSync("worker.js", "utf8").replace(/^importScripts\(.*\);?\r?\n/m, "");
const workerBlobSource = JSON.stringify(parserSrc + "\n" + workerWrapper);

const focusTrees = fs.readFileSync("focus-trees.json", "utf8");
const lawIdeas = fs.readFileSync("law-ideas.json", "utf8");
// Decisions bought with political power (from extract-decisions.js): only name and price go in the page.
const decisions = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync("decisions.json", "utf8"))).map(([id, d]) => [id, d.timed ? [d.name, d.cost, 1] : [d.name, d.cost]])));
const characterNames = fs.readFileSync("character-names.json", "utf8");
const techYears = fs.readFileSync("tech-years.json", "utf8");
const techCosts = fs.readFileSync("tech-costs.json", "utf8");
const techBonusSources = fs.readFileSync("tech-bonus-sources.json", "utf8");
const techNames = fs.readFileSync("tech-names.json", "utf8");
const techGrants = fs.readFileSync("tech-grants.json", "utf8");
const equipmentCategories = fs.readFileSync("equipment-categories.json", "utf8");
const techCategories = fs.readFileSync("tech-categories.json", "utf8");
const countryColors = fs.readFileSync("country-colors.json", "utf8");
const doctrines = fs.readFileSync("doctrines.json", "utf8");
const mioTraits = fs.readFileSync("mio-traits.json", "utf8");
const advisorTraits = fs.readFileSync("advisor-traits.json", "utf8");
const stateNames = fs.readFileSync("state-names.json", "utf8");

// Using a replacer FUNCTION (not a plain string) for every substitution below: the file
// contents being spliced in (JS source, JSON data) can legitimately contain "$"-sequences
// (e.g. "$&", "$1", regex end-anchors) that String.replace would otherwise reinterpret as
// its own special replacement patterns and silently corrupt the output.
const inline = (marker, content) => {
	html = html.replace(marker, () => content);
};

inline("/*__WORKER_BLOB_SOURCE__*/", workerBlobSource);
inline("/*__PARSER_SOURCE__*/", parserSrc);
inline("/*__TIMELINE_BUILDER_SOURCE__*/", timelineBuilderSrc);
inline("/*__FOCUS_TREES__*/", focusTrees);
inline("/*__LAW_IDEAS__*/", lawIdeas);
inline("/*__DECISIONS__*/", decisions);
inline("/*__CHARACTER_NAMES__*/", characterNames);
inline("/*__TECH_YEARS__*/", techYears);
inline("/*__TECH_COSTS__*/", techCosts);
inline("/*__TECH_BONUS_SOURCES__*/", techBonusSources);
inline("/*__TECH_NAMES__*/", techNames);
inline("/*__TECH_GRANTS__*/", techGrants);
inline("/*__EQUIPMENT_CATEGORIES__*/", equipmentCategories);
inline("/*__TECH_CATEGORIES__*/", techCategories);
inline("/*__COUNTRY_COLORS__*/", countryColors);
inline("/*__DOCTRINES__*/", doctrines);
inline("/*__MIO_TRAITS__*/", mioTraits);
inline("/*__MIO_TRAITS_OLD__*/", fs.readFileSync("mio-traits-pre-rework.json", "utf8"));
inline("/*__ADVISOR_TRAITS__*/", advisorTraits);
inline("/*__STATE_NAMES__*/", stateNames);

fs.writeFileSync("index.html", html);
console.log("Wrote index.html, size:", fs.statSync("index.html").size);
