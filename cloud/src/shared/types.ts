// The contract between the worker and the client.

export type Role = "owner" | "editor" | "viewer";
export const ROLES: Role[] = ["owner", "editor", "viewer"];

// The most folders, people and tags one filter may name.
export const MAX_PREFIXES = 8;
export const MAX_PEOPLE = 10;
export const MAX_TAGS = 10;

// Every source a photo's date can come from, in the default order of trust (see worker/capture.ts). A name here is a
// `taken_source` and a `sort` value.
export const DATE_SOURCES = ["media_info", "exif_original", "exif_digitized", "exif_modified", "gps", "filename", "client_modified", "modified"] as const;
export type DateSource = (typeof DATE_SOURCES)[number];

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

// A photo whose thumbnail, metadata, rendering or faces could not be had, for the status screen.
export interface FailedItem {
  id: number;
  path: string;
  stage: "thumbnail" | "metadata" | "render" | "video" | "locate" | "faces" | "embed" | "captions";
  error: string;
}

// The work the runner claims. `reassign` is library-wide; the others are per photo.
export type WorkKind = "render" | "video" | "locate" | "faces" | "embed" | "reassign";

// Photos of one kind of work: ready to be claimed, leased to the runner, waiting for a retry, and failed for good.
export interface QueueDepth {
  ready: number;
  leased: number;
  waiting: number;
  failed: number;
}

// What the runner says about itself (RUNNER.md, `Report`).
export interface RunnerReport {
  kinds: string[];
  models: Record<string, string>;
  working: Record<string, number>;
  rate: Record<string, number>;
  status: string;
}

export interface RunnerStatus {
  // A live socket, or a report within the last 30 seconds when there is none.
  online: boolean;
  seenAt: number | null;
  report: RunnerReport | null;
  // The runner source (RUNNER.md, "Updating itself") the last runner to report was built from, or null when it does
  // not know; the one this Worker carries; whether that runner updates itself; and its last failed update.
  source: string | null;
  wantedSource: string;
  selfUpdate: boolean;
  updateFailed: { source: string; error: string; at: number } | null;
}

// The Pi on the runner's LAN that wakes its machine: whether it holds a socket to the Worker, and whether a wake is
// wanted now (the runner is absent and there is work it could claim).
export interface WakerStatus {
  connected: boolean;
  wanted: boolean;
  reason: string;
}

// The caption stage (Claude Haiku through the Batches API, run by the Worker), its spend and its daily cap.
export interface CaptionStatus {
  // The ANTHROPIC_API_KEY secret is set; when it is not, the stage is off.
  enabled: boolean;
  // Photos (not videos) by caption state.
  counts: Partial<Record<WorkState, number>>;
  // Ready for the next batch, and waiting out a retry wait.
  queued: number;
  waiting: number;
  // Photos in open batches, and how many batches that is.
  inBatch: number;
  batches: number;
  // Answers received, with their tokens (thinking is part of the output), and the average per answer.
  messages: number;
  inputTokens: number;
  outputTokens: number;
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  // An estimate from the list price at the batch discount.
  costUsd: number;
  // The cap on photos sent per UTC day, and how many went today.
  perDay: number;
  today: number;
  capReached: boolean;
  // The last time the API could not be used, until a step works.
  error: string | null;
}

// Throughput of a stage over the last few minutes; null where nothing was measured.
export interface Rate {
  perMinute: number | null;
  dropboxMs: number | null;
  r2Ms: number | null;
}

