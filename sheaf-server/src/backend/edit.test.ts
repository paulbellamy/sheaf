import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { StubBackend } from "./stub";

describe("StubBackend editDoc", () => {
  let root: string;
  let backend: StubBackend;
  const doc = "workspaces/ws/docs/a.md";

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "sheaf-edit-"));
    await fs.mkdir(path.join(root, "workspaces", "ws", "docs"), {
      recursive: true,
    });
    backend = new StubBackend(root);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([2, 3])("edit_ambiguous reports the exact match count (%i)", async (n) => {
    await backend.writeDoc(doc, Array(n).fill("x").join(" "));
    await expect(backend.editDoc(doc, "x", "y", false)).rejects.toMatchObject({
      code: "edit_ambiguous",
      message: expect.stringContaining(`matches ${n} times`),
    });
  });
});
