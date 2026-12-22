import fs from "node:fs";
import {
  integrationPreflight,
  readinessSchema,
  type IntegrationReadiness,
} from "../src/services/agentStudio/integrationPreflight.js";
const readJson = (p: string) =>
  JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(
    "Offline: --cms <receipt> --worker <receipt> --database <isolated-name> [--postgres-major 16] [--output <new-json>] | Export: --export-cms <new-json> --source-context <json> --approvals <json> [--probe-local-db --database <isolated-name> --worker-role <approved-login>]",
  );
  process.exit(0);
}
const arg = (key: string) => {
  const i = args.indexOf(key);
  if (i < 0 || !args[i + 1] || args[i + 1]!.startsWith("--"))
    throw new Error("Required argument: " + key);
  return args[i + 1]!;
};
if (args.includes("--export-cms")) {
  const target = arg("--export-cms");
  if (!target || fs.existsSync(target))
    throw new Error(
      "Choose a new private receipt path; existing files are not overwritten.",
    );
  const context = readJson(arg("--source-context"));
  const approvals = readJson(arg("--approvals"));
  const { config } = await import("../src/config/env.js");
  const { loadSeedCatalogRecords } =
    await import("../src/services/agentStudio/toolSeed.js");
  const u = new URL(config.databaseUrl);
  const receipt: IntegrationReadiness = {
    schema_version: 1,
    database: {
      host: u.hostname,
      port: Number(u.port || 5432),
      name: u.pathname.slice(1),
      role: decodeURIComponent(u.username),
      server_major: null,
    },
    queues: {
      requests_url: config.agentStudio.requestsQueueUrl ?? "",
      responses_url: config.agentStudio.responsesQueueUrl ?? "",
      region: config.agentStudio.sqsRegion ?? "",
    },
    artifacts: {
      bucket: config.agentStudio.artifactsBucket ?? "",
      region: config.agentStudio.sqsRegion ?? "",
      prefix: config.agentStudio.artifactsPrefix,
    },
    source: context,
    tools: loadSeedCatalogRecords()
      .filter((t) => t.production_ready !== false)
      .map(({ name, version, metadata_sha256 }) => ({
        name,
        version,
        metadata_sha256,
      })),
    pin_s3_versions: config.agentStudio.pinS3Versions,
    approvals,
  };
  let probe: unknown = null;
  if (args.includes("--probe-local-db")) {
    const expected = arg("--database");
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ||
      u.pathname.slice(1) !== expected ||
      !/^cms_agent_[a-z0-9_]+_test$/.test(expected)
    )
      throw new Error(
        "Explicit loopback isolated test database required for probe",
      );
    const { pool } = await import("../src/db/pg/index.js");
    try {
      const identity = (
        await pool.query(
          "SELECT current_database() AS name,current_user AS role,current_setting('server_version_num')::integer/10000 AS major",
        )
      ).rows[0];
      if (identity.name !== expected)
        throw new Error("Database identity mismatch");
      receipt.database.server_major = identity.major;
      receipt.database.role = identity.role;
      const tables = (
        await pool.query(
          "SELECT count(*)::integer AS n FROM pg_tables WHERE schemaname='agent'",
        )
      ).rows[0].n;
      const resolver = (
        await pool.query(
          "SELECT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='agent' AND p.proname='resolve_worker_request_proposed') AS present",
        )
      ).rows[0].present;
      let workerRoleRestricted = false;
      if (args.includes("--worker-role")) {
        const role = (
          await pool.query(
            "SELECT rolcanlogin,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=$1",
            [arg("--worker-role")],
          )
        ).rows[0];
        workerRoleRestricted =
          !!role && role.rolcanlogin && !role.rolsuper && !role.rolbypassrls;
      }
      probe = {
        database_identity_verified: true,
        actual_major: identity.major,
        agent_tables: tables,
        resolver_present: resolver,
        worker_role_login_flags_verified: workerRoleRestricted,
        note: "Read-only metadata probe; no migrations,role provisioning,Worker execution or cloud calls.",
      };
    } finally {
      await pool.end();
    }
  }
  // Without --probe-local-db, runtime major remains null and target readiness fails closed.
  readinessSchema.parse(receipt); // Reject accidental credentials/extra settings before writing.
  if (probe)
    fs.writeFileSync(target + ".probe.json", JSON.stringify(probe, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
  fs.writeFileSync(target, JSON.stringify(receipt, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    "Sanitized CMS configuration receipt created. Runtime major and actual DB catalog still require verification.",
  );
} else {
  if (
    !args.includes("--cms") ||
    !args.includes("--worker") ||
    !args.includes("--database")
  )
    throw new Error(
      "Required: --cms <receipt> --worker <receipt> --database <isolated-name> [--postgres-major 16]",
    );
  const result = integrationPreflight(
    readJson(arg("--cms")),
    readJson(arg("--worker")),
    arg("--database"),
    args.includes("--postgres-major") ? Number(arg("--postgres-major")) : 16,
    process.env.AGENT_ISOLATED_TEST || process.env.AGENT_ISOLATED_AWS_ENDPOINT_URL
      ? (await import("../src/config/env.js")).config.agentStudio.isolatedAwsEndpoint
      : null,
  );
  if (args.includes("--output"))
    fs.writeFileSync(arg("--output"), JSON.stringify(result, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ready ? 0 : 2;
}
