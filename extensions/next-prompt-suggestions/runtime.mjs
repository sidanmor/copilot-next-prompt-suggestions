import { stat, access } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

async function executable(path, platform) {
    try {
        if (!(await stat(path)).isFile()) return false;
        if (platform !== "win32" && !path.endsWith(".js")) await access(path, constants.X_OK);
        return true;
    } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
        throw error;
    }
}

export async function resolveCopilotPath(env = process.env, platform = process.platform) {
    if (env.COPILOT_CLI_PATH) {
        const path = resolve(env.COPILOT_CLI_PATH);
        if (/\.(cmd|bat)$/i.test(path)) throw new Error("COPILOT_CLI_PATH must identify a native executable or npm-loader.js, not a batch wrapper.");
        if (!await executable(path, platform)) throw new Error(`COPILOT_CLI_PATH does not identify an executable file: ${path}`);
        return path;
    }
    for (const value of (env.PATH || env.Path || "").split(platform === "win32" ? ";" : ":")) {
        if (!value.trim()) continue;
        const directory = value.replace(/^"(.*)"$/, "$1");
        const native = resolve(directory, platform === "win32" ? "copilot.exe" : "copilot");
        if (await executable(native, platform)) return native;
        // The SDK cannot spawn npm's Windows batch wrapper directly.
        if (platform === "win32") {
            const loader = resolve(directory, "node_modules", "@github", "copilot", "npm-loader.js");
            if (await executable(loader, platform)) return loader;
        }
    }
    throw new Error("Copilot CLI was not found on PATH. Install and sign in to Copilot CLI, or set COPILOT_CLI_PATH to its executable or npm-loader.js.");
}

export function runtimeDirectory(env = process.env) {
    return join(env.COPILOT_HOME || join(homedir(), ".copilot"), "extension-data", "next-prompt-suggestions", "runtime");
}
