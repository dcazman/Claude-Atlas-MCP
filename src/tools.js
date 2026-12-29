const { z } = require('zod');
const db = require('./db');
const tz = require('./tz');
const cfg = require('./config');

const SECTION = z.enum(['work', 'personal', 'shared']).describe(
  'Which section of Atlas to operate on. Your token reaches its own section plus "shared"; anything else is refused server-side (403).'
);

function json(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function text(str) {
  return { content: [{ type: 'text', text: str }] };
}

function denied(auth, section) {
  return {
    isError: true,
    content: [{ type: 'text', text: `403: token "${auth.caller}" (scope: ${auth.scope}) cannot access section "${section}". Allowed sections: ${auth.sections.join(', ')}.` }],
  };
}

// ---------------------------------------------------------------------------
// Time footer: every tool response carries fresh server time + elapsed time
// since the token's last call. Push-based clock — the client model never has
// to remember to ask what time it is.
// ---------------------------------------------------------------------------
function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  const days = Math.floor(h / 24);
  return `${days}d ${h % 24}h`;
}

function timeLine(caller, prevTs) {
  const now = new Date();
  let line = `server_time: ${tz.format(now)}`;
  if (prevTs) {
    const prev = new Date(prevTs.replace(' ', 'T') + 'Z');
    line += ` | since your last Atlas call: ${fmtElapsed(now - prev)}`;
  } else {
    line += ` | first Atlas call from this token`;
  }
  return line;
}

function withFooter(result, caller, prevTs) {
  try {
    if (result && Array.isArray(result.content)) {
      result.content.push({ type: 'text', text: `[${timeLine(caller, prevTs)}]` });
    }
  } catch (e) { /* footer must never break a response */ }
  return result;
}

