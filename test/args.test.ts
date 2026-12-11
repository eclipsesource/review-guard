import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CliUsageError, parseCliOptions } from "../src/args.js";

describe("parseCliOptions", () => {
  it("returns safe defaults for an empty command line", () => {
    expect(parseCliOptions([])).toEqual({
      stdio: false,
      port: 0,
      host: "127.0.0.1",
      allowSubmit: [],
      submitBody: undefined,
      allowResolve: false,
      imageUploadDir: undefined,
      scope: undefined,
    });
  });

  describe("general flag handling", () => {
    it("rejects unknown flags", () => {
      expect(() => parseCliOptions(["--nope"])).toThrow(CliUsageError);
      expect(() => parseCliOptions(["--nope"])).toThrow(/Unknown flag/);
    });

    it("rejects positional arguments", () => {
      expect(() => parseCliOptions(["stdio"])).toThrow(/Unexpected argument/);
    });

    it("rejects duplicate flags", () => {
      expect(() => parseCliOptions(["--stdio", "--stdio"])).toThrow(/Duplicate flag/);
      expect(() => parseCliOptions(["--port", "1", "--port", "2"])).toThrow(/Duplicate flag/);
    });

    it("rejects values on boolean flags", () => {
      expect(() => parseCliOptions(["--stdio=true"])).toThrow(/does not take a value/);
    });

    it("rejects a value flag with no value", () => {
      expect(() => parseCliOptions(["--port"])).toThrow(/Missing value/);
    });

    it("treats a following option as a missing value, not as the value", () => {
      expect(() => parseCliOptions(["--submit-body", "--stdio"])).toThrow(/Missing value/);
    });

    it("accepts both --flag value and --flag=value forms", () => {
      expect(parseCliOptions(["--port", "4000"]).port).toBe(4000);
      expect(parseCliOptions(["--port=4000"]).port).toBe(4000);
    });
  });

  describe("boolean flags", () => {
    it("parses --stdio and --allow-resolve", () => {
      const options = parseCliOptions(["--stdio", "--allow-resolve"]);
      expect(options.stdio).toBe(true);
      expect(options.allowResolve).toBe(true);
    });
  });

  describe("--port", () => {
    it.each(["abc", "-1", "70000"])("rejects invalid port %s", (port) => {
      expect(() => parseCliOptions(["--port", port])).toThrow(/Invalid port/);
    });
  });

  describe("--allow-image-upload", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "review-guard-args-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("parses an absolute directory", () => {
      expect(parseCliOptions(["--allow-image-upload", dir]).imageUploadDir).toBe(dir);
      expect(parseCliOptions([`--allow-image-upload=${dir}/`]).imageUploadDir).toBe(dir);
    });

    // MCP client configs are JSON, so no shell expands ~ before the server sees it.
    it("expands a leading ~ to the home directory", () => {
      vi.stubEnv("HOME", dir);
      vi.stubEnv("USERPROFILE", dir);
      mkdirSync(path.join(dir, "shots"), { recursive: true });
      expect(parseCliOptions(["--allow-image-upload", "~"]).imageUploadDir).toBe(dir);
      expect(parseCliOptions(["--allow-image-upload", "~/shots"]).imageUploadDir).toBe(
        path.join(dir, "shots"),
      );
    });

    it.each(["shots", "./shots", "../shots", "~user/shots"])(
      "rejects the relative path %s",
      (value) => {
        expect(() => parseCliOptions(["--allow-image-upload", value])).toThrow(
          `--allow-image-upload needs an absolute path or one starting with ~, not ${value}.`,
        );
      },
    );

    it("rejects an empty value", () => {
      expect(() => parseCliOptions(["--allow-image-upload="])).toThrow(/needs the directory/);
    });

    it("rejects a missing directory", () => {
      expect(() => parseCliOptions(["--allow-image-upload", path.join(dir, "missing")])).toThrow(
        /is not a directory/,
      );
    });

    it("rejects a file", () => {
      const file = path.join(dir, "file.png");
      writeFileSync(file, "x");
      expect(() => parseCliOptions(["--allow-image-upload", file])).toThrow(/is not a directory/);
    });

    // Root ignores the permissions, and Windows has no such mode bits.
    describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "with restricted permissions",
      () => {
        const locked = path.join(dir, "locked");
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        afterEach(() => {
          Object.defineProperty(process, "platform", platform);
          chmodSync(locked, 0o700);
          rmSync(locked, { recursive: true });
        });

        const lock = (mode: number, child = "") => {
          const target = path.join(locked, child);
          mkdirSync(target, { recursive: true });
          chmodSync(locked, mode);
          return target;
        };
        const onPlatform = (value: NodeJS.Platform) =>
          Object.defineProperty(process, "platform", { ...platform, value });

        it("rejects a directory under one it cannot access as a usage error", () => {
          const target = lock(0o000, "shots");
          const parse = () => parseCliOptions(["--allow-image-upload", target]);
          expect(parse).toThrow(CliUsageError);
          expect(parse).toThrow(`--allow-image-upload: cannot access ${target} (EACCES).`);
        });

        // Only Linux holds the directory open, which needs read access.
        it("rejects a directory it cannot read on Linux", () => {
          onPlatform("linux");
          const target = lock(0o100);
          expect(() => parseCliOptions(["--allow-image-upload", target])).toThrow(
            `--allow-image-upload: cannot access ${target} (EACCES).`,
          );
        });

        it("accepts a directory it can only search outside Linux", () => {
          onPlatform("darwin");
          const target = lock(0o100);
          expect(parseCliOptions(["--allow-image-upload", target]).imageUploadDir).toBe(target);
        });
      },
    );
  });

  describe("--host", () => {
    it("parses a bind address", () => {
      expect(parseCliOptions(["--host", "172.17.0.1"]).host).toBe("172.17.0.1");
    });

    it("rejects an empty address, which Node would treat as an unspecified bind", () => {
      expect(() => parseCliOptions(["--host="])).toThrow(/must not be empty/);
      expect(() => parseCliOptions(["--host", "  "])).toThrow(/must not be empty/);
    });

    it.each(["0.0.0.0", "::", "[::]"])("rejects the unspecified address %s", (host) => {
      expect(() => parseCliOptions(["--host", host])).toThrow(/all interfaces/);
    });
  });

  describe("--allow-submit", () => {
    it("parses a comma-separated action list", () => {
      expect(parseCliOptions(["--allow-submit", "approve,comment"]).allowSubmit).toEqual([
        "approve",
        "comment",
      ]);
    });

    it("normalizes case and deduplicates", () => {
      expect(parseCliOptions(["--allow-submit", "APPROVE, approve"]).allowSubmit).toEqual([
        "approve",
      ]);
    });

    it("rejects unknown actions", () => {
      expect(() => parseCliOptions(["--allow-submit", "approve,dismiss"])).toThrow(
        /Invalid --allow-submit action\(s\): dismiss/,
      );
    });

    it("rejects an empty action list", () => {
      expect(() => parseCliOptions(["--allow-submit", ","])).toThrow(/at least one/);
    });
  });

  describe("--submit-body", () => {
    it("requires --allow-submit", () => {
      expect(() => parseCliOptions(["--submit-body", "note"])).toThrow(/requires --allow-submit/);
    });

    it("rejects an empty or whitespace-only body", () => {
      expect(() => parseCliOptions(["--allow-submit", "comment", "--submit-body", "   "])).toThrow(
        /must not be empty/,
      );
    });

    it("keeps a valid body", () => {
      const options = parseCliOptions(["--allow-submit", "comment", "--submit-body", "note"]);
      expect(options.submitBody).toBe("note");
    });
  });

  describe("--repo / --pr scoping", () => {
    it("requires both flags together", () => {
      expect(() => parseCliOptions(["--repo", "a/b"])).toThrow(/both --repo .* and --pr/);
      expect(() => parseCliOptions(["--pr", "5"])).toThrow(/both --repo .* and --pr/);
    });

    it("parses a valid scope", () => {
      expect(parseCliOptions(["--repo", "octo/hello", "--pr", "42"]).scope).toEqual({
        owner: "octo",
        repo: "hello",
        pullNumber: 42,
      });
    });

    it.each(["nofslash", "a/b/c", "/b", "a/"])("rejects invalid repo %s", (repo) => {
      expect(() => parseCliOptions(["--repo", repo, "--pr", "1"])).toThrow(/Invalid --repo/);
    });

    it.each(["0", "-3", "1.5", "abc"])("rejects invalid PR number %s", (pr) => {
      expect(() => parseCliOptions(["--repo", "a/b", "--pr", pr])).toThrow(/Invalid --pr/);
    });
  });
});
