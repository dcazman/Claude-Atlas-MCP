// Tunables for the 30-day rule and the cleanup report. Every value can be set
// in the environment; the defaults are what the project runs with.
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };
const list = (v, d) => (v ?? d).split(',').map((x) => x.trim()).filter(Boolean);

module.exports = {
  // An entity untouched for this many days goes to sleep. 0 turns the rule off.
  SLEEP_DAYS: int(process.env.ATLAS_SLEEP_DAYS, 30),
  // Most entities put to sleep per section per night.
  SLEEP_BATCH: int(process.env.ATLAS_SLEEP_BATCH, 25),
  // After the rule's first run it only reports ("WOULD SLEEP") for this many days.
  SLEEP_REPORT_ONLY_DAYS: int(process.env.ATLAS_SLEEP_REPORT_ONLY_DAYS, 7),
  // A search touches (and can wake) the entities of its top N results.
  SEARCH_TOUCH_TOP: int(process.env.ATLAS_SEARCH_TOUCH_TOP, 3),
  // Token caller names whose reads never touch or wake anything (sync jobs).
  NO_TOUCH_CALLERS: list(process.env.ATLAS_NO_TOUCH_CALLERS, 'groom-worker'),
  // Pure polls: answered, but never written to audit_log.
  AUDIT_SKIP_TOOLS: list(process.env.ATLAS_AUDIT_SKIP_TOOLS, 'list_due_reminders,pending_list,recall'),
  // The groom flags an entity whose unprotected text is over FAT_ENTITY_CHARS,
  // and any unprotected observation over FAT_OBS_CHARS.
  FAT_ENTITY_CHARS: int(process.env.ATLAS_FAT_ENTITY_CHARS, 10000),
  FAT_OBS_CHARS: int(process.env.ATLAS_FAT_OBS_CHARS, 2000),
};