export interface Status {
  // When the Library object's code was built (ms since the epoch): after a deploy, it must be the new build.
  build: string;
  linked: boolean;
  // A full listing of the account (first crawl, or a reset) is under way.
  crawling: boolean;
  // Rows not marked deleted and not in the bin.
  photos: number;
  deleted: number;
  // Photos a user deleted that are still to be deleted from Dropbox; whether the link has write permission (null:
  // not known, the link is older than the record of it); and why the last delete failed, while any is waiting.
  trash: { pending: number; canDelete: boolean | null; error: string | null };
  thumbs: Partial<Record<WorkState, number>>;
  // Live photos and videos tagged NO_THUMBNAIL, which the lists leave out.
  noThumbnail: number;
  // Every smart tag, as GET /api/smart gives them.
  smart: SmartTag[];
  // Live photos by embedding state.
  embed: Partial<Record<WorkState, number>>;
  meta: Partial<Record<WorkState, number>>;
  // Live photos by where their date came from (`taken_source`); "unknown" is not yet dated.
  dates: Record<string, number>;
  // The owner's order of the date sources (`taken_source` names): the first one a photo has is its date.
  dateOrder: string[];
  faces: Partial<Record<WorkState, number>>;
  lastSyncAt: number | null;
  lastError: string | null;
  // At most the first 50 failures; the counts above hold the totals.
  failed: FailedItem[];
  runner: RunnerStatus;
  waker: WakerStatus;
  queues: Record<WorkKind, QueueDepth>;
  people: { named: number; suggested: number; hidden: number; faces: number; unassigned: number };
  captions: CaptionStatus;
  rates: { thumbs: Rate; meta: Rate };
}

// A smart tag: something a household defines (a name, perhaps a description) and teaches with yes and no marks on photos,
// for the app to suggest more. `yes` and `no` count the marks on live photos and videos, `kept` the examples kept from
// purged photos, `waiting` the marked photos whose embedding is still to be made; `needed` is how many more photos marked
// yes (and embedded) there must be before there is a model; `model` what the one there is was trained on; `suggested` how
// many photos it suggests; `work` what is under way for it.
export interface SmartTag {
  id: number;
  name: string;
  description: string | null;
  yes: number;
  no: number;
  kept: number;
  waiting: number;
  needed: number;
  model: SmartModelStatus | null;
  suggested: number;
  work: SmartWork | null;
}

// GET /api/smart: by name.
export interface SmartTagsResponse {
  smart: SmartTag[];
}

// The examples it learnt from (`background` is the unmarked photos sampled as ordinary ones), and when.
export interface SmartModelStatus {
  yes: number;
  no: number;
  background: number;
  trainedAt: number;
}

// Training is to come, or every embedding is being scored again (`done` of `total`, in one pass shared by the smart tags).
export type SmartWork = { state: "training" } | { state: "scoring"; done: number; total: number };

export interface PhotoRow {
  id: number;
  dropboxId: string;
  // Names the content: /thumb/<dropboxId>/<thumbVersion>/sm|lg is immutable for as long as it is the same.
  thumbVersion: string;
  path: string;
  kind: "photo" | "video";
  size: number;
  // What the list is sorted by: taken_at when known, else the server_modified time (or server_modified, sorted by
  // date added). ISO 8601 UTC.
  sortAt: string;
  takenAt: string | null;
  takenSource: string | null;
  width: number | null;
  height: number | null;
  // Seconds, for a video whose file has been read; null when unknown (always for a photo).
  duration: number | null;
  // /thumb/<dropboxId>/<thumbVersion>/preview is a short muted clip of the video.
  preview: boolean;
  thumbState: WorkState;
  metaState: WorkState;
  faceState: WorkState;
  // In a photo list filtered (itself or by its album) by a smart tag's `likely` or `suggested` view: the smart tags of
  // those views for which this photo is only a suggestion, nobody having answered. Absent when there are none.
  suggestedFor?: number[];
}

// A face on a photo, with its box (0..1 of the image) and who it is.
export interface PhotoFace {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  personId: number | null;
  personName: string | null;
  assignedBy: "auto" | "user" | null;
}

// Where a face is on its photo, as fractions of the photo's width and height.
export interface FaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

// GET /api/faces/boxes?photos=1,2,3: the faces of those photos, by photo id; a photo with none is left out.
export type FaceBoxes = Record<string, FaceBox[]>;

