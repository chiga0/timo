import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupTimoHome } from "../src/store/backup.js";
import { Database } from "../src/store/database.js";
import { migrate } from "../src/store/migrations.js";
import { sha256Hex } from "../src/util.js";

/**
 * Everything here lives in a throwaway `mkdtemp` root: a synthetic `TIMO_HOME`
 * with a migrated SQLite database is created per test and removed afterwards.
 * No real `TIMO_HOME`, user directory or repository fixture is ever touched.
 */
interface Fixture {
  root: string;
  home: string;
  dbPath: string;
  /** Creates a directory symlink under `root`, or `null` when the platform refuses. */
  alias(target: string, name: string): string | null;
  /** The guard must reject without ever touching the live database. */
  assertSourceIntact(): void;
  /** The guard must reject before the output dir is created or written to. */
  assertNothingWritten(...paths: string[]): void;
}

function withFixture(fn: (fx: Fixture) => void): void {
  const root = mkdtempSync(join(tmpdir(), "timo-backup-path-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });

  const dbPath = join(home, "timo.sqlite");
  const db = new Database(dbPath);
  try {
    migrate(db);
  } finally {
    db.close();
  }
  writeFileSync(
    join(home, "settings.json"),
    `${JSON.stringify({ workspaceRules: "synthetic-fixture" })}\n`,
    "utf8",
  );
  writeFileSync(join(home, "credentials.json"), '{"synthetic":"not-a-real-credential"}\n', "utf8");
  const dbSha256 = sha256Hex(readFileSync(dbPath));

  try {
    fn({
      root,
      home,
      dbPath,
      alias(target, name) {
        const link = join(root, name);
        try {
          symlinkSync(target, link, "dir");
          return link;
        } catch {
          return null;
        }
      },
      assertSourceIntact() {
        assert.equal(existsSync(dbPath), true, "源数据库文件必须仍然存在");
        assert.equal(sha256Hex(readFileSync(dbPath)), dbSha256, "源数据库内容必须逐字节未变");
        assert.equal(existsSync(join(home, "settings.json")), true);
      },
      assertNothingWritten(...paths) {
        for (const path of paths) {
          assert.equal(existsSync(path), false, `被拒绝的备份不应留下产物：${path}`);
        }
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const REFUSED = /拒绝备份：输出目录/;

function skipWithoutSymlink(t: TestContext, alias: string | null): alias is string {
  if (alias !== null) return true;
  t.skip("当前平台不允许创建目录符号链接");
  return false;
}

/** Creates a file symlink, or skips the test on platforms that refuse to. */
function fileLinkOrSkip(t: TestContext, target: string, link: string): boolean {
  try {
    symlinkSync(target, link, "file");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(code)) throw error;
    t.skip("当前平台不允许创建文件符号链接");
    return false;
  }
}

test("backup refuses an output dir identical to the source dir and keeps the live database", () => {
  withFixture((fx) => {
    assert.throws(() => backupTimoHome(fx.home, fx.home), REFUSED);
    fx.assertSourceIntact();
    fx.assertNothingWritten(join(fx.home, "manifest.json"));
  });
});

test("backup accepts the default timestamped directory under TIMO_HOME", () => {
  withFixture((fx) => {
    const outputDir = join(fx.home, "backups", "timo-2026-01-01T00-00-00-000Z");
    const result = backupTimoHome(fx.home, outputDir);
    assert.equal(result.outputDir, outputDir);
    const manifest = JSON.parse(readFileSync(join(outputDir, "manifest.json"), "utf8"));
    assert.deepEqual(manifest, result.manifest);
    assert.equal(result.manifest.includeCredentials, false);
    assert.deepEqual(
      readFileSync(join(outputDir, "settings.json")),
      readFileSync(join(fx.home, "settings.json")),
    );
    assert.equal(existsSync(join(outputDir, "timo.sqlite")), true);
    assert.equal(existsSync(join(outputDir, "credentials.json")), false);
    fx.assertSourceIntact();
  });
});

test("backup accepts a custom subdirectory outside the default backups folder", () => {
  withFixture((fx) => {
    const outputDir = join(fx.home, "archive", "daily");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, "timo.sqlite"), "stale");
    const { manifest } = backupTimoHome(fx.home, outputDir);
    const snapshot = readFileSync(join(outputDir, "timo.sqlite"));
    assert.equal(snapshot.subarray(0, 16).toString(), "SQLite format 3\0");
    const entry = manifest.files.find((file) => file.name === "timo.sqlite");
    assert.equal(entry?.sha256, sha256Hex(snapshot));
    fx.assertSourceIntact();
  });
});

test("backup rejects a nested symlink pointing back to the source", (t) => {
  withFixture((fx) => {
    const alias = fx.alias(fx.home, join("home", "backups"));
    if (!skipWithoutSymlink(t, alias)) return;
    assert.throws(() => backupTimoHome(fx.home, alias), REFUSED);
    fx.assertSourceIntact();
    fx.assertNothingWritten(join(fx.home, "manifest.json"));
  });
});

test("backup refuses a trailing-separator and relative spelling of the source dir", () => {
  withFixture((fx) => {
    assert.throws(() => backupTimoHome(fx.home, `${fx.home}/`), REFUSED);
    assert.throws(() => backupTimoHome(fx.home, `${fx.home}/./sub/..`), REFUSED);
    fx.assertSourceIntact();
    fx.assertNothingWritten(join(fx.home, "manifest.json"));
  });
});

test("backup treats a symlink alias of the source dir as the same directory", (t) => {
  withFixture((fx) => {
    const alias = fx.alias(fx.home, "home-alias");
    if (!skipWithoutSymlink(t, alias)) return;

    // The alias looks like a different path but resolves onto the live home.
    assert.throws(() => backupTimoHome(fx.home, alias), REFUSED);
    // Same trap with the source reached through the alias instead.
    assert.throws(() => backupTimoHome(alias, fx.home), REFUSED);
    fx.assertSourceIntact();
    fx.assertNothingWritten(join(fx.home, "manifest.json"));
  });
});

test("backup accepts a fresh subdirectory through a source alias", (t) => {
  withFixture((fx) => {
    const alias = fx.alias(fx.home, "home-link");
    if (!skipWithoutSymlink(t, alias)) return;

    backupTimoHome(fx.home, join(alias, "fresh", "nested"));
    assert.equal(existsSync(join(fx.home, "fresh", "nested", "timo.sqlite")), true);
    fx.assertSourceIntact();
  });
});

// A stale symlink in the output dir used to be followed by copyFileSync /
// writeFileSync, silently overwriting an unrelated file outside the backup.
for (const name of ["settings.json", "policy.json", "credentials.json", "manifest.json", "timo.sqlite"]) {
  test(`backup refuses a stale ${name} symlink without changing the external file`, (t) => {
    withFixture((fx) => {
      const outputDir = join(fx.root, "backup");
      mkdirSync(outputDir);
      writeFileSync(join(fx.home, "policy.json"), "{}");
      const external = join(fx.root, "unrelated.txt");
      writeFileSync(external, "keep me");
      if (!fileLinkOrSkip(t, external, join(outputDir, name))) return;

      // A previous snapshot must survive the refusal untouched as well.
      const snapshot = join(outputDir, "timo.sqlite");
      if (name !== "timo.sqlite") writeFileSync(snapshot, "previous snapshot");
      assert.throws(
        () => backupTimoHome(fx.home, outputDir, { includeCredentials: true }),
        /拒绝备份：目标文件是符号链接/,
      );
      assert.equal(readFileSync(external, "utf8"), "keep me");
      assert.equal(lstatSync(join(outputDir, name)).isSymbolicLink(), true, "链接自身必须保留");
      if (name !== "timo.sqlite") assert.equal(readFileSync(snapshot, "utf8"), "previous snapshot");
      if (name !== "manifest.json") {
        assert.equal(existsSync(join(outputDir, "manifest.json")), false, "被拒绝的备份不应写出 manifest");
      }
      fx.assertSourceIntact();
    });
  });
}

test("backup succeeds into an independent output dir and stays repeatable", () => {
  withFixture((fx) => {
    const outputDir = join(fx.root, "backup");
    const first = backupTimoHome(fx.home, outputDir);

    assert.equal(first.outputDir, outputDir);
    assert.equal(first.manifest.version, 1);
    assert.equal(first.manifest.includeCredentials, false);
    assert.deepEqual(
      first.manifest.files.map((entry) => entry.name).sort(),
      ["settings.json", "timo.sqlite"],
    );
    assert.equal(existsSync(join(outputDir, "manifest.json")), true);
    assert.equal(existsSync(join(outputDir, "timo.sqlite")), true);
    assert.equal(existsSync(join(outputDir, "credentials.json")), false);
    fx.assertSourceIntact();

    // Re-running over an existing snapshot still replaces the stale copy.
    writeFileSync(join(outputDir, "settings.json"), "stale");
    writeFileSync(join(outputDir, "manifest.json"), "stale");
    const second = backupTimoHome(fx.home, outputDir);
    assert.deepEqual(readFileSync(join(outputDir, "settings.json")), readFileSync(join(fx.home, "settings.json")));
    assert.deepEqual(JSON.parse(readFileSync(join(outputDir, "manifest.json"), "utf8")), second.manifest);
    assert.equal(second.manifest.files.length, first.manifest.files.length);
    fx.assertSourceIntact();

    // A not-yet-existing nested independent dir is created recursively.
    const deep = backupTimoHome(fx.home, join(fx.root, "archive", "2026", "daily"));
    assert.equal(existsSync(join(deep.outputDir, "timo.sqlite")), true);
    fx.assertSourceIntact();
  });
});

test("backup succeeds through a symlinked path resolving outside the source dir", (t) => {
  withFixture((fx) => {
    const real = join(fx.root, "external");
    mkdirSync(real, { recursive: true });
    const alias = fx.alias(real, "external-link");
    if (!skipWithoutSymlink(t, alias)) return;

    const result = backupTimoHome(fx.home, join(alias, "snapshot"));
    assert.equal(existsSync(join(result.outputDir, "timo.sqlite")), true);
    assert.equal(existsSync(join(real, "snapshot", "timo.sqlite")), true);
    fx.assertSourceIntact();
  });
});
