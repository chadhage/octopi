import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import istanbul from "istanbul-lib-coverage";
import { checkCoverage, parseLcov, percent, summarize } from "./coverage-metrics.ts";

const root = process.cwd();
const output = path.join(root, "coverage");
await mkdir(path.join(output, "node"), { recursive: true });

function run(args, failureReport) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Coverage command failed with exit code ${result.status}.${failureReport ? ` See ${failureReport}.` : ""}`);
}

run([
  "--experimental-test-module-mocks", "--experimental-test-coverage", "--test",
  "--test-reporter=spec", `--test-reporter-destination=${path.join(output, "node", "tests.log")}`,
  "--test-reporter=lcov", `--test-reporter-destination=${path.join(output, "node", "lcov.info")}`,
  path.join("tests", "*.test.ts"),
], path.join("coverage", "node", "tests.log"));
console.log("Runtime/API/CLI tests passed.");
run([path.join(root, "node_modules", "vitest", "vitest.mjs"), "run", "--coverage"]);

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => entry.isDirectory() ? walk(path.join(directory, entry.name)) :
    [path.join(directory, entry.name)]))).flat();
}

const allSource = await walk(path.join(root, "src"));
const isBrowserSource = (file) => ["client", "shell", "features"].some((directory) =>
  file.startsWith(path.join(root, "src", directory) + path.sep));
const typeOnly = [];
const backendExpected = [];
for (const file of allSource.filter((file) => /\.(ts|tsx|js)$/.test(file) && !isBrowserSource(file))) {
  if (file === path.join(root, "src", "shared", "templates.ts")) continue;
  const contents = await readFile(file, "utf8");
  const emitted = (file.endsWith(".js") ? contents : stripTypeScriptTypes(contents, { mode: "transform" })).trim();
  if (!emitted || emitted === "export {};") typeOnly.push(path.relative(root, file));
  else backendExpected.push(file);
}
const uiExpected = allSource.filter((file) => isBrowserSource(file) && /\.(ts|tsx|js)$/.test(file));
uiExpected.push(path.join(root, "src", "shared", "templates.ts"));
const siteExpected = (await walk(path.join(root, "docs"))).filter((file) => file.endsWith(".js"));
const native = parseLcov(await readFile(path.join(output, "node", "lcov.info"), "utf8"), root);
const backend = native.filter((file) => backendExpected.includes(file.file));
const webMap = istanbul.createCoverageMap(JSON.parse(await readFile(path.join(output, "web", "coverage-final.json"), "utf8")));
const web = webMap.files().map((file) => {
  const summary = webMap.fileCoverageFor(file).toSummary().toJSON();
  const metric = (name) => ({ covered: summary[name].covered, total: summary[name].total });
  return { file: path.resolve(file), lines: metric("lines"), branches: metric("branches"), functions: metric("functions") };
});
const areas = [
  { name: "Runtime/API/CLI", expected: backendExpected, files: backend },
  { name: "Composite UI and retained UI regressions", expected: uiExpected, files: web.filter((file) => uiExpected.includes(file.file)) },
  { name: "Microsite JavaScript", expected: siteExpected, files: web.filter((file) => siteExpected.includes(file.file)) },
];
const failures = areas.flatMap((area) => checkCoverage(area.name, area.expected, area.files));
const report = {
  threshold: 85,
  nodeVersion: process.version,
  measuredAt: new Date().toISOString(),
  areas: Object.fromEntries(areas.map((area) => [area.name, {
    files: area.expected.length, ...summarize(area.files),
    detail: area.files.map((file) => ({ ...file, file: path.relative(root, file.file) })),
  }])),
  typeOnly,
  failures,
};
await writeFile(path.join(output, "summary.json"), JSON.stringify(report, null, 2));
for (const area of areas) {
  const summary = summarize(area.files);
  console.log(`${area.name}: lines ${percent(summary.lines)}%, branches ${percent(summary.branches)}%, functions ${percent(summary.functions)}%`);
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else console.log("Every product area meets the 85% coverage floor.");
