import { createErrorResponse } from '@/common/tool-handler';
import { ERROR_MESSAGES } from '@/common/constants';
import * as browserTools from './browser';
import { flowRunTool, listPublishedFlowsTool } from './record-replay';

const tools = { ...browserTools, flowRunTool, listPublishedFlowsTool } as any;
const toolsMap = new Map(Object.values(tools).map((tool: any) => [tool.name, tool]));

/**
 * Tool call parameter interface
 */
export interface ToolCallParam {
  name: string;
  args: any;
}

const NUMERIC_ID_KEYS = ['tabId', 'windowId', 'frameId'];

/**
 * MCP clients (notably CLI wrappers like mcporter) frequently send ids as strings
 * ("123"). chrome.* APIs reject those, so coerce well-known numeric id fields.
 */
function normalizeArgs(args: any): any {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  let out = args;
  for (const key of NUMERIC_ID_KEYS) {
    const v = args[key];
    if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) {
      if (out === args) out = { ...args };
      out[key] = Number(v);
    }
  }
  return out;
}

/**
 * Handle tool execution
 */
export const handleCallTool = async (param: ToolCallParam) => {
  const tool = toolsMap.get(param.name);
  if (!tool) {
    return createErrorResponse(`Tool ${param.name} not found`);
  }

  try {
    return await tool.execute(normalizeArgs(param.args));
  } catch (error) {
    console.error(`Tool execution failed for ${param.name}:`, error);
    return createErrorResponse(
      error instanceof Error ? error.message : ERROR_MESSAGES.TOOL_EXECUTION_FAILED,
    );
  }
};
