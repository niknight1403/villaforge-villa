import http from 'node:http';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ProjectStore } from './store.mjs';
import { createPlan, executeTask, verifyProject } from './agent.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.VILLA_DATA_DIR || path.join(here, '../../.villa-data'));
const workspaces = path.resolve(process.env.VILLA_WORKSPACE_ROOT || path.join(here, '../../workspaces'));
const host = process.env.VILLA_HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4317);
const token = process.env.VILLA_API_TOKEN;
const store = new ProjectStore(root);
const activeRuns = new Map();

function slugify(value) {
  const slug = value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  if (!slug) throw new Error('Name muss mindestens einen Buchstaben oder eine Zahl enthalten.');
  return slug;
}
function safeView(project) {
  const { workspace, ...view } = project;
  return view;
}
async function readBody(request) {
  let body = ''; for await (const chunk of request) { body += chunk; if (body.length > 100_000) throw new Error('Request-Body ist zu groß.'); }
  return body ? JSON.parse(body) : {};
}
function respond(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(JSON.stringify(data));
}
function authorized(request) {
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
  return Boolean(token && request.headers.authorization === `Bearer ${token}`);
}

async function runProject(id) {
  if (activeRuns.has(id)) return activeRuns.get(id);
  const run = (async () => {
    const project = await store.get(id);
    if (!project) return;
    try {
      project.status = 'planning'; project.error = null; await store.save(project);
      if (!project.tasks?.length) { project.tasks = await createPlan(project); await store.save(project); }
      project.status = 'running'; await store.save(project);
      for (const task of project.tasks) {
        if (task.status === 'completed') continue;
        let completed = false;
        for (let attempt = 1; attempt <= 2 && !completed; attempt++) {
          task.status = 'running'; task.attempts = (task.attempts || 0) + 1; await store.save(project);
          try {
            const result = await executeTask(project, task, async progress => {
              project.activity = { at: new Date().toISOString(), task: task.id, ...progress };
              await store.save(project);
            });
            if (!result.done) throw new Error(result.summary || 'Agent meldet blockiert.');
            task.status = 'completed'; task.result = { summary: result.summary, evidence: result.evidence || '', completedAt: new Date().toISOString() };
            delete task.previousError; completed = true;
          } catch (error) {
            task.previousError = error.message;
            task.status = attempt === 2 ? 'blocked' : 'pending';
            await store.save(project);
            if (attempt === 2) throw new Error(`Schritt ${task.id} nach zwei Versuchen blockiert: ${error.message}`);
          }
        }
        await store.save(project);
      }
      project.status = 'verifying'; await store.save(project);
      project.verification = await verifyProject(project);
      if (!project.verification.success && (project.acceptanceRepairAttempts || 0) < 2) {
        project.acceptanceRepairAttempts = (project.acceptanceRepairAttempts || 0) + 1;
        let repairTask = project.tasks.find(task => task.id === 'acceptance-repair');
        if (!repairTask) {
          repairTask = { id: 'acceptance-repair', title: 'Fehlgeschlagene Abnahme reparieren', description: 'Prüfe die fehlgeschlagenen finalen Tests/Builds, behebe die Ursachen im Projekt und führe die betreffenden Prüfungen erneut aus.', acceptanceCriteria: 'Alle erforderlichen finalen Tests und Builds bestehen.', status: 'pending', attempts: 0, result: null };
          project.tasks.push(repairTask);
        }
        repairTask.status = 'running'; repairTask.attempts = (repairTask.attempts || 0) + 1;
        repairTask.previousError = project.verification.checks.filter(item => !item.ok).map(item => `${item.name}: ${item.output}`).join('\n');
        project.status = 'running'; await store.save(project);
        const repair = await executeTask(project, repairTask, async progress => {
          project.activity = { at: new Date().toISOString(), task: repairTask.id, ...progress };
          await store.save(project);
        });
        if (!repair.done) throw new Error(`Abnahmereparatur blockiert: ${repair.summary}`);
        repairTask.status = 'completed'; repairTask.result = { summary: repair.summary, evidence: repair.evidence || '', completedAt: new Date().toISOString() };
        project.status = 'verifying'; await store.save(project);
        project.verification = await verifyProject(project);
      }
      if (!project.verification.success) throw new Error(`Abnahmeprüfung fehlgeschlagen: ${project.verification.checks.filter(item => !item.ok).map(item => `${item.name}: ${item.output}`).join(' | ')}`);
      project.status = 'completed'; project.completedAt = new Date().toISOString(); await store.save(project);
    } catch (error) {
      project.status = 'blocked'; project.error = error.message; project.failedAt = new Date().toISOString(); await store.save(project);
    }
  })().finally(() => activeRuns.delete(id));
  activeRuns.set(id, run);
  return run;
}

