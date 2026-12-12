// Turns an array of parsed save results (from parser.js) into per-country timelines.
// Pure JS, no browser/Node-specific APIs.

// HOI4 dates are "YYYY.M.D.H" — plain string comparison breaks month/day ordering
// (e.g. "1936.10.21" would sort before "1936.2.5"), so always compare via this key.
function dateSortKey(dateStr) {
	if (!dateStr) return 0;
	const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(dateStr);
	if (!m) return 0;
	const [, y, mo, d, h] = m.map(Number);
	return y * 1e6 + mo * 1e4 + d * 1e2 + h;
}

// A stable string fingerprint of a division template's actual composition (its regiments,
// regimental support, and support company slots), sorted so it doesn't matter what ORDER
// the save happens to list them in — only whether the composition itself changed (a player
// redesigning a template's layout, not just renaming it or gaining/losing divisions built
// from it).
function compositionSignature(tpl) {
	const norm = (arr) => (arr || []).map((x) => `${x.type}:${x.count}`).sort().join(",");
	return `combat[${norm(tpl.combat)}]|regsupport[${norm(tpl.regimentalSupport)}]|support[${norm(tpl.support)}]`;
}

function buildCountryTimeline(saves, tag) {
	// saves: array of parseSave() results, already sorted ascending by dateSortKey.
	const focusEvents = []; // { date, id, kind: 'completed' | 'in_progress' }
	const ppSeries = []; // { date, political_power }
	const ppEvents = []; // { date, kind: 'idea_adopted' | 'idea_removed', label } — laws vs. other
	// national spirits get split apart at render time using law-ideas.json, not here.
	const researchSnapshots = []; // { date, inProgress: [{id, points, designTeamBonus}] }
	const researchStartDate = {}; // techId -> date it FIRST appeared in-progress — i.e. when it
	// was actually slotted, not when it finished (researchDone's own date). A tech that goes
	// from "not in progress" straight to "done" between two loaded saves (started and finished
	// within one gap) never gets an entry here — its start genuinely wasn't observed, same
	// "before tracking"-style gap as everywhere else in this app, not a bug.
	const researchPauseDate = {}; // techId -> date it was last seen pulled out of a slot with progress kept
	const researchBonusUsed = {}; // techId -> { bonus, sources: [{name, category}] } last seen while in progress
	const researchSeenInProgress = {}; // techId -> first date it was seen with progress at all (slotted or paused, incl. the first save)
	let researchTrackingFrom = null; // date of the first save with tech data — anything finished before this is "before tracking"
	let prevInProgressIds = null; // slotted ids only
	const productionSnapshots = []; // { date, lines: {military_lines:[...], ...} }
	// { date, kind: 'new_equipment' | 'established_before_tracking' | 'factory_jump',
	//   lineType, equipmentId, from?, to?, delta? } — deliberately kept in raw-id form here,
	// same as advisor/idea events; resolving an equipmentId to an archetype name/category
	// (and deciding whether that's a brand-new CATEGORY vs. just a new variant within one
	// already seen) needs the equipment roster + equipment-categories.json, which are
	// render-layer/runtime data this module doesn't depend on — see index.template.html.
	const productionEvents = [];
	let researchDone = null; // filled from the latest save that has this country

	const advisorEvents = []; // { date, kind: 'appointed' | 'appointed_before_tracking' | 'dismissed', characterId, slot }
	const focusTreeEras = []; // { treeId, fromDate, toDate } — a country can switch its active
	// focus tree mid-game (e.g. France: french_focus until capitulation, then free_french_focus),
	// so this records every era observed across the loaded saves, not just the latest one.
	let prevCompleted = null; // last save's raw completed list — used only to detect newly-completed ids
	let accumulatedCompleted = null; // monotonic union across every save ever seen — never shrinks,
	// even if a country switches focus trees mid-game and a later save's own completed list only
	// reflects its new tree (France: french_focus -> free_french_focus/vichy_french_focus is
	// exactly this case — losing the old tree's completions when that happens was a real bug).
	let prevIdeas = null;
	let prevAdvisors = null;
	let prevFactoryCounts = null; // Map<equipmentId, {lineType, factories}> from the previous
	// save that had a production section — a country's production lines can also just
	// disappear (line finished/cancelled) without that being a "change" worth flagging, so
	// this only ever tracks appearances and factory-count growth, never removals.
	const FACTORY_JUMP_THRESHOLD = 10; // user's own bar: "2 digit factory increases"

	// { date, kind: 'established_before_tracking' | 'new_template' | 'count_changed',
	//   templateId, name, count?, from?, to? } — a country's division-template roster barely
	// changes month to month (a template built once might sit at the same division count for
	// a year), so this is an EVENT log (only fires when a template first appears or its
	// current division count actually changes), not a full snapshot per save — scrolling
	// through 40 identical months to find the 2 that mattered isn't useful.
	const armyEvents = [];
	let prevArmyCounts = null; // Map<templateId, {name, count}> from the previous save that had army data
	const everActiveTemplateIds = new Set(); // ids that have EVER had count > 0 in any save seen
	// so far — a template that was always sitting at 0 divisions isn't notable when it's
	// eventually cleaned up, but one that WAS active (even if disbanded down to 0 first,
	// THEN deleted later — the common sequence) should still get a closing "deleted" event;
	// checking only the immediately-preceding save's count missed exactly that sequence.

	// { date, kind: 'established_before_tracking' | 'new_org' | 'leveled_up' | 'policy_changed',
	//   orgId, size?, from?, to?, policy? } — same event-log shape as armyEvents: an MIO's size
	// (its level) and chosen policy barely change, so this only fires when something actually
	// does. No removal tracking here (unlike armyEvents) — there's no evidence an org can be
	// un-founded once size reaches 1, so that complexity isn't warranted without a real case.
	const mioEvents = [];
	let prevMIOs = null; // Map<orgId, {size, policy}> from the previous save that had MIO data

	// { date, kind: 'upgrade_leveled' | 'mission_started' | 'mission_ended' | 'operative_captured',
	//   upgradeKey?, from?, to?, operativeId?, nameToken?, missionType?, target? } — agency
	// upgrade categories and operative mission assignments both barely change month to month,
	// same event-log shape as everything else here.
	const spyAgencyEvents = [];
	let prevSpyUpgrades = null; // Map<upgradeKey, level>
	let prevSpyOperatives = null; // Map<operativeId, {nameToken, state, missionType, target}>


	for (const save of saves) {
		const c = save.countries[tag];
		if (!c) continue;
		const date = save.date;

		if (c.focus) {
			const completedSet = new Set(c.focus.completed);
			if (prevCompleted) {
				for (const id of completedSet) {
					if (!prevCompleted.has(id)) {
						focusEvents.push({ date, id, kind: "completed" });
					}
				}
			} else {
				// First snapshot we have for this country: no prior point to diff against,
				// so we can't say exactly when these were completed, only that they were
				// done by this date. Record them as a single "known by" baseline.
				for (const id of completedSet) {
					focusEvents.push({ date, id, kind: "completed_before_tracking" });
				}
			}
			prevCompleted = completedSet;
			if (!accumulatedCompleted) accumulatedCompleted = new Set();
			for (const id of completedSet) accumulatedCompleted.add(id);
			if (c.focus.current) {
				focusEvents.push({ date, id: c.focus.current, kind: "in_progress", progress: c.focus.progress });
			}
		}

		if (c.politics) {
			if (c.politics.political_power !== null) {
				ppSeries.push({ date, political_power: c.politics.political_power });
			}
			const ideaSet = new Set(c.politics.ideas || []);
			if (prevIdeas) {
				for (const id of ideaSet) {
					if (!prevIdeas.has(id)) ppEvents.push({ date, kind: "idea_adopted", label: id });
				}
				for (const id of prevIdeas) {
					if (!ideaSet.has(id)) ppEvents.push({ date, kind: "idea_removed", label: id });
				}
			}
			prevIdeas = ideaSet;
		}

		if (c.advisors) {
			const bySlot = new Map(c.advisors.map((a) => [a.characterId, a.slot]));
			const idSet = new Set(bySlot.keys());
			if (prevAdvisors) {
				for (const id of idSet) {
					if (!prevAdvisors.has(id)) advisorEvents.push({ date, kind: "appointed", characterId: id, slot: bySlot.get(id) });
				}
				// prevAdvisors carries each advisor's LAST KNOWN slot (not just their id) so a
				// dismissal can still say which slot opened up — needed to pair a dismissal with
				// whoever got appointed to the same slot on the same date (a "replacement").
				for (const [id, slot] of prevAdvisors) {
					if (!idSet.has(id)) advisorEvents.push({ date, kind: "dismissed", characterId: id, slot });
				}
			} else {
				for (const id of idSet) advisorEvents.push({ date, kind: "appointed_before_tracking", characterId: id, slot: bySlot.get(id) });
			}
			prevAdvisors = bySlot;
		}

		if (c.technology) {
			researchSnapshots.push({ date, inProgress: c.technology.inProgress, researchBonuses: c.technology.researchBonuses || [] });
			// The save wipes a tech's one-time research bonus the moment it finishes, so remember
			// the last one seen on it while in progress (resolved to its source focus via the
			// country's bonus pool) — that's the only way finished techs can show theirs.
			const bonusById = new Map((c.technology.researchBonuses || []).map((b) => [b.id, b]));
			for (const x of c.technology.inProgress) {
				if (x.researchBonus == null) continue;
				const src = (x.researchBonusIds || []).map((i) => bonusById.get(i)).filter(Boolean);
				// The pool entry can vanish before the tech does — keep the source from an earlier
				// save rather than losing the name.
				const prev = researchBonusUsed[x.id];
				const sources = src.length ? src.map((b) => ({ name: b.name, category: b.category, bonus: b.bonus })) : (prev ? prev.sources : []);
				researchBonusUsed[x.id] = { bonus: x.researchBonus, sources };
			}
			// Keep the union of all "done" entries seen (a later save is a superset, but
			// merging across saves is cheap insurance and self-corrects if one snapshot
			// happened to be captured mid-write). Every tech a country starts the campaign
			// already knowing is recorded with date == the save's own start_date — those
			// aren't things anyone "researched", just the starting tech set, so drop them
			// rather than clutter the timeline with dozens of day-one entries.
			if (!researchDone) researchDone = new Map();
			for (const t of c.technology.done) {
				if (t.date && t.date === save.startDate) continue;
				if (!researchDone.has(t.id)) researchDone.set(t.id, t);
			}

			// First-appearance-in-progress = when it was actually slotted. prevInProgressIds is
			// null on the first save with tech data, so those are deliberately left unrecorded
			// (already in progress before tracking began — unknown start, not "never started").
			const currentInProgressIds = new Set(c.technology.inProgress.filter((x) => x.slotted !== false).map((x) => x.id));
			if (prevInProgressIds) {
				for (const id of currentInProgressIds) {
					if (!prevInProgressIds.has(id) && !(id in researchStartDate)) researchStartDate[id] = date;
				}
				// Slotted and pulled out again between two saves: only ever seen paused, but it was
				// still started in this window, not before tracking.
				for (const x of c.technology.inProgress) {
					if (!(x.id in researchSeenInProgress) && !(x.id in researchStartDate)) researchStartDate[x.id] = date;
				}
				for (const x of c.technology.inProgress) {
					if (x.slotted === false && prevInProgressIds.has(x.id)) researchPauseDate[x.id] = date;
				}
			}
			prevInProgressIds = currentInProgressIds;
			if (!researchTrackingFrom) researchTrackingFrom = date;
			for (const x of c.technology.inProgress) if (!(x.id in researchSeenInProgress)) researchSeenInProgress[x.id] = date;
		}

		if (c.production) {
			productionSnapshots.push({ date, lines: c.production, factories: c.factories || null });

			// Sum active_factories per equipment_id across every line type — the same
			// equipment can have more than one production line running at once (e.g. a
			// second line queued alongside the first), and what matters for "is this
			// country investing more in X" is the total factory count for that equipment,
			// not any one line in isolation.
			const factoryTotals = new Map();
			for (const lineType of Object.keys(c.production)) {
				for (const line of c.production[lineType]) {
					if (line.equipment_id === null || line.equipment_id === undefined) continue;
					const factories = line.active_factories || 0;
					const existing = factoryTotals.get(line.equipment_id);
					if (existing) existing.factories += factories;
					else factoryTotals.set(line.equipment_id, { lineType, factories });
				}
			}

			for (const [equipmentId, { lineType, factories }] of factoryTotals) {
				if (!prevFactoryCounts) {
					// First snapshot we have: can't say exactly when this line was started,
					// only that it existed by this date — same "before_tracking" treatment
					// as focus/advisor baselines.
					productionEvents.push({ date, kind: "established_before_tracking", lineType, equipmentId, factories });
					continue;
				}
				const prevEntry = prevFactoryCounts.get(equipmentId);
				if (!prevEntry) {
					productionEvents.push({ date, kind: "new_equipment", lineType, equipmentId, factories });
				} else if (factories - prevEntry.factories >= FACTORY_JUMP_THRESHOLD) {
					productionEvents.push({
						date,
						kind: "factory_jump",
						lineType,
						equipmentId,
						from: prevEntry.factories,
						to: factories,
						delta: factories - prevEntry.factories,
					});
				}
			}
			prevFactoryCounts = factoryTotals;
		}

		if (c.armyTemplates) {
			const currentCounts = new Map(c.armyTemplates.map((tpl) => [
				tpl.id,
				{ name: tpl.name, count: tpl.count, combat: tpl.combat, regimentalSupport: tpl.regimentalSupport, support: tpl.support, compSig: compositionSignature(tpl) },
			]));
			if (!prevArmyCounts) {
				for (const [id, tpl] of currentCounts) {
					if (tpl.count > 0) {
						armyEvents.push({ date, kind: "established_before_tracking", templateId: id, name: tpl.name, count: tpl.count });
						everActiveTemplateIds.add(id);
					}
				}
			} else {
				for (const [id, tpl] of currentCounts) {
					const prev = prevArmyCounts.get(id);
					if (!prev) {
						if (tpl.count > 0) {
							armyEvents.push({ date, kind: "new_template", templateId: id, name: tpl.name, count: tpl.count });
							everActiveTemplateIds.add(id);
						}
					} else {
						// The player can rename an existing template in the designer — the id
						// stays the same, only the name changes. Without tracking this
						// separately, a rename that also happens to change the division count
						// (a common combo — renaming usually comes with redesigning it) would
						// only ever show up as a "count_changed" event labeled with the NEW
						// name, silently burying any link back to the old one; the old name
						// would then look like it just vanished with no explanation.
						if (prev.name !== tpl.name) {
							armyEvents.push({ date, kind: "template_renamed", templateId: id, from: prev.name, to: tpl.name, count: tpl.count });
						}
						if (prev.count !== tpl.count) {
							armyEvents.push({ date, kind: "count_changed", templateId: id, name: tpl.name, from: prev.count, to: tpl.count });
						}
						// A player can also redesign a template's actual layout (add/remove
						// regiments, swap support companies, etc.) without renaming it or
						// changing how many divisions currently use it — that's a real,
						// notable edit to what the template even IS, so it needs its own
						// event distinct from the name/count ones above.
						if (prev.compSig !== tpl.compSig) {
							armyEvents.push({
								date,
								kind: "template_edited",
								templateId: id,
								name: tpl.name,
								combat: tpl.combat,
								regimentalSupport: tpl.regimentalSupport,
								support: tpl.support,
							});
						}
						if (tpl.count > 0) everActiveTemplateIds.add(id);
					}
				}
				// A template can also disappear from the registry ENTIRELY (the player deleted
				// it in the designer, not just disbanded its divisions) — without this, a
				// template that once had an event pointing to it would vanish from the current
				// list with no explanation of why it's no longer there. Gated on
				// everActiveTemplateIds, not prevTpl.count (which only reflects the LAST known
				// count) — a template disbanded to 0 first and deleted later still needs its
				// closing event; checking only the immediately-preceding save missed that case.
				for (const [id, prevTpl] of prevArmyCounts) {
					if (!currentCounts.has(id) && everActiveTemplateIds.has(id)) {
						armyEvents.push({ date, kind: "template_removed", templateId: id, name: prevTpl.name, count: prevTpl.count });
					}
				}
			}
			prevArmyCounts = currentCounts;
		}

		if (c.mios) {
			const currentMIOState = new Map(c.mios.map((org) => [org.id, { size: org.size, policy: org.policy, traits: new Set(org.traits || []) }]));
			if (!prevMIOs) {
				for (const [id, org] of currentMIOState) {
					mioEvents.push({ date, kind: "established_before_tracking", orgId: id, size: org.size, policy: org.policy });
				}
			} else {
				for (const [id, org] of currentMIOState) {
					const prev = prevMIOs.get(id);
					if (!prev) {
						mioEvents.push({ date, kind: "new_org", orgId: id, size: org.size, policy: org.policy });
						// A freshly founded org can already have its first upgrade unlocked
						// in the very same save it was founded in — still worth a dated event.
						for (const trait of org.traits) mioEvents.push({ date, kind: "upgrade_unlocked", orgId: id, trait });
					} else {
						if (prev.size !== org.size) {
							mioEvents.push({ date, kind: "leveled_up", orgId: id, from: prev.size, to: org.size });
						}
						if (prev.policy !== org.policy && org.policy) {
							mioEvents.push({ date, kind: "policy_changed", orgId: id, policy: org.policy });
						}
						for (const trait of org.traits) {
							if (!prev.traits.has(trait)) mioEvents.push({ date, kind: "upgrade_unlocked", orgId: id, trait });
						}
					}
				}
			}
			prevMIOs = currentMIOState;
		}

		if (c.spyAgency) {
			const currentUpgrades = new Map(Object.entries(c.spyAgency.upgrades || {}));
			if (!prevSpyUpgrades) {
				// No baseline-established-before-tracking event here (unlike army templates) —
				// agency upgrade levels aren't as individually notable as a whole division
				// template existing, and the current-state table already shows every level.
			} else {
				for (const [key, level] of currentUpgrades) {
					const prevLevel = prevSpyUpgrades.get(key) ?? 0;
					if (level !== prevLevel) {
						spyAgencyEvents.push({ date, kind: "upgrade_leveled", upgradeKey: key, from: prevLevel, to: level });
					}
				}
			}
			prevSpyUpgrades = currentUpgrades;

			const currentOperatives = new Map(
				(c.spyAgency.operatives || []).filter((op) => op.id != null).map((op) => [
					op.id,
					{ nameToken: op.nameToken, state: op.state, missionType: op.mission?.type || null, target: op.mission?.target || null },
				])
			);
			if (prevSpyOperatives) {
				for (const [id, op] of currentOperatives) {
					const prev = prevSpyOperatives.get(id);
					const prevMissionType = prev ? prev.missionType : null;
					if (op.missionType && op.missionType !== prevMissionType) {
						spyAgencyEvents.push({ date, kind: "mission_started", operativeId: id, nameToken: op.nameToken, missionType: op.missionType, target: op.target });
					} else if (!op.missionType && prevMissionType) {
						spyAgencyEvents.push({ date, kind: "mission_ended", operativeId: id, nameToken: op.nameToken, missionType: prevMissionType, target: prev.target });
					}
					if (op.state === "on_capture" && (!prev || prev.state !== "on_capture")) {
						spyAgencyEvents.push({ date, kind: "operative_captured", operativeId: id, nameToken: op.nameToken, target: op.target });
					}
				}
			}
			prevSpyOperatives = currentOperatives;
		}

		if (c.focusTreeId) {
			const lastEra = focusTreeEras[focusTreeEras.length - 1];
			if (lastEra && lastEra.treeId === c.focusTreeId) {
				lastEra.toDate = date;
			} else {
				focusTreeEras.push({ treeId: c.focusTreeId, fromDate: date, toDate: date });
			}
		}
	}

	const researchTimeline = researchDone
		? [...researchDone.values()].sort((a, b) => dateSortKey(a.date) - dateSortKey(b.date))
		: [];

	// Snapshot of "where things stand right now" (as of the last loaded save), for
	// rendering a focus-tree diagram rather than just a chronological list.
	const lastFocusDate = {};
	for (const e of focusEvents) if (e.kind === "completed" || e.kind === "completed_before_tracking") lastFocusDate[e.id] = e.date;
	const lastSaveWithCountry = [...saves].reverse().find((s) => s.countries[tag]);
	const currentFocus = lastSaveWithCountry && lastSaveWithCountry.countries[tag].focus;
	const currentAdvisors = (lastSaveWithCountry && lastSaveWithCountry.countries[tag].advisors) || [];
	const currentIdeas = (lastSaveWithCountry && lastSaveWithCountry.countries[tag].politics && lastSaveWithCountry.countries[tag].politics.ideas) || [];
	const focusTreeId = (lastSaveWithCountry && lastSaveWithCountry.countries[tag].focusTreeId) || null;
	const currentArmyTemplates = (lastSaveWithCountry && lastSaveWithCountry.countries[tag].armyTemplates) || [];
	// Doctrine is static in this mod (can't be respecced once chosen), so unlike advisors/laws/
	// army templates this only ever needs the latest snapshot — no event history to track.
	const currentDoctrines = (lastSaveWithCountry && lastSaveWithCountry.countries[tag].doctrines) || { grand: [], sub: [] };
	const currentMIOs = (lastSaveWithCountry && lastSaveWithCountry.countries[tag].mios) || [];
	const currentSpyAgency = (lastSaveWithCountry && lastSaveWithCountry.countries[tag].spyAgency) || null;

	return {
		tag,
		focusEvents,
		ppSeries,
		ppEvents,
		advisorEvents,
		currentAdvisors,
		currentIdeas,
		currentArmyTemplates,
		currentDoctrines,
		currentMIOs,
		mioEvents,
		currentSpyAgency,
		spyAgencyEvents,
		armyEvents,
		focusTreeId,
		focusTreeEras,
		researchTimeline,
		researchSnapshots,
		researchStartDate,
		researchPauseDate,
		researchBonusUsed,
		researchSeenInProgress,
		researchTrackingFrom,
		productionSnapshots,
		productionEvents,
		completedFocuses: accumulatedCompleted ? [...accumulatedCompleted] : [],
		completedFocusDates: lastFocusDate,
		currentFocus: currentFocus && currentFocus.current ? { id: currentFocus.current, progress: currentFocus.progress } : null,
	};
}

