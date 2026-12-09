/**
 * Local image files for the opt-in image upload.
 *
 * The agent names an image by its file name in the one directory configured
 * with --allow-image-upload. Paths are refused, and the file is opened without
 * following a symlink, so no path the agent controls is ever walked. A file
 * with more than one hard link is refused, since its other link may be
 * outside. This keeps an agent from uploading other host files, even one that
 * can write into the directory, for example from a container it shares with
 * the host. On Linux the directory is held open from startup and files are
 * looked up through that descriptor, so this holds even against an agent that
 * can replace the directory itself. A directory replaced since then is
 * refused until a restart. Outside Linux or without /proc this does not hold,
 * a documented limitation.
 * The file must also be a regular file with a supported image extension,
 * start with the matching file signature, and stay within the size limit.
 */

import {
  closeSync,
  constants,
  openSync,
  readlinkSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";

/** Largest image accepted, matching the limit the gh CLI applies. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

interface ImageType {
  contentType: string;
  extensions: string[];
  hasSignature: (data: Buffer) => boolean;
}

const startsWith = (data: Buffer, signature: string, offset = 0) =>
  data.subarray(offset, offset + signature.length).equals(Buffer.from(signature, "latin1"));

const IMAGE_TYPES: ImageType[] = [
  {
    contentType: "image/png",
    extensions: [".png"],
    hasSignature: (data) => startsWith(data, "\x89PNG\r\n\x1a\n"),
  },
  {
    contentType: "image/jpeg",
    extensions: [".jpg", ".jpeg"],
    hasSignature: (data) => startsWith(data, "\xff\xd8\xff"),
  },
  {
    contentType: "image/gif",
    extensions: [".gif"],
    hasSignature: (data) => startsWith(data, "GIF87a") || startsWith(data, "GIF89a"),
  },
  {
    contentType: "image/webp",
    extensions: [".webp"],
    hasSignature: (data) => startsWith(data, "RIFF") && startsWith(data, "WEBP", 8),
  },
];

/** Supported file extensions, for messages and tool descriptions. */
export const IMAGE_EXTENSIONS = IMAGE_TYPES.flatMap((type) => type.extensions);

export interface ImageFile {
  /** File name of the resolved file, sent as the asset name. */
  name: string;
  contentType: string;
  data: Buffer;
}

/** Thrown for a file the server refuses to read or upload. */
export class ImageFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageFileError";
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Reads up to `limit` bytes, fewer if the file ends before. */
async function readAtMost(handle: FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit);
  let length = 0;
  while (length < limit) {
    const { bytesRead } = await handle.read(buffer, length, limit - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

// Not defined on Windows, where the check after opening catches a symlink.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** The image directory, as opened by `openImageDirectory` when the server starts. */
export interface ImageDirectory {
  /** Real path of the directory. */
  path: string;
  /**
   * Descriptor of the directory, on Linux only. Files are then looked up
   * through `/proc/self/fd`, which reaches the directory that was opened, not
   * whatever its path names by now. Node has no `openat` for this.
   */
  fd?: number;
}

/**
 * Opens the image directory once, when the server starts, for `readImageFile`.
 * Resolved natively like the `realpath` of `fs/promises` that `readImageFile`
 * compares it with when it looks files up by path. The JS `realpathSync` keeps
 * the given case, the native one returns the case on disk, so mixing them
 * would refuse every upload on a case-insensitive file system.
 */
export function openImageDirectory(directory: string): ImageDirectory {
  const real = realpathSync.native(directory);
  if (process.platform !== "linux") return { path: real };
  const fd = openSync(real, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (readlinkSync(`/proc/self/fd/${fd}`) === real) return { path: real, fd };
  } catch {
    // No /proc, for example in a minimal container.
  }
  closeSync(fd);
  console.error(
    `Warning: /proc/self/fd is not usable, so images are looked up by path. ` +
      `An agent that can replace ${real} itself can race the checks.`,
  );
  return { path: real };
}

/** Where files of the directory are looked up. */
function lookupBase(directory: ImageDirectory): string {
  return directory.fd === undefined ? directory.path : `/proc/self/fd/${directory.fd}`;
}

/**
 * Whether the path of `directory` still names it, so it was not moved or
 * replaced. A directory recreated at the path is not reopened, since an agent
 * that can write the parent could rename a sibling directory into place.
 */
async function isInPlace(directory: ImageDirectory): Promise<boolean> {
  if (directory.fd === undefined) {
    return (await realpath(directory.path).catch(() => null)) === directory.path;
  }
  const [opened, current] = await Promise.all([
    stat(lookupBase(directory), { bigint: true }),
    stat(directory.path, { bigint: true }).catch(() => null),
  ]);
  return current !== null && current.dev === opened.dev && current.ino === opened.ino;
}

/**
 * Whether the opened file is still the entry `entryPath`, compared by device
 * and inode. Holds against any swap inside the directory. Without a directory
 * descriptor, it only narrows the race for an agent that can replace the
 * directory itself.
 */
async function isOpenedEntry(
  opened: BigIntStats,
  directory: ImageDirectory,
  entryPath: string,
): Promise<boolean> {
  if (!(await isInPlace(directory))) return false;
  const current = await lstat(entryPath, { bigint: true }).catch(() => null);
  return (
    current !== null && current.isFile() && current.dev === opened.dev && current.ino === opened.ino
  );
}

/** Reads the image `file`, a bare file name, from `directory`. */
export async function readImageFile(directory: ImageDirectory, file: string): Promise<ImageFile> {
  if (file === "" || file === "." || file === ".." || /[/\\\0]/.test(file)) {
    throw new ImageFileError(
      `${file} is not a file name. Pass only the name of an image in the image directory, ` +
        "e.g. shot.png.",
    );
  }

  const type = IMAGE_TYPES.find((entry) =>
    entry.extensions.includes(path.extname(file).toLowerCase()),
  );
  if (!type) {
    throw new ImageFileError(
      `${file} is not a supported image (supported: ${IMAGE_EXTENSIONS.join(", ")}).`,
    );
  }

  // Many MCP clients do not show tool errors, so the agent has to pass this on.
  const moved = () =>
    new ImageFileError(
      `The image directory ${directory.path} was moved or replaced since the server started. ` +
        "Ask the user to check it and restart the server.",
    );
  if (!(await isInPlace(directory))) throw moved();

  const entryPath = path.join(lookupBase(directory), file);
  const missing = () => new ImageFileError(`${file} does not exist in the image directory.`);
  const symlink = () => new ImageFileError(`${file} is a symlink. Symlinks are not followed.`);
  const notRegular = () => new ImageFileError(`${file} is not a regular file.`);
  // Looked up by path, a directory swapped for a symlink after the check above
  // makes the answers up to the check of the opened file describe a file
  // elsewhere. Checking the directory again before answering narrows that
  // race but cannot close it.
  const refuse = async (error: unknown): Promise<unknown> =>
    (await isInPlace(directory)) ? error : moved();

  // Checked before opening, so a named pipe or a device is never opened.
  const entry = await lstat(entryPath).catch(async (error: unknown) => {
    throw await refuse(isMissing(error) ? missing() : error);
  });
  if (entry.isSymbolicLink()) throw await refuse(symlink());
  if (!entry.isFile()) throw await refuse(notRegular());

  // O_NOFOLLOW refuses a symlink swapped in since, and O_NONBLOCK keeps a
  // swapped in pipe from blocking.
  const handle = await open(entryPath, OPEN_FLAGS).catch(async (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    throw await refuse(code === "ELOOP" ? symlink() : isMissing(error) ? missing() : error);
  });
  let data: Buffer;
  try {
    const info = await handle.stat({ bigint: true });
    // Before anything else, so a file swapped in reveals nothing about itself.
    if (!(await isOpenedEntry(info, directory, entryPath))) {
      throw await refuse(new ImageFileError(`${file} changed while it was opened.`));
    }
    if (!info.isFile()) throw notRegular();
    // An agent can hard link a file from elsewhere into the directory, and
    // that link cannot be told from the original. Only a single link is sure
    // to be the file's one name.
    if (info.nlink > 1n) {
      throw new ImageFileError(
        `${file} has more than one hard link. Copy it into the image directory instead.`,
      );
    }
    if (info.size > BigInt(MAX_IMAGE_BYTES)) {
      throw new ImageFileError(`${file} exceeds the ${formatImageSize(MAX_IMAGE_BYTES)} limit.`);
    }
    if (info.size === 0n) {
      throw new ImageFileError(`${file} is empty.`);
    }
    // One byte more than the stat reported, to notice a file that grew since.
    // A file still being written would otherwise upload as a broken image.
    const size = Number(info.size);
    data = await readAtMost(handle, size + 1);
    if (data.length !== size) {
      throw new ImageFileError(`${file} changed while it was read.`);
    }
  } finally {
    await handle.close();
  }

  if (!type.hasSignature(data)) {
    throw new ImageFileError(`${file} is not a valid ${type.contentType} file.`);
  }

  return { name: file, contentType: type.contentType, data };
}

/** A file size as text, e.g. "512 KB" or "8.4 MB". */
export function formatImageSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${Number((bytes / 1024 / 1024).toFixed(1))} MB`;
}

/**
 * Markdown that embeds an uploaded image. Alt text that could close the image
 * syntax early is escaped, and line breaks become spaces.
 */
export function imageMarkdown(alt: string, url: string): string {
  const escaped = alt.replace(/[\\[\]]/g, "\\$&").replace(/[\r\n]+/g, " ");
  return `![${escaped}](${url})`;
}

/** Default alt text: the file name without its extension. */
export function defaultImageAlt(name: string): string {
  return path.parse(name).name;
}
