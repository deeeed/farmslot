type TextContent = { type: 'text'; text: string };
type ToolResult<Content> = {
  content: Content[];
  structuredContent?: unknown;
};

export function sanitizeToolOutputText(text: string): string;
export function sanitizeToolResultEvent<Content extends TextContent | { type: 'image' }>(
  event: ToolResult<Content>,
): ToolResult<Content> | undefined;
