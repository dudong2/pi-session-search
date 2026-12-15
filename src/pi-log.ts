import { projectTranscript, readTranscriptSnapshot } from "./transcript-log.ts";

export function projectPiSession(header: unknown, entries: readonly unknown[]) {
  return projectTranscript("pi", header, entries);
}
export function readPiSnapshot(file: string) {
  return readTranscriptSnapshot("pi", file);
}
