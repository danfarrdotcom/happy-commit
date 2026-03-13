import * as path from 'node:path';
import * as vscode from 'vscode';
import { FailureSession, ParsedCommitError } from './types';

type FailureNode = FileNode | ErrorNode;

interface FileNode {
  readonly kind: 'file';
  readonly filePath: string;
  readonly label: string;
  readonly issues: ParsedCommitError[];
}

interface ErrorNode {
  readonly kind: 'error';
  readonly parent: FileNode;
  readonly issue: ParsedCommitError;
}

export class HappyCommitFailureView implements vscode.TreeDataProvider<FailureNode>, vscode.Disposable {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<FailureNode | undefined>();
  private readonly treeView: vscode.TreeView<FailureNode>;
  private session: FailureSession | undefined;
  private emptyMessage = 'No pre-commit failures captured yet.';

  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  public constructor(
    private readonly openError: (error: ParsedCommitError) => Promise<boolean>,
  ) {
    this.treeView = vscode.window.createTreeView('happyCommit.errorsView', {
      treeDataProvider: this,
      showCollapseAll: true,
    });
    this.applyViewState();
  }

  public setSession(session: FailureSession | undefined, emptyMessage?: string): void {
    this.session = session;
    if (emptyMessage) {
      this.emptyMessage = emptyMessage;
    } else if (session) {
      this.emptyMessage = 'No pre-commit failures captured yet.';
    }

    this.applyViewState();
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  public clear(): void {
    this.setSession(undefined, 'No pre-commit failures captured yet.');
  }

  public async showErrorPicker(): Promise<boolean> {
    if (!this.session || this.session.capture.parsedErrors.length === 0) {
      void vscode.window.showInformationMessage(this.emptyMessage);
      return false;
    }

    const items: Array<vscode.QuickPickItem | ErrorQuickPickItem> = [];
    for (const fileNode of this.createFileNodes()) {
      items.push({
        kind: vscode.QuickPickItemKind.Separator,
        label: fileNode.label,
      });

      for (const issue of fileNode.issues) {
        items.push({
          label: issue.message,
          description: `Ln ${issue.line + 1}, Col ${issue.column + 1}`,
          detail: `${fileNode.label}:${issue.line + 1}:${issue.column + 1}`,
          issue,
        });
      }
    }

    const selection = await vscode.window.showQuickPick(items, {
      ignoreFocusOut: true,
      matchOnDescription: true,
      matchOnDetail: true,
      placeHolder: this.session.capture.summary,
      title: 'Happy Commit Error List',
    });

    if (!selection || !('issue' in selection)) {
      return false;
    }

    return this.openError(selection.issue);
  }

  public getTreeItem(element: FailureNode): vscode.TreeItem {
    if (element.kind === 'file') {
      const treeItem = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      treeItem.description = summarizeIssueCounts(element.issues);
      treeItem.tooltip = element.filePath;
      treeItem.resourceUri = vscode.Uri.file(element.filePath);
      treeItem.iconPath = new vscode.ThemeIcon(hasError(element.issues) ? 'error' : 'warning');
      treeItem.id = `file:${element.filePath}`;
      return treeItem;
    }

    const issue = element.issue;
    const treeItem = new vscode.TreeItem(
      issue.message,
      vscode.TreeItemCollapsibleState.None,
    );
    treeItem.description = `Ln ${issue.line + 1}, Col ${issue.column + 1}`;
    treeItem.tooltip = `${element.parent.filePath}:${issue.line + 1}:${issue.column + 1}\n${issue.message}`;
    treeItem.command = {
      command: 'happyCommit.openErrorItem',
      title: 'Open Error',
      arguments: [issue],
    };
    treeItem.iconPath = new vscode.ThemeIcon(issue.severity === 'warning' ? 'warning' : 'error');
    treeItem.id = `issue:${issue.file}:${issue.line}:${issue.column}:${issue.message}`;
    return treeItem;
  }

  public getChildren(element?: FailureNode): FailureNode[] {
    if (!this.session) {
      return [];
    }

    if (!element) {
      return this.createFileNodes();
    }

    if (element.kind === 'file') {
      return element.issues.map((issue) => ({
        kind: 'error',
        parent: element,
        issue,
      }));
    }

    return [];
  }

  public async focus(): Promise<void> {
    await vscode.commands.executeCommand('happyCommit.errorsView.focus');
  }

  public dispose(): void {
    this.treeView.dispose();
    this.onDidChangeTreeDataEmitter.dispose();
  }

  private applyViewState(): void {
    if (!this.session) {
      this.treeView.message = this.emptyMessage;
      this.treeView.badge = undefined;
      return;
    }

    this.treeView.message = this.session.capture.summary;
    this.treeView.badge = {
      value: this.session.capture.parsedErrors.length,
      tooltip: this.session.capture.summary,
    };
  }

  private createFileNodes(): FileNode[] {
    if (!this.session) {
      return [];
    }

    const grouped = new Map<string, ParsedCommitError[]>();
    for (const issue of this.session.capture.parsedErrors) {
      const issues = grouped.get(issue.file) ?? [];
      issues.push(issue);
      grouped.set(issue.file, issues);
    }

    return [...grouped.entries()].map(([filePath, issues]) => ({
      kind: 'file',
      filePath,
      label: toRelativeFileLabel(filePath),
      issues,
    }));
  }
}

interface ErrorQuickPickItem extends vscode.QuickPickItem {
  readonly issue: ParsedCommitError;
}

function toRelativeFileLabel(filePath: string): string {
  const relative = vscode.workspace.asRelativePath(filePath, false);
  return relative && relative !== filePath ? relative : path.basename(filePath);
}

function summarizeIssueCounts(issues: ParsedCommitError[]): string {
  const errorCount = issues.filter((issue) => issue.severity !== 'warning').length;
  const warningCount = issues.length - errorCount;
  if (warningCount === 0) {
    return `${errorCount} ${pluralize(errorCount, 'error')}`;
  }

  if (errorCount === 0) {
    return `${warningCount} ${pluralize(warningCount, 'warning')}`;
  }

  return `${errorCount} ${pluralize(errorCount, 'error')}, ${warningCount} ${pluralize(warningCount, 'warning')}`;
}

function hasError(issues: ParsedCommitError[]): boolean {
  return issues.some((issue) => issue.severity !== 'warning');
}

function pluralize(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}
