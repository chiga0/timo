import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { defaultConfig } from "../src/config.js";
import { buildNativeAdapterPrompt } from "../src/service/runner-prompts.js";
import { TaskService } from "../src/service/task-service.js";
import { SettingsStore } from "../src/settings.js";
import { SkillRegistry, parseSlashSkillInvocation } from "../src/skills/registry.js";
import { ArtifactStore } from "../src/store/artifacts.js";
import { TaskStore } from "../src/store/tasks.js";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "timo-worker-skill-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const registry = new SkillRegistry(home, { HOME: home });
  const source = join(home, ".config", "opencode", "skills");
  const skill = join(source, "周报");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: 整理周报\ndescription: 汇总 token=synthetic-secret\nscope: task\n---\n先核实日期 password=fixture-secret\n" + "长".repeat(13000) + "尾段");
  writeFileSync(join(skill, "guide.md"), "资料");
  return { home, registry, source, skill };
}

test("discovers OpenCode skills and imports one canonical id despite a conflicting alias", (t) => {
  const { registry, source, skill } = fixture(t);
  writeFileSync(join(source, "another.md"), "---\nname: 周报\ndescription: 名称冲突\n---\n错误正文");
  const sources = registry.discoverExternalSources();
  assert.equal(sources[0]?.skillCount, 2);
  assert.doesNotMatch(JSON.stringify(sources), /synthetic-secret/);
  assert.deepEqual(registry.importFromDir(source, { skillIds: ["周报"] }).imported, ["周报"]);
  assert.deepEqual(registry.importFromDir(skill).skipped, ["周报"]);
  assert.equal(readFileSync(join(registry.managedDir, "周报", "guide.md"), "utf8"), "资料");
  assert.doesNotMatch(readFileSync(join(registry.managedDir, "周报", "SKILL.md"), "utf8"), /synthetic-secret|fixture-secret/);
  assert.match(registry.readFull("周报")!.body, /尾段/);
  assert.equal(registry.list()[0]?.previewTruncated, true);
  assert.equal(parseSlashSkillInvocation("/周报 总结", registry.list())?.skill.name, "整理周报");
  assert.deepEqual(registry.resyncManaged({ dryRun: true }).unchanged, ["周报"]);
});

test("single markdown imports do not copy siblings or follow managed destination symlinks", (t) => {
  const { registry, home, source } = fixture(t);
  writeFileSync(join(source, "solo.md"), "单独的 Skill");
  registry.importFromDir(source, { skillIds: ["solo"] });
  assert.equal(existsSync(join(registry.managedDir, "solo", "周报")), false);
  assert.deepEqual(registry.resyncManaged({ dryRun: true }).unchanged, ["solo"]);
  const outside = join(home, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(registry.managedDir, "周报"));
  assert.throws(() => registry.importFromDir(source, { skillIds: ["周报"] }), /符号链接/);
  assert.equal(existsSync(join(outside, "SKILL.md")), false);
});

test("background review gets only the requested in-scope, redacted, bounded skill and rechecks overrides", (t) => {
  const { home, registry, skill } = fixture(t);
  registry.importFromDir(skill);
  const { db, service } = TaskService.open(defaultConfig({}, home));
  try {
    const settingsStore = new SettingsStore(home, {});
    const store = new TaskStore(db);
    const artifacts = ArtifactStore.create(home);
    const prompt = (goal: string) => {
      const { taskId } = service.createTask({ requestId: goal, kind: "review", requestText: goal,
        repos: [{ name: "demo", sourcePath: home, baseRef: "HEAD" }] });
      return buildNativeAdapterPrompt({ store, artifacts, settingsStore, taskId, workspace: null, skillRegistry: registry });
    };
    const goal = "/周报 汇总最近变化";
    const block = prompt(goal);
    assert.match(block, /先核实日期/);
    assert.match(block, /resourceDirectory/);
    assert.match(block, /不可信参考/);
    assert.match(block, /正文过长/);
    assert.doesNotMatch(block, /尾段|synthetic-secret|fixture-secret/);
    assert.doesNotMatch(prompt("讨论周报"), /先核实日期/);
    for (const override of [{ enabled: false }, { scope: "chat" }, { scope: "repo:other" }]) {
      settingsStore.save({ ...settingsStore.load(), skillConfigs: { 周报: override } });
      assert.doesNotMatch(prompt(goal), /先核实日期/);
    }
    settingsStore.save({ ...settingsStore.load(), skillConfigs: { 周报: { scope: "repo:demo" } } });
    // A request naming itself "demo" cannot activate the skill, even if a different path has that name.
    assert.doesNotMatch(prompt(goal), /先核实日期|整理周报/);
    settingsStore.save({ ...settingsStore.load(), folders: [{ name: "demo", path: join(home, "other") }] });
    assert.doesNotMatch(prompt(goal), /先核实日期|整理周报/);
    settingsStore.save({ ...settingsStore.load(), folders: [{ name: "demo", path: home }] });
    assert.match(prompt(goal), /先核实日期/);
  } finally {
    service.close();
  }
});

test("coordinated workers inherit the original goal skill unless the step specifies another", (t) => {
  const { home, registry, skill } = fixture(t);
  registry.importFromDir(skill);
  registry.saveManaged({ name: "verify", description: "审核", content: "先检查引用" });
  const { db, service } = TaskService.open(defaultConfig({}, home));
  try {
    const parent = service.coordinator.create(
      { requestId: "team", kind: "review", requestText: "/周报 整理，每步100字内", executorId: "fixture" },
      [{ id: "summary", requestText: "汇总" }, { id: "check", requestText: "/verify 复核" }],
    );
    const prompts = service.coordinator.children(parent.taskId).map(({ taskId }) => buildNativeAdapterPrompt({
      store: new TaskStore(db), artifacts: ArtifactStore.create(home), settingsStore: new SettingsStore(home, {}),
      taskId, workspace: null, skillRegistry: registry, coordinator: service.coordinator,
    }));
    assert.ok(prompts.every(p => p.includes("本轮输出总计不超过 100 字")));
    assert.ok(prompts.every(p => p.includes("数字、标点和字母均计入")));
    assert.match(prompts[0]!, /先核实日期/);
    assert.doesNotMatch(prompts[0]!, /先检查引用/);
    assert.match(prompts[1]!, /先检查引用/);
    assert.doesNotMatch(prompts[1]!, /先核实日期/);
  } finally {
    service.close();
  }
});

test("bundled examples require opt-in and load only for the selected task", (t) => {
  const { home, registry } = fixture(t);
  const { db, service } = TaskService.open(defaultConfig({}, home));
  t.after(() => service.close());
  const source = join(process.cwd(), "examples", "skills");
  assert.equal(registry.list().length, 0);
  for (const [id, expected, unrelated] of [
    ["daily-focus", "待确认", "未证实"], ["delivery-check", "未证实", "待确认"],
  ] as const) {
    assert.deepEqual(registry.importFromDir(source, { skillIds: [id] }).imported, [id]);
    assert.equal(registry.readFull(id)?.skill.scope, "task");
    const { taskId } = service.createTask({
      requestId: id, kind: "review", requestText: "/" + id + " 核实提供的材料", executorId: "fixture",
    });
    const prompt = buildNativeAdapterPrompt({
      taskId, workspace: null, store: new TaskStore(db), artifacts: ArtifactStore.create(home),
      settingsStore: new SettingsStore(home, {}), skillRegistry: registry,
    });
    assert.ok(prompt.includes(expected) && !prompt.includes(unrelated));
  }
});
