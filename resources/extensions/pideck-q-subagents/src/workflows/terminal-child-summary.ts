import type { WorkflowScriptChildResult } from "./scripted-workflow.ts";
import { formatRecoveryBriefBlock, missingChildRecoveryBrief } from "../runs/shared/recovery-brief.ts";

/** A trace, unrelated state field or console message is not a returned child result. */
function containsReturnedOutput(value: unknown, key: string, output: string, depth = 0): boolean {
	if (value === output) return true;
	if (depth >= 4 || !value || typeof value !== "object") return false;
	if (Array.isArray(value)) return value.some((item) => containsReturnedOutput(item, key, output, depth + 1));
	const record = value as Record<string, unknown>;
	if (record.key !== undefined) return record.key === key && record.output === output;
	return record.summary === output;
}

/** Add attributed child results without rewriting the script's return value. */
export function appendWorkflowChildSummaries(text: string, children: WorkflowScriptChildResult[], returned: readonly unknown[] = []): string {
	const blocks: string[] = [];
	const seen = new Map<string, string>();
	const seenBriefs = new Map<string, string>();
	const previewLimit = Math.min(2_000, Math.floor(24_000 / Math.max(1, children.length)));
	for (const child of children) {
		const heading = `### Child '${child.key}'`;
		const fileOnly = Boolean(child.outputReference && child.results?.some((result) => result.outputMode === "file-only"));
		if (!child.ok) {
			if (child.detached) continue;
			const brief = child.recoveryBrief ?? missingChildRecoveryBrief(child.error || "No terminal output was provided.");
			const previousKey = seenBriefs.get(brief.text);
			if (previousKey === undefined) seenBriefs.set(brief.text, child.key);
			const error = child.results?.find((result) => result.error)?.error ?? (!child.recoveryBrief ? child.error : undefined);
			const output = fileOnly ? "" : child.results?.find((result) => result.finalOutput)?.finalOutput?.trim() ?? "";
			const evidence = [error && !brief.text.includes(error) && !text.includes(error) ? `Error: ${error.slice(0, 2_000)}` : "",
				output && !brief.text.includes(output) && !text.includes(output) && output !== error
					? `Partial output:\n${output.length > previewLimit ? `${output.slice(0, previewLimit).trimEnd()}\n[Partial output preview truncated]` : output}` : ""].filter(Boolean);
			const sessionFile = child.results?.find((result) => result.sessionFile)?.sessionFile;
			const transcriptPath = child.results?.find((result) => result.transcriptPath)?.transcriptPath;
			const outputPath = child.outputReference ?? child.results?.find((result) => result.artifactPaths?.outputPath)?.artifactPaths?.outputPath;
			const briefText = previousKey !== undefined ? `Same recovery summary as child '${previousKey}'.`
				: text.includes(brief.text) || text.includes(JSON.stringify(brief.text)) ? "Recovery summary shown above."
				: formatRecoveryBriefBlock(brief, {
				references: {
					...(child.runId ? { runId: child.runId } : {}),
					...(sessionFile ? { sessionFile } : {}),
					...(transcriptPath ? { transcriptPath } : {}),
					...(outputPath ? { outputPath } : {}),
				},
				resumability: child.resumability ?? { state: "not-resumable", reason: "resumability was not inspected" },
			});
			blocks.push([heading, ...evidence, briefText].join("\n"));
			continue;
		}
		const output = fileOnly ? `Output saved to: ${child.outputReference}` : child.output.trim();
		// Remember the owner even if its output was already rendered by the script.
		const previousKey = output ? seen.get(output) : undefined;
		if (previousKey !== undefined) {
			blocks.push(`${heading}\nSame output as child '${previousKey}'.`);
			continue;
		}
		if (output) seen.set(output, child.key);
		let body: string;
		if (!output) body = "No final text was recorded.";
		else if (!fileOnly && returned.some((value) => containsReturnedOutput(value, child.key, output))) body = "Final output shown in the workflow result above.";
		else if (fileOnly || output.length <= previewLimit) body = output;
		else {
			const reference = child.outputReference ?? child.results?.find((result) => result.sessionFile)?.sessionFile;
			body = `${output.slice(0, previewLimit).trimEnd()}\n[Preview truncated; ${reference ?? (child.runId ? `inspect run ${child.runId}` : "see the structured child result")}]`;
		}
		blocks.push(`${heading}\n${body}`);
	}
	return blocks.length ? `${text}\n\n${blocks.join("\n\n")}` : text;
}
