import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const dir = join(import.meta.dirname, "..", ".github/workflows");

interface Workflow {
  jobs: Record<string, { steps?: { name?: string; run?: string }[] }>;
}

const wf = (f: string): Workflow =>
  parse(readFileSync(join(dir, f), "utf8")) as Workflow;
const files = readdirSync(dir).filter((f) => f.endsWith(".yml"));

describe("the GitHub workflows", () => {
  it("interpolates no expression into a shell script", () => {
    for (const file of files) {
      for (const job of Object.values(wf(file).jobs)) {
        for (const step of job.steps ?? []) {
          if (step.run === undefined) continue;
          expect(
            step.run,
            `${file} ${step.name ?? step.run.slice(0, 40)}`,
          ).not.toContain("${{");
        }
      }
    }
  });
});
