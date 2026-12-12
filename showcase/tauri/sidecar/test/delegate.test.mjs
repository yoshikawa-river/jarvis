import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentStream } from '@kenkaiiii/gg-agent';
import { createDelegateWork, isDelegationTest } from '../delegate.mjs';
import { delegationPath, redactArgs } from '../safety.mjs';

const home = await fs.realpath(os.homedir());
const workspace = await fs.mkdtemp(path.join(home, 'workspace-'));
try {
  await fs.writeFile(path.join(workspace, 'README.md'), 'Hello');
  await fs.symlink(home, path.join(workspace, 'elsewhere'));
  assert.equal(delegationPath(path.join(workspace, 'README.md'), home, workspace), path.join(workspace, 'README.md'));
  for (const outside of ['../unrelated', 'elsewhere/credentials', '.git/config', '.codex/config.toml', '.env']) {
    assert.throws(() => delegationPath(path.resolve(workspace, outside), home, workspace));
  }
  assert.throws(() => delegationPath(home, home));
  assert.equal(isDelegationTest('make test-api'), true);
  assert.equal(isDelegationTest('npm test; git push'), false);
  assert.equal(isDelegationTest('make publish'), false);
  assert.deepEqual(redactArgs('delegate_work', { workspace: 'example', brief: 'private', key: 'secret' }), { brief: '[7 chars]', workspace: '[7 chars]' });

  const events = [];
  let permit = false;
  let options;
  let done;
  const completed = new Promise((resolve) => { done = resolve; });
  const tool = createDelegateWork({
    ask: async () => permit ? 'Allow' : "Don't allow",
    allowActions: () => true,
    readOnly: () => [],
    log: (name, payload) => { events.push([name, payload]); },
    report: (message) => { events.push(['report', message]); if (message.includes('完了')) done(); },
    codex: () => ({ bin: 'fixture' }),
    makeAgent: (opts) => {
      options = opts;
      return {
        prompt: () => new AgentStream((async function* () {
          yield { type: 'tool_call_start', name: 'read_file' };
          yield { type: 'text_delta', text: 'fixture complete' };
          return {};
        })(), () => {}),
      };
    },
  });
  await assert.rejects(tool.execute({ workspace, brief: 'Check the README' }), /承認/);
  assert.equal(options, undefined);
  permit = true;
  assert.match(await tool.execute({ workspace, brief: 'Check the README' }), /依頼/);
  await completed;
  assert.equal(options.cwd, workspace);
  assert.equal(options.write, false);
  assert.deepEqual(options.tools.map((t) => t.name), ['read_file', 'list_files', 'write_file', 'run_workspace_test']);
  assert.equal(await options.tools[0].execute({ path: 'README.md' }), 'Hello');
  assert.throws(() => options.tools[0].execute({ path: '../unrelated' }));
  assert.ok(events.some(([kind]) => kind === 'delegate_start'));
  assert.ok(events.some(([kind, data]) => kind === 'delegate_end' && data.ok));
  if (process.platform === 'darwin') {
    await fs.writeFile(path.join(workspace, '.env'), '');
    await fs.writeFile(path.join(workspace, 'Makefile'), [
      'test:',
      '\t@cat README.md >/dev/null',
      '\t@! cat .env >/dev/null 2>&1',
      '\t@! rm README.md >/dev/null 2>&1',
      '\t@echo guarded test sandbox',
      '',
    ].join('\n'));
    const result = await options.tools.at(-1).execute({ command: 'make test' }, { signal: AbortSignal.timeout(30_000) });
    assert.match(result, /guarded test sandbox/);
    assert.equal(await fs.readFile(path.join(workspace, 'README.md'), 'utf8'), 'Hello');
  }
} finally {
  await fs.rm(workspace, { recursive: true, force: true });
}
console.log('Codex delegation tests: passed');
