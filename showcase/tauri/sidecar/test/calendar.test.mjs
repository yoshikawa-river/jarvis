import assert from 'node:assert/strict';
import { z } from 'zod';
import { createCalendarTools } from '../calendar.mjs';
import { createLiveBrain, selectLiveTools } from '../livebrain.mjs';
import { redactArgs } from '../safety.mjs';

const nativeEvent = {
  title: '打ち合わせ', start: '2026-12-12T15:00:00+09:00', end: '2026-12-12T16:00:00+09:00',
  location: '会議室', allDay: false, approvalCalendar: 'Internal', notes: 'Private notes', attendees: ['private@example.invalid'],
  reference: { id: 'native-only', start: 1_797_055_200, revision: 'current' },
};
const patch = { title: nativeEvent.title, start: nativeEvent.start, end: nativeEvent.end, location: nativeEvent.location };
const calls = [], approvals = [], responses = [];
let access = 'granted', requested = 'prompt_pending', allowActions = true, synced = true, changeError;
const config = { skipAllow: true };
const calendar = createCalendarTools({
  allowActions: () => allowActions,
  skipAllow: () => config.skipAllow,
  ask: (options, signal) => new Promise((resolve) => {
    approvals.push({ options, resolve });
    signal?.addEventListener('abort', () => resolve(null), { once: true });
  }),
  call: async (op, input) => {
    calls.push({ op, input });
    if (op === 'request') { access = requested; return { ok: true, access }; }
    if (access !== 'granted' || op === 'status') return { ok: true, access };
    if (!synced) return { ok: true, access, errorCode: 'google_not_synced' };
    if (op === 'list' || op === 'search') return { ok: true, access, events: Array(21).fill(nativeEvent), more: true };
    if (changeError && (op === 'update' || op === 'delete')) return { ok: true, access, errorCode: changeError };
    return { ok: true, access, event: nativeEvent };
  },
});
const placeholder = { description: 'Fixture', parameters: z.object({}), execute: async () => 'fixture' };
const screenTools = ['list_windows', 'read_window', 'take_screenshot', 'run_command'].map((name) => ({ name, ...placeholder }));
const tools = selectLiveTools([...calendar.tools, ...screenTools, { name: 'act_in_app', live: placeholder }],
  { name: 'delegate_work', ...placeholder });
let socket, setup;
const brain = createLiveBrain({
  key: 'fixture', system: () => 'Fixture', tools, emit() {},
  connect: async ({ config, callbacks }) => {
    setup = config;
    socket = callbacks;
    return {
      sendRealtimeInput() {}, sendClientContent() {}, close() {},
      sendToolResponse(message) { responses.push(...message.functionResponses); },
    };
  },
});

let seq = 0;
function send(name, args) {
  const id = String(++seq);
  socket.onmessage({ toolCall: { functionCalls: [{ id, name, args }] } });
  return id;
}
async function waitFor(check) {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for Live Calendar response');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return check();
}
const response = async (id) => (await waitFor(() => responses.find((result) => result.id === id))).response;
const request = (name, args) => response(send(name, args));
const count = (op) => calls.filter((call) => call.op === op).length;

