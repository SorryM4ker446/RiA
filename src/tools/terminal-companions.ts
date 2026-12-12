/** Tools backed by the local workspace grant or a per-file approval. */
export const EXTERNAL_FILE_TOOLS = new Set(["readExternalProjectFile", "editExternalProjectFile", "organizeExternalProjectFile"]);
export const EXTERNAL_FILE_DISCOVERY = "findExternalProjectFiles";
const workspaceFileTools = ["listProjectDirectory", "searchProjectFiles", "navigateProjectCode", "readProjectFile", "editProjectFile", "readProjectDiff", "editProjectFiles", "organizeProjectFile"];
export const TERMINAL_FOLDER_TOOLS = new Set(["runTerminalCommand", ...workspaceFileTools]);
export const TERMINAL_COMPANION_TOOLS = new Set(["readTerminalLog", "checkTerminalCommand", "stopTerminalCommand", ...workspaceFileTools, EXTERNAL_FILE_DISCOVERY, ...EXTERNAL_FILE_TOOLS]);
