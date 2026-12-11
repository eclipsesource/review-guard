import { execFileSync } from "node:child_process";
import { closeSync, realpathSync } from "node:fs";
import {
  appendFile,
  link,
  mkdtemp,
  mkdir,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ImageFileError,
  MAX_IMAGE_BYTES,
  defaultImageAlt,
  formatImageSize,
  imageMarkdown,
  openImageDirectory,
  readImageFile,
  type ImageDirectory,
} from "../src/images.js";

/** Lets a test act between the steps of readImageFile, where a swap races its checks. */
const fsHooks = vi.hoisted(() => ({
  /** Run once, around the next lstat. */
  beforeLstat: undefined as (() => Promise<void>) | undefined,
  afterLstat: undefined as (() => Promise<void>) | undefined,
  beforeOpen: undefined as (() => Promise<void>) | undefined,
  afterOpen: undefined as (() => Promise<void>) | undefined,
  afterStat: undefined as (() => Promise<void>) | undefined,
  /** Hides /proc/self/fd, as on systems without /proc. */
  hideProc: false,
  /** Drops O_NOFOLLOW, as on Windows, to test the check after opening. */
  ignoreNoFollow: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readlinkSync: ((file: string) => {
      if (fsHooks.hideProc && file.startsWith("/proc/")) {
        throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
      }
      return actual.readlinkSync(file);
    }) as typeof actual.readlinkSync,
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { constants } = await import("node:fs");
  return {
    ...actual,
    lstat: (async (file: string, options?: { bigint?: boolean }) => {
      const { beforeLstat, afterLstat } = fsHooks;
      Object.assign(fsHooks, { beforeLstat: undefined, afterLstat: undefined });
      await beforeLstat?.();
      try {
        return await actual.lstat(file, options as { bigint: true });
      } finally {
        await afterLstat?.();
      }
    }) as typeof actual.lstat,
    open: async (file: string, flags: number) => {
      await fsHooks.beforeOpen?.();
      const handle = await actual.open(
        file,
        fsHooks.ignoreNoFollow ? flags & ~(constants.O_NOFOLLOW ?? 0) : flags,
      );
      await fsHooks.afterOpen?.();
      const stat = handle.stat.bind(handle);
      handle.stat = (async (options?: { bigint?: boolean }) => {
        const info = await stat(options as { bigint: true });
        await fsHooks.afterStat?.();
        return info;
      }) as typeof handle.stat;
      return handle;
    },
  };
});

/** PNG signature followed by filler, enough for the signature check. */
const PNG_BYTES = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.from("fake image data"),
]);

let base: string;
let dir: string;
let images: ImageDirectory;

const movedMessage = () =>
  `The image directory ${dir} was moved or replaced since the server started. ` +
  "Ask the user to check it and restart the server.";

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "review-guard-images-")));
  dir = path.join(base, "uploads");
  await mkdir(dir);
  images = openImageDirectory(dir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (images.fd !== undefined) closeSync(images.fd);
  Object.assign(fsHooks, {
    beforeLstat: undefined,
    afterLstat: undefined,
    beforeOpen: undefined,
    afterOpen: undefined,
    afterStat: undefined,
    hideProc: false,
    ignoreNoFollow: false,
  });
  await rm(base, { recursive: true, force: true });
});

describe("openImageDirectory", () => {
  // Only case-insensitive file systems tell the two implementations apart, so
  // this pins the one the check in readImageFile relies on.
  it("resolves natively, as readImageFile checks the directory", async () => {
    const native = vi.spyOn(realpathSync, "native");
    const link = path.join(base, "link");
    await symlink(dir, link);
    await writeFile(path.join(dir, "login.png"), PNG_BYTES);

    const opened = openImageDirectory(link);
    try {
      expect(native).toHaveBeenCalledWith(link);
      expect(opened.path).toBe(dir);
      await expect(readImageFile(opened, "login.png")).resolves.toMatchObject({
        data: PNG_BYTES,
      });
    } finally {
      if (opened.fd !== undefined) closeSync(opened.fd);
    }
  });

  it.runIf(process.platform === "linux")("holds the directory open on Linux", () => {
    expect(images.fd).toBeTypeOf("number");
  });

  it("looks files up by path without /proc, with a warning", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fsHooks.hideProc = true;
    expect(openImageDirectory(dir)).toEqual({ path: dir });
    if (process.platform === "linux") {
      expect(warn).toHaveBeenCalledWith(
        "Warning: /proc/self/fd is not usable, so images are looked up by path. " +
          `An agent that can replace ${dir} itself can race the checks.`,
      );
    }
  });
});

