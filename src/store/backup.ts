import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireServiceLock } from "../ipc.js";
import { sha256Hex } from "../util.js";
import { Database } from "./database.js";
import { migrate } from "./migrations.js";

export interface BackupFileEntry {
  name: string;
  sizeBytes: number;
  sha256: string;
}

export interface BackupManifest {
  version: 1;
  createdAt: string;
  sourceHomeName: string;
  includeCredentials: boolean;
  files: BackupFileEntry[];
}

const BACKUP_CONFIG_FILES = ["settings.json", "policy.json"] as const;

function sha256File(filePath: string): { sizeBytes: number; sha256: string } {
  const bytes = readFileSync(filePath);
  return {
    sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
  };
}

/**
 * Produces a consistent online snapshot of `TIMO_HOME` using SQLite `VACUUM INTO`
 * (safe while `timo serve` is running in WAL mode). Credentials are excluded by
 * default unless `includeCredentials: true` is explicitly passed.
 */
export function backupTimoHome(
  home: string,
  outputDir: string,
  options: { includeCredentials?: boolean } = {},
): { outputDir: string; manifest: BackupManifest } {
  const dbPath = join(home, "timo.sqlite");
  if (!existsSync(dbPath)) {
    throw new Error(`未找到数据库文件：${dbPath}`);
  }
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const targetDb = join(outputDir, "timo.sqlite");
  if (existsSync(targetDb)) rmSync(targetDb, { force: true });

  const db = new DatabaseSync(dbPath);
  try {
    const escaped = targetDb.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }

  const files: BackupFileEntry[] = [{ name: "timo.sqlite", ...sha256File(targetDb) }];

  const candidates: string[] = [...BACKUP_CONFIG_FILES];
  if (options.includeCredentials === true) {
    candidates.push("credentials.json");
  }

  for (const name of candidates) {
    const src = join(home, name);
    if (!existsSync(src) || !statSync(src).isFile()) continue;
    const dst = join(outputDir, name);
    copyFileSync(src, dst);
    files.push({ name, ...sha256File(dst) });
  }

  const manifest: BackupManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    sourceHomeName: basename(home) || "timo",
    includeCredentials: options.includeCredentials === true,
    files,
  };
  writeFileSync(join(outputDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });

  return { outputDir, manifest };
}

/**
 * Verifies backup manifest + SHA-256 checksums, ensures the target `TIMO_HOME`
 * is not actively locked by a running `timo serve`, saves a pre-restore copy of
 * any existing DB, and restores the snapshot cleanly.
 */
export function restoreTimoHome(
  backupDir: string,
  targetHome: string,
): { restoredFiles: string[]; preRestoreBackup: string | null } {
  const manifestPath = join(backupDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`备份目录缺少 manifest.json：${backupDir}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("无效的备份 manifest 格式");
  }

  for (const entry of manifest.files) {
    if (!entry.name || entry.name.includes("/") || entry.name.includes("\\")) {
      throw new Error(`非法备份文件名：${String(entry.name)}`);
    }
    const filePath = join(backupDir, entry.name);
    if (!existsSync(filePath)) {
      throw new Error(`备份文件缺失：${entry.name}`);
    }
    const actual = sha256File(filePath);
    if (actual.sha256 !== entry.sha256 || actual.sizeBytes !== entry.sizeBytes) {
      throw new Error(`备份文件校验失败（SHA-256 不匹配）：${entry.name}`);
    }
  }

  mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  const lock = acquireServiceLock(join(targetHome, "timo.sock"));
  let preRestoreBackup: string | null = null;
  try {
    const existingDb = join(targetHome, "timo.sqlite");
    if (existsSync(existingDb)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      preRestoreBackup = join(targetHome, `timo.sqlite.pre-restore.${stamp}`);
      copyFileSync(existingDb, preRestoreBackup);
    }
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${existingDb}${suffix}`;
      if (existsSync(sidecar)) rmSync(sidecar, { force: true });
    }

    const restoredFiles: string[] = [];
    for (const entry of manifest.files) {
      copyFileSync(join(backupDir, entry.name), join(targetHome, entry.name));
      restoredFiles.push(entry.name);
    }

    const db = new Database(existingDb);
    try {
      migrate(db);
    } finally {
      db.close();
    }

    return { restoredFiles, preRestoreBackup };
  } finally {
    lock.release();
  }
}
