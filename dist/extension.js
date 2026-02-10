"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const path = __importStar(require("path"));
const FOCUS_STATE_KEY = 'focusFolder.state';
let statusBarItem;
let extensionContext;
/**
 * Extension activation entry point.
 */
async function activate(context) {
    extensionContext = context;
    // Create status bar item for Focus Mode indicator.
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.command = 'focusFolder.exit';
    statusBarItem.hide();
    context.subscriptions.push(statusBarItem);
    // Register commands.
    context.subscriptions.push(vscode.commands.registerCommand('focusFolder.focus', focusOnFolderCommand), vscode.commands.registerCommand('focusFolder.exit', exitFocusModeCommand));
    // Restore focus state on activation (if any).
    const savedState = getFocusState();
    if (savedState && savedState.active) {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(savedState.workspaceFolderUri));
        const focusedFolderUri = vscode.Uri.parse(savedState.focusedFolderUri);
        if (workspaceFolder && statusBarItem) {
            await vscode.commands.executeCommand('setContext', 'focusFolder.focusModeActive', true);
            updateStatusBar(workspaceFolder, focusedFolderUri);
            statusBarItem.show();
        }
        else {
            // Workspace folder no longer exists, clear invalid state.
            await clearFocusState();
            await vscode.commands.executeCommand('setContext', 'focusFolder.focusModeActive', false);
            statusBarItem?.hide();
        }
    }
    else {
        await vscode.commands.executeCommand('setContext', 'focusFolder.focusModeActive', false);
        statusBarItem?.hide();
    }
}
/**
 * Focus command handler.
 * Invoked from the Explorer context menu with the clicked folder URI.
 */
async function focusOnFolderCommand(resource) {
    if (!resource) {
        // When invoked without a resource (e.g. via command palette), do nothing.
        vscode.window.showWarningMessage('Focus Folder Mode: Please invoke this command from a folder in the Explorer.');
        return;
    }
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(resource);
    if (!workspaceFolder) {
        vscode.window.showWarningMessage('Focus Folder Mode only works for folders inside the current workspace.');
        return;
    }
    // Ensure the resource is a folder. The Explorer context condition already filters
    // to folders, but we guard here for programmatic invocations.
    try {
        const stat = await vscode.workspace.fs.stat(resource);
        if (!(stat.type & vscode.FileType.Directory)) {
            vscode.window.showWarningMessage('Focus Folder Mode can only be applied to folders.');
            return;
        }
    }
    catch {
        vscode.window.showWarningMessage('Focus Folder Mode: Unable to read the selected resource.');
        return;
    }
    const existingState = getFocusState();
    // If we have an existing state, always reuse the original excludes so that
    // toggling between different focused folders preserves the user's settings.
    const originalExcludes = existingState?.originalExcludes ?? getCurrentExcludes(workspaceFolder);
    // Build a new excludes object that hides all sibling folders/files outside
    // the path leading to the focused folder.
    const newExcludes = await buildFocusedExcludes(originalExcludes, workspaceFolder, resource);
    const config = vscode.workspace.getConfiguration('files', workspaceFolder.uri);
    await config.update('exclude', newExcludes, vscode.ConfigurationTarget.WorkspaceFolder);
    const newState = {
        active: true,
        workspaceFolderUri: workspaceFolder.uri.toString(),
        focusedFolderUri: resource.toString(),
        originalExcludes
    };
    await updateFocusState(newState);
    await vscode.commands.executeCommand('setContext', 'focusFolder.focusModeActive', true);
    if (statusBarItem) {
        updateStatusBar(workspaceFolder, resource);
        statusBarItem.show();
    }
}
/**
 * Exit Focus Mode command handler.
 * Restores the original files.exclude configuration.
 */
async function exitFocusModeCommand() {
    const state = getFocusState();
    if (!state || !state.active) {
        return;
    }
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(state.workspaceFolderUri));
    if (workspaceFolder) {
        const config = vscode.workspace.getConfiguration('files', workspaceFolder.uri);
        // Restore original excludes (may be undefined, which clears workspaceFolder setting).
        await config.update('exclude', state.originalExcludes, vscode.ConfigurationTarget.WorkspaceFolder);
    }
    await clearFocusState();
    await vscode.commands.executeCommand('setContext', 'focusFolder.focusModeActive', false);
    if (statusBarItem) {
        statusBarItem.hide();
    }
}
/**
 * Build a focused excludes map for the given folder.
 * This hides all siblings at each level from workspace root down to the focused folder.
 */
