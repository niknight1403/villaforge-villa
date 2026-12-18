import { spawn } from 'node:child_process';
import path from 'node:path';
import { listProjectFiles, readProjectFile, writeProjectFile } from './security.mjs';

const MAX_TASKS = 12;
const MAX_TOOL_CALLS = 18;
const MAX_RESPONSE_CHARS = 50_000;
const ALLOWED_CHECKS = {
  test: new Set(['node --test', 'vitest run']),
  build: new Set(['tsc --noEmit', 'vite build']),
};

function settings() {
  const base = process.env.VILLA_LLM_BASE_URL || process.env.OPENAI_API_BASE;
  const key = process.env.VILLA_LLM_API_KEY || process.env.OPENAI_API_KEY;
  const model = process.env.VILLA_LLM_MODEL;
  if (!base || !key || !model) throw new Error('LLM nicht konfiguriert. Setze VILLA_LLM_BASE_URL, VILLA_LLM_API_KEY und VILLA_LLM_MODEL.');
  return { base: base.replace(/\/+$/, ''), key, model };
}

async function chat(messages, tools = undefined) {
  const { base, key, model } = settings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: controller.signal,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, ...(tools ? { tools, tool_choice: 'auto' } : {}), temperature: 0.2, max_tokens: 5000 }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.error) throw new Error(`LLM-Fehler (${response.status}): ${body.error?.message || response.statusText}`);
    const message = body.choices?.[0]?.message;
    if (!message) throw new Error('LLM-Antwort enthält keine Nachricht.');
    return message;
  } finally { clearTimeout(timer); }
}

function parseJson(text) {
  const clean = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(clean); }
  catch { const start = clean.indexOf('{'); const end = clean.lastIndexOf('}'); if (start >= 0 && end > start) return JSON.parse(clean.slice(start, end + 1)); throw new Error('LLM lieferte kein gültiges JSON.'); }
}

export async function createPlan(project) {
  const message = await chat([
    { role: 'system', content: 'Du bist ein erfahrener Projektleiter. Erstelle einen konkreten, sequenziellen Umsetzungsplan für das Ziel. Plane klein und abnehmbar, in maximal 12 Schritten. Berücksichtige Implementierung, Tests, Dokumentation und Abnahme. Erfinde keine externen Zugangsdaten und plane keine Veröffentlichung. Antworte ausschließlich als JSON-Objekt mit tasks: Array von Objekten {title,description,acceptanceCriteria}, jeweils als Strings.' },
    { role: 'user', content: `Projekt: ${project.name}\nZiel: ${project.objective}\nVorhandene Dateien: ${JSON.stringify(await listProjectFiles(project.workspace))}` },
  ]);
  const parsed = parseJson(message.content);
  if (!Array.isArray(parsed.tasks) || parsed.tasks.length < 1) throw new Error('Der Plan enthält keine Aufgaben.');
  return parsed.tasks.slice(0, MAX_TASKS).map((task, index) => {
    if (![task.title, task.description, task.acceptanceCriteria].every(value => typeof value === 'string' && value.trim())) throw new Error(`Plan-Schritt ${index + 1} ist unvollständig.`);
    return { id: `task-${index + 1}`, ...task, status: 'pending', attempts: 0, result: null };
  });
}