const server = http.createServer(async (request, response) => {
  try {
    if (!authorized(request)) return respond(response, 401, { error: 'Unauthorized' });
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (request.method === 'GET' && url.pathname === '/health') return respond(response, 200, { status: 'ok', service: 'villaforge-completion', activeRuns: activeRuns.size });
    if (request.method === 'GET' && url.pathname === '/api/projects') return respond(response, 200, { projects: (await store.list()).map(safeView) });
    if (request.method === 'POST' && url.pathname === '/api/projects') {
      const body = await readBody(request);
      if (typeof body.name !== 'string' || !body.name.trim() || typeof body.objective !== 'string' || body.objective.trim().length < 10) return respond(response, 400, { error: 'name und ein Projektziel (mindestens 10 Zeichen) sind erforderlich.' });
      await mkdir(workspaces, { recursive: true });
      const slug = slugify(body.name);
      const workspace = path.resolve(workspaces, `${slug}-${Date.now().toString(36)}`);
      if (!workspace.startsWith(`${workspaces}${path.sep}`)) return respond(response, 400, { error: 'Ungültiger Projektname.' });
      await mkdir(workspace, { recursive: false, mode: 0o700 });
      const project = await store.create({ name: body.name.trim().slice(0, 120), objective: body.objective.trim().slice(0, 8000), workspace, slug, status: 'queued', tasks: [], error: null, verification: null });
      void runProject(project.id);
      return respond(response, 202, { project: safeView(project), message: 'Villa angelegt; die sequenzielle Fertigstellung wurde gestartet.' });
    }
    const match = url.pathname.match(/^\/api\/projects\/([a-f0-9-]{36})(?:\/(resume|run))?$/);
    if (match) {
      const project = await store.get(match[1]);
      if (!project) return respond(response, 404, { error: 'Projekt nicht gefunden.' });
      if (request.method === 'GET' && !match[2]) return respond(response, 200, { project: safeView(project) });
      if (request.method === 'POST' && ['resume', 'run'].includes(match[2])) {
        if (project.status === 'completed') return respond(response, 409, { error: 'Das Projekt ist bereits fertiggestellt.', project: safeView(project) });
        if (project.status !== 'blocked' && project.status !== 'queued') return respond(response, 409, { error: `Projekt kann in Status '${project.status}' nicht gestartet werden.`, project: safeView(project) });
        if (project.status === 'blocked') {
          const previousError = project.error;
          project.status = 'queued'; project.error = null;
          for (const task of project.tasks) if (task.status === 'blocked') { task.status = 'pending'; task.previousError ||= previousError; }
          if (project.verification?.success === false && (project.acceptanceRepairAttempts || 0) < 2) {
            const repair = project.tasks.find(task => task.id === 'acceptance-repair');
            if (repair) { repair.status = 'pending'; repair.previousError = project.verification.checks.filter(item => !item.ok).map(item => `${item.name}: ${item.output}`).join('\n'); }
          }
          await store.save(project);
        }
        void runProject(project.id);
        return respond(response, 202, { project: safeView(project), message: 'Projektlauf gestartet.' });
      }
    }
    respond(response, 404, { error: 'Route nicht gefunden.' });
  } catch (error) {
    respond(response, 400, { error: error instanceof SyntaxError ? 'Ungültiges JSON.' : error.message });
  }
});

await store.initialize(); await mkdir(workspaces, { recursive: true });
const resumeOnStart = [];
for (const project of await store.list()) {
  if (['planning', 'running', 'verifying'].includes(project.status)) {
    project.status = 'queued'; project.error = 'Lauf nach Serverneustart automatisch fortgesetzt.';
    for (const task of project.tasks || []) if (task.status === 'running') task.status = 'pending';
    await store.save(project);
  }
  if (project.status === 'queued') resumeOnStart.push(project.id);
}
server.listen(port, host, () => {
  console.log(`VillaForge Completion API hört auf http://${host}:${port}`);
  for (const id of resumeOnStart) void runProject(id);
});
