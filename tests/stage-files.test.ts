import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stageCopy, stageFiles } from "../dist/stage-files.js";

const errno = (code: string) => Object.assign(new Error(code), { code });

test("stageCopy copies, falls back to a plain read on EPERM/EACCES, and explains a blocked read", () => {
  const root = mkdtempSync(join(tmpdir(), "flow-stage-"));
  try {
    const src = join(root, "a.png");
    writeFileSync(src, "png");
    stageCopy(src, join(root, "copy.png"));
    assert.equal(readFileSync(join(root, "copy.png"), "utf8"), "png");

    // copyfile refused (it also copies extended attributes) but a plain read works
    stageCopy(src, join(root, "eperm.png"), () => {
      throw errno("EPERM");
    });
    assert.equal(readFileSync(join(root, "eperm.png"), "utf8"), "png");

    // other errors pass through untouched
    assert.throws(() => stageCopy(join(root, "missing.png"), join(root, "x.png")), /ENOENT/);

    // the plain read fails too: the message names the file and says what to do
    assert.throws(
      () =>
        stageCopy(join(root, "locked.png"), join(root, "y.png"), () => {
          throw errno("EACCES");
        }),
      /will not let flow-mcp read .*locked\.png \(EACCES\)/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageFiles copies only file fields under protected folders, once each, and sweeps week-old hand-overs", () => {
  const root = mkdtempSync(join(tmpdir(), "flow-stage-"));
  try {
    const guarded = join(root, "Desktop");
    const open = join(root, "open");
    const uploadDir = join(root, "uploads");
    mkdirSync(guarded, { recursive: true });
    mkdirSync(open, { recursive: true });
    mkdirSync(uploadDir, { recursive: true });
    const frame = join(guarded, "frame.png");
    const ref = join(guarded, "ref.png");
    const free = join(open, "free.png");
    for (const f of [frame, ref, free]) writeFileSync(f, "img");
    const stale = join(uploadDir, "ho-old-x.png");
    const fresh = join(uploadDir, "ho-new-x.png");
    const other = join(uploadDir, "keep.png");
    for (const f of [stale, fresh, other]) writeFileSync(f, "u");
    const now = Date.now();
    utimesSync(stale, (now - 8 * 86400_000) / 1000, (now - 8 * 86400_000) / 1000);
    utimesSync(other, (now - 8 * 86400_000) / 1000, (now - 8 * 86400_000) / 1000);
    // A hand-over that vanished between listing and checking it (dangling link) is skipped.
    // ("junction" so Windows needs no admin rights; elsewhere the type is ignored.)
    symlinkSync(join(root, "nowhere"), join(uploadDir, "ho-dangling.png"), "junction");

    const out = stageFiles(
      {
        project: frame, // not a file field: left alone
        scenes: [
          { first_frame: frame, last_frame: free, reference_images: [ref, "asset:Hero", frame], max_credits: 3, on_screen_text: null },
          { first_frame: join(guarded, "gone.png"), last_frame: "relative/frame.png" },
        ],
        references: [{ image: ref, name: "Ref" }],
      },
      { uploadDir, protectedDirs: [guarded], now: () => now },
    ) as {
      project: string;
      scenes: { first_frame: string; last_frame: string; reference_images?: string[]; max_credits?: number; on_screen_text?: null }[];
      references: { image: string; name: string }[];
    };

    assert.equal(out.project, frame);
    const [s1, s2] = out.scenes;
    assert.ok(s1.first_frame.startsWith(join(uploadDir, "ho-")) && s1.first_frame.endsWith("frame.png"));
    assert.equal(s1.last_frame, free);
    assert.equal(s1.reference_images![1], "asset:Hero");
    assert.equal(s1.reference_images![2], s1.first_frame, "the same file is copied once");
    assert.equal(out.references[0].image, s1.reference_images![0], "the same file is copied once across fields");
    assert.equal(s1.max_credits, 3);
    assert.equal(s1.on_screen_text, null);
    assert.equal(s2.first_frame, join(guarded, "gone.png"));
    assert.equal(s2.last_frame, "relative/frame.png");
    assert.equal(readFileSync(s1.first_frame, "utf8"), "img");

    assert.equal(existsSync(stale), false, "week-old hand-over swept");
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(other), true, "only ho- files are swept");
    assert.equal(readdirSync(uploadDir).filter((f) => f.startsWith("ho-") && f !== "ho-dangling.png").length, 3);

    // Default clock
    const late = join(guarded, "late.png");
    writeFileSync(late, "img");
    const lateOut = stageFiles({ image: late }, { uploadDir, protectedDirs: [guarded] }) as { image: string };
    assert.ok(lateOut.image.startsWith(join(uploadDir, "ho-")));
    // Default protected folders (the real home's Desktop/Documents/Downloads): a path elsewhere passes through.
    assert.deepEqual(stageFiles({ image: free }, { uploadDir }), { image: free });
    assert.equal(stageFiles(42, { uploadDir }), 42);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
