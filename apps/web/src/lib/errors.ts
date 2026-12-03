import { BaseError } from "viem";

/** Short, user-facing error text. Never includes request bodies or headers. */
export function errorMessage(error: unknown): string {
  if (error instanceof BaseError) return error.shortMessage || error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}
