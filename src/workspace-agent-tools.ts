// The tools Orchestra gives the agents it runs: product questions for every task, and the workspace view
// the orchestrator chat uses to see, start and message the other sessions.

export const questionResolutionToolVersion = 14;
/** New threads get Orchestra's question tools only; versions up to 16 also had implementation and check tools. */
export const taskToolVersion = 17;
export const legacyQuestionResolutionPrefix = "Resolve product question: ";
export const unresolvedSubagentPrefix = "Subagent activity is unresolved. ";
export const legacyUnresolvedSubagentPrefix = "Codex subagent activity is unresolved. ";

export const resolveQuestionTool = {
  type: "function",
  deferLoading: false,
  name: "resolve_product_question",
  description: "Mark a pending product question answered only if the current user message actually answers it.",
  inputSchema: {
    type: "object",
    properties: { questionId: { type: "string" } },
    required: ["questionId"],
    additionalProperties: false,
  },
};
export const decisionTool = {
  type: "function",
  deferLoading: false,
  name: "raise_product_decision",
  description: "Ask the user a question about the current task and end the turn.",
  inputSchema: { type: "object", properties: { question: { type: "string" } },
    required: ["question"], additionalProperties: false },
};

// The orchestrator's view of the workspace: it can see, start and message the other sessions, never decide for the user.
const sessionIdSchema = { type: "string", description: "A session ID from list_sessions." };
export const listSessionsTool = {
  type: "function", deferLoading: false, name: "list_sessions",
  description: "List the workspace's active sessions (not this one): status, what each is doing or waiting for, subagents, and the repositories each may write.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
export const readSessionTool = {
  type: "function", deferLoading: false, name: "read_session",
  description: "Read a session's status, anything it is waiting on the user for, and its messages since you last read it " +
    "(the latest ones on a first read). Messages you already read are left out unless you pass all.",
  inputSchema: { type: "object", properties: { sessionId: sessionIdSchema,
    messages: { type: "integer", minimum: 1, maximum: 30, description: "At most this many messages, the most recent; 8 by default." },
    all: { type: "boolean", description: "Return the latest messages even if you read them before." } },
    required: ["sessionId"], additionalProperties: false },
};
export const startSessionTool = {
  type: "function", deferLoading: false, name: "start_session",
  description: "Start a new session with a short name and its first message. It appears in the user's session list and works on its own.",
  inputSchema: { type: "object", properties: { name: { type: "string" }, message: { type: "string" } },
    required: ["name", "message"], additionalProperties: false },
};
export const messageSessionTool = {
  type: "function", deferLoading: false, name: "message_session",
  description: "Send a message to another session. It is queued if that session is busy. It never answers that session's questions or approvals.",
  inputSchema: { type: "object", properties: { sessionId: sessionIdSchema, message: { type: "string" } },
    required: ["sessionId", "message"], additionalProperties: false },
};
export const orchestratorTools = [listSessionsTool, readSessionTool, startSessionTool, messageSessionTool];
export const orchestratorInstructions = "You are this workspace's orchestrator chat. Besides your own work, you can coordinate the user's other sessions: " +
  "list_sessions shows them, read_session reads one, start_session starts a new one for a separate piece of work, and message_session sends one a message. " +
  "Messages you send are marked as coming from the orchestrator. Questions and permission requests from sessions are the user's to answer: " +
  "tell the user what is waiting and where, and never answer them yourself unless the user gave you the answer. " +
  "Start a session only when the user asks for one or agrees, and keep its first message self-contained. Refer to sessions by name.";
export const fromOrchestrator = (text: string) => `From the orchestrator: ${text}`;
