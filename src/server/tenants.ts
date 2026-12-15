import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { instanceIdSchema } from "./config.ts";

const hostnameSchema = z.string().toLowerCase().max(253).regex(
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
  "Use a dedicated DNS hostname, such as customer.example.com.",
);
const inputSchema = z.strictObject({
  id: instanceIdSchema, hostname: hostnameSchema, port: z.coerce.number().int().min(1024).max(65_535),
  entraTenant: z.string().uuid().optional(), entraClient: z.string().uuid().optional(),
}).refine(({ entraTenant, entraClient }) => !!entraTenant === !!entraClient, "Specify both --entra-tenant and --entra-client, or neither.");
const serviceSchema = z.object({
  name: z.string(),
  services: z.object({ octopi: z.object({
    environment: z.object({ OCTOPI_INSTANCE_ID: instanceIdSchema, OCTOPI_PUBLIC_ORIGIN: z.url() }),
    ports: z.tuple([z.object({ published: z.string() })]),
  }) }),
});

const defaultRegistry = ".octopi-tenants";
const suffix = ".compose.json";

export function listTenants(directory: string) {
  let files: string[];
  try { files = readdirSync(directory); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  return files.filter((file) => file.endsWith(suffix)).sort().map((file) => {
    const { name, services: { octopi } } = serviceSchema.parse(JSON.parse(readFileSync(join(directory, file), "utf8")));
    return {
      id: octopi.environment.OCTOPI_INSTANCE_ID, origin: octopi.environment.OCTOPI_PUBLIC_ORIGIN,
      port: Number(octopi.ports[0].published), project: name, file: resolve(directory, file),
    };
  });
}

export function createTenant(directory: string, input: z.input<typeof inputSchema>) {
  const { id, hostname, port, entraTenant, entraClient } = inputSchema.parse(input);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = join(directory, ".provision.lock");
  // Serialize reservation of hostnames and listener ports across CLI invocations.
  const fd = openSync(lock, "wx", 0o600);
  try {
    const origin = `https://${hostname}`;
    const tenants = listTenants(directory);
    if (tenants.some((item) => item.id === id)) throw new Error("This tenant ID is already provisioned.");
    if (tenants.some((item) => item.origin === origin)) throw new Error("This hostname is already assigned to a tenant.");
    if (tenants.some((item) => item.port === port)) throw new Error("This listener port is already assigned to a tenant.");
    const project = `octopi-${id}-${randomBytes(8).toString("hex")}`;
    const file = resolve(directory, `${id}${suffix}`);
    const compose = {
      name: project,
      services: { octopi: {
        image: "octopi:local",
        init: true,
        user: "node",
        read_only: true,
        cap_drop: ["ALL"],
        security_opt: ["no-new-privileges:true"],
        tmpfs: ["/tmp:size=128m,mode=1777"],
        environment: {
          NODE_ENV: "production", HOME: "/app/data", OCTOPI_HOST: "0.0.0.0", OCTOPI_PORT: "3000",
          OCTOPI_INSTANCE_ID: id, OCTOPI_PUBLIC_ORIGIN: origin, OCTOPI_DATABASE: "/app/data/octopi.sqlite",
          OCTOPI_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
          OCTOPI_AUTH_MODE: entraTenant ? "entra" : "standalone",
          ...(entraTenant ? {
            OCTOPI_ENTRA_TENANT_ID: entraTenant, OCTOPI_ENTRA_CLIENT_ID: entraClient,
            OCTOPI_ENTRA_CLIENT_SECRET: "${OCTOPI_ENTRA_CLIENT_SECRET:?Provide this tenant's Entra client secret}",
          } : {}),
        },
        ports: [{ target: 3000, published: String(port), host_ip: "127.0.0.1", protocol: "tcp" }],
        volumes: ["data:/app/data"],
      } },
      volumes: { data: { name: `${project}-data` } },
      networks: { default: { name: `${project}-net` } },
    };
    const temp = join(directory, `.provision-${randomUUID()}.tmp`);
    writeFileSync(temp, `${JSON.stringify(compose, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    try { renameSync(temp, file); }
    catch (error) { unlinkSync(temp); throw error; }
    return { id, origin, port, project, file };
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

if (import.meta.main) {
  try {
    const [command, ...args] = process.argv.slice(2);
    const { values } = parseArgs({ args, options: {
      registry: { type: "string", default: defaultRegistry },
      id: { type: "string" }, hostname: { type: "string" }, port: { type: "string" },
      "entra-tenant": { type: "string" }, "entra-client": { type: "string" },
    } });
    if (command !== "create" && command !== "list") {
      throw new Error("Use npm run tenant -- create --id ID --hostname HOST --port PORT, or npm run tenant -- list.");
    }
    if (command === "list") {
      process.stdout.write(`${JSON.stringify(listTenants(values.registry), null, 2)}\n`);
    } else {
      const { id, hostname, port } = values;
      if (!id || !hostname || !port) throw new Error("The create command requires --id, --hostname and --port.");
      const tenant = createTenant(values.registry, {
        id, hostname, port, entraTenant: values["entra-tenant"], entraClient: values["entra-client"],
      });
      process.stdout.write(`${JSON.stringify(tenant, null, 2)}\n`);
    }
  } catch (error) {
    const message = error instanceof z.ZodError ? error.issues.map((issue) => issue.message).join(" ") :
      error instanceof Error ? error.message : "Provisioning failed.";
    process.stderr.write(`Octopi tenant: ${message}\n`);
    process.exitCode = 1;
  }
}
