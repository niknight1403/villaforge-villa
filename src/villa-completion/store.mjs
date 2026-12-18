import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class ProjectStore {
  constructor(directory) { this.directory = path.resolve(directory); }
  async initialize() { await mkdir(this.directory, { recursive: true, mode: 0o700 }); }
  file(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Ungültige Projekt-ID.');
    return path.join(this.directory, `${id}.json`);
  }
  async create(data) {
    const record = { id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...data };
    await this.save(record);
    return record;
  }
  async save(record) {
    await this.initialize();
    record.updatedAt = new Date().toISOString();
    const target = this.file(record.id);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
  }
  async get(id) {
    try { return JSON.parse(await readFile(this.file(id), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async list() {
    await this.initialize();
    const { readdir } = await import('node:fs/promises');
    const files = (await readdir(this.directory)).filter(name => /^[a-f0-9-]{36}\.json$/.test(name));
    const records = await Promise.all(files.map(name => readFile(path.join(this.directory, name), 'utf8').then(JSON.parse)));
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
