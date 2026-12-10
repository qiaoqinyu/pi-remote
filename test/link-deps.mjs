import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const agentDir =
  process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const installRoot =
  process.env.PI_MANAGED_INSTALL_ROOT ?? join(agentDir, "install");
const versionFile = join(installRoot, "current-version");
const manifest = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
);

/** Provided by the host Pi; a registry copy here means tests run against the wrong build. */
const hostProvided = Object.keys(manifest.peerDependencies ?? {});
/** A devDependency, so a real directory is the normal case. */
const dependencies = [...hostProvided, "@types/node"];
const shadowed = [];

/** Point one package at `target`, unless a real directory already sits there. */
function linkDependency(target, dependency) {
  const link = join(packageDir, "node_modules", dependency);
  mkdirSync(dirname(link), { recursive: true });
  let stat;
  try {
    stat = lstatSync(link);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat) {
    // Real packages win; only refresh the symlinks owned by this development setup.
    if (!stat.isSymbolicLink()) {
      if (hostProvided.includes(dependency)) shadowed.push(dependency);
      return;
    }
    unlinkSync(link);
  }
  symlinkSync(target, link, "dir");
}

const installedVersion = existsSync(versionFile)
  ? readFileSync(versionFile, "utf8").trim()
  : undefined;

if (!installedVersion) {
  // CI and machines without Pi: fetch the declared peer range from the registry, in a
  // directory of its own, so the links below look the same as the ones Pi provides.
  const scratch = join(packageDir, ".host-deps");
  console.warn(
    `link-deps: no Pi install under ${installRoot}; fetching the host packages from the registry.`,
  );
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      scratch,
      "--no-audit",
      "--no-fund",
      ...hostProvided,
    ],
    { stdio: "inherit" },
  );
  for (const dependency of hostProvided) {
    const target = join(scratch, "node_modules", dependency);
    if (!existsSync(target))
      throw new Error(`npm did not install ${dependency}: ${target}`);
    linkDependency(target, dependency);
  }
} else {
  const releaseModules = join(
    installRoot,
    "releases",
    installedVersion,
    "node_modules",
  );
  for (const dependency of dependencies) {
    const target = join(releaseModules, dependency);
    if (!existsSync(target))
      throw new Error(
        `Pi ${installedVersion} does not provide ${dependency}: ${target}`,
      );
    linkDependency(target, dependency);
  }
}

if (shadowed.length)
  console.warn(
    `link-deps: ${shadowed.join(", ")} ${shadowed.length === 1 ? "is" : "are"} a real directory, ` +
      `so Pi ${installedVersion ?? "the registry"} ` +
      `is not linked and tests use that copy instead.`,
  );