await brain.start();
try {
  const declarations = setup.tools.flatMap((tool) => tool.functionDeclarations);
  assert.deepEqual(declarations.filter((tool) => tool.name.startsWith('calendar_')).map((tool) => tool.name),
    ['calendar_list', 'calendar_search', 'calendar_create', 'calendar_update', 'calendar_delete']);
  assert.ok(declarations.filter((tool) => tool.name.startsWith('calendar_')).every((tool) => /Google Calendar.*macOS/.test(tool.description)));
  assert.ok(declarations.filter((tool) => tool.name.startsWith('calendar_')).every((tool) => tool.behavior === 'NON_BLOCKING'));
  const schemas = {
    calendar_list: [['period'], []],
    calendar_search: [['query', 'from', 'through'], ['query', 'from', 'through']],
    calendar_create: [['title', 'start', 'end', 'location', 'calendar'], ['title', 'start', 'end']],
    calendar_update: [['id', 'title', 'start', 'end', 'location'], ['id']],
    calendar_delete: [['id'], ['id']],
  };
  for (const [name, [properties, required]] of Object.entries(schemas)) {
    const schema = declarations.find((tool) => tool.name === name).parametersJsonSchema;
    assert.deepEqual(Object.keys(schema.properties), properties);
    assert.deepEqual(schema.required ?? [], required);
  }
  assert.deepEqual(declarations.find((tool) => tool.name === 'calendar_list').parametersJsonSchema.properties.period.enum, ['today', 'week']);
  for (const name of ['act_in_app', 'list_windows', 'read_window', 'take_screenshot']) assert.ok(declarations.some((tool) => tool.name === name));
  assert.ok(!declarations.some((tool) => tool.name === 'run_command'));
  assert.match(setup.systemInstruction, /Changing or deleting an event waits for on-screen approval/);
  assert.equal(await calendar.status(), 'granted');

  const result = JSON.parse((await request('calendar_list', {})).output);
  assert.equal(result.events.length, 20);
  assert.equal(result.more, true);
  assert.deepEqual(Object.keys(result.events[0]).sort(), ['allDay', 'end', 'id', 'location', 'start', 'title']);
  assert.ok(!/native-only|private@example|Private notes|Internal/.test(JSON.stringify(result)));
  const id = result.events[0].id;
  assert.equal(calls.at(-1).input.period, 'today');
  assert.ok((await request('calendar_list', { period: 'week' })).output);
  const search = { query: '会議', from: '2026-12-01', through: '2026-12-31' };
  assert.ok((await request('calendar_search', search)).output);
  assert.deepEqual(calls.at(-1).input, search);
  assert.equal(approvals.length, 0);

  const beforeInvalid = calls.length;
  assert.match((await request('calendar_search', { ...search, through: '2027-01-01' })).error, /31 days/);
  assert.ok((await request('calendar_search', { ...search, from: '2026-02-30' })).error);
  assert.match((await request('calendar_search', { ...search, through: '2026-11-30' })).error, /31 days/);
  assert.ok((await request('calendar_list', { period: 'all' })).error);
  assert.ok((await request('calendar_create', { ...patch, end: patch.start })).error);
  assert.equal(calls.length, beforeInvalid);

  assert.ok((await request('calendar_create', patch)).output);
  assert.deepEqual(calls.at(-1), { op: 'create', input: { patch } });
  assert.equal(approvals.length, 0, 'creation uses no UI approval even with allowActions on');
  assert.ok((await request('calendar_create', { ...patch, calendar: 'Work' })).output);
  assert.deepEqual(calls.at(-1), { op: 'create', input: { patch, destination: 'Work' } });
  assert.equal(approvals.length, 0);
  synced = false;
  assert.match((await request('calendar_list', { period: 'today' })).error, /Google Calendar is not synced with macOS/);
  assert.match((await request('calendar_search', search)).error, /Google Calendar is not synced with macOS/);
  assert.match((await request('calendar_create', patch)).error, /Google Calendar is not synced with macOS/);
  assert.equal(approvals.length, 0);
  assert.equal(count('request'), 0, 'the no-sync error does not request permissions again');
  synced = true;
  allowActions = false;
  assert.match((await request('calendar_create', patch)).error, /Allow actions/);
  assert.match((await request('calendar_delete', { id })).error, /Allow actions/);
  assert.equal(approvals.length, 0);
  allowActions = true;

  const blocked = send('calendar_delete', { id, approved: true, confirmation: 'yes' });
  const deletePrompt = await waitFor(() => approvals[0]);
  assert.deepEqual(deletePrompt.options.choices, ['Allow', "Don't allow"]);
  assert.equal(deletePrompt.options.screenOnly, true);
  assert.match(deletePrompt.options.placeholder, /打ち合わせ.*2026-12-12.*Calendar: Internal/);
  assert.equal(count('delete'), 0, 'skipAllow plus model-supplied approval does not call the native delete');
  deletePrompt.resolve('voice: yes');
  assert.match((await response(blocked)).error, /approval was declined/);
  assert.equal(count('delete'), 0);

  const cancelled = send('calendar_delete', { id });
  const cancelledPrompt = await waitFor(() => approvals[1]);
  socket.onmessage({ toolCallCancellation: { ids: [cancelled] } });
  cancelledPrompt.resolve('yes');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(count('delete'), 0);
  assert.ok(!responses.some((result) => result.id === cancelled));

  const update = send('calendar_update', { id, title: '日程変更' });
  const updatePrompt = await waitFor(() => approvals[2]);
  assert.match(updatePrompt.options.placeholder, /Update.*日程変更/);
  assert.equal(count('update'), 0);
  updatePrompt.resolve('yes');
  const updated = JSON.parse((await response(update)).output);
  assert.deepEqual(calls.at(-1), { op: 'update', input: { reference: nativeEvent.reference, patch: { title: '日程変更' } } });

  const stale = send('calendar_delete', { id: updated.id });
  const stalePrompt = await waitFor(() => approvals[3]);
  changeError = 'event_changed';
  stalePrompt.resolve('yes');
  assert.match((await response(stale)).error, /event changed/);
  changeError = undefined;

  const confirmed = send('calendar_delete', { id: updated.id });
  const confirmedPrompt = await waitFor(() => approvals[4]);
  assert.equal(count('delete'), 1, 'no second native deletion before the second on-screen approval');
  confirmedPrompt.resolve('yes');
  assert.match((await response(confirmed)).output, /Deleted/);
  assert.deepEqual(calls.at(-1), { op: 'delete', input: { reference: nativeEvent.reference } });
  assert.match((await request('calendar_delete', { id: updated.id })).error, /could not be identified/);

  access = 'denied';
  assert.match((await request('calendar_list', { period: 'today' })).error, /Full Access/);
  assert.equal(count('request'), 0);
  access = 'not_requested';
  assert.equal(await calendar.status(), 'not_requested');
  assert.match((await request('calendar_create', patch)).error, /user must choose Full Access/);
  assert.equal(count('request'), 1);
  assert.equal(calls.at(-1).op, 'request');
  access = 'write_only';
  requested = 'granted';
  assert.ok((await request('calendar_list', { period: 'today' })).output);
  assert.deepEqual(calls.slice(-3).map(({ op }) => op), ['list', 'request', 'list']);
  assert.deepEqual(redactArgs('calendar_search', search), { fields: 3 });
} finally {
  brain.stop();
}
