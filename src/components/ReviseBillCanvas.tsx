import React, { useEffect, useMemo, useRef, useState } from "react";
import * as Y from "yjs";
import ReviseEditor, {
  type ReviseEditorHandle,
  type ReviseReviewState,
  type ReviseSelectionSnapshot,
} from "revise";
import "revise/style.css";
import type { ThemeMode } from "../lib/theme";
import { docCacheKey, prefetchCachedDoc, putCachedDoc } from "../lib/docCache";

/** Transaction origin for the cached state we apply ourselves. */
const CACHE_ORIGIN = Symbol("rc-doc-cache");

export type SuggestionViewMode = "all-markup" | "final" | "original";

interface ReviseBillCanvasProps {
  docKey: string;
  /** Needed only on a cache miss; a cached document opens without it. */
  docxBlob: Blob | null;
  title: string;
  theme: ThemeMode;
  viewMode: SuggestionViewMode;
  markupStyle: "revise" | "word";
  onHandleReady: (handle: ReviseEditorHandle) => void;
  /** Review state (cheap). The full change list is fetched separately, on
   * demand: `review.listChanges()` describes every change and takes seconds
   * on large redlines, so it must not run on load or on every update. */
  onReviewStateUpdated: (state: ReviseReviewState) => void;
  onSelectionUpdated?: (snapshot: ReviseSelectionSnapshot) => void;
}

export const ReviseBillCanvas: React.FC<ReviseBillCanvasProps> = ({
  docKey,
  docxBlob,
  title,
  theme,
  viewMode,
  markupStyle,
  onHandleReady,
  onReviewStateUpdated,
  onSelectionUpdated,
}) => {
  const handleRef = useRef<ReviseEditorHandle | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);
  const unsubSelectionRef = useRef<(() => void) | null>(null);
  const onSelectionUpdatedRef = useRef(onSelectionUpdated);
  onSelectionUpdatedRef.current = onSelectionUpdated;

  // Converted-document cache (see lib/docCache): look it up before mounting the
  // editor. A hit opens straight from Yjs state and skips the .docx import.
  const cacheKey = docCacheKey(docKey);
  const [cached, setCached] = useState<{ key: string; state: Uint8Array | null } | null>(null);
  useEffect(() => {
    let active = true;
    prefetchCachedDoc(cacheKey)
      .then((state) => {
        if (active) setCached({ key: cacheKey, state });
      })
      .catch(() => active && setCached({ key: cacheKey, state: null }));
    return () => {
      active = false;
    };
  }, [cacheKey]);
  const lookup = cached?.key === cacheKey ? cached : null;

  // The editor-built document on a cache miss, captured to save after load.
  const builtDocRef = useRef<Y.Doc | null>(null);
  const collaboration = useMemo(() => {
    if (!lookup) return null;
    if (lookup.state) {
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, lookup.state, CACHE_ORIGIN);
      return { ydoc, remoteOrigin: CACHE_ORIGIN, awareness: null, synced: true, seed: "never" as const };
    }
    builtDocRef.current = null;
    return {
      connect: (ydoc: Y.Doc) => {
        builtDocRef.current = ydoc;
        return { destroy: () => {} };
      },
      awareness: null,
      synced: true,
      seed: "if-empty" as const,
    };
  }, [lookup]);

  useEffect(() => {
    return () => {
      unsubRef.current?.();
      unsubRef.current = null;
      unsubSelectionRef.current?.();
      unsubSelectionRef.current = null;
    };
  }, [docKey]);

  // Keep suggestion view mode synced when user clicks All Markup / Final / Original
  useEffect(() => {
    const editor = handleRef.current;
    if (!editor) return;
    try {
      editor.review.setSuggestionViewMode(viewMode);
      editor.review.setShowRemovals(true);
    } catch {
      // Document may still be opening
    }
  }, [viewMode, docKey]);

  const canvasBg = theme === "dark" ? "#0c0f15" : "#f3f0ec";
  const pageBg = theme === "dark" ? "#11151e" : "#ffffff";
  const pageBorder = theme === "dark" ? "#1e2430" : "rgba(71, 65, 62, 0.14)";

  // Built once per document: the .docx may arrive after a cache-hit mount,
  // and changing initialDocuments must not reopen the editor.
  const docxRef = useRef(docxBlob);
  docxRef.current = docxBlob;
  const initialDocuments = useMemo(
    () =>
      collaboration
        ? [
            {
              id: docKey,
              ...(lookup?.state ? {} : { source: docxRef.current ?? undefined }),
              format: "docx" as const,
              collaboration,
              title,
              role: "viewer" as const,
              defaultCommentsOpen: false,
            },
          ]
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [docKey, collaboration],
  );

  // Not ready to open: still looking up the cache, or a miss without the .docx yet.
  if (!collaboration || (!lookup?.state && !docxBlob)) return <div className="rc-editor-mount" />;

  return (
    <div className="rc-editor-mount">
      <ReviseEditor
        key={`${docKey}:${markupStyle}:${theme}`}
        role="viewer"
        theme={theme}
        toolbarMode="none"
        showTitleBar={false}
        showTabs={false}
        defaultCommentsOpen={false}
        autoFocus={false}
        defaultZoom="fit-width"
        canvasBackground={canvasBg}
        pageBackground={pageBg}
        pageBorderColor={pageBorder}
        settings={{
          trackedChanges: {
            showRemovalsInReview: true,
            markupStyle,
          },
        }}
        initialDocuments={initialDocuments}
        onReady={(editor) => {
          handleRef.current = editor;
          onHandleReady(editor);
          editor
            .whenReady(docKey)
            .then(() => {
              // Cache miss: save the converted document for next time, off the
              // critical path (encoding takes a moment on very large bills).
              const built = builtDocRef.current;
              if (built && !lookup?.state) {
                window.setTimeout(() => {
                  try {
                    void putCachedDoc(cacheKey, Y.encodeStateAsUpdate(built));
                  } catch {
                    // Caching is best-effort.
                  }
                }, 1500);
              }
              try {
                editor.view.setCommentsOpen(false);
                editor.review.setShowRemovals(true);
                editor.review.setSuggestionViewMode(viewMode);
                const pushChanges = (state: ReviseReviewState) => {
                  try {
                    onReviewStateUpdated(state);
                  } catch {
                    // Ignore transient reads during unmount
                  }
                };
                pushChanges(editor.review.getState());
                unsubRef.current?.();
                unsubRef.current = editor.review.subscribe(pushChanges);
                unsubSelectionRef.current?.();
                unsubSelectionRef.current = editor.selection.observe(
                  (snapshot) => {
                    onSelectionUpdatedRef.current?.(snapshot);
                  },
                );
              } catch {
                // Ignore if closed during open
              }
            })
            .catch(() => {
              // Handled by host error UI if needed
            });
        }}
      />
    </div>
  );
};