function buildAllTimelines(saves, tags) {
	const sorted = [...saves].sort((a, b) => a.dateSortKey - b.dateSortKey);
	const out = {};
	for (const tag of tags) {
		out[tag] = buildCountryTimeline(sorted, tag);
	}
	return { saves: sorted.map((s) => ({ date: s.date, dateSortKey: s.dateSortKey, gameUniqueId: s.gameUniqueId })), countries: out };
}

// ---- IC built, for the "good build" stars ----
// The save doesn't keep a running total of what was produced, but every production line stores
// its current output (speed, IC per day). Saves are about a month apart, so the total is estimated
// as each save's output held until the next save (and from Jan 1 1936 until the first one).
// Military lines (land/air), naval lines and ship refits all count: refits keep dockyards busy too.
// The IC score dates that get compared between games (the end-of-game one isn't: games end at
// very different times). Sep 1 1939 = invasion of Poland; Sep 14 1941 = halfway between
// Barbarossa (Jun 22) and Pearl Harbor (Dec 7).
const IC_SCORE_DATES = ["1939.9.1.1", "1941.9.14.1", "1943.1.1.1"];

// "5 months before the end": 5 months before the game's last save (the very end is usually someone
// losing factories). Compared with other games on that same date, where they lasted that long.
function icEndDate(lastSaveDate) {
	const [y, m, d] = lastSaveDate.split(".").map(Number);
	const back = new Date(Date.UTC(y, m - 1 - 5, d));
	return `${back.getUTCFullYear()}.${back.getUTCMonth() + 1}.${back.getUTCDate()}.1`;
}

