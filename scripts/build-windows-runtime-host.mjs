import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "scripts/windows-runtime-host");
export const windowsUpdateSignatureFilename = "zcode-update-signature.exe";
const binaryDigests = {
  "zcode-runtime-host.exe": "binary",
  "zcode-installer-process-helper.exe": "installerProcessHelper",
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function resolveRuntimeHostBuild(
  arch,
  hostPlatform = process.platform,
  compiler = process.env.ZCODE_WINDOWS_CXX,
) {
  if (arch !== "x64" && arch !== "arm64")
    throw new Error(`Unsupported runtime host architecture: ${arch}`);
  return {
    configureArgs:
      hostPlatform === "win32"
        ? ["-G", "Visual Studio 17 2022", "-A", arch === "arm64" ? "ARM64" : "x64"]
        : [
            "-DCMAKE_SYSTEM_NAME=Windows",
            `-DCMAKE_CXX_COMPILER=${compiler || (arch === "arm64" ? "aarch64-w64-mingw32-clang++" : "x86_64-w64-mingw32-g++")}`,
          ],
  };
}

export function verifyRuntimeHostPe(bytes, arch) {
  const header = bytes.length >= 64 ? bytes.readUInt32LE(60) : -1;
  if (
    bytes.toString("ascii", 0, 2) !== "MZ" ||
    header < 0 ||
    header + 6 > bytes.length ||
    bytes.toString("ascii", header, header + 4) !== "PE\0\0"
  ) {
    throw new Error("Invalid runtime host PE binary");
  }
  if (bytes.readUInt16LE(header + 4) !== (arch === "arm64" ? 0xaa64 : 0x8664))
    throw new Error("Runtime host architecture mismatch");
}

async function sourceDigest() {
  const hash = createHash("sha256");
  for (const name of ["main.cpp", "installer-process-helper.cpp", "CMakeLists.txt"])
    hash.update(await readFile(join(source, name)));
  return hash.digest("hex");
}

async function buildSourceDigests(withUpdateSignature) {
  return {
    source: await sourceDigest(),
    ...(withUpdateSignature
      ? { updateSignatureSource: digest(await readFile(join(source, "update-signature.cpp"))) }
      : {}),
  };
}

function runtimeHostBinaries(withUpdateSignature) {
  return Object.entries({
    ...binaryDigests,
    ...(withUpdateSignature ? { [windowsUpdateSignatureFilename]: "updateSignature" } : {}),
  });
}

function run(args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.env.CMAKE || "cmake", args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolveRun() : reject(new Error(`Runtime host CMake failed: ${code}`)),
    );
  });
}

/**
 * MinGW 直编回退（本机无 VS2022/CMake 时的等价路径）。
 *
 * 产物只依赖 windows.h / tlhelp32.h；CMakeLists 里除 C++17、-municode(wmain)、静态链接外
 * 没有别的条件。GNU ld 无法在含中文的路径上写输出，所以先在 ASCII 临时目录编译再拷回。
 */
