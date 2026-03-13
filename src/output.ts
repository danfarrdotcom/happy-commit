import * as vscode from 'vscode';
import { CapturedGitFailure, ParsedCommitError } from './types';

export class HappyCommitOutput implements vscode.Disposable {
  private readonly channel = vscode.window.createOutputChannel('Happy Commit');
  private lastCapture: CapturedGitFailure | undefined;

  public writeFailure(capture: CapturedGitFailure): void {
    this.lastCapture = capture;
    this.writeHeader(capture.repositoryRoot, capture.summary, capture.detectedAt);
    this.channel.appendLine('Parsed errors');
    this.channel.appendLine('-------------');

    for (const error of capture.parsedErrors) {
      this.channel.appendLine(formatParsedError(error));
    }

    this.channel.appendLine('');
    this.channel.appendLine('Raw git output');
    this.channel.appendLine('--------------');

    for (const line of capture.rawOutput.split(/\r?\n/)) {
      this.channel.appendLine(line);
    }
  }

  public writeRawFailure(repositoryRoot: string, summary: string, rawOutput: string): void {
    this.lastCapture = undefined;
    this.writeHeader(repositoryRoot, summary, Date.now());
    this.channel.appendLine('Parsed errors');
    this.channel.appendLine('-------------');
    this.channel.appendLine('(none)');
    this.channel.appendLine('');
    this.channel.appendLine('Raw git output');
    this.channel.appendLine('--------------');
    for (const line of rawOutput.split(/\r?\n/)) {
      this.channel.appendLine(line);
    }
  }

  public appendInfo(message: string): void {
    this.channel.appendLine(`[info] ${message}`);
  }

  public show(preserveFocus = false): void {
    this.channel.show(preserveFocus);
  }

  public getLastCapture(): CapturedGitFailure | undefined {
    return this.lastCapture;
  }

  public clear(): void {
    this.lastCapture = undefined;
    this.channel.clear();
  }

  public dispose(): void {
    this.channel.dispose();
  }

  private writeHeader(repositoryRoot: string, summary: string, detectedAt: number): void {
    this.channel.clear();
    this.channel.appendLine('Happy Commit');
    this.channel.appendLine('============');
    this.channel.appendLine(`Detected: ${new Date(detectedAt).toLocaleString()}`);
    this.channel.appendLine(`Repository: ${repositoryRoot}`);
    this.channel.appendLine(`Summary: ${summary}`);
    this.channel.appendLine('');
  }
}

function formatParsedError(error: ParsedCommitError): string {
  return `${error.file}:${error.line + 1}:${error.column + 1} ${error.message}`;
}