function dayNumber(dateStr) {
	const [y, m, d] = dateStr.split(".").map(Number);
	return Date.UTC(y, m - 1, d) / 86400000;
}

const IC_LINE_KEYS = ["military_lines", "naval_lines", "ship_refit_lines"];

function icPerDay(save, tag, keys = IC_LINE_KEYS) {
	const c = save.countries[tag];
	const lines = (c && c.production) || {};
	let sum = 0;
	for (const key of keys) for (const l of lines[key] || []) sum += l.speed || 0;
	return sum;
}

// Whether the country was still in the game at dateStr: it has some output in its last save on or
// before that date or in any later one. A capitulated or annexed country's total just freezes, so its
// score there means nothing; a country that only stalls for a month or two (lost territory) still counts.
function icProducingAt(sortedSaves, tag, dateStr) {
	const at = dayNumber(dateStr);
	const withTag = sortedSaves.filter((s) => s.countries[tag]);
	let from = -1;
	for (let i = 0; i < withTag.length; i++) if (dayNumber(withTag[i].date) <= at) from = i;
	if (from < 0) return false;
	return withTag.slice(from).some((s) => icPerDay(s, tag) > 0);
}

// Collapsed at dateStr: lost 75% or more of the most military factories it had up to then (war
// losses, not low output: a build starved of resources keeps its factories and takes its low score).
// Ukraine is the front line and loses most of its factories nearly every game, so it goes with the
// Soviet Union instead: only set aside when the Soviets are.
const IC_COLLAPSE_LOSS = 0.75;
function icCollapsedAt(sortedSaves, tag, dateStr) {
	if (tag === "UKR") return sortedSaves.some((s) => s.countries.SOV) && icCollapsedAt(sortedSaves, "SOV", dateStr);
	return lostMostFactoriesAt(sortedSaves, tag, dateStr);
}
// The same test on the country's own factories only (no Ukraine-goes-by-the-Soviets rule).
function lostMostFactoriesAt(sortedSaves, tag, dateStr) {
	const at = dayNumber(dateStr);
	const upTo = sortedSaves.filter((s) => s.countries[tag] && dayNumber(s.date) <= at);
	if (!upTo.length) return false;
	const mil = (s) => (s.countries[tag].factories && s.countries[tag].factories.mil) || 0;
	const peak = Math.max(...upTo.map(mil));
	return peak > 0 && mil(upTo[upTo.length - 1]) <= peak * (1 - IC_COLLAPSE_LOSS);
}

