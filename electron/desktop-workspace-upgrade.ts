import { existsSync } from "node:fs";
import type { DesktopLocale } from "./settings";
import type { DesktopLogger } from "./logger";
import type { DesktopPaths } from "./paths";
import { planWorkspaceUpgrade, prepareWorkspaceUpgrade, type WorkspaceUpgradePlan } from "./workspace-upgrade-core";

/**
 * Prepares the desktop database for the workspace upgrade: inventory, snapshot
 * and the adopted account. The packaged application cannot print a prompt, so a
 * database that holds content in more than one account stops here with an
 * actionable message instead of merging anything silently.
 */
export function runWorkspaceUpgrade(input: {
  desktopPaths: DesktopPaths;
  logger: DesktopLogger;
  environment?: NodeJS.ProcessEnv;
  locale?: DesktopLocale;
}): WorkspaceUpgradePlan {
  const environment = input.environment ?? process.env;
  const mediaDirectory = existsSync(input.desktopPaths.mediaDirectory) ? input.desktopPaths.mediaDirectory : null;
  const plan = planWorkspaceUpgrade({
    runtime: "desktop",
    locale: input.locale,
    checkoutRoot: input.desktopPaths.projectRoot,
    databaseFile: input.desktopPaths.databaseFile,
    mediaDirectory,
    backupsDirectory: input.desktopPaths.backupsDirectory,
    environment,
  });

  if (plan.state === "needs-review") throw new Error(plan.message);
  if (!plan.needsConversion) return plan;

  if (plan.state === "needs-owner-choice") {
    input.logger.error("Workspace upgrade needs an account choice", { message: plan.message });
    throw new Error(
      plan.locale === "en-US"
        ? `Choose a previous account to keep. RiA will not merge accounts automatically.\n\n${plan.message}`
        : `本地数据需要先选择要保留的旧账户，桌面应用不会自动合并。\n\n${plan.message}`,
    );
  }

  let prepared: WorkspaceUpgradePlan;
  try {
    prepared = prepareWorkspaceUpgrade(plan);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const message = plan.locale === "en-US" ? "Could not prepare the workspace upgrade." : "无法完成工作区升级准备。";
    throw new Error(`${message}\n${plan.databaseFile}\n${detail}`, { cause: error });
  }
  input.logger.info("Prepared workspace upgrade", {
    adoptedOwner: prepared.adoptionOwner?.id ?? null,
    snapshot: prepared.snapshot?.directory ?? null,
  });
  return prepared;
}
