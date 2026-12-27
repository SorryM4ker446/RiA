import { posix } from "node:path";

export const PROJECT_INSTRUCTION_NAME = "AGENTS.md";
export type ProjectInstructionFile = { grantId: string; path: string; hash: string };

/** Match a previously read instruction file without opening the workspace. */
export function isProjectInstructionFile(source: ProjectInstructionFile | undefined, file: { grantId: string; path: string }) {
  if (!source || file.grantId !== source.grantId) return false;
  const relative = posix.normalize(file.path.replaceAll("\\", "/"));
  return relative === PROJECT_INSTRUCTION_NAME || relative === source.path;
}