// The month before things went wrong for a country that collapsed: the last save before the
// collapse where it still had (nearly) the most factories it ever had up to then, civs + mils +
// dockyards together. Counting them together tells losing factories apart from converting them:
// a civ turned into a mil leaves the total the same, a state taken by the enemy makes it drop.
// Raj 12-13: Oct 1940, before Italy took its first 11 civs (not Oct 1941, after it). Its numbers
// get a % against the same country's other games on that same date. null if it never collapsed.
// Within 3% (or 2 factories) of the peak still counts as the peak. Ukraine goes by its own
// factories here (unlike icCollapsedAt): it gets a ⤵ before Barbarossa whenever it was overrun,
// even when the Soviets held and it isn't set aside from the comparison.
const IC_BEFORE_SLACK = 0.03;
function factoryTotal(f) {
	return f ? (f.civ || 0) + (f.mil || 0) + (f.dockyard || 0) : 0;
}
function icBeforeCollapse(sortedSaves, tag) {
	const withTag = sortedSaves.filter((s) => s.countries[tag]);
	const at = withTag.findIndex((s) => lostMostFactoriesAt(sortedSaves, tag, s.date));
	if (at <= 0) return null;
	const totals = withTag.slice(0, at).map((s) => factoryTotal(s.countries[tag].factories));
	const peak = Math.max(...totals);
	if (peak <= 0) return null;
	const floor = peak - Math.max(2, peak * IC_BEFORE_SLACK);
	for (let i = at - 1; i >= 0; i--) if (totals[i] >= floor) return withTag[i].date;
	return null;
}

