import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Tool } from "../core/types.ts";

const maxBytes = 65_536;
const toolSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).refine((name) => !name.startsWith("mcp_"), "The mcp_ prefix is reserved."),
  description: z.string().min(1).max(2_000),
  inputSchema: z.record(z.string(), z.unknown()),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/, "Use a locally installed, immutable Podman image ID."),
}).strict();
export const isolatedToolsSchema = z.array(toolSchema).max(64)
  .refine((tools) => new Set(tools.map(({ name }) => name)).size === tools.length, "Tool names must be unique.");
export type IsolatedToolDefinition = z.infer<typeof toolSchema>;

export type PodmanCommand = (
  args: readonly string[],
  options?: { input?: string; signal?: AbortSignal },
) => Promise<string>;

const podman: PodmanCommand = async (args, { input, signal } = {}) => {
  if (process.platform !== "linux") throw new Error("The local Podman runner requires Linux.");
  return new Promise((resolve, reject) => {
    let stdinError: Error | undefined;
    const child = execFile("/usr/bin/podman", [
      "--remote=false", "--default-mounts-file=/dev/null", "--events-backend=none", ...args,
    ], {
      cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
      signal, timeout: args[0] === "start" ? 35_000 : 10_000, maxBuffer: maxBytes, killSignal: "SIGKILL",
    }, (error, stdout) => error || stdinError ? reject(error ?? stdinError) : resolve(stdout));
    child.stdin?.on("error", (error) => {
      if (!("code" in error) || error.code !== "EPIPE") {
        stdinError = error;
        child.kill("SIGKILL");
      }
    });
    child.stdin?.end(input);
  });
};

export async function createIsolatedTools(
  configured: IsolatedToolDefinition[] = [],
  cleanupFailed: (container: string) => void = () => {},
  command: PodmanCommand = podman,
): Promise<Tool[]> {
  const definitions = isolatedToolsSchema.parse(configured);
  if (!definitions.length) return [];
  const mode = await command(["info", "--format", "{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}}"])
    .catch(() => { throw new Error("Isolated tools require local Podman on Linux."); });
  if (mode.trim() !== "true v2") throw new Error("Isolated tools require rootless Podman with cgroups v2.");

  let active = 0;
  let cleanupUncertain = false;
  return definitions.map(({ image, ...tool }) => ({
    ...tool,
    requiresApproval: true,
    async execute(args, signal) {
      signal.throwIfAborted();
      const input = JSON.stringify(args);
      if (Buffer.byteLength(input) > maxBytes) throw new Error("Isolated tool input exceeds 64 KiB.");
      if (cleanupUncertain) throw new Error("The isolated tool runner is disabled after a cleanup failure.");
      if (active >= 4) throw new Error("The isolated tool runner is at capacity.");
      const name = `octopi-tool-${randomUUID()}`;
      active++;
      try {
        // Create without starting first, so cancellation always has a stable cleanup target.
        await command(["create", `--name=${name}`, "--pull=never", "--interactive", "--timeout=30",
          "--network=none", "--http-proxy=false", "--unsetenv-all", "--read-only", "--read-only-tmpfs=false",
          "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=8m,mode=1777", "--image-volume=ignore",
          "--userns=nomap", "--user=65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges",
          "--systemd=false", "--no-healthcheck", "--log-driver=none",
          "--cgroupns=private", "--memory=128m", "--memory-swap=128m", "--cpus=1", "--pids-limit=32", image]);
        signal.throwIfAborted();
        if (cleanupUncertain) throw new Error("The isolated tool runner is disabled after a cleanup failure.");
        return await command(["start", "--attach", "--interactive", name], { input, signal });
      } catch {
        signal.throwIfAborted();
        throw new Error("Isolated tool failed, exceeded its limits, or could not be started.");
      } finally {
        try {
          await command(["rm", "--force", "--time=0", "--ignore", name]);
        } catch {
          cleanupUncertain = true;
          cleanupFailed(name);
          throw new Error("Isolated tool cleanup failed.");
        } finally {
          active--;
        }
      }
    },
  }));
}
