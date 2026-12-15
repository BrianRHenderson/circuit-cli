import { relative } from "node:path";
import type { TestContext } from "vitest";
import type { TestCase } from "vitest/node";
import { fingerprint } from "./records.js";

export interface Registration {
  caseId?: string;
  fixtureHash: string | null;
}
function id(project: string, file: string, names: string[], name: string) {
  return fingerprint([
    project,
    relative(process.cwd(), file).replaceAll("\\", "/"),
    ...names,
    name,
  ]);
}
export function stableTaskId(task: TestContext["task"], caseId?: string) {
  const names: string[] = [];
  let suite = task.suite;
  while (suite && suite !== task.file) {
    names.unshift(suite.name);
    suite = suite.suite;
  }
  return id(
    task.file.projectName ?? "",
    task.file.filepath,
    names,
    caseId ?? task.name,
  );
}
export function stableCaseId(test: TestCase, registration: Registration) {
  const names: string[] = [];
  let suite = test.parent;
  while (suite.type === "suite") {
    names.unshift(suite.name);
    suite = suite.parent;
  }
  return id(
    test.project.config.name ?? "",
    test.module.moduleId,
    names,
    registration.caseId ?? test.name,
  );
}