// A long hole in the saves (the host lost them) can't be estimated across: the last output would be
// counted for years. IC is only worked out from the saves before the first gap of over 6 months.
const IC_MAX_GAP_DAYS = 183;
function icUsableSaves(sortedSaves) {
	let i = 1;
	while (i < sortedSaves.length && dayNumber(sortedSaves[i].date) - dayNumber(sortedSaves[i - 1].date) <= IC_MAX_GAP_DAYS) i++;
	return sortedSaves.slice(0, i);
}

// Estimated IC this country put into production from Jan 1 1936 up to dateStr (sortedSaves oldest first).
function icBuiltBy(sortedSaves, tag, dateStr, keys = IC_LINE_KEYS) {
	const withTag = sortedSaves.filter((s) => s.countries[tag]);
	const at = dayNumber(dateStr);
	let total = 0;
	let from = dayNumber("1936.1.1.1");
	for (let i = 0; i < withTag.length && from < at; i++) {
		const until = Math.min(at, i + 1 < withTag.length ? dayNumber(withTag[i + 1].date) : at);
		if (until > from) total += icPerDay(withTag[i], tag, keys) * (until - from);
		from = Math.max(from, until);
	}
	return total;
}

// [total, military factories, dockyards incl. refits] built by dateStr.
function icSplitBy(sortedSaves, tag, dateStr) {
	const mil = icBuiltBy(sortedSaves, tag, dateStr, ["military_lines"]);
	const dock = icBuiltBy(sortedSaves, tag, dateStr, ["naval_lines", "ship_refit_lines"]);
	return [mil + dock, mil, dock];
}

