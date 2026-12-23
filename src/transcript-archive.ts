import { MCP, TOOL_OUTPUT } from "./constants.ts";
import type { ToolResult } from "./timeline-contract.ts";
import type { ArchivedResult, ArchiveResult } from "./tool-result-archive.ts";
import type { TranscriptBodies, TranscriptTimeline } from "./transcript-log.ts";

type Candidate = {
  event: ToolResult;
  request: ArchiveResult;
  hasText: boolean;
};

export async function archiveTranscriptResults(
  snapshot: TranscriptTimeline,
  bodies: TranscriptBodies,
  submit: (results: ArchiveResult[]) => Promise<ArchivedResult[]>,
) {
  let candidates: Candidate[] = [];
  const flush = async () => {
    if (!candidates.length) return;
    const byEntry = new Map(
      candidates.map((item) => [item.request.entryId, item]),
    );
    const link = (archived: ArchivedResult[]) => {
      for (const row of archived) {
        const candidate = byEntry.get(row.entryId);
        if (!candidate) throw new Error("unexpected archived tool result");
        candidate.event.output = {
          storage: "reference",
          outputRef: row.outputRef,
        };
        byEntry.delete(row.entryId);
      }
    };
    link(await submit(candidates.map((c) => c.request)));
    let writes: ArchiveResult[] = [];
    let bytes = 0;
    const write = async () => {
      if (!writes.length) return;
      const archived = await submit(writes);
      if (archived.length !== writes.length)
        throw new Error("tool result bodies were not all archived");
      link(archived);
      writes = [];
      bytes = 0;
    };
    for (const c of byEntry.values()) {
      if (!c.hasText) {
        const previous = c.event.output;
        c.event.output = {
          storage: "unavailable",
          ...(previous.storage === "reference" && previous.preview
            ? { preview: previous.preview }
            : {}),
        };
        continue;
      }
      const text = await bodies.readText(c.request.entryId);
      if (text === undefined) continue; // For example, masking took it over the per-result limit.
      const size = Buffer.byteLength(text);
      if (bytes + size > TOOL_OUTPUT.archiveBatchBytes) await write();
      writes.push({ ...c.request, text });
      bytes += size;
    }
    await write();
    candidates = [];
  };

  for (const entry of snapshot.toolTimeline.entries) {
    for (const event of entry.events) {
      if (
        event.kind !== "result" ||
        !event.callEntryId ||
        event.tool === MCP.tools.query ||
        event.output.storage === "omitted"
      )
        continue;
      const hasText = bodies.hasText(entry.entryId);
      const outputRef =
        event.output.storage === "reference"
          ? event.output.outputRef
          : undefined;
      if (!hasText && !outputRef) continue;
      candidates.push({
        event,
        hasText,
        request: {
          entryId: entry.entryId,
          callEntryId: event.callEntryId,
          toolCallId: event.toolCallId,
          tool: event.tool,
          isError: event.isError,
          at: entry.at,
          outputRef,
        },
      });
      if (candidates.length >= TOOL_OUTPUT.archiveBatchEntries) await flush();
    }
  }
  await flush();
}
