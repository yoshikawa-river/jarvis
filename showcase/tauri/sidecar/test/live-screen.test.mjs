import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-live-screen-'));
const calls = path.join(dir, 'actions.jsonl');
const fake = path.join(dir, 'hands.mjs');
const win = { id: 17, app: 'Notes', title: 'Example', bounds: [10, 20, 400, 300] };
const controls = ['New note', '送信', 'Purchase', 'Move to Trash', 'ゴミ箱に入れる', 'Merge pull request', 'リリース', '', 'OK', 'Mystery button', 'Title']
  .map((label, i) => ({ id: i + 1, role: label === 'Title' ? 'text field' : 'button', label, bounds: [20, 30 + i * 20, 100, 18], focused: label === 'Title' }));
fs.writeFileSync(fake, `
import fs from 'node:fs';
const [cmd, arg, spec] = process.argv.slice(2);
const window = ${JSON.stringify(win)}, controls = ${JSON.stringify(controls)};
if (cmd === 'act') fs.appendFileSync(${JSON.stringify(calls)}, arg + '\\n');
if (cmd === 'capture') fs.writeFileSync(arg, 'fake image');
console.log(JSON.stringify({ ok: true, window, controls, windows: [window], texts: [], pixels: [400, 300], done: ['acted'] }));
`);
process.env.JARVIS_HANDS = fake;

