import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PlatformPath } from 'node:path';

export declare const TYPES: Record<string, [string, boolean]>;
export declare function typeFor(file: string): [string, boolean] | null;
export declare function resolveInside(root: string, urlPath: string, opts?: { path?: PlatformPath; allowHidden?: boolean }): string | null;
export declare function isInside(root: string, file: string, p?: PlatformPath): boolean;
export declare function checkOpenPath(file: unknown): string | null;
export declare function pickFileArg(args: unknown, cwd?: string): string | null;
export declare class AssetServer {
  port: number;
  start(): Promise<number>;
  close(): Promise<void>;
  register(folder: string): string;
  revoke(token: string): void;
  urlFor(token: string, fileName: string): string;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}
