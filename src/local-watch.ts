import { watch, type FSWatcher } from "fs";
import { join, sep } from "path";
import { stat } from "fs/promises";
import { isValidNotePath } from "./note-path.js";
import { isValidAttachmentPath } from "./attachment-path.js";
import type { VaultBackend } from "./vault-backend.js";
import type { SearchIndex } from "./search.js";
import type { NoteChangeFeed } from "./plugins.js";

/** Events for one path closer together than this are handled once (Obsidian fires 2-3 per save). */
export const LOCAL_WATCH_DEBOUNCE_MS = 100;

export interface LocalWatchOptions {
    /** Index attachment changes too (ATTACHMENTS_ENABLED). */
    attachments?: boolean;
    /** Plugins' note changes: told after each note change has been indexed. */
    noteChanges?: NoteChangeFeed;
    debounceMs?: number;
}

/**
 * Local mode: watch the vault directory for changes made outside the server
 * (Obsidian, an editor, a shell) and by the server's own writes, keep the
 * search index current, and pass each note change on to plugins after the
 * index has it. The server's own writes reach plugins this way only, so each
 * is reported once (after the debounce), never also directly.
 *
 * A save via a temporary file and rename reports the note's own name too, so
 * it counts as a change to the note; the temporary name is ignored unless it
 * is itself a valid note path. Only valid note paths are handled: a note in a
 * dot-folder (.trash, .obsidian) is neither indexed nor reported. A folder
 * renamed or deleted as a whole is reported by name only, so the notes inside
 * are not noticed here.
 */
export function watchLocalVault(root: string, vault: VaultBackend, searchIndex: SearchIndex, options: LocalWatchOptions = {}): FSWatcher {
    const { attachments = false, noteChanges, debounceMs = LOCAL_WATCH_DEBOUNCE_MS } = options;
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    const later = (path: string, handle: (path: string) => Promise<void>) => {
        if (pending.has(path)) clearTimeout(pending.get(path)!);
        pending.set(path, setTimeout(() => {
            pending.delete(path);
            void handle(path);
        }, debounceMs));
    };

    async function handleFileChange(notePath: string) {
        let deleted: boolean;
        try {
            const content = await vault.readNote(notePath);
            if (content !== null) {
                const s = await stat(join(root, notePath));
                searchIndex.update(notePath, content, s.mtimeMs);
                deleted = false;
            } else {
                searchIndex.remove(notePath);
                deleted = true;
            }
        } catch {
            // File deleted, or the path blocked by safePath
            searchIndex.remove(notePath);
            deleted = true;
        }
        noteChanges?.noteChanged(notePath, deleted);
    }

    async function handleAttachmentChange(path: string) {
        try {
            const info = await vault.getAttachmentInfo(path);
            if (info) searchIndex.updateAttachment(path, info.size, info.mtime);
            else searchIndex.removeAttachment(path);
        } catch {
            searchIndex.removeAttachment(path);
        }
    }

    const watcher = watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const changedPath = filename.split(sep).join("/");
        if (attachments && isValidAttachmentPath(changedPath)) {
            later(changedPath, handleAttachmentChange);
            return;
        }
        if (!changedPath.endsWith(".md") || !isValidNotePath(changedPath)) return;
        later(changedPath, handleFileChange);
    });
    const close = watcher.close.bind(watcher);
    watcher.close = () => {
        for (const t of pending.values()) clearTimeout(t);
        pending.clear();
        close();
    };
    return watcher;
}
