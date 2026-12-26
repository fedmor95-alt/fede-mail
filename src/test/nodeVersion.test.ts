import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(process.cwd(), file), "utf8");

/** `node:sqlite`, used by the tests on a real database, needs no flag from here on. */
const FIRST_WITH_SQLITE = [22, 13] as const;

// The release is built only when the tests pass on the workflow's own Node.
describe("the Node version", () => {
  it("of the release workflow can run the tests", () => {
    const versions = [...read(".github/workflows/release.yml").matchAll(/node-version:\s*["']?(\d+)/g)].map((m) => Number(m[1]));
    expect(versions).toHaveLength(2);
    for (const major of versions) expect(major).toBeGreaterThanOrEqual(FIRST_WITH_SQLITE[0]);
  });

  it("asked of whoever builds the app is the same in the package and in its lock file", () => {
    const wanted = `>=${FIRST_WITH_SQLITE.join(".")}`;
    expect(JSON.parse(read("package.json")).engines?.node).toBe(wanted);
    expect(JSON.parse(read("package-lock.json")).packages[""].engines?.node).toBe(wanted);
  });
});
