/** Tools that only use a folder's terminal access: available with it, and offered wherever runTerminalCommand is allowed. */
export const EXTERNAL_FILE_TOOLS = new Set(["readExternalProjectFile", "editExternalProjectFile"]);
export const EXTERNAL_FILE_DISCOVERY = "findExternalProjectFiles";
export const TERMINAL_COMPANION_TOOLS = new Set(["readTerminalLog", "checkTerminalCommand", "stopTerminalCommand", "readProjectFile", "editProjectFile", EXTERNAL_FILE_DISCOVERY, ...EXTERNAL_FILE_TOOLS]);
/** Tools that address folders by grantId and are told which folders are terminal-enabled. */
export const TERMINAL_FOLDER_TOOLS = new Set(["runTerminalCommand", "readProjectFile", "editProjectFile"]);
