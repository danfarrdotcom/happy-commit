import * as vscode from 'vscode';

export type ParsedSeverity = 'error' | 'warning';

export interface ParsedCommitError {
  file: string;
  line: number;
  column: number;
  message: string;
  severity?: ParsedSeverity;
  source?: string;
}

export interface ParseOptions {
  readonly repoRoot?: string;
}

export interface CapturedGitFailure {
  repositoryRoot: string;
  summary: string;
  rawOutput: string;
  parsedErrors: ParsedCommitError[];
  detectedAt: number;
}

export interface CommitAttempt {
  repositoryRoot: string;
  message: string;
}

export interface FailureSession {
  capture: CapturedGitFailure;
  origin: 'directCommit' | 'gitLog';
  retryable: boolean;
  commitAttempt?: CommitAttempt;
}

export interface GitBranch {
  readonly name?: string;
  readonly commit?: string;
}

export interface GitRepositoryState {
  readonly HEAD: GitBranch | undefined;
  readonly indexChanges: readonly unknown[];
  readonly workingTreeChanges: readonly unknown[];
  readonly untrackedChanges: readonly unknown[];
  readonly onDidChange: vscode.Event<void>;
}

export interface GitRepositoryUiState {
  readonly selected: boolean;
  readonly onDidChange: vscode.Event<void>;
}

export interface GitInputBox {
  value: string;
}

export interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: GitInputBox;
  readonly state: GitRepositoryState;
  readonly ui: GitRepositoryUiState;
  readonly onDidCommit: vscode.Event<void>;
  status(): Promise<void>;
}

export interface GitApi {
  readonly git: {
    readonly path: string;
  };
  readonly repositories: GitRepository[];
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
  readonly onDidCloseRepository: vscode.Event<GitRepository>;
}

export interface GitExtension {
  readonly enabled: boolean;
  getAPI(version: 1): GitApi;
}
