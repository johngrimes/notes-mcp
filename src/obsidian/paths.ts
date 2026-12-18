/**
 * Where each user's state lives under the data directory:
 *
 * - `<usersDir>/<userId>/` - everything of one user (quota is measured here)
 * - `<usersDir>/<userId>/ob/` - the user's `XDG_CONFIG_HOME` for `ob`
 *   (Obsidian session token, sync state), mode 0700
 * - `<usersDir>/<userId>/<vaultDir>/` - the synced vault copy
 */
import { join } from "node:path";
import type { AppConfig } from "../config";

/**
 * @param config - application configuration
 * @param userId - user id
 * @returns the user's directory
 */
export function userDir(
  config: Pick<AppConfig, "usersDir">,
  userId: string,
): string {
  return join(config.usersDir, userId);
}

/**
 * @param config - application configuration
 * @param userId - user id
 * @returns the user's `ob` config home (`XDG_CONFIG_HOME`)
 */
export function obConfigHome(
  config: Pick<AppConfig, "usersDir">,
  userId: string,
): string {
  return join(userDir(config, userId), "ob");
}

/**
 * @param config - application configuration
 * @param userId - user id
 * @param vaultDir - the local vault directory name
 * @returns the absolute path of the synced vault
 */
export function vaultPath(
  config: Pick<AppConfig, "usersDir">,
  userId: string,
  vaultDir: string,
): string {
  return join(userDir(config, userId), vaultDir);
}