// A photo in the bin: hidden from every list, restorable until `deleteAt` (ms since the epoch), when its file is deleted
// from Dropbox. `trashedBy` is the user's id and `trashedByName` their name (null once the user is gone).
export interface TrashedPhoto extends PhotoRow {
  trashedAt: string;
  trashedBy: string | null;
  trashedByName: string | null;
  deleteAt: number;
  error: string | null;
}

// "  Beach, Golden  Retriever!" -> "beach golden retriever": what a tag keeps of what the model wrote or a person typed.
// Underscores go with the rest of the punctuation, which is what keeps a hidden tag (see hiddenTag) out of anyone's hands.
export const cleanTag = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);

// A tag with an underscore is hidden: it is left out of a photo's tags, the tag list and suggestions, and still works in
// the exact `tag` filter. Neither the model nor a person can write one, so the app's own tags (`album_<id>`) are hidden.
export const hiddenTag = (tag: string): boolean => tag.includes("_");

// The app's own tag on a photo or video no thumbnail could be made of (mostly files that are not valid images). Every
// list leaves these out unless it asks for this tag or for the excluded images.
export const NO_THUMBNAIL = "no_thumbnail";

// Smart tags: at most this many, and the longest name and description.
export const SMART_MAX = 30;
export const SMART_NAME_MAX = 40;
export const SMART_DESCRIPTION_MAX = 500;
// No classifier until this many examples marked yes (`needed` counts down from it).
export const SMART_MIN_YES = 5;

// A person's mark on a photo for a smart tag, an example it learns from: at most one of these hidden tags per smart tag.
// No mark is not "no": nobody has said.
export const smartYesTag = (id: number): string => `smartyes_${id}`;
export const smartNoTag = (id: number): string => `smartno_${id}`;
// The smart tag a mark's tag is for; null for any other tag.
export const smartTagId = (tag: string): number | null => {
  const m = /^smart(?:yes|no)_([1-9]\d*)$/.exec(tag);
  return m ? Number(m[1]) : null;
};
export type SmartMark = "yes" | "no" | null;

// What a list shows of a smart tag (`smart=<id>:<view>`): the photos marked yes (also when only the id is given), those
// marked no, its suggestions (likeliest first), or `likely`, those marked yes and its suggestions together.
export type SmartView = "yes" | "no" | "suggested" | "likely";

// A smart tag as one photo stands to it: the person's mark, and the model's probability when the photo is one of its
// suggestions (null when it is not, or is marked).
export interface PhotoSmartTag {
  id: number;
  name: string;
  mark: SmartMark;
  score: number | null;
}

// A visible tag and how many shown photos have it.
export interface TagCount {
  tag: string;
  photos: number;
}

export interface TagsResponse {
  tags: TagCount[];
}

export interface TrashListResponse {
  photos: TrashedPhoto[];
  nextCursor: string | null;
  total: number;
  canDelete: boolean | null;
  error: string | null;
}

export interface PhotosResponse {
  photos: PhotoRow[];
  nextCursor: string | null;
}

// An area of the map as [west, south, east, north] in degrees (`box=west,south,east,north` in a URL and in the API).
// West greater than east is a box that crosses the 180th meridian.
export type Box = [number, number, number, number];

// One square of the map's grid with photos in it: how many, their mean position, and the newest of them as its picture.
export interface MapCell {
  lat: number;
  lon: number;
  count: number;
  photoId: number;
  dropboxId: string;
  thumbVersion: string;
}

// GET /api/map: the photos a filter keeps that have a position, gathered into the grid of a zoom level. `total` is how
// many photos the cells hold; `truncated` says only the fullest cells are listed. `bounds` is the area all of them are
// in, given only when the request named no box (null when none has a position), so a map can open on it.
export interface MapResponse {
  cells: MapCell[];
  total: number;
  truncated: boolean;
  bounds: Box | null;
}