const toolDefinitions = [
  { type: 'function', function: { name: 'list_files', description: 'Listet reguläre Projektdateien auf; geheime Dateien und Git-Metadaten sind ausgeschlossen.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'read_file', description: 'Liest eine Datei relativ zum Projektordner (maximal 1 MB).', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } },
  { type: 'function', function: { name: 'write_file', description: 'Erstellt oder ersetzt eine Projektdatei relativ zum Projektordner (maximal 1 MB). Verboten: .git, .env, node_modules und Pfade außerhalb des Projekts.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } },
  { type: 'function', function: { name: 'install_dependencies', description: 'Installiert exakt versionierte npm-Abhängigkeiten aus der normalen npm-Registry, ohne Lifecycle-Skripte auszuführen. Nur wenn für Build oder Tests nötig.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'run_check', description: 'Führt ausschließlich einen im package.json exakt erlaubten Test- oder Build-Befehl aus; installiert keine Pakete und führt keine beliebigen Shell-Befehle aus.', parameters: { type: 'object', properties: { check: { type: 'string', enum: ['test', 'build'] } }, required: ['check'], additionalProperties: false } } },
];

async function installDependencies(root) {
  let pkg;
  try { pkg = JSON.parse(await readProjectFile(root, 'package.json')); }
  catch (error) { return { ok: false, output: `package.json kann nicht gelesen werden: ${error.message}` }; }
  const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
  const entries = Object.entries(dependencies);
  const versionPattern = /^(?:\*|latest|(?:\^|~|>=)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
  if (entries.length > 40) return { ok: false, output: 'Installation abgebrochen: maximal 40 direkte Abhängigkeiten.' };
  for (const [name, version] of entries) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) || typeof version !== 'string' || !versionPattern.test(version)) {
      return { ok: false, output: `Unsichere oder nicht unterstützte Abhängigkeitsangabe: ${name}@${version}. Erlaubt sind Registry-Pakete mit exakter semver-Version.` };
    }
  }
  return await new Promise(resolve => {
    const child = spawn('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-progress'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000, shell: false, env: { PATH: process.env.PATH || '', CI: 'true', npm_config_ignore_scripts: 'true' } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-8_000); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8_000); });
    child.once('error', error => resolve({ ok: false, output: `${error.message}\n${stderr}`.slice(-8_000) }));
    child.once('close', code => resolve({ ok: code === 0, output: `${stdout}\n${stderr}`.trim().slice(-8_000) || `Exit ${code}` }));
  });
}

async function runCheck(root, check) {
  let pkg;
  try { pkg = JSON.parse(await readProjectFile(root, 'package.json')); }
  catch (error) { return { ok: false, output: `package.json kann nicht gelesen werden: ${error.message}` }; }
  const script = pkg.scripts?.[check];
  if (!script) return { ok: false, output: `Kein '${check}'-Script in package.json.` };
  if (!ALLOWED_CHECKS[check].has(script)) return { ok: false, output: `Befehl gesperrt. Erlaubt für '${check}': ${[...ALLOWED_CHECKS[check]].join(' | ')}` };
  const [binary, ...args] = script.split(' ');
  const executable = binary === 'node' ? process.execPath : path.join(root, 'node_modules', '.bin', binary);
  try {
    const child = spawn(executable, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, shell: false, env: { PATH: process.env.PATH || '', CI: 'true', NODE_ENV: 'test' } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    const output = `${stdout}\n${stderr}`.trim().slice(-10_000) || `Exit ${code}`;
    const hasZeroTests = check === 'test' && /(?:# tests|ℹ tests)\s+0\b/i.test(output);
    return { ok: code === 0 && !hasZeroTests, output: hasZeroTests ? `${output}\nAbnahmefehler: Testsuite enthält keine Tests.` : output };
  } catch (error) { return { ok: false, output: `${error.message}. Abhängigkeiten müssen im Projekt bereits installiert sein.` }; }
}

async function executeTool(root, name, rawArguments) {
  let args;
  try { args = JSON.parse(rawArguments || '{}'); } catch { return { ok: false, error: 'Ungültige Tool-Argumente.' }; }
  try {
    if (name === 'list_files') return { files: await listProjectFiles(root) };
    if (name === 'read_file') return { content: await readProjectFile(root, args.path) };
    if (name === 'write_file') { await writeProjectFile(root, args.path, args.content); return { written: args.path }; }
    if (name === 'run_check') return await runCheck(root, args.check);
    if (name === 'install_dependencies') return await installDependencies(root);
    return { ok: false, error: 'Unbekanntes Tool.' };
  } catch (error) { return { ok: false, error: error.message }; }
}

export async function executeTask(project, task, onProgress = async () => {}) {
  const messages = [
    { role: 'system', content: 'Du bist ein autonomer Softwareentwickler und musst den zugewiesenen Schritt wirklich im Projekt umsetzen. Verwende ausschließlich die bereitgestellten Tools. Arbeite sequenziell, inspiziere erst den Bestand, ändere nur Nötiges und prüfe deine Arbeit. Keine Netzwerk-Uploads, keine Veröffentlichungen, keine Geheimnisse, keine beliebigen Shell-Befehle. Wenn du fertig bist, antworte ohne weitere Tool-Aufrufe mit genau einer Zeile TASK_RESULT: {"done":true,"summary":"...","evidence":"..."}. Wenn blockiert, done:false und Grund.' },
    { role: 'user', content: `Projektziel: ${project.objective}\nProjektname: ${project.name}\nAufgabe ${task.id}: ${task.title}\nBeschreibung: ${task.description}\nAbnahmekriterium: ${task.acceptanceCriteria}\nVersuch ${task.attempts}. Vorheriges Ergebnis: ${task.previousError || 'keines'}` },
  ];
  for (let callNumber = 0; callNumber < MAX_TOOL_CALLS; callNumber++) {
    const message = await chat(messages, toolDefinitions);
    const calls = message.tool_calls || [];
    if (!calls.length) {
      const match = message.content?.match(/TASK_RESULT:\s*(\{[^\n]+\})/);
      if (!match) throw new Error('Agent beendete den Schritt ohne maschinenlesbares Ergebnis.');
      const result = parseJson(match[1]);
      if (typeof result.done !== 'boolean' || typeof result.summary !== 'string') throw new Error('Agent-Ergebnis ist unvollständig.');
      return result;
    }
    messages.push({ role: 'assistant', content: message.content || null, tool_calls: calls });
    for (const call of calls) {
      const name = call.function?.name;
      const result = await executeTool(project.workspace, name, call.function?.arguments);
      const serialized = JSON.stringify(result);
      messages.push({ role: 'tool', tool_call_id: call.id, content: serialized.length > MAX_RESPONSE_CHARS ? `${serialized.slice(0, MAX_RESPONSE_CHARS)} [gekürzt]` : serialized });
      await onProgress({ tool: name, result: name === 'write_file' ? 'Datei aktualisiert' : 'abgeschlossen' });
    }
  }
  throw new Error(`Agent überschritt das Limit von ${MAX_TOOL_CALLS} Tool-Aufrufen für diesen Schritt.`);
}

export async function verifyProject(project) {
  const files = await listProjectFiles(project.workspace);
  const checks = [];
  const pkg = files.includes('package.json') ? JSON.parse(await readProjectFile(project.workspace, 'package.json')) : null;
  if (pkg?.scripts?.test) checks.push({ name: 'test', ...await runCheck(project.workspace, 'test') });
  else checks.push({ name: 'test', ok: false, output: 'Abnahmefehler: package.json mit ausführbarem test-Script fehlt.' });
  if (pkg?.scripts?.build) checks.push({ name: 'build', ...await runCheck(project.workspace, 'build') });
  const success = checks.every(item => item.ok);
  return { success, checks, files: files.length };
}
