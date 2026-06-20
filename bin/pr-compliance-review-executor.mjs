#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { validateReviewPacket, validateReviewVerdict } from "../lib/review-contract.mjs";

const knownArgumentNames = new Set([
  "help",
  "packet",
  "verdict",
  "command",
  "arg",
  "pass-env",
  "reviewer-id",
  "timeout-ms"
]);

function usage() {
  return `Usage: pr-compliance-review-executor --packet <file> --verdict <file> --command <executable> [options]

Options:
  --arg <value>             Argument passed to the reviewer command (repeatable)
  --pass-env <name>         Explicit environment variable passed to the reviewer (repeatable)
  --reviewer-id <name>      Require this reviewer id in the verdict
  --timeout-ms <number>     Adapter timeout from 1000 to 300000 (default: 60000)
  --help                    Show this help

The adapter receives one review-packet JSON document on stdin and must write
exactly one pr-compliance-review/v1 JSON verdict to stdout. The command is
spawned without a shell and does not receive GitHub credentials by default.
`;
}

function parseArguments(argv) {
  const values = {};
  const repeatable = new Set(["arg", "pass-env"]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const name = argument.slice(2);
    if (!knownArgumentNames.has(name)) {
      throw new Error(`Unknown option: --${name}`);
    }
    if (name === "help") {
      values.help = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for --${name}`);
    }
    values[name] = repeatable.has(name) ? [...(values[name] ?? []), value] : value;
    index += 1;
  }
  return values;
}

function boundedTimeout(value) {
  const timeout = value === undefined ? 60000 : Number(value);
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 300000) {
    throw new Error("--timeout-ms must be an integer between 1000 and 300000.");
  }
  return timeout;
}

function adapterEnvironment(names) {
  const environment = {};
  for (const name of ["PATH", "HOME", "TMPDIR", "TEMP", "SystemRoot"]) {
    if (process.env[name]) {
      environment[name] = process.env[name];
    }
  }
  for (const name of names ?? []) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid environment variable name: ${name}`);
    }
    if (process.env[name] === undefined) {
      throw new Error(`Requested environment variable is not set: ${name}`);
    }
    environment[name] = process.env[name];
  }
  return environment;
}

try {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    process.exit(0);
  }
  for (const required of ["packet", "verdict", "command"]) {
    if (!args[required]) {
      throw new Error(`--${required} is required.\n\n${usage()}`);
    }
  }

  const packet = validateReviewPacket(JSON.parse(fs.readFileSync(args.packet, "utf8")));
  const result = spawnSync(args.command, args.arg ?? [], {
    input: `${JSON.stringify(packet)}\n`,
    encoding: "utf8",
    env: adapterEnvironment(args["pass-env"]),
    timeout: boundedTimeout(args["timeout-ms"]),
    maxBuffer: 1024 * 1024,
    shell: false
  });
  if (result.error) {
    throw new Error(`Reviewer adapter failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Reviewer adapter exited ${result.status}: ${result.stderr.trim()}`);
  }

  let rawVerdict;
  try {
    rawVerdict = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Reviewer adapter did not return a JSON verdict: ${error.message}`);
  }
  const verdict = validateReviewVerdict(rawVerdict, packet, { expectedReviewer: args["reviewer-id"] });
  fs.mkdirSync(path.dirname(path.resolve(args.verdict)), { recursive: true });
  fs.writeFileSync(args.verdict, `${JSON.stringify(verdict, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`pr-compliance-review-executor: ${error.message}\n`);
  process.exit(2);
}
