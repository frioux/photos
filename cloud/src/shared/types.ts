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

// A photo whose thumbnail or metadata could not be had, for the status screen.
export interface FailedItem {
  id: number;
  path: string;
  stage: "thumbnail" | "metadata";
  error: string;
}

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
  // At most the first 50 failures; the counts above hold the totals.
  failed: FailedItem[];
}

export interface PhotoRow {
  id: number;
  dropboxId: string;
  // Names the content: /thumb/<dropboxId>/<thumbVersion>/sm|lg is immutable for as long as it is the same.
  thumbVersion: string;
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

// Everything about one photo: the row, plus where and when it was taken.
export interface PhotoDetail extends PhotoRow {
  lat: number | null;
  lon: number | null;
  serverModified: string;
  thumbError: string | null;
  metaError: string | null;
}

export interface FolderEntry {
  name: string;
  // Lower-case path, to pass back as `prefix`.
  path: string;
  // Photos and videos anywhere under the folder.
  photos: number;
}

export interface FoldersResponse {
  prefix: string;
  folders: FolderEntry[];
}
