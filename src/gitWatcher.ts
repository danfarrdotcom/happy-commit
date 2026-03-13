import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DiagnosticsManager } from './diagnostics';
import { parseCommitErrors } from './errorParser';
import { HappyCommitFailureView } from './failureView';
import { runGitCommit } from './gitRunner';
import { HappyCommitOutput } from './output';
import {
  CapturedGitFailure,
  CommitAttempt,
  FailureSession,
  GitApi,
  GitExtension,
  GitRepository,
  ParsedCommitError,
} from './types';

const OPEN_ACTION = 'Open';
const RETRY_ACTION = 'Retry';
const PARSE_ACTION = 'Parse';

const GIT_LOG_POLL_INTERVAL_MS = 1500;
const INITIAL_TAIL_BYTES = 96_000;
const MAX_BUFFER_BYTES = 256_000;
const RECENT_LINE_FALLBACK = 160;
const DUPLICATE_WINDOW_MS = 10_000;

interface RepositoryTracker {
  readonly repository: GitRepository;
  readonly disposables: vscode.Disposable[];
  lastHeadCommit?: string;
}

export class GitWatcher implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly repositories = new Map<string, RepositoryTracker>();
  private readonly gitLogWatcher: GitLogWatcher;
  private gitApi: GitApi | undefined;
  private gitBinaryPath = 'git';
  private lastFailureSession: FailureSession | undefined;
  private lastCommitAttempt: CommitAttempt | undefined;
  private lastFailureFingerprint: string | undefined;
  private lastFailureAt = 0;

  public constructor(
    context: vscode.ExtensionContext,
    private readonly diagnostics: DiagnosticsManager,
    private readonly output: HappyCommitOutput,
    private readonly failureView: HappyCommitFailureView,
  ) {
    this.gitLogWatcher = new GitLogWatcher(context, async () => {
      await this.handleAutomaticReparse();
    });
  }

  public async start(): Promise<void> {
    await this.attachToGitExtension();
    this.gitLogWatcher.start();
  }

  public async parseLastGitErrors(showNotification = true): Promise<CapturedGitFailure | undefined> {
    const capture = this.createCaptureFromRecentLog();
    if (!capture) {
      if (showNotification) {
        void vscode.window.showInformationMessage(
          'Happy Commit did not find parseable pre-commit errors in the recent Git output.',
        );
      }

      return undefined;
    }

    this.applyCapture(
      capture,
      showNotification,
      'gitLog',
      this.getRetryableAttemptForRepo(capture.repositoryRoot),
    );
    return capture;
  }

  public async openFirstError(): Promise<boolean> {
    const firstError = this.lastFailureSession
      ? this.diagnostics.getFirstError(this.lastFailureSession.capture.repositoryRoot)
      : this.diagnostics.getFirstError();

    return this.diagnostics.openError(firstError);
  }

  public clearDiagnostics(): void {
    this.diagnostics.clear();
    this.failureView.clear();
    this.lastFailureSession = undefined;
    this.lastCommitAttempt = undefined;
    this.lastFailureFingerprint = undefined;
    this.lastFailureAt = 0;
    this.output.appendInfo('Cleared Happy Commit diagnostics.');
  }

  public async commitSelectedRepository(): Promise<void> {
    const repository = this.getSelectedRepository();
    if (!repository) {
      void vscode.window.showWarningMessage('Happy Commit could not find an open Git repository.');
      return;
    }

    const commitMessage = repository.inputBox.value.trim();
    if (!commitMessage) {
      void vscode.window.showWarningMessage('Enter a commit message in the Source Control input box first.');
      return;
    }

    if (!this.hasStagedChanges(repository)) {
      void vscode.window.showWarningMessage(
        'Happy Commit currently commits staged changes only. Stage your changes, then try again.',
      );
      return;
    }

    await this.commitRepository(repository, commitMessage);
  }

  public async retryLastCommit(): Promise<void> {
    const retryAttempt = this.lastFailureSession?.commitAttempt ?? this.lastCommitAttempt;
    if (!retryAttempt) {
      void vscode.window.showInformationMessage('Happy Commit has no failed commit to retry.');
      return;
    }

    const repository =
      this.repositories.get(retryAttempt.repositoryRoot)?.repository ?? this.getSelectedRepository();
    if (!repository || repository.rootUri.fsPath !== retryAttempt.repositoryRoot) {
      void vscode.window.showWarningMessage(
        `Happy Commit could not find the repository for ${retryAttempt.repositoryRoot}.`,
      );
      return;
    }

    repository.inputBox.value = retryAttempt.message;
    await this.commitRepository(repository, retryAttempt.message);
  }

  private async commitRepository(repository: GitRepository, commitMessage: string): Promise<void> {
    const repoRoot = repository.rootUri.fsPath;
    const commitAttempt: CommitAttempt = {
      repositoryRoot: repoRoot,
      message: commitMessage,
    };
    this.lastCommitAttempt = commitAttempt;

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Happy Commit: running pre-commit hooks...',
      },
      async () => {
        try {
          const result = await runGitCommit({
            gitPath: this.gitBinaryPath,
            repoRoot,
            message: commitMessage,
          });

          if (result.exitCode === 0) {
            repository.inputBox.value = '';
            this.clearRepositoryState(repoRoot, 'happyCommit.commit');
            await repository.status();
            return;
          }

          await this.handleDirectCommitFailure(repository, result.combinedOutput, commitAttempt);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await this.handleDirectCommitFailure(repository, message, commitAttempt);
        }
      },
    );
  }

  public dispose(): void {
    for (const tracker of this.repositories.values()) {
      for (const disposable of tracker.disposables) {
        disposable.dispose();
      }
    }

    for (const disposable of this.disposables) {
      disposable.dispose();
    }

    this.gitLogWatcher.dispose();
  }

  private async attachToGitExtension(): Promise<void> {
    const gitExtensionHandle = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!gitExtensionHandle) {
      this.output.appendInfo('The built-in Git extension is unavailable. Automatic repository tracking is disabled.');
      return;
    }

    try {
      const gitExtension = gitExtensionHandle.isActive
        ? gitExtensionHandle.exports
        : await gitExtensionHandle.activate();

      if (!gitExtension.enabled) {
        this.output.appendInfo('The built-in Git extension is installed but disabled.');
        return;
      }

      this.gitApi = gitExtension.getAPI(1);
      this.gitBinaryPath = this.gitApi.git.path || 'git';
      for (const repository of this.gitApi.repositories) {
        this.attachRepository(repository);
      }

      this.disposables.push(
        this.gitApi.onDidOpenRepository((repository) => {
          this.attachRepository(repository);
        }),
        this.gitApi.onDidCloseRepository((repository) => {
          this.detachRepository(repository.rootUri.fsPath);
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendInfo(`Failed to attach to vscode.git: ${message}`);
    }
  }

  private attachRepository(repository: GitRepository): void {
    const repoRoot = repository.rootUri.fsPath;
    if (this.repositories.has(repoRoot)) {
      return;
    }

    const tracker: RepositoryTracker = {
      repository,
      disposables: [],
      lastHeadCommit: repository.state.HEAD?.commit,
    };

    tracker.disposables.push(
      repository.onDidCommit(() => {
        this.clearRepositoryState(repoRoot, 'repository.onDidCommit');
      }),
      repository.state.onDidChange(() => {
        const nextHeadCommit = repository.state.HEAD?.commit;
        if (nextHeadCommit && nextHeadCommit !== tracker.lastHeadCommit) {
          tracker.lastHeadCommit = nextHeadCommit;
          this.clearRepositoryState(repoRoot, 'repository.state.HEAD changed');
        }
      }),
    );

    this.repositories.set(repoRoot, tracker);
  }

  private detachRepository(repoRoot: string): void {
    const tracker = this.repositories.get(repoRoot);
    if (!tracker) {
      return;
    }

    for (const disposable of tracker.disposables) {
      disposable.dispose();
    }

    this.repositories.delete(repoRoot);
  }

  private clearRepositoryState(repoRoot: string, reason: string): void {
    const hadDiagnostics = this.diagnostics.hasDiagnostics(repoRoot);
    const hadLastFailure = this.lastFailureSession?.capture.repositoryRoot === repoRoot;

    this.diagnostics.clear(repoRoot);

    if (hadLastFailure) {
      this.failureView.clear();
      this.lastFailureSession = undefined;
      this.lastFailureFingerprint = undefined;
      this.lastFailureAt = 0;
    }

    if (this.lastCommitAttempt?.repositoryRoot === repoRoot) {
      this.lastCommitAttempt = undefined;
    }

    if (hadDiagnostics || hadLastFailure) {
      this.output.appendInfo(`Cleared stale diagnostics for ${repoRoot} after ${reason}.`);
    }
  }

  private async handleAutomaticReparse(): Promise<void> {
    const capture = this.createCaptureFromRecentLog();
    if (!capture || this.shouldSuppressDuplicate(capture)) {
      return;
    }

    this.applyCapture(
      capture,
      true,
      'gitLog',
      this.getRetryableAttemptForRepo(capture.repositoryRoot),
    );
  }

  private createCaptureFromRecentLog(): CapturedGitFailure | undefined {
    const recentLogText = this.gitLogWatcher.getRecentText();
    if (!recentLogText.trim()) {
      return undefined;
    }

    const snippet = extractRelevantSnippet(recentLogText);
    if (!snippet) {
      return undefined;
    }

    const bestRepositoryRoot = this.pickBestRepositoryRoot(snippet);
    const initialErrors = parseCommitErrors(
      snippet,
      bestRepositoryRoot ? { repoRoot: bestRepositoryRoot } : {},
    );

    if (!initialErrors.length || !isLikelyPrecommitFailure(snippet, initialErrors)) {
      return undefined;
    }

    const repositoryRoot =
      bestRepositoryRoot ??
      this.inferRepositoryRootFromErrors(initialErrors) ??
      this.getFallbackRepositoryRoot();

    const parsedErrors =
      bestRepositoryRoot === repositoryRoot
        ? initialErrors
        : parseCommitErrors(snippet, { repoRoot: repositoryRoot });

    if (!parsedErrors.length) {
      return undefined;
    }

    return {
      repositoryRoot,
      summary: buildFailureSummary(parsedErrors),
      rawOutput: snippet,
      parsedErrors,
      detectedAt: Date.now(),
    };
  }

  private createCaptureFromText(
    rawText: string,
    repositoryRootHint?: string,
    requirePrecommitSignal = true,
  ): CapturedGitFailure | undefined {
    const snippet = rawText.trim();
    if (!snippet) {
      return undefined;
    }

    const repositoryRoot =
      repositoryRootHint ??
      this.pickBestRepositoryRoot(snippet) ??
      this.getFallbackRepositoryRoot();
    const parsedErrors = parseCommitErrors(snippet, { repoRoot: repositoryRoot });

    if (parsedErrors.length === 0) {
      return undefined;
    }

    if (requirePrecommitSignal && !isLikelyPrecommitFailure(snippet, parsedErrors)) {
      return undefined;
    }

    return {
      repositoryRoot,
      summary: buildFailureSummary(parsedErrors),
      rawOutput: snippet,
      parsedErrors,
      detectedAt: Date.now(),
    };
  }

  private pickBestRepositoryRoot(rawText: string): string | undefined {
    const roots = this.getCandidateRepositoryRoots();
    if (roots.length === 0) {
      return undefined;
    }

    if (roots.length === 1) {
      return roots[0];
    }

    let bestRoot: string | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (const root of roots) {
      const errors = parseCommitErrors(rawText, { repoRoot: root });
      let score = errors.filter((error) => isWithinRoot(error.file, root)).length * 100;
      if (rawText.includes(root)) {
        score += 10;
      }

      if (this.repositories.get(root)?.repository.ui.selected) {
        score += 1;
      }

      if (score > bestScore) {
        bestScore = score;
        bestRoot = root;
      }
    }

    return bestScore > 0 ? bestRoot : this.getSelectedRepositoryRoot();
  }

  private inferRepositoryRootFromErrors(errors: ParsedCommitError[]): string | undefined {
    const roots = this.getCandidateRepositoryRoots();

    if (roots.length === 1) {
      return roots[0];
    }

    let bestRoot: string | undefined;
    let bestScore = 0;

    for (const root of roots) {
      const score = errors.filter((error) => isWithinRoot(error.file, root)).length;
      if (score > bestScore) {
        bestScore = score;
        bestRoot = root;
      }
    }

    if (bestRoot) {
      return bestRoot;
    }

    const firstAbsoluteFile = errors.find((error) => isAbsoluteFilePath(error.file))?.file;
    if (firstAbsoluteFile) {
      return path.dirname(firstAbsoluteFile);
    }

    return this.getSelectedRepositoryRoot();
  }

  private getCandidateRepositoryRoots(): string[] {
    if (this.repositories.size > 0) {
      return [...this.repositories.keys()];
    }

    return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  }

  private getSelectedRepositoryRoot(): string | undefined {
    for (const [root, tracker] of this.repositories.entries()) {
      if (tracker.repository.ui.selected) {
        return root;
      }
    }

    return this.repositories.keys().next().value;
  }

  private getFallbackRepositoryRoot(): string {
    return (
      this.getSelectedRepositoryRoot() ??
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
      process.cwd()
    );
  }

  private getSelectedRepository(): GitRepository | undefined {
    for (const tracker of this.repositories.values()) {
      if (tracker.repository.ui.selected) {
        return tracker.repository;
      }
    }

    return this.repositories.values().next().value?.repository;
  }

  private hasStagedChanges(repository: GitRepository): boolean {
    return repository.state.indexChanges.length > 0;
  }

  private applyCapture(
    capture: CapturedGitFailure,
    showNotification: boolean,
    origin: FailureSession['origin'],
    commitAttempt?: CommitAttempt,
  ): void {
    this.lastFailureSession = {
      capture,
      origin,
      retryable: Boolean(commitAttempt),
      commitAttempt,
    };
    this.diagnostics.setDiagnostics(capture.repositoryRoot, capture.parsedErrors);
    this.output.writeFailure(capture);
    this.failureView.setSession(this.lastFailureSession);

    if (vscode.workspace.getConfiguration('happyCommit').get<boolean>('autoOpenFirstError', false)) {
      void this.diagnostics.openError(capture.parsedErrors[0]);
    }

    this.lastFailureFingerprint = createFingerprint(capture.parsedErrors);
    this.lastFailureAt = capture.detectedAt;

    if (showNotification) {
      void this.showFailureNotification(this.lastFailureSession);
    }
  }

  private shouldSuppressDuplicate(capture: CapturedGitFailure): boolean {
    const fingerprint = createFingerprint(capture.parsedErrors);
    return (
      this.lastFailureFingerprint === fingerprint &&
      Date.now() - this.lastFailureAt < DUPLICATE_WINDOW_MS
    );
  }

  private async showFailureNotification(session: FailureSession): Promise<void> {
    const capture = session.capture;
    const actions = [OPEN_ACTION, PARSE_ACTION];
    if (session.retryable) {
      actions.splice(1, 0, RETRY_ACTION);
    }

    const action = await vscode.window.showErrorMessage(capture.summary, ...actions);

    switch (action) {
      case OPEN_ACTION:
        await this.openFailureDetails(session);
        return;
      case RETRY_ACTION:
        await vscode.commands.executeCommand('happyCommit.retryCommit');
        return;
      case PARSE_ACTION:
        await this.parseLastGitErrors(false);
        return;
      default:
        return;
    }
  }

  private async handleDirectCommitFailure(
    repository: GitRepository,
    rawOutput: string,
    commitAttempt: CommitAttempt,
  ): Promise<void> {
    const repoRoot = repository.rootUri.fsPath;
    const capture =
      this.createCaptureFromText(rawOutput, repoRoot, false) ??
      this.createCaptureFromText(this.gitLogWatcher.getRecentText(), repoRoot, false);

    if (capture) {
      this.applyCapture(capture, true, 'directCommit', commitAttempt);
      return;
    }

    this.output.writeRawFailure(
      repoRoot,
      'Commit failed. No parseable file:line:column errors were found.',
      rawOutput,
    );
    this.diagnostics.clear(repoRoot);
    this.lastFailureSession = undefined;
    this.failureView.setSession(
      undefined,
      'Last commit failed, but no parseable file errors were found. Use Open to inspect the raw hook log.',
    );

    const action = await vscode.window.showErrorMessage(
      'Commit failed. See Happy Commit output for details.',
      OPEN_ACTION,
      RETRY_ACTION,
      PARSE_ACTION,
    );

    if (action === OPEN_ACTION) {
      await vscode.commands.executeCommand('happyCommit.openOutput');
      return;
    }

    if (action === RETRY_ACTION) {
      await vscode.commands.executeCommand('happyCommit.retryCommit');
      return;
    }

    if (action === PARSE_ACTION) {
      await this.parseLastGitErrors(true);
    }
  }

  private async openFailureDetails(session: FailureSession): Promise<void> {
    if (session.capture.parsedErrors.length === 0) {
      await vscode.commands.executeCommand('happyCommit.openOutput');
      return;
    }

    const openedFromPicker = await this.failureView.showErrorPicker();
    if (openedFromPicker) {
      return;
    }

    await this.failureView.focus();
  }

  private getRetryableAttemptForRepo(repoRoot: string): CommitAttempt | undefined {
    if (this.lastCommitAttempt?.repositoryRoot === repoRoot) {
      return this.lastCommitAttempt;
    }

    const repository = this.repositories.get(repoRoot)?.repository;
    const commitMessage = repository?.inputBox.value.trim();
    if (repository && commitMessage) {
      return {
        repositoryRoot: repoRoot,
        message: commitMessage,
      };
    }

    return undefined;
  }
}

class GitLogWatcher implements vscode.Disposable {
  private readonly offsets = new Map<string, number>();
  private recentText = '';
  private timer: NodeJS.Timeout | undefined;
  private initialScanComplete = false;
  private gitLogDirectory: string | undefined;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly onUpdate: () => Promise<void>,
  ) {}

  public start(): void {
    void this.poll();
    this.timer = setInterval(() => {
      void this.poll();
    }, GIT_LOG_POLL_INTERVAL_MS);
  }

  public getRecentText(): string {
    return this.recentText;
  }

  public dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  private async poll(): Promise<void> {
    const gitLogDirectory = await this.resolveGitLogDirectory();
    if (!gitLogDirectory) {
      return;
    }

    let entries: string[];
    try {
      const directoryEntries = await fsPromises.readdir(gitLogDirectory, { withFileTypes: true });
      entries = directoryEntries
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.log'))
        .map((entry) => path.join(gitLogDirectory, entry.name))
        .sort();
    } catch {
      return;
    }

    if (entries.length === 0) {
      return;
    }

    const appendedChunks: string[] = [];
    for (const logFile of entries) {
      const delta = await this.readDelta(logFile);
      if (!delta) {
        continue;
      }

      this.appendRecentText(delta.text);
      if (!delta.isSeed) {
        appendedChunks.push(delta.text);
      }
    }

    if (!this.initialScanComplete) {
      this.initialScanComplete = true;
      return;
    }

    if (appendedChunks.length > 0) {
      await this.onUpdate();
    }
  }

  private async resolveGitLogDirectory(): Promise<string | undefined> {
    if (this.gitLogDirectory && (await isDirectory(this.gitLogDirectory))) {
      return this.gitLogDirectory;
    }

    if (this.context.logUri.scheme !== 'file') {
      return undefined;
    }

    const extensionLogDir = this.context.logUri.fsPath;
    // The public Git API does not expose raw commit stderr, so the extension falls
    // back to the built-in Git extension's log folder when it is present.
    const searchRoots = [
      path.dirname(extensionLogDir),
      path.dirname(path.dirname(extensionLogDir)),
      path.dirname(path.dirname(path.dirname(extensionLogDir))),
    ];

    for (const searchRoot of searchRoots) {
      const candidate = path.join(searchRoot, 'vscode.git');
      if (await isDirectory(candidate)) {
        this.gitLogDirectory = candidate;
        return candidate;
      }
    }

    return undefined;
  }

  private async readDelta(
    logFile: string,
  ): Promise<{ readonly isSeed: boolean; readonly text: string } | undefined> {
    let stat;
    try {
      stat = await fsPromises.stat(logFile);
    } catch {
      return undefined;
    }

    const isSeed = !this.offsets.has(logFile);
    const previousOffset = isSeed
      ? Math.max(0, stat.size - INITIAL_TAIL_BYTES)
      : this.offsets.get(logFile) ?? 0;
    const nextOffset = stat.size < previousOffset ? 0 : previousOffset;

    if (stat.size === nextOffset) {
      this.offsets.set(logFile, stat.size);
      return undefined;
    }

    const bytesToRead = stat.size - nextOffset;
    const readStart = bytesToRead > MAX_BUFFER_BYTES ? stat.size - MAX_BUFFER_BYTES : nextOffset;
    const handle = await fsPromises.open(logFile, 'r');

    try {
      const buffer = Buffer.alloc(stat.size - readStart);
      await handle.read(buffer, 0, buffer.length, readStart);
      this.offsets.set(logFile, stat.size);
      return {
        isSeed,
        text: buffer.toString('utf8'),
      };
    } finally {
      await handle.close();
    }
  }

  private appendRecentText(chunk: string): void {
    const combined = `${this.recentText}${this.recentText ? '\n' : ''}${chunk}`.trim();
    this.recentText =
      combined.length > MAX_BUFFER_BYTES ? combined.slice(-MAX_BUFFER_BYTES) : combined;
  }
}