async function buildFocusedExcludes(originalExcludes, workspaceFolder, folderUri) {
    // Start from a shallow copy of the original excludes to preserve user settings.
    const excludes = originalExcludes
        ? { ...originalExcludes }
        : {};
    const workspaceFsPath = workspaceFolder.uri.fsPath;
    const folderFsPath = folderUri.fsPath;
    // Compute a workspace-relative path to the folder using POSIX separators.
    let relativePath = path.relative(workspaceFsPath, folderFsPath);
    relativePath = relativePath.split(path.sep).join('/');
    // If the folder is the workspace root itself, there is nothing to hide.
    if (!relativePath || relativePath === '.' || relativePath === '') {
        return excludes;
    }
    const segments = relativePath.split('/').filter(Boolean);
    if (segments.length === 0) {
        return excludes;
    }
    // 1. At workspace root level: hide all root children except the first segment.
    const firstSegment = segments[0];
    await addSiblingExcludes(workspaceFolder.uri, undefined, firstSegment, excludes);
    // 2. For each ancestor folder (except the last one), hide all children
    //    except the next segment in the path.
    for (let i = 0; i < segments.length - 1; i++) {
        const parentSegments = segments.slice(0, i + 1);
        const parentRel = parentSegments.join('/');
        const parentUri = vscode.Uri.joinPath(workspaceFolder.uri, ...parentSegments);
        const keepChild = segments[i + 1];
        await addSiblingExcludes(parentUri, parentRel, keepChild, excludes);
    }
    return excludes;
}
/**
 * For a given parent directory, add excludes for all children except one to keep.
 */
async function addSiblingExcludes(parentUri, parentRel, keepName, excludes) {
    let entries;
    try {
        entries = await vscode.workspace.fs.readDirectory(parentUri);
    }
    catch {
        // If we cannot read the directory, skip adding excludes for this level.
        return;
    }
    for (const [name] of entries) {
        if (name === keepName) {
            continue;
        }
        const relPath = parentRel ? `${parentRel}/${name}` : name;
        // Exclude the sibling folder/file and all its descendants.
        excludes[relPath] = true;
        excludes[`${relPath}/**`] = true;
    }
}
/**
 * Read the current files.exclude configuration for the given workspace folder.
 */
function getCurrentExcludes(workspaceFolder) {
    const config = vscode.workspace.getConfiguration('files', workspaceFolder.uri);
    const current = config.get('exclude');
    return current ? { ...current } : undefined;
}
/**
 * Read focus state from workspaceState.
 */
function getFocusState() {
    return extensionContext.workspaceState.get(FOCUS_STATE_KEY);
}
/**
 * Persist focus state to workspaceState.
 */
async function updateFocusState(state) {
    await extensionContext.workspaceState.update(FOCUS_STATE_KEY, state);
}
/**
 * Clear focus state from workspaceState.
 */
async function clearFocusState() {
    await extensionContext.workspaceState.update(FOCUS_STATE_KEY, undefined);
}
/**
 * Update the status bar text based on the focused folder.
 */
function updateStatusBar(workspaceFolder, folderUri) {
    if (!statusBarItem) {
        return;
    }
    const workspaceFsPath = workspaceFolder.uri.fsPath;
    const folderFsPath = folderUri.fsPath;
    let relativePath = path.relative(workspaceFsPath, folderFsPath);
    relativePath = relativePath.split(path.sep).join('/');
    // Normalize to a leading slash for display purposes.
    const displayPath = !relativePath || relativePath === '.' || relativePath === ''
        ? '/'
        : `/${relativePath}`;
    statusBarItem.text = `🔍 Focus Mode: ${displayPath}`;
    statusBarItem.tooltip =
        'Focus Folder Mode is active. Click to exit Focus Mode.';
}
/**
 * Extension deactivation hook.
 * We intentionally do not modify settings here; state is restored via the Exit command.
 */
function deactivate() {
    // No-op: VS Code will dispose subscriptions automatically.
}
//# sourceMappingURL=extension.js.map