describe("readImageFile", () => {
  it("reads an image by its file name", async () => {
    await writeFile(path.join(dir, "login.png"), PNG_BYTES);
    await expect(readImageFile(images, "login.png")).resolves.toEqual({
      name: "login.png",
      contentType: "image/png",
      data: PNG_BYTES,
    });
  });

  it.each([
    ["image/jpeg", "shot.jpg", Buffer.from("ffd8ffe000104a464946", "hex")],
    ["image/jpeg", "shot.JPEG", Buffer.from("ffd8ffe000104a464946", "hex")],
    ["image/gif", "shot.gif", Buffer.from("GIF89a....")],
    ["image/gif", "shot.gif", Buffer.from("GIF87a....")],
    ["image/webp", "shot.webp", Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "latin1")],
  ])("detects %s from %s", async (contentType, name, data) => {
    await writeFile(path.join(dir, name), data);
    expect((await readImageFile(images, name)).contentType).toBe(contentType);
  });

  it("accepts a file whose name starts with two dots", async () => {
    await writeFile(path.join(dir, "..shot.png"), PNG_BYTES);
    await expect(readImageFile(images, "..shot.png")).resolves.toMatchObject({
      name: "..shot.png",
    });
  });

  it.each([
    "shots/login.png",
    "../outside.png",
    "/etc/hostname",
    "shots\\login.png",
    ".",
    "..",
    "",
    "login\0.png",
  ])("refuses %j, which is not a file name", async (file) => {
    await mkdir(path.join(dir, "shots"));
    await writeFile(path.join(dir, "shots", "login.png"), PNG_BYTES);
    await writeFile(path.join(base, "outside.png"), PNG_BYTES);
    await expect(readImageFile(images, file)).rejects.toThrow(
      `${file} is not a file name. Pass only the name of an image in the image directory, e.g. shot.png.`,
    );
  });

  it("refuses an absolute path even inside the directory", async () => {
    await writeFile(path.join(dir, "login.png"), PNG_BYTES);
    await expect(readImageFile(images, path.join(dir, "login.png"))).rejects.toThrow(
      /is not a file name/,
    );
  });

  it("refuses a symlink, even to a file in the directory", async () => {
    await writeFile(path.join(dir, "login.png"), PNG_BYTES);
    await symlink(path.join(dir, "login.png"), path.join(dir, "alias.png"));
    await expect(readImageFile(images, "alias.png")).rejects.toThrow(
      "alias.png is a symlink. Symlinks are not followed.",
    );
  });

  it("answers alike for symlinks to existing and missing files elsewhere", async () => {
    await writeFile(path.join(base, "exists.png"), PNG_BYTES);
    await symlink(path.join(base, "exists.png"), path.join(dir, "a.png"));
    await symlink(path.join(base, "missing.png"), path.join(dir, "b.png"));
    await symlink(base, path.join(dir, "c.png"));
    for (const file of ["a.png", "b.png", "c.png"]) {
      await expect(readImageFile(images, file)).rejects.toThrow(`${file} is a symlink.`);
    }
  });

  it("refuses a missing file", async () => {
    await expect(readImageFile(images, "missing.png")).rejects.toThrow(
      "missing.png does not exist in the image directory.",
    );
  });

  it("refuses everything once the directory is gone", async () => {
    await rm(dir, { recursive: true });
    await expect(readImageFile(images, "a.png")).rejects.toThrow(movedMessage());
  });

  describe("with a directory recreated at its path", () => {
    beforeEach(async () => {
      await rm(dir, { recursive: true });
      await mkdir(dir);
      await writeFile(path.join(dir, "shot.png"), PNG_BYTES);
    });

    // Reopening would accept any directory renamed into its place.
    it.runIf(process.platform === "linux")("refuses it until a restart on Linux", async () => {
      await expect(readImageFile(images, "shot.png")).rejects.toThrow(movedMessage());
      const restarted = openImageDirectory(dir);
      try {
        await expect(readImageFile(restarted, "shot.png")).resolves.toMatchObject({
          data: PNG_BYTES,
        });
      } finally {
        if (restarted.fd !== undefined) closeSync(restarted.fd);
      }
    });

    it("reads from it when looking files up by path", async () => {
      await expect(readImageFile({ path: dir }, "shot.png")).resolves.toMatchObject({
        data: PNG_BYTES,
      });
    });
  });

  it.each(["notes.txt", "drawing.svg", "clip.mp4", "noextension"])(
    "refuses the unsupported file %s",
    async (name) => {
      await writeFile(path.join(dir, name), PNG_BYTES);
      await expect(readImageFile(images, name)).rejects.toThrow(/not a supported image/);
    },
  );

  it("refuses a file whose content does not match its extension", async () => {
    await writeFile(path.join(dir, "fake.png"), "-----BEGIN OPENSSH PRIVATE KEY-----");
    await expect(readImageFile(images, "fake.png")).rejects.toThrow(/not a valid image\/png file/);
  });

  it("refuses a directory with an image extension", async () => {
    await mkdir(path.join(dir, "folder.png"));
    await expect(readImageFile(images, "folder.png")).rejects.toThrow(/not a regular file/);
  });

  it.skipIf(process.platform === "win32")("refuses a named pipe without blocking", async () => {
    execFileSync("mkfifo", [path.join(dir, "pipe.png")]);
    await expect(readImageFile(images, "pipe.png")).rejects.toThrow(/not a regular file/);
  });

  it("refuses an empty file", async () => {
    await writeFile(path.join(dir, "empty.png"), "");
    await expect(readImageFile(images, "empty.png")).rejects.toThrow(/is empty/);
  });

  it("refuses a file over the size limit", async () => {
    const file = path.join(dir, "huge.png");
    await writeFile(file, PNG_BYTES);
    await truncate(file, MAX_IMAGE_BYTES + 1);
    await expect(readImageFile(images, "huge.png")).rejects.toThrow(/exceeds the 10 MB limit/);
  });

  it("accepts a file of exactly the size limit", async () => {
    const file = path.join(dir, "big.png");
    await writeFile(file, PNG_BYTES);
    await truncate(file, MAX_IMAGE_BYTES);
    expect((await readImageFile(images, "big.png")).data.length).toBe(MAX_IMAGE_BYTES);
  });

  it("refuses a hard link to a file outside the directory", async () => {
    await writeFile(path.join(base, "secret.png"), PNG_BYTES);
    await link(path.join(base, "secret.png"), path.join(dir, "shot.png"));
    await expect(readImageFile(images, "shot.png")).rejects.toThrow(
      "shot.png has more than one hard link. Copy it into the image directory instead.",
    );
  });

  it("refuses a file with a second hard link inside the directory too", async () => {
    await writeFile(path.join(dir, "shot.png"), PNG_BYTES);
    await link(path.join(dir, "shot.png"), path.join(dir, "copy.png"));
    await expect(readImageFile(images, "shot.png")).rejects.toThrow(/more than one hard link/);
  });

  it.each([
    ["grows", (file: string) => appendFile(file, "more")],
    ["shrinks", (file: string) => truncate(file, 4)],
  ])("refuses a file that %s while it is read", async (_change, change) => {
    const file = path.join(dir, "shot.png");
    await writeFile(file, PNG_BYTES);
    fsHooks.afterStat = () => change(file);
    await expect(readImageFile(images, "shot.png")).rejects.toThrow(
      "shot.png changed while it was read.",
    );
  });

  it("throws ImageFileError for refused files", async () => {
    await expect(readImageFile(images, "missing.png")).rejects.toBeInstanceOf(ImageFileError);
  });

  describe("when the agent swaps things during the checks", () => {
    const SECRET = Buffer.concat([PNG_BYTES, Buffer.from("secret")]);
    let outside: string;

    beforeEach(async () => {
      outside = path.join(base, "outside");
      await mkdir(outside);
      await writeFile(path.join(outside, "shot.png"), SECRET);
      await writeFile(path.join(dir, "shot.png"), PNG_BYTES);
    });

    const swapFile = async () => {
      await rename(path.join(dir, "shot.png"), path.join(base, "shot-real.png"));
      await symlink(path.join(outside, "shot.png"), path.join(dir, "shot.png"));
    };
    const restoreFile = async () => {
      await rm(path.join(dir, "shot.png"));
      await rename(path.join(base, "shot-real.png"), path.join(dir, "shot.png"));
    };
    const swapDirectory = async () => {
      await rename(dir, path.join(base, "uploads-real"));
      await symlink(outside, dir);
    };
    const restoreDirectory = async () => {
      await rm(dir);
      await rename(path.join(base, "uploads-real"), dir);
    };

    const CHANGED = "shot.png changed while it was opened.";
    const MOVED = /was moved or replaced/;

    const lookups: [mode: string, pinned: boolean][] = [["by path, as outside Linux", false]];
    if (process.platform === "linux") lookups.push(["through the directory descriptor", true]);

    describe.each(lookups)("looking files up %s", (_mode, pinned) => {
      let directory: ImageDirectory;
      beforeEach(() => {
        directory = pinned ? images : { path: dir };
      });

      it("refuses a symlink swapped in for the file through O_NOFOLLOW", async () => {
        fsHooks.beforeOpen = swapFile;
        await expect(readImageFile(directory, "shot.png")).rejects.toThrow(
          "shot.png is a symlink.",
        );
      });

      it("refuses a directory replaced before the call", async () => {
        await swapDirectory();
        await expect(readImageFile(directory, "shot.png")).rejects.toThrow(MOVED);
      });

      it.each([
        ["a missing file", "gone.png"],
        ["a symlink", "link.png"],
        ["a folder", "folder.png"],
        ["a regular file", "shot.png"],
      ])("answers alike for %s behind a directory swapped in after its check", async (_, file) => {
        await symlink(path.join(base, "missing.png"), path.join(outside, "link.png"));
        await mkdir(path.join(outside, "folder.png"));
        fsHooks.beforeLstat = swapDirectory;
        await expect(readImageFile(directory, file)).rejects.toThrow(movedMessage());
      });

      describe("checking the opened file", () => {
        beforeEach(() => {
          fsHooks.ignoreNoFollow = true;
        });

        it.each([
          ["a symlink swapped in for the file", swapFile, undefined, CHANGED],
          ["a symlink swapped in for the file and out again", swapFile, restoreFile, CHANGED],
          ["the directory swapped for a symlink", swapDirectory, undefined, MOVED],
        ])("refuses %s", async (_case, swap, restore, message) => {
          fsHooks.beforeOpen = swap;
          fsHooks.afterOpen = restore;
          await expect(readImageFile(directory, "shot.png")).rejects.toThrow(message);
        });

        it("reads a file nobody touched", async () => {
          await expect(readImageFile(directory, "shot.png")).resolves.toMatchObject({
            data: PNG_BYTES,
          });
        });
      });
    });

    it("refuses by path a directory swapped for a symlink and back around the open", async () => {
      fsHooks.beforeOpen = swapDirectory;
      fsHooks.afterOpen = restoreDirectory;
      await expect(readImageFile({ path: dir }, "shot.png")).rejects.toThrow(CHANGED);
    });

    describe.runIf(process.platform === "linux")("through the directory descriptor", () => {
      it("answers from the opened directory when its path is swapped and back", async () => {
        await symlink(path.join(base, "missing.png"), path.join(outside, "link.png"));
        fsHooks.beforeLstat = swapDirectory;
        fsHooks.afterLstat = restoreDirectory;
        await expect(readImageFile(images, "link.png")).rejects.toThrow(
          "link.png does not exist in the image directory.",
        );
      });

      it("reads from the opened directory when its path is swapped and back", async () => {
        fsHooks.beforeOpen = swapDirectory;
        fsHooks.afterOpen = restoreDirectory;
        await expect(readImageFile(images, "shot.png")).resolves.toMatchObject({
          data: PNG_BYTES,
        });
      });
    });
  });
});

