import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const day = z.iso.date().describe('Local calendar date (YYYY-MM-DD)');
const title = z.string().trim().min(1).max(160);
const location = z.string().trim().max(160);
const timestamp = z.iso.datetime({ offset: true, precision: 0 }).describe('ISO 8601 datetime with seconds and the local UTC offset, or Z');
const id = z.uuid().describe('Opaque ID of one event from a recent calendar tool result');
const limit = 20;
const lifetime = 20 * 60_000;
const permissionHelp = 'Jarvis needs Full Access in System Settings → Privacy & Security → Calendars. If macOS is asking, the user must choose Full Access, then retry.';
const errors = {
  invalid_range: 'Choose an inclusive local date range of at most 31 days.',
  invalid_event: 'Check the event details. The end must be after the start, and all-day dates must remain at local midnight.',
  google_not_synced: 'Google Calendar is not synced with macOS. Add your Google account in System Settings → Internet Accounts and turn on Calendars.',
  ambiguous_destination: 'More than one writable Google calendar matches. Ask the user for the exact calendar name. If two calendars have that name, ask them to distinguish the names in Calendar.',
  no_writable_calendar: 'There is no writable Google calendar matching that request.',
  event_changed: 'The event changed or could not be identified. Search again before trying this action.',
  read_only: 'This event belongs to a read-only calendar.',
  store_error: 'Calendar could not complete this operation.',
};

export function createCalendarTools({ call, ask, allowActions, log = () => {} }) {
  const events = new Map();
  const pending = new Set();
  let request;

  async function native(op, input, signal) {
    signal?.throwIfAborted();
    let reply;
    try { reply = await call(op, input, signal); }
    catch { throw new Error('The Google Calendar helper is unavailable.'); }
    signal?.throwIfAborted();
    if (reply?.ok !== true) throw new Error('The Google Calendar helper is unavailable.');
    return reply;
  }

  async function run(op, input, signal) {
    let result = await native(op, input, signal);
    if (['not_requested', 'write_only'].includes(result.access)) {
      request ??= native('request', {}, signal).finally(() => { request = undefined; });
      const permission = await request;
      signal?.throwIfAborted();
      if (permission.access === 'granted') result = await native(op, input, signal);
    }
    log('calendar_result', { operation: op, access: result.access, ...(result.errorCode ? { code: result.errorCode } : {}) });
    if (result.access !== 'granted') throw new Error(permissionHelp);
    if (result.errorCode) throw new Error(errors[result.errorCode] ?? errors.store_error);
    return result;
  }

  function share(record) {
    const { title, start, end, allDay, location, reference, approvalCalendar } = record;
    const id = randomUUID();
    const details = { id, title, start, end, allDay, ...(location ? { location } : {}) };
    events.set(id, { details, reference, approvalCalendar, expires: Date.now() + lifetime });
    if (events.size > 80) events.delete(events.keys().next().value);
    return details;
  }

  function list(result) {
    return JSON.stringify({ events: result.events.slice(0, limit).map(share), more: result.more || result.events.length > limit });
  }

  const display = (value) => String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  const requireActions = () => {
    if (!allowActions()) throw new Error('Turn on Allow actions in Jarvis before changing the calendar.');
  };

  async function change(op, { id, ...patch }, signal) {
    requireActions();
    signal?.throwIfAborted();
    const event = events.get(id);
    if (!event?.reference?.id || event.expires <= Date.now()) throw new Error(errors.event_changed);
    const key = JSON.stringify([event.reference.id, event.reference.start]);
    if (pending.has(key)) throw new Error('An approval is already pending for this event.');
    pending.add(key);
    try {
      if (op === 'update' && Object.keys(patch).length === 0) throw new Error('Choose at least one event detail to change.');
      const { title, start, end, location } = event.details;
      const selected = `"${display(title)}" ${start} – ${end}${location ? ` (${display(location)})` : ''}${event.approvalCalendar ? ` · Calendar: ${display(event.approvalCalendar)}` : ''}`;
      const labels = { title: 'Title', start: 'Start', end: 'End', location: 'Location' };
      const edits = Object.entries(patch).map(([key, value]) => `${labels[key]}: "${display(value)}"`).join(', ');
      const confirmation = op === 'delete' ? `Delete ${selected}?` : `Update ${selected}? ${edits}`;
      const response = await ask({ placeholder: confirmation, choices: ['Allow', "Don't allow"], screenOnly: true }, signal);
      if (response !== 'yes') throw new Error('Screen approval was declined or cancelled. Calendar was not changed.');
      requireActions();
      const result = await run(op, { reference: event.reference, ...(op === 'update' ? { patch } : {}) }, signal);
      events.delete(id);
      return op === 'delete' ? 'Deleted the selected event.' : JSON.stringify(share(result.event));
    } finally {
      pending.delete(key);
    }
  }

  const tools = [
    {
      name: 'calendar_list',
      description: 'Read Google Calendar events synced via macOS for today or this calendar week (Monday to Sunday, local time). Uses today if no period is specified. Returns up to 20 events with title, time and location.',
      parameters: z.object({ period: z.enum(['today', 'week']).optional() }),
      execute: async ({ period = 'today' }, ctx) => list(await run('list', { period }, ctx?.signal)),
    },
    {
      name: 'calendar_search',
      description: 'Search Google Calendar synced via macOS by title or location. Use the smallest local date range that fits the request, both dates inclusive, at most 31 days. Returns at most 20 matching events. Ask to narrow an ambiguous selection before editing or deleting.',
      parameters: z.object({ query: z.string().trim().min(1).max(80), from: day, through: day }),
      execute: async (input, ctx) => {
        const days = (Date.parse(input.through) - Date.parse(input.from)) / 86_400_000;
        if (!(days >= 0 && days < 31)) throw new Error(errors.invalid_range);
        return list(await run('search', input, ctx?.signal));
      },
    },
    {
      name: 'calendar_create',
      description: 'Create one event in a writable Google Calendar synced via macOS on the user’s explicit request. When the user names a destination, pass its exact calendar name. No Jarvis approval dialog for creation. Get the title, date, start and end before calling. Use local time with an explicit offset.',
      parameters: z.object({ title, start: timestamp, end: timestamp, location: location.optional(), calendar: title.optional().describe("Exact Google calendar name, when specified") }),
      execute: async ({ calendar: destination, ...patch }, ctx) => {
        requireActions();
        if (!(Date.parse(patch.start) < Date.parse(patch.end))) throw new Error(errors.invalid_event);
        const result = await run('create', { patch, ...(destination ? { destination } : {}) }, ctx?.signal);
        return JSON.stringify(share(result.event));
      },
    },
    {
      name: 'calendar_update',
      description: 'Change one existing Google Calendar event synced via macOS selected by its recent calendar result ID. Supply only fields to change. Moving just the start preserves duration. The tool requires on-screen approval.',
      parameters: z.object({ id, title: title.optional(), start: timestamp.optional(), end: timestamp.optional(), location: location.optional() }),
      execute: (input, ctx) => change('update', input, ctx?.signal),
    },
    {
      name: 'calendar_delete',
      description: 'Delete one occurrence from Google Calendar synced via macOS, on the user’s explicit request, by its recent calendar result ID. The tool always requires on-screen approval. Spoken approval cannot authorize deletion.',
      parameters: z.object({ id }),
      execute: (input, ctx) => change('delete', input, ctx?.signal),
    },
  ];

  return { tools, status: async () => (await native('status', {})).access, probe: () => native('probe', {}) };
}
