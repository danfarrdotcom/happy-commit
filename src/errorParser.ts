import * as path from 'node:path';
import { ParseOptions, ParsedCommitError, ParsedSeverity } from './types';

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;]*m/g;
const INLINE_FILE_LINE_COLUMN_PATTERN = /^(.+):(\d+):(\d+)(?::\s*|\s+)(.+)$/;
const INLINE_FILE_LINE_PATTERN = /^(.+):(\d+)(?::\s*|\s+)(.+)$/;
const STYLISH_ISSUE_PATTERN =
  /^\s*(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}([@a-z0-9_/.-]+))?\s*$/i;
const CODEFRAME_ISSUE_PATTERN = /^\s*Line\s+(\d+):(\d+):?\s+(error|warning)\s+(.+)$/i;

export function parseCommitErrors(
  rawText: string,
  options: ParseOptions = {},
): ParsedCommitError[] {
  const results: ParsedCommitError[] = [];
  const lines = rawText.split(/\r?\n/);
  let currentFile: string | undefined;

  for (const rawLine of lines) {
    const line = stripLogPrefix(rawLine.replace(ANSI_ESCAPE_PATTERN, '')).trimEnd();

    if (!line.trim()) {
      continue;
    }

    const inlineIssue = parseInlineIssue(line, options.repoRoot);
    if (inlineIssue) {
      results.push(inlineIssue);
      currentFile = undefined;
      continue;
    }

    const fileHeader = parseStylishFileHeader(line, options.repoRoot);
    if (fileHeader) {
      currentFile = fileHeader;
      continue;
    }

    if (!currentFile) {
      continue;
    }

    const stylishIssue = parseStylishIssue(line, currentFile);
    if (stylishIssue) {
      results.push(stylishIssue);
    }
  }

  return dedupeIssues(results);
}

function parseInlineIssue(line: string, repoRoot?: string): ParsedCommitError | undefined {
  const lineAndColumnMatch = INLINE_FILE_LINE_COLUMN_PATTERN.exec(line);
  if (lineAndColumnMatch) {
    const [, fileCandidate, lineNumber, columnNumber, messageCandidate] = lineAndColumnMatch;

    if (!isLikelyFilePath(fileCandidate)) {
      return undefined;
    }

    const { severity, message, source } = normalizeMessage(messageCandidate, 'error');
    return {
      file: resolveFilePath(fileCandidate, repoRoot),
      line: toZeroBased(lineNumber),
      column: toZeroBased(columnNumber),
      message,
      severity,
      source,
    };
  }

  const lineOnlyMatch = INLINE_FILE_LINE_PATTERN.exec(line);
  if (!lineOnlyMatch) {
    return undefined;
  }

  const [, fileCandidate, lineNumber, messageCandidate] = lineOnlyMatch;

  if (!isLikelyFilePath(fileCandidate)) {
    return undefined;
  }

  const { severity, message, source } = normalizeMessage(messageCandidate, 'error');
  return {
    file: resolveFilePath(fileCandidate, repoRoot),
    line: toZeroBased(lineNumber),
    column: 0,
    message,
    severity,
    source,
  };
}

function parseStylishFileHeader(line: string, repoRoot?: string): string | undefined {
  const trimmed = line.trim();
  if (!isLikelyFilePath(trimmed)) {
    return undefined;
  }

  return resolveFilePath(trimmed, repoRoot);
}

function parseStylishIssue(line: string, currentFile: string): ParsedCommitError | undefined {
  const stylishMatch = STYLISH_ISSUE_PATTERN.exec(line);
  if (stylishMatch) {
    const [, lineNumber, columnNumber, severityText, messageText, ruleId] = stylishMatch;
    const severity = severityText.toLowerCase() === 'warning' ? 'warning' : 'error';
    const message = ruleId ? `${messageText.trim()} (${ruleId.trim()})` : messageText.trim();

    return {
      file: currentFile,
      line: toZeroBased(lineNumber),
      column: toZeroBased(columnNumber),
      message,
      severity,
      source: ruleId ? 'eslint' : undefined,
    };
  }

  const codeframeMatch = CODEFRAME_ISSUE_PATTERN.exec(line);
  if (!codeframeMatch) {
    return undefined;
  }

  const [, lineNumber, columnNumber, severityText, messageText] = codeframeMatch;
  return {
    file: currentFile,
    line: toZeroBased(lineNumber),
    column: toZeroBased(columnNumber),
    message: messageText.trim(),
    severity: severityText.toLowerCase() === 'warning' ? 'warning' : 'error',
  };
}

function stripLogPrefix(value: string): string {
  return value
    .replace(/^\s*\d{4}-\d{2}-\d{2}[ T][^\[]*\[(?:trace|debug|info|warning|error)\]\s*/i, '')
    .replace(/^\s*>\s*/, '');
}

function normalizeMessage(
  message: string,
  fallbackSeverity: ParsedSeverity,
): { severity: ParsedSeverity; message: string; source?: string } {
  const trimmed = message.trim();
  const explicitSeverityMatch = /^(error|warning)\b[:\s-]*(.+)$/i.exec(trimmed);
  if (explicitSeverityMatch) {
    const [, severityText, rest] = explicitSeverityMatch;
    return {
      severity: severityText.toLowerCase() === 'warning' ? 'warning' : 'error',
      message: rest.trim(),
      source: detectSource(rest),
    };
  }

  return {
    severity: /\bwarning\b/i.test(trimmed) && !/\berror\b/i.test(trimmed) ? 'warning' : fallbackSeverity,
    message: trimmed,
    source: detectSource(trimmed),
  };
}

function detectSource(message: string): string | undefined {
  if (/@typescript-eslint\/|eslint/i.test(message)) {
    return 'eslint';
  }

  return undefined;
}

function resolveFilePath(fileCandidate: string, repoRoot?: string): string {
  const normalizedCandidate = fileCandidate.trim();
  if (isWindowsAbsolutePath(normalizedCandidate) || path.isAbsolute(normalizedCandidate)) {
    return path.normalize(normalizedCandidate);
  }

  if (repoRoot) {
    return path.resolve(repoRoot, normalizedCandidate);
  }

  return path.normalize(normalizedCandidate);
}

function isLikelyFilePath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || /\s{2,}/.test(trimmed)) {
    return false;
  }

  if (/^(error|warning|husky|lint-staged|eslint)\b/i.test(trimmed)) {
    return false;
  }

  if (!/\.[a-z0-9_-]+$/i.test(trimmed)) {
    return false;
  }

  return (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    isWindowsAbsolutePath(trimmed) ||
    path.isAbsolute(trimmed) ||
    !trimmed.includes(' ')
  );
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value);
}

function toZeroBased(value: string): number {
  return Math.max(0, Number.parseInt(value, 10) - 1);
}

function dedupeIssues(issues: ParsedCommitError[]): ParsedCommitError[] {
  const seen = new Set<string>();
  const deduped: ParsedCommitError[] = [];

  for (const issue of issues) {
    const key = `${issue.file}::${issue.line}::${issue.column}::${issue.message}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    deduped.push(issue);
  }

  return deduped;
}
