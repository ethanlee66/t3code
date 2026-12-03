import type {
  AntigravitySettings,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

const PROBE_TIMEOUT = "30 seconds";
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;
const AUTH_REQUIRED_MARKERS = ["Authentication required", "https://accounts.google.com/"] as const;

const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);

const BLOCKED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GEMINI_HOME",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
  "DISPLAY",
  "WAYLAND_DISPLAY",
]);

const OVERRIDDEN_ENV_KEYS = new Set([
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "SSH_CONNECTION",
]);

const CliUsageBucket = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.optional(Schema.NullOr(Schema.String)),
  remaining_fraction: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
  disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const CliUsageGroup = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  buckets: Schema.optional(Schema.NullOr(Schema.Array(CliUsageBucket))),
});

const CliUsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.String,
        data: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              groups: Schema.optional(Schema.NullOr(Schema.Array(CliUsageGroup))),
              buckets: Schema.optional(Schema.NullOr(Schema.Array(CliUsageBucket))),
            }),
          ),
        ),
      }),
    ),
  ),
});

const CliTokenFile = Schema.Struct({
  token: Schema.Struct({
    access_token: Schema.NonEmptyString,
    refresh_token: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  id_token_email: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeCliUsageOutput = Schema.decodeEffect(Schema.fromJsonString(CliUsageOutput));
const decodeCliTokenFile = Schema.decodeEffect(Schema.fromJsonString(CliTokenFile));

class AntigravityUsageParseError extends Schema.TaggedError<AntigravityUsageParseError>()(
  "AntigravityUsageParseError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

class AntigravityUsageAuthRequiredError extends Schema.TaggedError<AntigravityUsageAuthRequiredError>()(
  "AntigravityUsageAuthRequiredError",
  {},
) {
  override get message(): string {
    return "Antigravity sign-in is required to read usage limits.";
  }
}

function cliResetTime(
  bucket: typeof CliUsageBucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number,
): string | undefined {
  if (!bucket.reset_time) return undefined;
  const resetMs = Date.parse(bucket.reset_time);
  if (!Number.isFinite(resetMs) || resetMs <= 0) return undefined;
  // Untouched summary buckets report a rolling full-window reset when no description is present.
  const untouched =
    bucket.remaining_fraction === 1 &&
    !bucket.description &&
    windowDurationMins !== undefined &&
    Math.abs(resetMs - requestedAt - windowDurationMins * 60_000) <= 60_000;
  if (untouched) return undefined;
  const parsed = DateTime.make(bucket.reset_time);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

export const parseAntigravityCliUsageOutput = Effect.fn("parseAntigravityCliUsageOutput")(
  function* (stdout: string, requestedAt: number) {
    const output = yield* decodeCliUsageOutput(stdout);
    if (
      output.status !== "SUCCESS" ||
      output.command?.name !== "usage" ||
      output.command.data == null
    ) {
      return yield* new AntigravityUsageParseError({
        detail: "Antigravity CLI did not return a valid /usage command result.",
      });
    }
    const { data } = output.command;
    const groups: ReadonlyArray<typeof CliUsageGroup.Type> = data.groups?.some(
      (group) => (group.buckets?.length ?? 0) > 0,
    )
      ? data.groups
      : [{ buckets: data.buckets }];
    const windows = new Map<string, ServerProviderUsageWindow>();
    for (const group of groups) {
      const groupName = group.name?.trim();
      for (const bucket of group.buckets ?? []) {
        if (
          bucket.disabled === true ||
          bucket.remaining_fraction == null ||
          !Number.isFinite(bucket.remaining_fraction)
        ) {
          continue;
        }
        const family = bucket.id.startsWith("gemini-argon-")
          ? groupName || "Gemini Argon"
          : bucket.id.startsWith("gemini-carbon-")
            ? groupName || "Gemini Carbon"
            : bucket.id.startsWith("gemini-")
              ? "Gemini"
              : bucket.id.startsWith("3p-")
                ? "Claude & GPT (shared)"
                : groupName || bucket.id;
        const weekly = bucket.window === "weekly";
        const session = bucket.window === "5h";
        const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
        const suffix = weekly ? "Weekly" : session ? "5-hour" : bucket.name?.trim() || "Quota";
        const resetsAt = cliResetTime(bucket, windowDurationMins, requestedAt);
        const window: ServerProviderUsageWindow = {
          id: bucket.id,
          kind: weekly ? "weekly" : session ? "session" : "other",
          label: `${family} · ${suffix}`,
          usedPercent: clampPercent(
            (1 - Math.max(0, Math.min(1, bucket.remaining_fraction))) * 100,
          ),
          ...(resetsAt ? { resetsAt } : {}),
          ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
        };
        if (!windows.has(window.id)) windows.set(window.id, window);
      }
    }
    return [...windows.values()];
  },
);

export function buildAntigravityUsageEnv(input: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly tempDirectory: string;
  readonly platform: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  let sshConnection = "";
  for (const [key, value] of Object.entries(input.baseEnv)) {
    const upper = key.toUpperCase();
    if (upper === "SSH_CONNECTION" && value) {
      sshConnection = value;
    }
    if (
      BLOCKED_ENV_KEYS.has(upper) ||
      OVERRIDDEN_ENV_KEYS.has(upper) ||
      upper.startsWith("ANTIGRAVITY_") ||
      upper.startsWith("AGY_")
    ) {
      continue;
    }
    environment[key] = value;
  }
  // `agy -p` ignores GEMINI_HOME/ANTIGRAVITY_APP_DATA_DIR and reads `<HOME>/.gemini/antigravity-cli`.
  // Strip ANTIGRAVITY_*/AGY_* and force file token storage + SSH_CONNECTION so it reads the isolated profile.
  return {
    ...environment,
    HOME: input.homeDirectory,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    SSH_CONNECTION: sshConnection || "127.0.0.1 0 127.0.0.1 0",
    ...(input.platform === "win32"
      ? {
          USERPROFILE: input.homeDirectory,
          TEMP: input.tempDirectory,
          TMP: input.tempDirectory,
        }
      : { TMPDIR: input.tempDirectory }),
  };
}

const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(text),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly runtimeTempDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly acquireExecutable: () => Effect.Effect<
    { readonly executablePath: string },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
  const cliTokenPath = path.join(acpDirectory, "antigravity-oauth-token");
  const settingsPath = path.join(acpDirectory, "settings.json");

  const read = Effect.scoped(
    Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
        return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
      }
      if (!(yield* fs.exists(cliTokenPath))) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
      }
      const tokenText = yield* fs.readFileString(cliTokenPath);
      const tokenFile = yield* decodeCliTokenFile(tokenText);
      const email = tokenFile.id_token_email?.trim().toLowerCase();
      const credentialFingerprint = yield* sha256(
        email
          ? `google-email\0${email}`
          : `antigravity-cli\0${tokenFile.token.refresh_token || tokenFile.token.access_token}`,
      );

      yield* fs.makeDirectory(input.runtimeTempDirectory, { recursive: true, mode: 0o700 });
      const tempRoot = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ directory: input.runtimeTempDirectory, prefix: "usage-" }),
        (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
      );
      const homeDirectory = path.join(tempRoot, "home");
      const cliDirectory = path.join(homeDirectory, ".gemini", "antigravity-cli");
      const cwdDirectory = path.join(tempRoot, "cwd");
      const tempDirectory = path.join(tempRoot, "tmp");
      for (const directory of [cliDirectory, cwdDirectory, tempDirectory]) {
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      }
      const copiedTokenPath = path.join(cliDirectory, "antigravity-oauth-token");
      yield* fs.writeFileString(copiedTokenPath, tokenText);
      if (platform !== "win32") {
        yield* fs.chmod(copiedTokenPath, 0o600);
      }
      if (yield* fs.exists(settingsPath)) {
        const settingsText = yield* fs.readFileString(settingsPath);
        yield* fs.writeFileString(path.join(cliDirectory, "settings.json"), settingsText);
      }

      const executable = yield* input.acquireExecutable();
      const requestedAt = yield* Clock.currentTimeMillis;
      const child = yield* spawner.spawn(
        ChildProcess.make(executable.executablePath, ["-p", "/usage", "--output-format", "json"], {
          cwd: cwdDirectory,
          env: buildAntigravityUsageEnv({
            baseEnv: input.baseEnv,
            homeDirectory,
            tempDirectory,
            platform,
          }),
          extendEnv: false,
          shell: false,
          stdin: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      yield* Effect.addFinalizer(() =>
        child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore),
      );

      // Unauthenticated runs print a login prompt to stderr and wait 60s before exiting; abort at once.
      let stderrTail = "";
      const monitorStderr = child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => {
          const combined = stderrTail + chunk;
          if (AUTH_REQUIRED_MARKERS.some((marker) => combined.includes(marker))) {
            return Effect.fail(new AntigravityUsageAuthRequiredError());
          }
          stderrTail = combined.slice(-64);
          return Effect.void;
        }),
      );

      const [stdout, , exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_USAGE_STDOUT_BYTES }),
          monitorStderr,
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      if (Number(exitCode) !== 0 || stdout.truncated) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Could not read Antigravity limits. Refresh provider status to retry.",
        });
      }

      const windows = yield* parseAntigravityCliUsageOutput(stdout.text, requestedAt);
      if (windows.length === 0) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Antigravity did not return usable quota information.",
        });
      }
      return {
        ...makeUsageLimits({ checkedAt, windows }),
        credentialFingerprint,
      } satisfies ServerProviderUsageLimits;
    }),
  );

  const probeFailedLimits = (message: string) =>
    DateTime.now.pipe(
      Effect.map((now) =>
        makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(now),
          reason: "probeFailed",
          message,
        }),
      ),
    );

  const probe = read.pipe(
    Effect.provideService(Digest.Digest, crypto),
    Effect.timeout(PROBE_TIMEOUT),
    Effect.catchTags({
      AntigravityUsageAuthRequiredError: () =>
        probeFailedLimits(
          "Antigravity sign-in expired or is required. Sign in again in provider settings.",
        ),
    }),
    Effect.catch(() =>
      probeFailedLimits("Could not read Antigravity limits. Refresh provider status to retry."),
    ),
  );

  return { probe };
});