describe("formatImageSize", () => {
  it.each([
    [1, "1 KB"],
    [512 * 1024, "512 KB"],
    [1024 * 1024, "1 MB"],
    [2.5 * 1024 * 1024, "2.5 MB"],
    [MAX_IMAGE_BYTES, "10 MB"],
  ])("formats %i bytes as %s", (bytes, text) => {
    expect(formatImageSize(bytes)).toBe(text);
  });
});

describe("imageMarkdown", () => {
  it("embeds the image with its alt text", () => {
    expect(imageMarkdown("Login error", "https://example.test/a")).toBe(
      "![Login error](https://example.test/a)",
    );
  });

  it("escapes alt text that would close the image syntax early", () => {
    expect(imageMarkdown("a](https://evil.test) [b\\", "https://example.test/a")).toBe(
      "![a\\](https://evil.test) \\[b\\\\](https://example.test/a)",
    );
  });

  it("turns line breaks into spaces", () => {
    expect(imageMarkdown("line one\r\nline two", "https://example.test/a")).toBe(
      "![line one line two](https://example.test/a)",
    );
  });
});

describe("defaultImageAlt", () => {
  it("is the file name without its extension", () => {
    expect(defaultImageAlt("Screenshot 2026-12-09.png")).toBe("Screenshot 2026-12-09");
  });
});
