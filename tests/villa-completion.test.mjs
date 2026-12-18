import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ProjectStore } from '../src/villa-completion/store.mjs';
import { listProjectFiles, readProjectFile, resolveProjectPath, writeProjectFile } from '../src/villa-completion/security.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

 test('projektdateizugriff sperrt traversal, secrets, git und symlinks', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'villa-security-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => resolveProjectPath(root, '../outside'), /gesperrt/);
  assert.throws(() => resolveProjectPath(root, '/etc/passwd'), /Absolute/);
  assert.throws(() => resolveProjectPath(root, '.env'), /gesperrt/);
  await writeProjectFile(root, 'src/hello.txt', 'Hallo Villa');
  assert.equal(await readProjectFile(root, 'src/hello.txt'), 'Hallo Villa');
  await assert.rejects(() => writeProjectFile(root, '.env.production', 'secret'), /gesperrt/);
  assert.deepEqual(await listProjectFiles(root), ['src/hello.txt']);
  await symlink(os.tmpdir(), path.join(root, 'escape'));
  await assert.rejects(() => readProjectFile(root, 'escape/secret'), /Symlinks|reguläre Datei/);
});

test('Projektstore speichert und listet Status dauerhaft', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'villa-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const project = await store.create({ name: 'Test', status: 'queued' });
  assert.equal((await store.get(project.id)).name, 'Test');
  project.status = 'completed';
  await store.save(project);
  assert.equal((await store.list())[0].status, 'completed');
  assert.match(await readFile(path.join(root, `${project.id}.json`), 'utf8'), /completed/);
});

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function jsonResponse(response, value) {
  response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value));
}

test('HTTP-API legt Villa an, führt Schritte nacheinander aus und verlangt bestandene Abnahme', { timeout: 20_000 }, async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'villa-e2e-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const modelPort = await freePort();
  const appPort = await freePort();
  let writes = 0;
  const model = http.createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.tools) return jsonResponse(response, {
      choices: [{ message: { content: JSON.stringify({ tasks: [{ title: 'Minimalprojekt erzeugen', description: 'Erzeuge ein minimales Node-Projekt mit Test.', acceptanceCriteria: 'Ein node:test-Test läuft erfolgreich.' }] }) } }],
    });
    const toolMessages = body.messages.filter(message => message.role === 'tool');
    const repairMode = body.messages.some(message => message.role === 'user' && message.content.includes('acceptance-repair'));
    if (repairMode && toolMessages.length === 0) {
      const content = "import test from 'node:test'; import assert from 'node:assert/strict'; test('villa output', () => assert.equal(2 + 2, 4));\n";
      return jsonResponse(response, { choices: [{ message: { tool_calls: [{ id: 'call-repair', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'test/basic.test.mjs', content }) } }] } }] });
    }
    if (repairMode) {
      writes++;
      return jsonResponse(response, { choices: [{ message: { content: 'TASK_RESULT: {"done":true,"summary":"Abnahmetest repariert.","evidence":"Der korrigierte Test wurde geschrieben."}' } }] });
    }
    if (toolMessages.length === 0) {
      const content = JSON.stringify({ name: 'villa-test-output', private: true, scripts: { test: 'node --test' }, type: 'module' }, null, 2);
      return jsonResponse(response, { choices: [{ message: { tool_calls: [{ id: 'call-package', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'package.json', content }) } }] } }] });
    }
    if (toolMessages.length === 1) {
      const content = "import test from 'node:test'; import assert from 'node:assert/strict'; test('villa output', () => assert.equal(2 + 2, 5));\n";
      return jsonResponse(response, { choices: [{ message: { tool_calls: [{ id: 'call-test', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'test/basic.test.mjs', content }) } }] } }] });
    }
    writes++;
    return jsonResponse(response, { choices: [{ message: { content: 'TASK_RESULT: {"done":true,"summary":"Testprojekt wurde erstellt.","evidence":"package.json und node:test-Datei geschrieben."}' } }] });
  });
  await new Promise(resolve => model.listen(modelPort, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => model.close(resolve)));

  const child = spawn(process.execPath, ['src/villa-completion/server.mjs'], {
    cwd: repo, env: { ...process.env, PORT: String(appPort), VILLA_HOST: '127.0.0.1', VILLA_DATA_DIR: path.join(temporary, 'state'), VILLA_WORKSPACE_ROOT: path.join(temporary, 'workspaces'), VILLA_LLM_BASE_URL: `http://127.0.0.1:${modelPort}`, VILLA_LLM_API_KEY: 'test-key', VILLA_LLM_MODEL: 'test-model' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverOutput = '';
  child.stdout.on('data', chunk => { serverOutput += chunk; }); child.stderr.on('data', chunk => { serverOutput += chunk; });
  t.after(() => { child.kill('SIGTERM'); });

  const api = `http://127.0.0.1:${appPort}`;
  let healthy = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${api}/health`)).ok) { healthy = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(healthy, true, `Dienst startete nicht: ${serverOutput}`);
  const createdResponse = await fetch(`${api}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Villa Test', objective: 'Erstelle ein kleines ausführbares Projekt mit automatisiertem Test.' }) });
  assert.equal(createdResponse.status, 202);
  const created = await createdResponse.json();
  assert.equal(created.project.status, 'queued');
  assert.equal('workspace' in created.project, false);

  let result;
  for (let i = 0; i < 160; i++) {
    const response = await fetch(`${api}/api/projects/${created.project.id}`);
    result = (await response.json()).project;
    if (['completed', 'blocked'].includes(result.status)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(result.status, 'completed', `${result.error || ''}\n${JSON.stringify(result.verification)}\n${serverOutput}`);
  assert.equal(result.tasks[0].status, 'completed');
  assert.equal(result.tasks.find(task => task.id === 'acceptance-repair').status, 'completed');
  assert.equal(result.acceptanceRepairAttempts, 1);
  assert.equal(result.verification.success, true);
  assert.equal(result.verification.checks.find(item => item.name === 'test').ok, true);
  assert.equal(writes, 2);
});
