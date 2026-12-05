import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { projectCargoEnvironment, terminalWorkerExecutableName } from "./cargo-target.mjs";
import { executableName as platformExecutableName } from "./platform-facts.mjs";
import { repositoryRoot, targetDirectory as buildArtifactsRoot } from "./project-paths.mjs";

const workspaceManifestPath = path.join(repositoryRoot, "Cargo.toml");
const targetTriple = (
  process.env.COSIR_TERMINAL_WORKER_TARGET || ""
).trim();
const executableName = terminalWorkerExecutableName(targetTriple);
const releaseRoot = targetTriple
  ? path.join(buildArtifactsRoot, targetTriple, "release")
  : path.join(buildArtifactsRoot, "release");
const sourcePath = path.join(releaseRoot, executableName);
const stagingRoot = path.join(buildArtifactsRoot, "resources", "terminal-worker");
const destinationPath = path.join(stagingRoot, executableName);

function runCargoBuild() {
  const args = [
    "build",
    "--package",
    "cosir-terminal-worker",
    "--release",
    "--locked",
    "--manifest-path",
    workspaceManifestPath,
  ];
  if (targetTriple) {
    args.push("--target", targetTriple);
  }
  const result = spawnSync(platformExecutableName("cargo"), args, {
    cwd: repositoryRoot,
    env: projectCargoEnvironment(),
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`无法启动 cargo 构建 Terminal Worker：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Terminal Worker release 构建失败，退出码：${result.status}`);
  }
}

function stageBinary() {
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`未找到构建产物：${sourcePath}`);
  }
  fs.mkdirSync(stagingRoot, { recursive: true });
  for (const staleName of ["terminal-worker", "terminal-worker.exe", "cosir-bwrap"]) {
    const stalePath = path.join(stagingRoot, staleName);
    if (stalePath !== destinationPath && fs.existsSync(stalePath)) {
      fs.unlinkSync(stalePath);
    }
  }
  fs.copyFileSync(sourcePath, destinationPath);
  if (process.platform !== "win32") {
    fs.chmodSync(destinationPath, 0o755);
  }
  const linux = targetTriple ? targetTriple.includes("linux") : process.platform === "linux";
  if (linux) {
    const bundled = path.join(releaseRoot, "cosir-bwrap");
    fs.copyFileSync(bundled, path.join(stagingRoot, "cosir-bwrap"));
    fs.chmodSync(path.join(stagingRoot, "cosir-bwrap"), 0o755);
  }
  fs.cpSync(path.join(repositoryRoot, "apps", "terminal-worker", "vendor"), path.join(stagingRoot, "third-party"), { recursive: true });
  console.log(`已 staging Terminal Worker：${destinationPath}`);
}

runCargoBuild();
stageBinary();
