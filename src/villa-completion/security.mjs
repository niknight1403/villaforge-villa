import path from 'node:path';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';

const BLOCKED_PARTS = new Set(['.git', '.villa-data', 'node_modules', '.env', '.env.local', '.env.production', 'id_rsa', 'id_ed25519']);

export function resolveProjectPath(projectRoot, relativePath = '.') {
  if (typeof relativePath !== 'string' || relativePath.includes('\0')) throw new Error('Ungültiger Dateipfad.');
  const normalized = relativePath.replaceAll('\\', '/');
  if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) throw new Error('Absolute Pfade sind nicht erlaubt.');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.some(part => part === '..' || BLOCKED_PARTS.has(part) || part.startsWith('.env.'))) throw new Error('Der angeforderte Pfad ist gesperrt.');
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, ...parts);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error('Pfad verlässt den Projektordner.');
  return target;
}

async function rejectSymlinkTraversal(root, target, includeTarget = true) {
  const relative = path.relative(root, target);
  const pieces = relative ? relative.split(path.sep) : [];
  const limit = includeTarget ? pieces.length : Math.max(0, pieces.length - 1);
  let current = root;
  for (const piece of pieces.slice(0, limit)) {
    current = path.join(current, piece);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw new Error('Symlinks sind für Agenten-Dateizugriffe gesperrt.');
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
}

export async function readProjectFile(projectRoot, relativePath) {
  const target = resolveProjectPath(projectRoot, relativePath);
  await rejectSymlinkTraversal(path.resolve(projectRoot), target);
  const stat = await lstat(target);
  if (!stat.isFile()) throw new Error('Nur reguläre Dateien können gelesen werden.');
  if (stat.size > 1_000_000) throw new Error('Datei ist größer als das erlaubte Leselimit (1 MB).');
  return await readFile(target, 'utf8');
}

export async function writeProjectFile(projectRoot, relativePath, content) {
  if (typeof content !== 'string' || content.length > 1_000_000) throw new Error('Dateiinhalt fehlt oder überschreitet 1 MB.');
  const root = path.resolve(projectRoot);
  const target = resolveProjectPath(root, relativePath);
  await rejectSymlinkTraversal(root, target, false);
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  await rejectSymlinkTraversal(root, target);
  try {
    const stat = await lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Zieldatei muss eine reguläre Datei sein.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await writeFile(target, content, { encoding: 'utf8', flag: 'w', mode: 0o600 });
}

export async function listProjectFiles(projectRoot, limit = 200) {
  const output = [];
  async function walk(folder, prefix = '') {
    if (output.length >= limit) return;
    const entries = await readdir(folder, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (output.length >= limit || entry.name.startsWith('.') || BLOCKED_PARTS.has(entry.name) || entry.name.startsWith('.env')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(folder, entry.name), rel);
      else if (entry.isFile()) output.push(rel);
    }
  }
  await walk(path.resolve(projectRoot));
  return output;
}
