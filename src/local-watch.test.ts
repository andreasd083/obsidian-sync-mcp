import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, appendFile, rename, unlink, mkdir } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { LocalVault } from "./vault-local.js";
import { SearchIndex } from "./search.js";
import { NoteChangeFeed } from "./plugins.js";
import { watchLocalVault } from "./local-watch.js";

/** Polls `check` until it holds or `ms` has passed. */
async function until(check: () => boolean, ms = 3000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error("timed out waiting");
        await new Promise((r) => setTimeout(r, 20));
    }
}

async function setup() {
    const root = await mkdtemp(join(tmpdir(), "local-watch-"));
    const vault = new LocalVault(root);
    const index = new SearchIndex();
    const feed = new NoteChangeFeed();
    const events: { path: string; deleted: boolean; indexed: boolean }[] = [];
    // Each event records whether the index already had the change.
    feed.onNoteChange((path, { deleted }) => {
        events.push({ path, deleted, indexed: index.listPaths().includes(path) !== deleted });
    }, "test");
    const watcher = watchLocalVault(root, vault, index, { noteChanges: feed, debounceMs: 50 });
    // Let inotify settle before the first change.
    await new Promise((r) => setTimeout(r, 50));
    return { root, vault, index, feed, events, close: async () => { watcher.close(); await rm(root, { recursive: true, force: true }); } };
}

describe("local mode: NoteChangeFeed from the directory watcher", () => {
    it("reports create, append, temp-file rename and delete, each after the index has it", async () => {
        const t = await setup();
        try {
            const full = join(t.root, "a.md");
            await writeFile(full, "one\n");
            await until(() => t.events.length >= 1);
            assert.deepEqual(t.events.at(-1), { path: "a.md", deleted: false, indexed: true });

            await appendFile(full, "two\n");
            await until(() => t.events.length >= 2);
            assert.equal(t.index.getContent("a.md"), "one\ntwo\n");

            // An editor's save: write a temporary file, rename it over the note.
            await writeFile(join(t.root, "a.md.tmp"), "three\n");
            await rename(join(t.root, "a.md.tmp"), full);
            await until(() => t.events.length >= 3 && t.index.getContent("a.md") === "three\n");
            assert.deepEqual(t.events.at(-1), { path: "a.md", deleted: false, indexed: true });
            assert.ok(t.events.every((e) => e.path === "a.md"), "the temporary name is not reported");

            await unlink(full);
            await until(() => t.events.at(-1)?.deleted === true);
            assert.deepEqual(t.events.at(-1), { path: "a.md", deleted: true, indexed: true });
            assert.ok(!t.index.listPaths().includes("a.md"));
        } finally {
            await t.close();
        }
    });

    it("reports the server's own writes once per save, after the debounce", async () => {
        const t = await setup();
        try {
            await t.vault.writeNote("b.md", "x");
            await until(() => t.events.length >= 1);
            await new Promise((r) => setTimeout(r, 200));
            assert.deepEqual(t.events, [{ path: "b.md", deleted: false, indexed: true }]);
        } finally {
            await t.close();
        }
    });

    it("ignores notes in dot-folders and non-note files", async () => {
        const t = await setup();
        try {
            await mkdir(join(t.root, ".trash"));
            await writeFile(join(t.root, ".trash", "x.md"), "gone");
            await writeFile(join(t.root, "image.png"), "png");
            await writeFile(join(t.root, "c.md"), "c");
            await until(() => t.events.length >= 1);
            await new Promise((r) => setTimeout(r, 150));
            assert.deepEqual(t.events.map((e) => e.path), ["c.md"]);
        } finally {
            await t.close();
        }
    });
});
