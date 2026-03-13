import { spawn } from 'node:child_process';

export interface GitCommitRunOptions {
  readonly gitPath: string;
  readonly repoRoot: string;
  readonly message: string;
  readonly allTracked?: boolean;
}

export interface GitCommitRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly combinedOutput: string;
}

export async function runGitCommit(options: GitCommitRunOptions): Promise<GitCommitRunResult> {
  const args = ['-C', options.repoRoot, 'commit', '--file', '-'];
  if (options.allTracked) {
    args.splice(3, 0, '--all');
  }

  return new Promise<GitCommitRunResult>((resolve, reject) => {
    const child = spawn(options.gitPath, args, {
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
      },
      stdio: 'pipe',
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      reject(error);
    });
    child.on('close', (code) => {
      const combinedOutput = [stdout, stderr].filter(Boolean).join('\n').trim();
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        combinedOutput,
      });
    });

    child.stdin.write(options.message);
    child.stdin.end();
  });
}