try {
  const { createTools } = await import('../tools.mjs');
  const { createLiveBrain, selectLiveTools } = await import('../livebrain.mjs');
  const { hasLiveInputControls, liveClickNeedsApproval } = await import('../safety.mjs');
  const delegate = { name: 'delegate_work', description: 'Delegate work', parameters: z.object({}), execute: async () => '' };
  const asked = [];
  let skipAllow = false;
  const made = createTools({
    allowActions: () => true, skipAllow: () => skipAllow, ui: () => {}, userName: 'Test',
    ask: (opts, signal) => new Promise((resolve) => {
      asked.push({ opts, resolve });
      signal?.addEventListener('abort', () => resolve(null), { once: true });
    }),
  });
  const connectedTools = ['add_connection', 'remove_connection', 'use_connection'].map((name) => ({ ...delegate, name }));
  const tools = selectLiveTools([...made.tools, ...connectedTools], delegate);
  for (const name of ['open', 'list_windows', 'read_window', 'take_screenshot', 'delegate_work']) {
    if (name !== 'list_windows' && name !== 'read_window' || process.platform === 'darwin' || process.env.JARVIS_HANDS) {
      assert.ok(tools.some((t) => t.name === name), `Live exposes ${name}`);
    }
  }
  assert.ok(!tools.some((t) => ['run_command', 'write_file', 'draw', ...connectedTools.map((t) => t.name)].includes(t.name)), 'no alternative live shell or draw');

  if (process.platform === 'darwin') {
    let config, socket;
    const responses = [], events = [];
    const brain = createLiveBrain({
      connect: async ({ config: c, callbacks }) => {
        config = c;
        socket = callbacks;
        return {
          sendRealtimeInput() {}, sendClientContent() {}, close() {},
          sendToolResponse(message) { responses.push(...message.functionResponses); },
        };
      },
      key: 'test', tools, system: () => 'You are Jarvis.', emit: (event) => events.push(event), delegateWork: true,
    });
    await brain.start();
    try {
      const declarations = config.tools.flatMap((t) => t.functionDeclarations);
      const screen = declarations.find((d) => d.name === 'act_in_app');
      assert.ok(screen, 'Gemini receives the guarded screen action');
      assert.equal(screen.parametersJsonSchema.properties.steps.maxItems, 1);
      assert.match(config.systemInstruction, /on-screen approval.*Return or Enter/);
      assert.ok(!declarations.some((d) => d.name === 'run_command'));
      let i = 0;
      function send(name, args) {
        const id = `s${++i}`;
        socket.onmessage({ toolCall: { functionCalls: [{ id, name, args }] } });
        return id;
      }
      const action = (step) => send('act_in_app', { target: 'Notes', steps: [step] });
      async function until(fn) {
        const stop = Date.now() + 5000;
        while (!fn()) {
          if (Date.now() > stop) throw new Error('Timed out waiting for the Live test');
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return fn();
      }
      const response = async (id) => (await until(() => responses.find((r) => r.id === id))).response;
      const plans = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
      async function succeeded(id) { assert.match((await response(id)).output, /acted/); }

      await succeeded(action({ do: 'click_text', text: 'New note' }));
      await succeeded(action({ do: 'fill', field: 'Title', text: '打ち合わせ' }));
      await succeeded(action({ do: 'type', text: 'こんにちは' }));
      await succeeded(action({ do: 'scroll', direction: 'down' }));
      await succeeded(action({ do: 'click', id: controls.at(-1).id }));
      assert.equal(asked.length, 0, 'ordinary actions require no approval');
      assert.equal(plans()[0].steps[0].expected.label, 'New note');
      assert.equal(plans()[1].steps[0].text, '打ち合わせ');
      assert.equal(plans()[2].steps[0].text, 'こんにちは');
      for (const [idx, label] of controls.entries()) {
        if (idx === 0 || label.label === 'Title') continue;
        const before = plans().length, count = asked.length;
        const id = action({ do: 'click', id: label.id, confirmed: true });
        await until(() => asked.length > count);
        assert.deepEqual(asked.at(-1).opts.choices, ['Allow', "Don't allow"]);
        assert.equal(plans().length, before, 'the helper is idle until screen approval');
        asked.at(-1).resolve('yes');
        await succeeded(id);
        assert.equal(plans().at(-1).steps[0].confirmed, true);
        assert.equal(plans().at(-1).steps[0].expected.label, label.label);
      }

      skipAllow = true;
      for (const key of ['Return', 'Enter', 'ctrl+Return']) {
        const before = plans().length, count = asked.length;
        const id = action({ do: 'key', key, confirmed: true });
        await until(() => asked.length > count);
        assert.match(asked.at(-1).opts.placeholder, /Example.*Title.*focused/);
        assert.equal(plans().length, before);
        asked.at(-1).resolve('allow');
        assert.match((await response(id)).error, /declined or cancelled/);
        assert.equal(plans().length, before, 'an answer outside the button protocol cannot approve');
      }
      const keyAsk = asked.length, keyPlans = plans().length;
      const enter = action({ do: 'key', key: 'Enter' });
      await until(() => asked.length > keyAsk);
      assert.equal(plans().length, keyPlans, 'skipAllow does not run Enter before approval');
      asked.at(-1).resolve('yes');
      await succeeded(enter);
      assert.deepEqual(plans().at(-1).steps[0], {
        do: 'key', key: 'Enter', confirmed: true,
        expectedFocus: { label: 'Title', role: 'text field', bounds: controls.at(-1).bounds },
      });
      const count = asked.length, before = plans().length;
      const danger = action({ do: 'click_text', text: '送信' });
      await until(() => asked.length > count);
      const parallel = action({ do: 'type', text: 'do not type during approval' });
      assert.match((await response(parallel)).error, /already in progress/);
      socket.onmessage({ toolCallCancellation: { ids: [danger] } });
      await until(() => events.some((e) => e.type === 'toolEnd' && e.id === danger));
      assert.equal(plans().length, before, 'cancelling approval never dispatches the click');

      for (const text of ['one\ntwo', 'one\rtwo', 'one\t', 'one\u2028two', 'one\u2029two']) {
        assert.ok(hasLiveInputControls(text));
        assert.match((await response(action({ do: 'type', text }))).error, /single-line/);
        assert.match((await response(action({ do: 'fill', field: 'Title', text }))).error, /single-line/);
      }
      assert.equal(plans().length, before);
      assert.match((await response(action({ do: 'click_at', x: 10, y: 10 }))).error, /screenshot/);
      await response(send('take_screenshot', { target: 'Notes' }));
      const size = asked.length;
      const pixel = action({ do: 'click_at', x: 40, y: 50 });
      await until(() => asked.length > size);
      assert.equal(plans().length, before);
      asked.at(-1).resolve('yes');
      await succeeded(pixel);
      const last = plans().at(-1);
      assert.deepEqual(last.liveScreen.bounds, win.bounds);
      assert.equal(last.window, 17);
      assert.deepEqual(last.steps, [{ do: 'click_at', x: 50, y: 70, global: true, confirmed: true }]);
    } finally {
      brain.stop();
    }
  }

  for (const { label, role } of controls.slice(1, -1)) {
    assert.ok(liveClickNeedsApproval({ label, role }), `approval required for "${label}"`);
  }
  assert.equal(liveClickNeedsApproval(controls[0]), false);
  console.log('Live screen tool selection, on-screen approval, and single-line typing tests passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