// Everything about one photo: the row, plus where and when it was taken.
export interface PhotoDetail extends PhotoRow {
  lat: number | null;
  lon: number | null;
  serverModified: string;
  clientModified: string | null;
  // Every source of a date the photo has, by name (media_info, exif_original, ..., modified): camera wall clocks
  // (media_info, the EXIF ones, filename) are not zone-shifted; `exifOffset` is the zone the camera said it was in.
  dates: { sources: Record<string, string | null>; exifOffset: string | null };
  thumbError: string | null;
  metaError: string | null;
  // What the caption stage saw in the photo, and its visible tags (the model's and people's, none removed); null and [] until it has.
  caption: string | null;
  tags: string[];
  // The albums the photo was added to by hand, and those it was hidden from by hand, by name.
  albums: PhotoAlbumRef[];
  hiddenFrom: PhotoAlbumRef[];
  // The smart tags the photo is marked or suggested for, by name.
  smart: PhotoSmartTag[];
  // Whether the album the request named lists the photo (null when it named none, or one that is not there).
  inAlbum: boolean | null;
  faces: PhotoFace[];
}

export interface PhotoAlbumRef {
  id: number;
  name: string;
}

// An album: a name and a stored filter (the lists' query parameters, `to` exclusive). `simple` is one whose filter is its own
// hidden tag, the photos of which are added and removed by hand; any other is live, and takes hand changes too (the photos with
// its hidden tag `album_<id>` join it, those with `suppress_<id>` leave it). `photos` counts the shown ones, and
// the cover is the chosen photo while it is shown and in the album, else the album's oldest (null while it is empty).
export interface Album {
  id: number;
  name: string;
  description: string | null;
  filter: string;
  simple: boolean;
  photos: number;
  coverPhotoId: number | null;
  coverThumb: { dropboxId: string; thumbVersion: string } | null;
}

export interface AlbumsResponse {
  albums: Album[];
}

export interface PersonSummary {
  id: number;
  name: string | null;
  hidden: boolean;
  faces: number;
  // /face/<coverFaceId> is the crop that stands for the person; null while they have no face.
  coverFaceId: number | null;
}

// The faces to offer as a person's picture (GET /api/people/<id>/pictures), best first, and the one now.
export interface PersonPictures {
  cover: FaceRef | null;
  faces: FaceRef[];
  // The faces are the runner's choice of typical ones; false: only the sharpest, because it has not sent any yet.
  fromRunner: boolean;
}

export interface PeopleResponse {
  // Named people (by name), then unnamed ones by size.
  people: PersonSummary[];
  // More unnamed people exist than were listed.
  truncated: boolean;
}

// A person with two or more faces in many photos, so probably more than one person (GET /api/people/mixed).
export interface MixedPerson {
  person: PersonSummary;
  // Photos in which the person has two or more faces, and all their photos.
  twice: number;
  photos: number;
}

// What taking a person apart did (POST /api/people/:id/rebuild): faces sent back to be placed again, faces that stay
// (those a user placed, or the one seed face of a named person), and whether the person is gone (an unnamed one with no
// face left). `entries` are the log entries to Undo with (none when no face was sent back).
export interface RebuildResult {
  released: number;
  kept: number;
  gone: boolean;
  entries: number[];
}

// The same for many people (POST /api/people/rebuild): the people rebuilt, and how many of them are gone.
export interface BulkRebuildResult {
  people: number;
  released: number;
  kept: number;
  gone: number;
  entries: number[];
}

// POST /api/people/:id/merge: the person everyone went into, and the log entries (one per source) to Undo with.
export interface MergeResult {
  person: PersonSummary;
  entries: number[];
}

// One face in a list of faces (GET /api/faces).
export interface PersonFace {
  id: number;
  photoId: number;
  // Whose it is; null while nobody's.
  personId: number | null;
  assignedBy: "auto" | "user" | null;
  // Similarity at which the runner assigned it; null for a user's choice.
  score: number | null;
}

