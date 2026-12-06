import type { RpcErrorCode } from "../shared/types";

// What the runner's calls throw; `Library.runnerCall` turns it into `{error: {code, message}}`.
export class RpcError extends Error {
  constructor(public code: RpcErrorCode, message: string) {
    super(message);
  }
}

export const invalid = (message: string) => new RpcError("invalid", message);

export type Args = Record<string, unknown>;

export function obj(v: unknown, name: string): Args {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw invalid(`${name}: expected an object`);
  return v as Args;
}

export function int(v: unknown, name: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw invalid(`${name}: expected an integer from ${min} to ${max}`);
  return v;
}

export function str(v: unknown, name: string, max = 300): string {
  if (typeof v !== "string" || !v || v.length > max) throw invalid(`${name}: expected a non-empty string of at most ${max} characters`);
  return v;
}

export function num(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw invalid(`${name}: expected a number from ${min} to ${max}`);
  return v;
}

export function list(v: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(v) || v.length > max) throw invalid(`${name}: expected an array of at most ${max}`);
  return v;
}

export const optional = <T>(v: unknown, f: (v: unknown) => T): T | null => (v === undefined || v === null ? null : f(v));
