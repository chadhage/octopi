import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { checkCoverage, parseLcov, percent, summarize } from "../scripts/coverage-metrics.ts";
import type { FileCounts } from "../scripts/coverage-metrics.ts";

const source = resolve("src", "example.ts");
function measured(covered = 85): FileCounts {
  return { file: source, lines: { covered, total: 100 }, branches: { covered, total: 100 }, functions: { covered, total: 100 } };
}

test("each metric must independently meet the floor without rounding up", () => {
  assert.deepEqual(checkCoverage("UI", [source], [measured()]), []);
  for (const metric of ["lines", "branches", "functions"] as const) {
    const file = measured(100);
    file[metric] = { covered: 84999, total: 100000 };
    assert.match(checkCoverage("UI", [source], [file]).join("\n"), new RegExp(`UI: ${metric} .*below 85`));
  }
  assert.equal(percent({ covered: 0, total: 0 }), null);
});

test("unloaded source and empty reports cannot silently pass", () => {
  assert.match(checkCoverage("CLI", [source], []).join("\n"), /source not instrumented/);
  assert.match(checkCoverage("CLI", [], []).join("\n"), /no functions were measured/);
  assert.deepEqual(summarize([measured(80), measured(90)]).lines, { covered: 170, total: 200 });
});

test("LCOV counters are application-file records, and malformed or duplicate reports fail", () => {
  const lcov = "TN:\nSF:src/example.ts\nLF:100\nLH:85\nBRF:20\nBRH:17\nFNF:20\nFNH:18\nend_of_record\n";
  const files = parseLcov(lcov, process.cwd());
  assert.equal(files[0]?.file, source);
  assert.deepEqual(files[0]?.branches, { covered: 17, total: 20 });
  assert.deepEqual(checkCoverage("API", [source], files), []);
  assert.throws(() => parseLcov(lcov + lcov, process.cwd()), /Duplicate coverage/);
  assert.throws(() => parseLcov(lcov.replace("LH:85", "LH:101"), process.cwd()), /Invalid coverage/);
});