// Military factories owned x days, from Jan 1 1936 up to dateStr: how much factory the build had,
// whatever it was used for or how well (idle ones count, efficiency doesn't). Counted like the IC
// score: each save's count until the next save, the first save's from Jan 1, 1936.
function milDaysBy(sortedSaves, tag, dateStr, kind = "mil") {
	const withTag = sortedSaves.filter((s) => s.countries[tag]);
	const at = dayNumber(dateStr);
	let total = 0;
	let from = dayNumber("1936.1.1.1");
	for (let i = 0; i < withTag.length && from < at; i++) {
		const until = Math.min(at, i + 1 < withTag.length ? dayNumber(withTag[i + 1].date) : at);
		const f = withTag[i].countries[tag].factories;
		if (until > from) total += ((f && f[kind]) || 0) * (until - from);
		from = Math.max(from, until);
	}
	return total;
}

// Civilian, military factories and dockyards owned in the last save on or before dateStr: [civs, mils, dockyards].
function factoriesAt(sortedSaves, tag, dateStr) {
	const at = dayNumber(dateStr);
	const upTo = sortedSaves.filter((s) => s.countries[tag] && dayNumber(s.date) <= at);
	const f = upTo.length && upTo[upTo.length - 1].countries[tag].factories;
	return f ? [f.civ || 0, f.mil || 0, f.dockyard || 0] : [0, 0, 0];
}

// Everything the Score panel and the baked comparison keep for one date, in this order:
// [total IC, military IC, dockyard IC, mil-days, civs, mils, dockyards, dock-days].
// Dockyards and dock-days (dockyards owned x days, counted like mil-days) were added last, so
// games baked before that only have the first six.
function scoreRowAt(sortedSaves, tag, dateStr) {
	return [...icSplitBy(sortedSaves, tag, dateStr), milDaysBy(sortedSaves, tag, dateStr), ...factoriesAt(sortedSaves, tag, dateStr), milDaysBy(sortedSaves, tag, dateStr, "dockyard")].map(Math.round);
}

const TimelineBuilder = { buildCountryTimeline, buildAllTimelines, icBuiltBy, icSplitBy, milDaysBy, factoriesAt, scoreRowAt, icEndDate, icProducingAt, icCollapsedAt, icBeforeCollapse, icUsableSaves, IC_SCORE_DATES };

if (typeof module !== "undefined" && module.exports) {
	module.exports = TimelineBuilder;
}
if (typeof self !== "undefined") {
	self.TimelineBuilder = TimelineBuilder;
}
