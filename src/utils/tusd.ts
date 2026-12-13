import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import { Config } from '../config/config';

/**
 * tusd's command line. `--max-size` is the service's largest upload
 * (MAX_UPLOAD_SIZE), so tusd itself holds every length to it: a declared
 * Upload-Length, one declared later on a deferred upload, and the bytes a
 * deferred upload may receive before it declares one. No hook runs for the
 * latter two, so this flag is the only place they can be held.
 */
export function tusdArgs(config: Config, appPort: number): string[] {
  const uploadDir = path.resolve(config.uploadDir);
  const maxSize = Number.isFinite(config.maxUploadSize) && config.maxUploadSize > 0 ? Math.floor(config.maxUploadSize) : 0;
  return [
    '--host', '127.0.0.1',
    '--port', config.tusdPort.toString(),
    '--base-path', '/uploads',
    '--behind-proxy',
    '--upload-dir', uploadDir,
    '--hooks-http', `http://127.0.0.1:${appPort}/tusd-hooks`,
    '--hooks-enabled-events', 'pre-create,pre-finish,post-finish',
    '--cors-allow-origin', '.*',
    '--cors-allow-headers', 'X-API-Key,Authorization,Origin,X-Requested-With,Content-Type,Upload-Length,Upload-Offset,Tus-Resumable,Upload-Metadata,Upload-Defer-Length,Upload-Concat,X-HTTP-Method-Override',
    '--cors-expose-headers', 'X-Embed-URL,Retry-After,Upload-Offset,Location,Upload-Length,Tus-Version,Tus-Resumable,Tus-Max-Size,Tus-Extension,Upload-Metadata,Upload-Defer-Length,Upload-Concat',
    '--max-size', String(maxSize),
  ];
}

export function startTusd(config: Config, appPort: number): ChildProcess {
  const binaryPath = path.resolve(config.tusdBinaryPath);
  const uploadDir = path.resolve(config.uploadDir);
  const args = tusdArgs(config, appPort);

  console.log(`Starting tusd on 127.0.0.1:${config.tusdPort} (uploads → ${uploadDir})`);

  const proc = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  proc.stdout?.on('data', (d: Buffer) => {
    d.toString().split('\n').filter(Boolean).forEach(line => console.log(`[tusd] ${line}`));
  });
  proc.stderr?.on('data', (d: Buffer) => {
    d.toString().split('\n').filter(Boolean).forEach(line => console.error(`[tusd] ${line}`));
  });
  proc.on('exit', (code, signal) => {
    if (signal) {
      console.log(`[tusd] terminated by signal ${signal}`);
    } else {
      console.log(`[tusd] exited with code ${code}`);
    }
  });
  proc.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`[tusd] failed to start: ${err.message}`);
    if (err.code === 'ENOENT') {
      console.error(`[tusd] binary not found at: ${binaryPath}`);
      console.error(`[tusd] run: bash scripts/install-tusd.sh`);
    }
  });

  return proc;
}
