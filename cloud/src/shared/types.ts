// The contract between the worker and the client.

export type Role = "owner" | "editor" | "viewer";
export const ROLES: Role[] = ["owner", "editor", "viewer"];

export interface User {
  id: string;
  name: string;
  role: Role;
}

export interface MeResponse {
  user: User;
}

export interface AuthStatusResponse {
  needsBootstrap: boolean;
}

// What an invite link will do, for the accept-invite screen. `name` is set when the link restores
// an existing user's access instead of creating a user.
export interface InviteInfo {
  role: Role;
  name: string | null;
}

export interface UserSummary extends User {
  createdAt: number;
  passkeys: number;
}

export interface InviteSummary {
  id: number;
  role: Role;
  forUserName: string | null;
  expiresAt: number;
}

export interface Passkey {
  id: string;
  label: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export type WorkState = "pending" | "done" | "failed" | "unsupported";

export interface Status {
  linked: boolean;
  // A full listing of the account (first crawl, or a reset) is under way.
  crawling: boolean;
  // Rows not marked deleted.
  photos: number;
  deleted: number;
  thumbs: Partial<Record<WorkState, number>>;
  meta: Partial<Record<WorkState, number>>;
  faces: Partial<Record<WorkState, number>>;
  lastSyncAt: number | null;
  lastError: string | null;
}

export interface PhotoRow {
  id: number;
  dropboxId: string;
  path: string;
  kind: "photo" | "video";
  size: number;
  // taken_at when known, else the server_modified time. ISO 8601 UTC.
  sortAt: string;
  takenAt: string | null;
  takenSource: string | null;
  width: number | null;
  height: number | null;
  thumbState: WorkState;
  metaState: WorkState;
  faceState: WorkState;
}

export interface PhotosResponse {
  photos: PhotoRow[];
  nextCursor: string | null;
}
