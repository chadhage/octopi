import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CoverageMetric { covered: number; total: number }
export interface CoverageCounts {
  lines: CoverageMetric;
  branches: CoverageMetric;
  functions: CoverageMetric;
}
export interface FileCounts extends CoverageCounts { file: string }

export function percent(metric: CoverageMetric): number | null {
  return metric.total ? Number((metric.covered * 100 / metric.total).toFixed(2)) : null;
}

export function summarize(files: FileCounts[]): CoverageCounts {
  const result: CoverageCounts = {
    lines: { covered: 0, total: 0 }, branches: { covered: 0, total: 0 }, functions: { covered: 0, total: 0 },
  };
  for (const file of files) for (const metric of ["lines", "branches", "functions"] as const) {
    result[metric].covered += file[metric].covered;
    result[metric].total += file[metric].total;
  }
  return result;
}

export function parseLcov(text: string, root: string): FileCounts[] {
  const seen = new Set<string>();
  const files: FileCounts[] = [];
  for (const block of text.split("end_of_record")) {
    const fields = new Map(block.trim().split(/\r?\n/).map((line) => {
      const colon = line.indexOf(":");
      return [line.slice(0, colon), line.slice(colon + 1)] as const;
    }));
    const source = fields.get("SF");
    if (!source) continue;
    const file = path.resolve(root, source.startsWith("file:") ? fileURLToPath(source) : source);
    if (seen.has(file)) throw new Error(`Duplicate coverage records must be merged before gating: ${file}`);
    seen.add(file);
    const count = (covered: string, total: string): CoverageMetric => {
      const metric = { covered: Number(fields.get(covered)), total: Number(fields.get(total)) };
      if (!Number.isSafeInteger(metric.covered) || !Number.isSafeInteger(metric.total) ||
          metric.covered < 0 || metric.total < metric.covered) throw new Error(`Invalid coverage counters: ${file}`);
      return metric;
    };
    files.push({ file, lines: count("LH", "LF"), branches: count("BRH", "BRF"), functions: count("FNH", "FNF") });
  }
  return files;
}

export function checkCoverage(area: string, expected: string[], files: FileCounts[], threshold = 85): string[] {
  const present = new Set(files.map((file) => file.file));
  const failures = expected.filter((file) => !present.has(file)).map((file) => `${area}: source not instrumented: ${file}`);
  const counts = summarize(files);
  for (const metric of ["lines", "branches", "functions"] as const) {
    const value = counts[metric];
    if (!value.total) failures.push(`${area}: no ${metric} were measured`);
    else if (value.covered * 100 < threshold * value.total) {
      failures.push(`${area}: ${metric} ${percent(value)}% is below ${threshold}%`);
    }
  }
  return failures;
}