// GET /api/faces: the faces on the photos a filter keeps, in the photos' order (newest first), then by face id.
// It takes every filter /api/photos takes. With `person` only that person's faces are listed, else with `people`
// only theirs, else every face.
export interface FacesResponse {
  faces: PersonFace[];
  // The photos this page's faces are on, each once, in order. A photo's faces may straddle two pages, and then
  // both pages carry it.
  photos: PhotoRow[];
  nextCursor: string | null;
}

// A face to show as a crop (/face/<id>), and the photo it is on.
export interface FaceRef {
  id: number;
  photoId: number;
}

// Another person who looks like the one asked about (GET /api/people/<id>/similar), most alike first.
export interface SimilarPerson {
  person: PersonSummary;
  // Cosine similarity of the two people, 0 to 1.
  score: number;
  // The faces that show the match: a few of the asked-about person's, and a few of the other's.
  mine: FaceRef[];
  theirs: FaceRef[];
}

// A pair the runner thinks are one person (GET /api/merge-suggestions); `a` is the lower id.
export interface MergeSuggestion {
  a: PersonSummary;
  b: PersonSummary;
  score: number;
  facesA: FaceRef[];
  facesB: FaceRef[];
}

// A change to people that can be undone (GET /api/changes): a merge the runner made, a merge a user made, or a rebuild.
export interface Change {
  id: number;
  kind: "auto_merge" | "merge" | "rebuild";
  at: number;
  // Faces moved (merges) or sent back to be sorted (rebuilds).
  faces: number;
  // The runner's score for an automatic merge.
  score: number | null;
  // The person the faces joined (merges) or came out of (rebuilds); null when they no longer exist.
  person: PersonSummary | null;
  // The name of the person who was merged away, or of the one rebuilt (null: unnamed).
  name: string | null;
  // A few of the faces, for showing: of those moved, the ones still in the person; of those sent back, any that are live.
  moved: FaceRef[];
}

export interface FaceCorrectionResult {
  changed: number;
  person: PersonSummary | null;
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
  // Photos and videos anywhere under `prefix` itself (the whole library at the root).
  photos: number;
  folders: FolderEntry[];
  // Present when the list was cut at the limit.
  truncated?: boolean;
}

// A folder whose photos stay indexed but are left out of every list and search unless a request asks for them
// (`excluded=1`). Not the exclude prefixes of the sync, whose photos are not indexed at all.
export interface SearchExclude {
  // Lower-case path.
  path: string;
  // Photos and videos under it.
  photos: number;
}

export interface SearchExcludesResponse {
  excludes: SearchExclude[];
  // Photos and videos under any of them, each counted once.
  photos: number;
}

// ---- the runner's RPC (RUNNER.md) ----
export type RpcErrorCode = "invalid" | "not_found" | "conflict" | "unavailable" | "internal";

export type RpcResponse = { result: unknown } | { error: { code: RpcErrorCode; message: string } };

// ---- TV slideshows (see worker/tv.ts) ----

// What a TV reports it is showing: the source it picked, the seed of the schedule and the seconds per photo.
export interface TvDeviceState {
  sourceId: string;
  sourceName: string;
  seed: string;
  intervalSec: number;
  updatedAt: number;
}

export interface TvDevice {
  id: string;
  name: string;
  // Who approved it.
  userName: string;
  createdAt: number;
  lastSeenAt: number | null;
  state: TvDeviceState | null;
}

// Something a slideshow can be made of: "all", or "folder:<lower-case path>".
export interface TvSource {
  id: string;
  name: string;
  // Whether `GET /api/tv/sources?parent=<id>` has anything to list.
  children: boolean;
}

export interface TvPhoto {
  // The photo id, as a decimal string.
  id: string;
  // The path of the large thumbnail.
  thumb: string;
  takenAt: string | null;
}

export interface TvPhotosResponse {
  photos: TvPhoto[];
  nextCursor: string | null;
}