// registerTools is called per-request with the authenticated token's identity.
// Every tool that takes a section is scope-checked here, server-side, and the
// call (allowed or denied) is written to audit_log.
function registerTools(server, auth) {
  function guarded(name, config, handler) {
    server.registerTool(name, config, async (args) => {
      const section = args.section;
      const allowed = auth.sections.includes(section);
      const prev = db.lastCallTime(auth.caller);
      // Pure polls are answered but not logged (a once-a-minute poller would
      // otherwise be most of the audit log). A denied call is always logged.
      if (!allowed || !cfg.AUDIT_SKIP_TOOLS.includes(name)) {
        db.audit(auth.caller, name, section, allowed, allowed ? summarize(args) : 'DENIED out-of-scope');
      }
      if (!allowed) return denied(auth, section);
      const result = await handler(args);
      return withFooter(result, auth.caller, prev);
    });
  }

  // A read is a touch (it resets the 30-day clock and wakes a sleeper) unless
  // the caller is a sync job (ATLAS_NO_TOUCH_CALLERS) or passes no_touch.
  const touches = (args) => !(args && args.no_touch) && !cfg.NO_TOUCH_CALLERS.includes(auth.caller);
  const NO_TOUCH = z.boolean().optional().describe(
    'Set true for a machine read (sync, export, audit): nothing is touched or woken. Leave unset in normal use.'
  );

  function summarize(args) {
    const parts = [];
    if (args.entity) parts.push(`entity=${args.entity}`);
    if (args.name) parts.push(`name=${args.name}`);
    if (args.observation_id !== undefined) parts.push(`obs=${args.observation_id}`);
    if (Array.isArray(args.ids)) parts.push(`ids=${args.ids.join(',')}`);
    if (args.reminder_id !== undefined) parts.push(`rem=${args.reminder_id}`);
    if (args.pending_id !== undefined) parts.push(`tray=${args.pending_id}`);
    if (args.research_id !== undefined) parts.push(`shelf=${args.research_id}`);
    if (args.query) parts.push(`q=${args.query}`);
    return parts.join(' ') || null;
  }

  // get_time: unguarded (no section), still audited. Cheap clock check for
  // turns that involve dates/elapsed time without another Atlas touch.
  server.registerTool('get_time', {
    title: 'Get time',
    description:
      `Current date and time (${tz.TZ}) plus elapsed time since your last Atlas call. Very cheap. Call it on any turn involving dates or elapsed time when you have not already touched Atlas - never do date math from memory.`,
    inputSchema: {},
  }, async () => {
    const prev = db.lastCallTime(auth.caller);
    db.audit(auth.caller, 'get_time', null, true, null);
    return text(timeLine(auth.caller, prev));
  });

  guarded('get_landscape', {
    title: 'Get landscape',
    description:
      'Bounded view of a section: entities marked core (the working-memory tier; see promote_entity / evict_entity) with their observations, due reminders, untriaged tray items, and a count of open shelf ideas. Shared is merged in and tagged by section. Call at the start of a conversation. Surface due reminders near the top of your reply; mention a waiting tray briefly and offer to triage it; never push the user on shelf ideas. Prefer search or get_entity before all=true, which can be very large.',
    inputSchema: {
      section: SECTION,
      all: z.boolean().optional().describe(
        'Bypass the core-only view and return every entity in the section (the old behavior). ' +
        'Only use this when a scoped search/get_entity genuinely will not do - it can be large.'
      ),
    },
  }, async ({ section, all }) => {
    return json(db.getLandscape(section, { all: !!all }));
  });

  guarded('promote_entity', {
    title: 'Promote entity to core',
    description:
      'Mark an entity core so it appears in get_landscape. Deliberate only: nothing is promoted by being touched or created. Wakes a sleeper.',
    inputSchema: {
      section: SECTION,
      name: z.string().describe('Entity name to promote, e.g. "Home Network".'),
    },
  }, async ({ section, name }) => {
    const r = db.setEntityCore(section, name, true);
    if (!r.ok) return text(`No entity named "${name}" in ${section}.`);
    return text(`"${name}" is now in core (will appear in get_landscape).`);
  });

  guarded('evict_entity', {
    title: 'Evict entity from core',
    description:
      'Take an entity out of core. It stays intact and reachable via search or get_entity, just not in the default landscape.',
    inputSchema: {
      section: SECTION,
      name: z.string().describe('Entity name to evict, e.g. "Home Network".'),
    },
  }, async ({ section, name }) => {
    const r = db.setEntityCore(section, name, false);
    if (!r.ok) return text(`No entity named "${name}" in ${section}.`);
    return text(`"${name}" evicted from core (still intact, reachable via search/get_entity).`);
  });

  guarded('list_entities', {
    title: 'List all entities',
    description:
      'Every entity in a section plus shared: name, summary, core, updated_at, observation_count and an asleep flag. No observation bodies - the cheap full-coverage browse. Use get_entity for one topic in full.',
    inputSchema: { section: SECTION },
  }, async ({ section }) => {
    return json(db.listEntities(section));
  });

  guarded('get_entity', {
    title: 'Get entity',
    description:
      'One topic in full: summary, observations and recent events. Opening a sleeper (summary starts "[ASLEEP since") wakes it whole. Use when asked to look at X.',
    inputSchema: {
      section: SECTION,
      name: z.string().describe('Entity name, e.g. "Home Network" or "Q3 Planning".'),
      no_touch: NO_TOUCH,
    },
  }, async (args) => {
    const { section, name } = args;
    const entity = db.getEntity(section, name, { touch: touches(args) });
    if (!entity) return text(`No entity named "${name}" in ${section}.`);
    return json(entity);
  });

  // get_observation is registered directly rather than through guarded(): it
  // takes no section, because scope is resolved from each row's OWN section.
  server.registerTool('get_observation', {
    title: 'Get observation by id',
    description:
      'Fetch 1-20 observations by id. Ids are stable and never reused, so cite them to hand specific facts to another conversation. Scope comes from each row\'s own section; out-of-scope and nonexistent ids both land in "missing". An id in a sleeping entity wakes that entity.',
    inputSchema: {
      ids: z.array(z.number().int()).min(1).max(20).describe('Observation ids to fetch, e.g. [412, 87].'),
      no_touch: NO_TOUCH,
    },
  }, async (args) => {
    const { ids } = args;
    const prev = db.lastCallTime(auth.caller);
    db.audit(auth.caller, 'get_observation', null, true, `ids=${ids.join(',')}`);
    return withFooter(json(db.getObservationsByIds(auth.sections, ids, { touch: touches(args) })), auth.caller, prev);
  });

  guarded('upsert_entity', {
    title: 'Create or update entity',
    description:
      'Create a topic or update its one-line summary; observations are untouched. Creating a known alias redirects to the surviving entity ("redirected"). A merely similar name still creates but reports "similar_entities" - check them before assuming it is new.',
    inputSchema: {
      section: SECTION,
      name: z.string().describe('Entity name.'),
      summary: z.string().optional().describe('Short one-line summary of what this entity is / current status.'),
    },
  }, async ({ section, name, summary }) => {
    return json(db.upsertEntity(section, name, summary));
  });

  guarded('merge_entity', {
    title: 'Merge entity',
    description:
      'Merge a duplicate entity into another: observations move over (unprotected ones get a "MERGED IN from X" prefix; protected ones keep their id and flag), its name becomes a permanent alias, and the empty duplicate is deleted. Pull get_entity on both first - merging related-but-distinct topics is worse than leaving them apart.',
    inputSchema: {
      section: SECTION,
      from: z.string().describe('The duplicate entity name to merge away.'),
      into: z.string().describe('The surviving entity name to merge into.'),
    },
  }, async ({ section, from, into }) => {
    const r = db.mergeEntity(section, from, into);
    if (!r.ok) return text(`Merge failed: ${r.reason}.`);
    return text(`Merged "${from}" into "${into}" (${r.moved} observation(s) moved/copied). "${from}" is now a permanent alias - recreating it will redirect here.`);
  });

  guarded('remove_entity', {
    title: 'Remove entity',
    description:
      'Delete a topic and all its observations. Refuses if any observation is protected.',
    inputSchema: {
      section: SECTION,
      name: z.string().describe('Entity name to delete.'),
    },
  }, async ({ section, name }) => {
    const r = db.removeEntity(section, name);
    if (r.ok) return text(`Removed "${name}" from ${section}.`);
    if (r.reason === 'protected') return text(`Refused: "${name}" contains ${r.count} protected observation(s). Unprotect them first if you really mean to delete this entity.`);
    return text(`No entity named "${name}" in ${section}.`);
  });

  guarded('add_observation', {
    title: 'Add observation',
    description:
      'Add a fact to a topic (creates it if needed). Same creation gate as upsert_entity: alias redirect, or "similar_entities" to check.',
    inputSchema: {
      section: SECTION,
      entity: z.string().describe('Entity name this observation belongs to.'),
      content: z.string().describe('The fact itself, written plainly.'),
    },
  }, async ({ section, entity, content }) => {
    return json(db.addObservation(section, entity, content));
  });

  guarded('update_observation', {
    title: 'Update observation',
    description:
      'Edit a fact in place: the id stays stable for life, the timestamp refreshes. Use instead of delete-and-recreate so ids stay valid as addresses. Allowed on protected rows.',
    inputSchema: {
      section: SECTION,
      observation_id: z.number().int().describe('The id of the observation to update.'),
      content: z.string().describe('The new full content (replaces the old content entirely).'),
    },
  }, async ({ section, observation_id, content }) => {
    const r = db.updateObservation(section, observation_id, content);
    if (!r.ok) return text(`No observation ${observation_id} found in ${section}.`);
    return json(r);
  });

  guarded('condense_observation', {
    title: 'Condense observation',
    description:
      'Shorten a long observation without losing anything: the original is kept in the archive and stays searchable; the id keeps the shorter text. Empty content drops the row from the live entity. Keep current state, decisions, gotchas and numbers; drop the diary. Refused on protected rows; undo with restore_observation. Use it on what the Groom Report lists as FAT.',
    inputSchema: {
      section: SECTION,
      observation_id: z.number().int().describe('The id of the observation to condense.'),
      content: z.string().describe('The shorter replacement text, or "" to drop it from the live entity.'),
    },
  }, async ({ section, observation_id, content }) => {
    const r = db.condenseObservation(section, observation_id, content);
    if (!r.ok && r.reason === 'protected') return text(`Observation ${observation_id} is protected - it is never condensed.`);
    if (!r.ok) return text(`No observation ${observation_id} found in ${section}.`);
    return json(r);
  });

  guarded('restore_observation', {
    title: 'Restore observation',
    description:
      'Undo condense_observation: put the original text back under the same id. The condensed text is archived in turn, so the two can be swapped again.',
    inputSchema: {
      section: SECTION,
      observation_id: z.number().int().describe('The id of the observation to restore.'),
    },
  }, async ({ section, observation_id }) => {
    const r = db.restoreObservation(section, observation_id);
    if (!r.ok) return text(`No condensed original found for observation ${observation_id} in ${section}.`);
    return json(r);
  });

  guarded('protect_observation', {
    title: 'Protect observation',
    description:
      'Make an observation undeletable (update-only): skill files, standing rules, permanent URLs, incident lessons - anything costly to forget. A protected fact keeps its whole entity awake.',
    inputSchema: {
      section: SECTION,
      observation_id: z.number().int().describe('The id of the observation to protect.'),
    },
  }, async ({ section, observation_id }) => {
    const r = db.setObservationProtected(section, observation_id, true);
    if (!r.ok) return text(`No observation ${observation_id} found in ${section}.`);
    return text(`Observation ${observation_id} (${r.entity}) is now protected.`);
  });

  guarded('unprotect_observation', {
    title: 'Unprotect observation',
    description:
      'Lift protection so an observation can be deleted again. Deliberate only.',
    inputSchema: {
      section: SECTION,
      observation_id: z.number().int().describe('The id of the observation to unprotect.'),
    },
  }, async ({ section, observation_id }) => {
    const r = db.setObservationProtected(section, observation_id, false);
    if (!r.ok) return text(`No observation ${observation_id} found in ${section}.`);
    return text(`Observation ${observation_id} (${r.entity}) is no longer protected.`);
  });

  guarded('remove_observation', {
    title: 'Remove observation',
    description:
      'Delete one observation by id. Refuses on protected rows - update them, or unprotect first.',
    inputSchema: {
      section: SECTION,
      observation_id: z.number().int().describe('The id of the observation to remove.'),
    },
  }, async ({ section, observation_id }) => {
    const r = db.removeObservation(section, observation_id);
    if (r.ok) return text(`Removed observation ${observation_id}.`);
    if (r.reason === 'protected') return text(`Refused: observation ${observation_id} is protected. Use update_observation to change it, or unprotect_observation first if you really mean to delete it.`);
    return text(`No observation ${observation_id} found in ${section}.`);
  });

  guarded('log_event', {
    title: 'Log event',
    description:
      'Append a one-line history entry ("shipped v2.0"), optionally linked to an entity.',
    inputSchema: {
      section: SECTION,
      content: z.string().describe('What happened, written plainly.'),
      entity: z.string().optional().describe('Optional entity/topic name to link this event to.'),
    },
  }, async ({ section, content, entity }) => {
    return json(db.logEvent(section, content, entity));
  });

  guarded('get_history', {
    title: 'Get history',
    description:
      'Recent history entries for a section, optionally for one entity.',
    inputSchema: {
      section: SECTION,
      limit: z.number().int().min(1).max(200).optional().describe('Max entries to return (default 20).'),
      entity: z.string().optional().describe('Optional entity/topic name to filter to.'),
    },
  }, async ({ section, limit, entity }) => {
    return json(db.getHistory(section, limit, entity));
  });

  guarded('search', {
    title: 'Search',
    description:
      'Search entities, observations and events in your section and in shared (rows carry section). Matches the exact phrase, or every query word in any order; observations are sorted by score. Sleeping rows are tagged asleep and ranked with a small penalty, one per sleeping entity; the top few sleepers the search lands on are woken ("woke"). Condensed originals come last, tagged archived. Fewer, distinctive words find more. Read the whole result before deciding something is not in memory, and never recreate an entity that is merely asleep.',
    inputSchema: {
      section: SECTION,
      query: z.string().describe('Keyword or phrase to search for.'),
      no_touch: NO_TOUCH,
    },
  }, async (args) => {
    const { section, query } = args;
    return json(db.search(section, query, { touch: touches(args) }));
  });

  // A hook or sync job's read: search's ranking, trimmed rows, no side effects.
  guarded('recall', {
    title: 'Recall (machine read)',
    description:
      'Compact search for a hook or sync job: same ranking as search, but rows are trimmed (id, entity, section, score, first 240 chars), nothing is touched or woken, and the call is not audited. Send a few key terms, not a whole prompt: every word has to match. In a normal conversation use search.',
    inputSchema: {
      section: SECTION,
      query: z.string().describe('A few key terms.'),
      limit: z.number().int().min(1).max(10).optional().describe('Rows to return (default 3).'),
    },
  }, async ({ section, query, limit }) => {
    const rows = db.search(section, query, { touch: false }).observations
      .filter((o) => !o.archived)
      .slice(0, limit ?? 3)
      .map((o) => ({
        id: o.id, entity: o.entity, section: o.section, score: o.score, asleep: o.asleep,
        text: o.content.length > 240 ? `${o.content.slice(0, 237)}...` : o.content,
      }));
    return json({ rows });
  });

  guarded('create_reminder', {
    title: 'Create reminder',
    description:
      'A reminder that appears in get_landscape on or after trigger_date and stays until dismissed: cert expiries, "start flagging X on date Y". Optional trigger_time makes it TIMED: due at that clock time and delivered once by whatever polls list_due_reminders.',
    inputSchema: {
      section: SECTION,
      content: z.string().describe('The reminder text, written plainly, e.g. "TLS cert expires September 2026 - action needed."'),
      trigger_date: z.string().describe('Date (YYYY-MM-DD) on or after which this reminder should start appearing in get_landscape.'),
      trigger_time: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'trigger_time must be HH:MM (24h)').optional()
        .describe(`Optional HH:MM (24h), read in ${tz.TZ}. Makes this a timed reminder that is delivered once at that moment.`),
      entity: z.string().optional().describe('Optional entity/topic name to link this reminder to.'),
    },
  }, async ({ section, content, trigger_date, trigger_time, entity }) => {
    return json(db.createReminder(section, content, trigger_date, entity, trigger_time));
  });

  guarded('list_due_reminders', {
    title: 'List due reminders',
    description:
      'Everything due and not dismissed: date-only reminders (due until dismissed) plus timed ones not yet fired. A notifier polls this, delivers only the rows with a trigger_time, then calls mark_reminder_fired on each.',
    inputSchema: { section: SECTION },
  }, async ({ section }) => {
    return json(db.getDueReminders(section));
  });

  guarded('mark_reminder_fired', {
    title: 'Mark reminder fired',
    description:
      'Stamp a TIMED reminder as delivered so it never fires again; safe with overlapping pollers. Does not dismiss it. Not for date-only reminders.',
    inputSchema: {
      section: SECTION,
      reminder_id: z.number().int().describe('The id of the timed reminder that was just delivered.'),
    },
  }, async ({ section, reminder_id }) => {
    const ok = db.markReminderFired(section, reminder_id);
    return text(ok
      ? `Reminder ${reminder_id} stamped as fired.`
      : `Reminder ${reminder_id} was already fired, or does not exist in ${section}.`);
  });

  guarded('list_reminders', {
    title: 'List reminders',
    description:
      'All reminders for a section, including not yet due; include_dismissed adds resolved ones.',
    inputSchema: {
      section: SECTION,
      include_dismissed: z.boolean().optional().describe('Include dismissed reminders too (default false).'),
    },
  }, async ({ section, include_dismissed }) => {
    return json(db.listReminders(section, include_dismissed));
  });

  guarded('dismiss_reminder', {
    title: 'Dismiss reminder',
    description:
      'Mark a reminder handled: it stops showing but is kept. remove_reminder deletes it.',
    inputSchema: {
      section: SECTION,
      reminder_id: z.number().int().describe('The id of the reminder to dismiss.'),
    },
  }, async ({ section, reminder_id }) => {
    const ok = db.dismissReminder(section, reminder_id);
    return text(ok ? `Dismissed reminder ${reminder_id}.` : `No active reminder ${reminder_id} found in ${section}.`);
  });

  guarded('remove_reminder', {
    title: 'Remove reminder',
    description:
      'Permanently delete a reminder, dismissed or not.',
    inputSchema: {
      section: SECTION,
      reminder_id: z.number().int().describe('The id of the reminder to delete.'),
    },
  }, async ({ section, reminder_id }) => {
    const ok = db.removeReminder(section, reminder_id);
    return text(ok ? `Removed reminder ${reminder_id}.` : `No reminder ${reminder_id} found in ${section}.`);
  });

  // -------------------------------------------------------------------------
  // THE TRAY - capture now, decide later.
  // -------------------------------------------------------------------------

  guarded('pending_add', {
    title: 'Add to tray',
    description:
      'Put something that arrived in the tray: a message, a request, a half-finished thought that needs triage but should not interrupt. Cheap and reversible - when in doubt, capture it here.',
    inputSchema: {
      section: SECTION,
      summary: z.string().describe('One line describing what arrived, in plain language.'),
      source: z.string().optional().describe('Where it came from, your own vocabulary, e.g. "email", "meeting", "shower thought" (default "manual").'),
      source_ref: z.string().optional().describe('Optional pointer back to the original: a URL, a message id, a file path.'),
      source_date: z.string().optional().describe('Optional date the item originally arrived (YYYY-MM-DD).'),
    },
  }, async ({ section, summary, source, source_ref, source_date }) => {
    return json(db.addPendingItem(section, summary, { source, source_ref, source_date }));
  });

  guarded('pending_list', {
    title: 'List tray',
    description:
      'Untriaged tray items, oldest first, with "pos" - the number to use in conversation ("tray 3"). Resolved items are kept but hidden.',
    inputSchema: { section: SECTION },
  }, async ({ section }) => {
    const items = db.listPending(section).map((item, i) => ({ pos: i + 1, ...item }));
    return json(items);
  });

  guarded('pending_promote', {
    title: 'Promote tray item to memory',
    description:
      'Turn a tray item into a durable observation on an entity - the capture stops being noise and ' +
      'becomes something Claude will read back in future conversations. The tray row records which ' +
      'observation it became.',
    inputSchema: {
      section: SECTION,
      pending_id: z.number().int().describe('The id of the tray item to promote.'),
      entity: z.string().describe('Entity/topic the resulting observation belongs to (created if new).'),
      content: z.string().optional().describe('Optional rewritten text for the observation. Defaults to the tray item summary - rewrite it if the raw capture would not read well in six months.'),
    },
  }, async ({ section, pending_id, entity, content }) => {
    return json(db.promotePending(section, pending_id, entity, content));
  });

  guarded('pending_merge', {
    title: 'Merge tray item',
    description:
      'Fold a duplicate tray item into the one you are keeping. The merged item stops showing up but ' +
      'is not deleted - it records what it was merged into.',
    inputSchema: {
      section: SECTION,
      pending_id: z.number().int().describe('The id of the duplicate to fold away.'),
      into_id: z.number().int().describe('The id of the tray item to keep.'),
      note: z.string().optional().describe('Optional note about why these are the same thing.'),
    },
  }, async ({ section, pending_id, into_id, note }) => {
    return json(db.mergePending(section, pending_id, into_id, note));
  });

  guarded('pending_dismiss', {
    title: 'Dismiss tray item',
    description:
      'Decide a tray item needs nothing. It leaves the tray but stays on record with the reason - ' +
      '"we looked and chose not to" is worth keeping.',
    inputSchema: {
      section: SECTION,
      pending_id: z.number().int().describe('The id of the tray item to dismiss.'),
      note: z.string().optional().describe('Optional reason it needs nothing.'),
    },
  }, async ({ section, pending_id, note }) => {
    return json(db.resolvePending(section, pending_id, 'dismissed', { resolution_note: note }));
  });

  guarded('pending_reopen', {
    title: 'Reopen tray item',
    description: 'Put a resolved tray item back in the tray. Triage mistakes should be cheap to undo.',
    inputSchema: {
      section: SECTION,
      pending_id: z.number().int().describe('The id of the tray item to reopen.'),
    },
  }, async ({ section, pending_id }) => {
    return json(db.reopenPending(section, pending_id));
  });

  // -------------------------------------------------------------------------
  // THE SHELF - ideas with no deadline.
  // -------------------------------------------------------------------------

  guarded('research_add', {
    title: 'Add to shelf',
    description:
      'Park an idea or loose thread on the shelf. This is deliberately NOT work: no date, no ' +
      'pressure, no expectation it ever happens. Use it for "someday", "worth a look", "I wonder ' +
      'if" - the things that get lost because they are not urgent enough to write down anywhere else.',
    inputSchema: {
      section: SECTION,
      content: z.string().describe('The idea, in your own words. Rough is fine.'),
    },
  }, async ({ section, content }) => {
    return json(db.addResearchItem(section, content));
  });

  guarded('research_list', {
    title: 'List shelf',
    description:
      'List open shelf items, oldest first, with a "pos" field to speak in conversation ("idea 2"). ' +
      'An item sitting here a long time is not a backlog problem - the shelf has no deadlines. ' +
      'Do not nudge the user about age.',
    inputSchema: { section: SECTION },
  }, async ({ section }) => {
    const items = db.listResearch(section).map((item, i) => ({ pos: i + 1, ...item }));
    return json(items);
  });

  guarded('research_promote', {
    title: 'Promote shelf item',
    description:
      'Graduate an idea from the shelf into the tray: it has stopped being a maybe and now needs ' +
      'triage like anything else that arrived.',
    inputSchema: {
      section: SECTION,
      research_id: z.number().int().describe('The id of the shelf item to graduate.'),
      note: z.string().optional().describe('Optional note about what changed to make this real.'),
    },
  }, async ({ section, research_id, note }) => {
    return json(db.promoteResearch(section, research_id, note));
  });

  guarded('research_kill', {
    title: 'Kill shelf item',
    description:
      'Retire an idea on purpose. Killing is a real outcome, not a failure - record why, so the same ' +
      'idea does not get re-litigated from scratch in six months.',
    inputSchema: {
      section: SECTION,
      research_id: z.number().int().describe('The id of the shelf item to retire.'),
      note: z.string().optional().describe('Why it is dead. Worth writing - this is the part future-you wants.'),
    },
  }, async ({ section, research_id, note }) => {
    return json(db.killResearch(section, research_id, note));
  });

  guarded('research_reopen', {
    title: 'Reopen shelf item',
    description: 'Put a promoted or killed idea back on the shelf.',
    inputSchema: {
      section: SECTION,
      research_id: z.number().int().describe('The id of the shelf item to reopen.'),
    },
  }, async ({ section, research_id }) => {
    return json(db.reopenResearch(section, research_id));
  });
}

module.exports = { registerTools };