function buildFailureSummary(errors: ParsedCommitError[]): string {
  const errorCount = errors.filter((error) => (error.severity ?? 'error') !== 'warning').length;
  const warningCount = errors.length - errorCount;

  if (errorCount > 0 && warningCount === 0) {
    return `Pre-commit failed: ${errorCount} lint ${pluralize(errorCount, 'error')} found`;
  }

  if (errorCount > 0 && warningCount > 0) {
    return `Pre-commit failed: ${errorCount} ${pluralize(errorCount, 'error')} and ${warningCount} ${pluralize(warningCount, 'warning')} found`;
  }

  return `Pre-commit failed: ${warningCount} ${pluralize(warningCount, 'warning')} found`;
}

function pluralize(value: number, singular: string): string {
  return value === 1 ? singular : `${singular}s`;
}

function extractRelevantSnippet(text: string): string | undefined {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  if (lines.length === 0) {
    return undefined;
  }

  let startIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = stripAnsi(lines[index]);
    if (/\bgit\s+commit\b/i.test(line)) {
      startIndex = Math.max(0, index - 8);
      break;
    }
  }

  if (startIndex === -1) {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = stripAnsi(lines[index]);
      if (/(pre-commit|precommit|lint-staged|husky|eslint|stylelint|hook failed|commit failed)/i.test(line)) {
        startIndex = Math.max(0, index - 24);
        break;
      }
    }
  }

  if (startIndex === -1) {
    startIndex = Math.max(0, lines.length - RECENT_LINE_FALLBACK);
  }

  const snippet = lines.slice(startIndex).join('\n').trim();
  return snippet || undefined;
}

function isLikelyPrecommitFailure(rawText: string, errors: ParsedCommitError[]): boolean {
  if (errors.length === 0) {
    return false;
  }

  return /(pre-commit|precommit|lint-staged|husky|hook failed|commit failed|\bgit\s+commit\b|eslint|stylelint)/i.test(
    rawText,
  );
}

function createFingerprint(errors: ParsedCommitError[]): string {
  return errors
    .map((error) => `${error.file}:${error.line}:${error.column}:${error.message}`)
    .join('|');
}

function isAbsoluteFilePath(file: string): boolean {
  return /^[a-z]:[\\/]/i.test(file) || path.isAbsolute(file);
}

function isWithinRoot(filePath: string, root: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedFilePath = path.resolve(filePath);
  return normalizedFilePath === normalizedRoot || normalizedFilePath.startsWith(`${normalizedRoot}${path.sep}`);
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, '');
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    const stat = await fsPromises.stat(candidate);
    return stat.isDirectory();
  } catch {
    return false;
  }
}