function cmakeAvailable() {
  const cmake = process.env.CMAKE || "cmake";
  try {
    execFileSync(cmake, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function findMingwGxx(arch) {
  if (process.env.ZCODE_WINDOWS_CXX) return process.env.ZCODE_WINDOWS_CXX;
  const roots = [process.env.MINGW_ROOT, "D:/mingw64", "C:/mingw64", "C:/msys64/mingw64"].filter(
    Boolean,
  );
  const name = arch === "arm64" ? "aarch64-w64-mingw32-g++.exe" : "x86_64-w64-mingw32-g++.exe";
  for (const root of roots) {
    const candidate = join(root, "bin", name);
    if (existsSync(candidate)) return candidate;
  }
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return name;
  } catch {
    return null;
  }
}

const MINGW_SOURCE_BY_BINARY = {
  "zcode-runtime-host.exe": "main.cpp",
  "zcode-installer-process-helper.exe": "installer-process-helper.cpp",
  [windowsUpdateSignatureFilename]: "update-signature.cpp",
};
// CMakeLists 只为 update-signature 额外链接 wintrust/crypt32；直编回退必须对齐。
const MINGW_LIBS_BY_BINARY = {
  [windowsUpdateSignatureFilename]: ["-lwintrust", "-lcrypt32"],
};

async function buildWithMingw({ arch, outputDir, work, binaries, manifest }) {
  const gxx = findMingwGxx(arch);
  if (!gxx) {
    throw new Error(
      "Neither CMake nor a MinGW C++ compiler is available. Install VS2022+CMake or MinGW-w64.",
    );
  }
  const flags = [
    "-std=c++17",
    "-O2",
    "-Wall",
    "-Wextra",
    "-municode",
    "-static",
    "-static-libgcc",
    "-static-libstdc++",
  ];
  for (const [name] of binaries) {
    const sourceName = MINGW_SOURCE_BY_BINARY[name];
    if (!sourceName) throw new Error(`No MinGW source mapping for ${name}`);
    execFileSync(
      gxx,
      [
        ...flags,
        "-o",
        join(work, name),
        join(source, sourceName),
        // GNU ld 按命令行顺序解析静态库，库必须出现在对象文件之后。
        ...(MINGW_LIBS_BY_BINARY[name] ?? []),
      ],
      { stdio: "inherit" },
    );
  }
  await mkdir(outputDir, { recursive: true });
  for (const [name, key] of binaries) {
    const bytes = await readFile(join(work, name));
    verifyRuntimeHostPe(bytes, arch);
    manifest[key] = digest(bytes);
    await writeFile(join(outputDir, name), bytes);
  }
  await writeFile(join(outputDir, "build.json"), JSON.stringify(manifest));
}

export async function isRuntimeHostReady(outputDir, arch, { withUpdateSignature = false } = {}) {
  try {
    const manifest = JSON.parse(await readFile(join(outputDir, "build.json"), "utf8"));
    for (const [key, value] of Object.entries(await buildSourceDigests(withUpdateSignature))) {
      if (manifest[key] !== value) return false;
    }
    for (const [name, key] of runtimeHostBinaries(withUpdateSignature)) {
      const bytes = await readFile(join(outputDir, name));
      verifyRuntimeHostPe(bytes, arch);
      if (manifest[key] !== digest(bytes)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function buildRuntimeHost({ arch, outputDir, withUpdateSignature = false }) {
  const plan = resolveRuntimeHostBuild(arch);
  const binaries = runtimeHostBinaries(withUpdateSignature);
  const manifest = await buildSourceDigests(withUpdateSignature);
  const work = await mkdtemp(join(tmpdir(), "zcode-runtime-host-"));
  try {
    if (!cmakeAvailable()) {
      await buildWithMingw({ arch, outputDir, work, binaries, manifest });
      return;
    }
    await run(["-S", source, "-B", work, ...plan.configureArgs, "-DCMAKE_BUILD_TYPE=Release"]);
    await run([
      "--build",
      work,
      "--config",
      "Release",
      "--target",
      ...binaries.map(([name]) => name.slice(0, -4)),
    ]);
    const releaseDir = join(work, ...(process.platform === "win32" ? ["Release"] : []));
    const outputs = await Promise.all(
      binaries.map(async ([name, key]) => {
        const bytes = await readFile(join(releaseDir, name));
        verifyRuntimeHostPe(bytes, arch);
        manifest[key] = digest(bytes);
        return [name, bytes];
      }),
    );
    await mkdir(outputDir, { recursive: true });
    for (const [name, bytes] of outputs) await writeFile(join(outputDir, name), bytes);
    await writeFile(join(outputDir, "build.json"), JSON.stringify(manifest));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const arch =
    args.find((arg) => arg.startsWith("--arch="))?.slice(7) ||
    process.env.ZCODE_TARGET_ARCH ||
    process.arch;
  const outputDir =
    args.find((arg) => arg.startsWith("--output-dir="))?.slice(13) ||
    join(root, "packages/desktop/bundled-tools", `win32-${arch}`, "runtime-host");
  const withUpdateSignature = args.includes("--with-update-signature");
  if (!args.includes("--if-windows") || process.platform === "win32") {
    if (
      !args.includes("--ensure") ||
      !(await isRuntimeHostReady(outputDir, arch, { withUpdateSignature }))
    ) {
      await buildRuntimeHost({ arch, outputDir, withUpdateSignature });
    }
  }
}
