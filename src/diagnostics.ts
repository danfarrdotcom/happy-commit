import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { ParsedCommitError } from './types';

export class DiagnosticsManager implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection('happyCommit');
  private readonly trackedUrisByRepoRoot = new Map<string, Set<string>>();
  private readonly lastErrorsByRepoRoot = new Map<string, ParsedCommitError[]>();

  public setDiagnostics(repoRoot: string, errors: ParsedCommitError[]): void {
    const grouped = new Map<string, vscode.Diagnostic[]>();

    for (const error of errors) {
      const uri = vscode.Uri.file(error.file);
      const key = uri.toString();
      const range = new vscode.Range(
        error.line,
        error.column,
        error.line,
        Math.max(error.column + 1, error.column),
      );
      const diagnostic = new vscode.Diagnostic(
        range,
        error.message,
        error.severity === 'warning'
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Error,
      );

      diagnostic.source = error.source ?? 'happy-commit';
      const existing = grouped.get(key) ?? [];
      existing.push(diagnostic);
      grouped.set(key, existing);
    }

    const nextUris = new Set<string>();
    for (const [uriString, diagnostics] of grouped.entries()) {
      this.collection.set(vscode.Uri.parse(uriString), diagnostics);
      nextUris.add(uriString);
    }

    const previousUris = this.trackedUrisByRepoRoot.get(repoRoot);
    if (previousUris) {
      for (const previousUri of previousUris) {
        if (!nextUris.has(previousUri)) {
          this.collection.delete(vscode.Uri.parse(previousUri));
        }
      }
    }

    this.trackedUrisByRepoRoot.set(repoRoot, nextUris);
    this.lastErrorsByRepoRoot.set(repoRoot, [...errors]);
  }

  public hasDiagnostics(repoRoot?: string): boolean {
    if (repoRoot) {
      return (this.trackedUrisByRepoRoot.get(repoRoot)?.size ?? 0) > 0;
    }

    for (const trackedUris of this.trackedUrisByRepoRoot.values()) {
      if (trackedUris.size > 0) {
        return true;
      }
    }

    return false;
  }

  public getFirstError(repoRoot?: string): ParsedCommitError | undefined {
    if (repoRoot) {
      return this.lastErrorsByRepoRoot.get(repoRoot)?.[0];
    }

    for (const errors of this.lastErrorsByRepoRoot.values()) {
      if (errors.length > 0) {
        return errors[0];
      }
    }

    return undefined;
  }

  public async openError(error: ParsedCommitError | undefined): Promise<boolean> {
    if (!error) {
      return false;
    }

    if (!fs.existsSync(error.file)) {
      void vscode.window.showWarningMessage(`Happy Commit could not find ${error.file} on disk.`);
      return false;
    }

    const uri = vscode.Uri.file(error.file);
    const document = await vscode.workspace.openTextDocument(uri);
    const targetRange = document.validateRange(
      new vscode.Range(error.line, error.column, error.line, error.column + 1),
    );
    const editor = await vscode.window.showTextDocument(document, { preview: false });

    editor.selection = new vscode.Selection(targetRange.start, targetRange.start);
    editor.revealRange(targetRange, vscode.TextEditorRevealType.InCenter);
    return true;
  }

  public clear(repoRoot?: string): void {
    if (!repoRoot) {
      this.collection.clear();
      this.trackedUrisByRepoRoot.clear();
      this.lastErrorsByRepoRoot.clear();
      return;
    }

    const trackedUris = this.trackedUrisByRepoRoot.get(repoRoot);
    if (trackedUris) {
      for (const trackedUri of trackedUris) {
        this.collection.delete(vscode.Uri.parse(trackedUri));
      }
    }

    this.trackedUrisByRepoRoot.delete(repoRoot);
    this.lastErrorsByRepoRoot.delete(repoRoot);
  }

  public dispose(): void {
    this.collection.dispose();
  }
}
