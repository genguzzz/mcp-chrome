import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import fetch from 'node-fetch';

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60 * 1000;

/**
 * File handler for managing file uploads through the native messaging host
 */
export class FileHandler {
  private tempDir: string;

  constructor() {
    // Create a temp directory for file operations
    this.tempDir = path.join(os.tmpdir(), 'chrome-mcp-uploads');
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  /**
   * Handle file preparation request from the extension
   */
  async handleFileRequest(request: any): Promise<any> {
    const { action, fileUrl, base64Data, fileName, filePath, traceFilePath, insightName } = request;

    try {
      switch (action) {
        case 'prepareFile':
          if (fileUrl) {
            return await this.downloadFile(fileUrl, fileName);
          } else if (base64Data) {
            return await this.saveBase64File(base64Data, fileName);
          } else if (filePath) {
            return await this.verifyFile(filePath);
          }
          break;

        case 'readBase64File': {
          if (!filePath) return { success: false, error: 'filePath is required' };
          return await this.readBase64File(filePath);
        }

        case 'cleanupFile':
          return await this.cleanupFile(filePath);

        case 'writeTextFile':
          return await this.writeTextFile(request.content, fileName);

        case 'analyzeTrace': {
          const targetPath = traceFilePath || filePath;
          if (!targetPath) {
            return { success: false, error: 'traceFilePath is required' };
          }
          try {
            // With tsconfig moduleResolution=NodeNext, relative ESM imports need explicit .js extension
            const { analyzeTraceFile } = await import('./trace-analyzer.js');
            const res = await analyzeTraceFile(targetPath, insightName);
            return { success: true, ...res };
          } catch (e: any) {
            return { success: false, error: e?.message || String(e) };
          }
        }

        default:
          return {
            success: false,
            error: `Unknown file action: ${action}`,
          };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Download a file from URL and save to temp directory
   */
  private async downloadFile(fileUrl: string, fileName?: string): Promise<any> {
    try {
      // fileUrl comes from MCP tool args (i.e. from the LLM): only http(s)
      let protocol: string;
      try {
        protocol = new URL(fileUrl).protocol;
      } catch {
        throw new Error(`Invalid URL: ${fileUrl}`);
      }
      if (protocol !== 'http:' && protocol !== 'https:') {
        throw new Error(`Unsupported URL scheme: ${protocol}`);
      }

      const response = await fetch(fileUrl, {
        size: MAX_DOWNLOAD_BYTES,
        timeout: DOWNLOAD_TIMEOUT_MS,
      });
      if (!response.ok) {
        throw new Error(`Failed to download file: ${response.statusText}`);
      }

      // Generate filename if not provided
      const finalFileName = this.sanitizeFileName(fileName) || this.generateFileName(fileUrl);
      const filePath = this.resolveInTempDir(finalFileName);

      // Get the file buffer
      const buffer = await response.buffer();

      // Save to file
      fs.writeFileSync(filePath, buffer);

      return {
        success: true,
        filePath: filePath,
        fileName: finalFileName,
        size: buffer.length,
      };
    } catch (error) {
      throw new Error(`Failed to download file from URL: ${error}`);
    }
  }

  /**
   * Save base64 data as a file
   */
  private async saveBase64File(base64Data: string, fileName?: string): Promise<any> {
    try {
      // Remove data URL prefix if present
      const base64Content = base64Data.replace(/^data:.*?;base64,/, '');

      // Convert base64 to buffer
      const buffer = Buffer.from(base64Content, 'base64');

      // Generate filename if not provided
      const finalFileName = this.sanitizeFileName(fileName) || `upload-${Date.now()}.bin`;
      const filePath = this.resolveInTempDir(finalFileName);

      // Save to file
      fs.writeFileSync(filePath, buffer);

      return {
        success: true,
        filePath: filePath,
        fileName: finalFileName,
        size: buffer.length,
      };
    } catch (error) {
      throw new Error(`Failed to save base64 file: ${error}`);
    }
  }

  /**
   * Verify that a file exists and is accessible
   */
  private async verifyFile(filePath: string): Promise<any> {
    try {
      // Check if file exists
      if (!fs.existsSync(filePath)) {
        throw new Error(`File does not exist: ${filePath}`);
      }

      // Get file stats
      const stats = fs.statSync(filePath);

      // Check if it's actually a file
      if (!stats.isFile()) {
        throw new Error(`Path is not a file: ${filePath}`);
      }

      // Check if file is readable
      fs.accessSync(filePath, fs.constants.R_OK);

      return {
        success: true,
        filePath: filePath,
        fileName: path.basename(filePath),
        size: stats.size,
      };
    } catch (error) {
      throw new Error(`Failed to verify file: ${error}`);
    }
  }

  /**
   * Read file content and return as base64 string
   */
  private async readBase64File(filePath: string): Promise<any> {
    try {
      // Not used by the extension; keep it from being an arbitrary-file-read primitive
      if (!this.isInsideTempDir(filePath)) {
        throw new Error('Can only read files in temp directory');
      }
      if (!fs.existsSync(filePath)) {
        throw new Error(`File does not exist: ${filePath}`);
      }
      const stats = fs.statSync(filePath);
      if (!stats.isFile()) {
        throw new Error(`Path is not a file: ${filePath}`);
      }
      const buf = fs.readFileSync(filePath);
      const base64 = buf.toString('base64');
      return {
        success: true,
        filePath,
        fileName: path.basename(filePath),
        size: stats.size,
        base64Data: base64,
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Write text (e.g. a HAR export) under ~/Downloads. `fileName` may contain sub-directories;
   * every segment is sanitized and the result must stay inside ~/Downloads.
   * Used instead of chrome.downloads because some Chromium browsers (Arc) cancel
   * extension-initiated data: URL downloads.
   */
  private async writeTextFile(content: unknown, fileName?: string): Promise<any> {
    if (typeof content !== 'string') return { success: false, error: 'content must be a string' };
    const base = path.join(os.homedir(), 'Downloads');
    const segments = String(fileName || '')
      .replace(/\\/g, '/')
      .split('/')
      .filter((seg) => seg && seg !== '.' && seg !== '..')
      // eslint-disable-next-line no-control-regex
      .map((seg) => seg.replace(/[<>:"|?*\u0000-\u001f]/g, '_'));
    if (segments.length === 0) segments.push(`mcp-export-${Date.now()}.txt`);
    let target = path.resolve(base, ...segments);
    if (!target.startsWith(base + path.sep)) {
      return { success: false, error: 'fileName escapes the Downloads directory' };
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    // Never overwrite: name.har -> name (1).har ...
    const ext = path.extname(target);
    const stem = target.slice(0, target.length - ext.length);
    for (let i = 1; fs.existsSync(target); i++) target = `${stem} (${i})${ext}`;
    await fs.promises.writeFile(target, content, { encoding: 'utf8', flag: 'wx' });
    return { success: true, filePath: target, bytes: Buffer.byteLength(content) };
  }

  /**
   * Clean up a temporary file
   */
  private async cleanupFile(filePath: string): Promise<any> {
    try {
      // Only allow cleanup of files in our temp directory
      if (!filePath || !this.isInsideTempDir(filePath)) {
        return {
          success: false,
          error: 'Can only cleanup files in temp directory',
        };
      }

      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }

      return {
        success: true,
        message: 'File cleaned up successfully',
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to cleanup file: ${error}`,
      };
    }
  }

  /**
   * Reduce a caller-supplied file name to a single path segment, so names like
   * `../../.zshrc` or `/etc/x` can't write outside the temp dir (upstream #389 / #401).
   * Returns '' when nothing usable is left.
   */
  private sanitizeFileName(fileName?: string): string {
    if (!fileName) return '';
    const base = path.basename(String(fileName).replace(/\\/g, '/'));
    return base === '.' || base === '..' ? '' : base;
  }

  /** Resolved containment check (a plain startsWith also accepts `<tempDir>-evil/...`). */
  private isInsideTempDir(filePath: string): boolean {
    const rel = path.relative(this.tempDir, path.resolve(this.tempDir, filePath));
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  }

  private resolveInTempDir(fileName: string): string {
    const filePath = path.join(this.tempDir, fileName);
    if (!this.isInsideTempDir(filePath)) {
      throw new Error(`Invalid file name: ${fileName}`);
    }
    return filePath;
  }

  /**
   * Generate a filename from URL or create a unique one
   */
  private generateFileName(url?: string): string {
    if (url) {
      try {
        const urlObj = new URL(url);
        const pathname = urlObj.pathname;
        const basename = path.basename(pathname);
        if (basename && basename !== '/') {
          // Add random suffix to avoid collisions
          const ext = path.extname(basename);
          const name = path.basename(basename, ext);
          const randomSuffix = crypto.randomBytes(4).toString('hex');
          return `${name}-${randomSuffix}${ext}`;
        }
      } catch {
        // Invalid URL, fall through to generate random name
      }
    }

    // Generate random filename
    return `upload-${crypto.randomBytes(8).toString('hex')}.bin`;
  }

  /**
   * Clean up old temporary files (older than 1 hour)
   */
  cleanupOldFiles(): void {
    try {
      const now = Date.now();
      const oneHour = 60 * 60 * 1000;

      const files = fs.readdirSync(this.tempDir);
      for (const file of files) {
        const filePath = path.join(this.tempDir, file);
        const stats = fs.statSync(filePath);
        if (now - stats.mtimeMs > oneHour) {
          fs.unlinkSync(filePath);
          // Use stderr to avoid polluting stdout (Native Messaging protocol)
          console.error(`Cleaned up old temp file: ${file}`);
        }
      }
    } catch (error) {
      console.error('Error cleaning up old files:', error);
    }
  }
}

export default new FileHandler();
