import { basename } from "node:path";
import { missing } from "./projects.ts";

type WarningUI = { notify(message: string, severity: "warning"): void };

export function indexWarnings() {
  let previous: { file: string; reason: string } | undefined;
  return {
    clear(file: string) {
      if (previous?.file === file) previous = undefined;
    },
    report(ui: WarningUI, file: string, error: unknown) {
      if (missing(error)) return;
      // JSON.parse errors can include raw session text, including hidden blocks.
      let reason = "알 수 없는 오류";
      if (error instanceof SyntaxError) reason = "잘못된 JSON";
      else if (error instanceof Error) reason = error.message;
      if (previous?.file === file && previous.reason === reason) return;
      previous = { file, reason };
      ui.notify(
        `세션 검색 인덱싱 실패 (${JSON.stringify(basename(file))}): ${reason}`,
        "warning",
      );
    },
  };
}
