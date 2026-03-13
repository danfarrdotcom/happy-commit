import * as vscode from 'vscode';
import { DiagnosticsManager } from './diagnostics';
import { HappyCommitFailureView } from './failureView';
import { GitWatcher } from './gitWatcher';
import { HappyCommitOutput } from './output';
import { ParsedCommitError } from './types';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = new HappyCommitOutput();
  const diagnostics = new DiagnosticsManager();
  const failureView = new HappyCommitFailureView(async (error: ParsedCommitError) =>
    diagnostics.openError(error),
  );
  const gitWatcher = new GitWatcher(context, diagnostics, output, failureView);

  context.subscriptions.push(output, diagnostics, failureView, gitWatcher);

  context.subscriptions.push(
    vscode.commands.registerCommand('happyCommit.commit', async () => {
      await gitWatcher.commitSelectedRepository();
    }),
    vscode.commands.registerCommand('happyCommit.openErrorList', async () => {
      await failureView.showErrorPicker();
    }),
    vscode.commands.registerCommand('happyCommit.parseLastGitErrors', async () => {
      await gitWatcher.parseLastGitErrors(true);
    }),
    vscode.commands.registerCommand('happyCommit.openProblems', async () => {
      await vscode.commands.executeCommand('workbench.actions.view.problems');
    }),
    vscode.commands.registerCommand('happyCommit.openOutput', () => {
      output.show(false);
    }),
    vscode.commands.registerCommand('happyCommit.openFirstError', async () => {
      const opened = await gitWatcher.openFirstError();
      if (!opened) {
        void vscode.window.showInformationMessage('Happy Commit has no parsed errors to open yet.');
      }
    }),
    vscode.commands.registerCommand('happyCommit.retryCommit', async () => {
      await gitWatcher.retryLastCommit();
    }),
    vscode.commands.registerCommand('happyCommit.openErrorItem', async (error: ParsedCommitError) => {
      await diagnostics.openError(error);
    }),
    vscode.commands.registerCommand('happyCommit.clearDiagnostics', () => {
      gitWatcher.clearDiagnostics();
    }),
  );

  try {
    await gitWatcher.start();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.appendInfo(`Activation failed: ${message}`);
    void vscode.window.showWarningMessage(`Happy Commit activation was incomplete: ${message}`);
  }
}

export function deactivate(): void {}
