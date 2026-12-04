// Web Worker: parses one save file per message so the main thread / UI never blocks.
// The page runs several of these at once (one file each), and hands over the File itself
// rather than its text: reading + decoding a 60-80MB save happens here, in parallel across
// workers, instead of on the main thread followed by copying the whole string over.
importScripts("parser.js");

self.onmessage = async (e) => {
	const { id, file, withRoster } = e.data;
	let text;
	try {
		text = await file.text();
	} catch (err) {
		self.postMessage({ id, ok: false, error: String((err && err.stack) || err), roster: null });
		return;
	}
	let result = null;
	let error = null;
	try {
		result = self.HOI4Parser.parseSave(text);
	} catch (err) {
		error = String((err && err.stack) || err);
	}
	// The advisor/equipment rosters only need building from one save per batch (the largest);
	// doing it here reuses this already-decoded text instead of a second read. Kept separate
	// from the parse above so one failing doesn't lose the other.
	let roster = null;
	if (withRoster) {
		try {
			roster = { advisors: self.HOI4Parser.extractAdvisorRoster(text), equipment: self.HOI4Parser.extractEquipmentRoster(text) };
		} catch (err) {
			roster = null;
		}
	}
	self.postMessage(error ? { id, ok: false, error, roster } : { id, ok: true, result, roster });
};
