type ToolResult<Content> = {
  content: Content[];
  structuredContent?: unknown;
};

export function sanitizeToolOutputText(text: string): string;
export function sanitizeToolResultEvent<Content extends { type: string }>(
  event: ToolResult<Content>,
): ToolResult<Content> | undefined;
