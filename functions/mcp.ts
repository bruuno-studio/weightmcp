import { handleMcpRequest } from "../src/mcp";

export const onRequest: PagesFunction = async (context) => {
  return handleMcpRequest(context.request);
};
