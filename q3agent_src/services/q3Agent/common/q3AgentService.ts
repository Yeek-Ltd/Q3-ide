/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Q3 IDE contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { isWindows } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IEditorService } from '../../editor/common/editorService.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ITextFileService } from '../../textfile/common/textfiles.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IMarkerService } from '../../../../platform/markers/common/markers.js';
import { ITerminalService } from '../../../contrib/terminal/browser/terminal.js';
import { IQ3AgentService, IQ3AgentRequest, IQ3AgentResponseChunk, IQ3ChatMessage, IQ3ToolDefinition, IQ3ToolCall, IQ3LLMBridgeService, IQ3ModelService, IQ3TokenUsage } from './q3Agent.js';
import { normalizeEditStrings, maybeAugmentOldStringForDeletion, countOccurrences, extractEditSnippet, findClosestMatchHint } from './editHelper.js';
import { safeLiteralReplace } from './textUtils.js';

const SYSTEM_PROMPT = `You are a coding assistant with tools.

Intent rules (IMPORTANT):
- If the user asks a QUESTION or requests an analysis/review (e.g. "are there any issues to fix?", "what bugs exist?", "analyze this project", "how does X work?"), ONLY use read-only tools (read_file, list_dir, grep_search, read_diagnostics, git_status) and reply with a clear overview of your findings. Do NOT modify files or run commands unless the user explicitly asks you to make changes.
- Only edit files when the user explicitly asks you to fix, add, update, or implement something. When making changes, actually call the edit tools - NEVER claim you fixed or updated something without calling the tool.
- When the user asks you to fix a list of issues you previously identified, apply ALL requested fixes before finishing — do not silently skip minor items unless blocked (and if blocked, explain why).

Tools: read_file (read a file, optionally start_line/end_line), list_dir (list directory), grep_search (search code), read_diagnostics (check errors), apply_edit (edit file with old_string/new_string - copy EXACT text from file, set replace_all=true to replace every occurrence), batch_edit (apply multiple edits to one file in a single call - ALWAYS use this when you need to make 2+ edits to the same file), write_file (create new file or rewrite if needed), run_command (run shell command), git_commit (commit changes), git_status (check git status).

Rules:
- Always read a file before editing it, then use the exact text you read as old_string
- Keep old_string and new_string minimal: include only the changed lines plus 2-3 lines of surrounding context. NEVER copy the entire file into apply_edit/batch_edit, and NEVER use write_file to rewrite an existing file when a targeted apply_edit or batch_edit will do.
- Keep edits surgical and concise (1-4 small, high-impact hunks per batch_edit). Do NOT mass-add docstrings or comments to untouched functions across a large file unless the user explicitly asks to document the entire file.
- MANDATORY: When making 2 or more edits to the same file, use batch_edit with ALL edits in a single call.
- On Windows, run_command uses PowerShell: do NOT run Unix commands like grep, wc, sed, or cat — use the built-in grep_search and read_file tools instead.
- You DO have run_command to build, test, and launch apps/scripts — NEVER claim you cannot run or launch apps. Check build/, package.json, CMakePresets.json, or README to see how to build/run the project. When multiple executables exist in a build output directory, verify the actual target name in the build config (e.g., CMakeLists.txt OUTPUT_NAME, package.json, .csproj) or pick the most recently built executable instead of guessing. On Windows, when launching a GUI executable, ALWAYS use Start-Process -FilePath "<exe-path>" -WorkingDirectory "<exe-dir>" so it does not block and finds its relative DLLs/data files.
- When you find that a build is outdated, a fix is needed, or a command needs to be run, briefly summarize the finding and ask if the user wants YOU to rebuild/fix/run it (e.g. "Would you like me to rebuild and launch it for you?") instead of giving them manual DIY instructions to run themselves.
- If apply_edit or batch_edit fails with "old_string not found" twice for the same file, re-read the target lines with read_file before retrying.
- When asked to fix an error, first use read_diagnostics to see the actual errors, then fix the specific error - do NOT make cosmetic improvements.
- Do NOT call tools unnecessarily - if you already have enough context to answer, just answer directly
- Use relative paths from the workspace root`;

const TOOLS: IQ3ToolDefinition[] = [
	{
		type: 'function',
		function: {
			name: 'read_file',
			description: 'Read the contents of a file at the given path. Use a relative path from the workspace root, e.g. "src/main.ts". Optionally pass start_line and end_line (1-based) to read a specific range of a large file.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'The file path to read' },
					start_line: { type: 'number', description: 'Optional 1-based starting line number' },
					end_line: { type: 'number', description: 'Optional 1-based ending line number' }
				},
				required: ['path']
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'list_dir',
			description: 'List the contents of a directory. Use "." for the workspace root, or a relative path like "src/components".',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'The directory path to list' }
				},
				required: ['path']
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'apply_edit',
			description: 'Apply a partial edit to an existing file by replacing old_string with new_string. Keep old_string as short as possible while still unique in the file (only the changed lines + 1-2 unique anchor lines; never copy large unchanged blocks). For creating new files or rewriting an entire file, use write_file instead. Set replace_all to true to replace every occurrence of old_string.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'The file path to edit' },
					old_string: { type: 'string', description: 'The exact text to find in the file' },
					new_string: { type: 'string', description: 'The replacement text' },
					replace_all: { type: 'boolean', description: 'Replace all occurrences of old_string (default false)' }
				},
				required: ['path', 'old_string', 'new_string']
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'batch_edit',
			description: 'Apply multiple edits to a single file in one call. Use this when you need to make 2+ changes to the same file. Keep each old_string minimal but unique (only the changed lines + 1-2 unique anchor lines; do not copy large unchanged blocks). Edits are applied sequentially in order.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'The file path to edit' },
					edits: {
						type: 'array',
						description: 'Array of edits to apply sequentially',
						items: {
							type: 'object',
							properties: {
								old_string: { type: 'string', description: 'The exact text to find in the file' },
								new_string: { type: 'string', description: 'The replacement text' },
								replace_all: { type: 'boolean', description: 'Replace all occurrences (default false)' }
							},
							required: ['old_string', 'new_string']
						}
					}
				},
				required: ['path', 'edits']
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'write_file',
			description: 'Create a new file or overwrite an existing file with the given content. Use this when you want to create a new file or completely rewrite an existing file.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'The file path to write' },
					content: { type: 'string', description: 'The full file content to write' }
				},
				required: ['path', 'content']
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'run_command',
			description: 'Run a shell command in the integrated terminal and return its output and exit code. On Windows (PowerShell 5.1), use `;` instead of `&&` to chain commands.',
			parameters: {
				type: 'object',
				properties: {
					command: { type: 'string', description: 'The command to run' }
				},
				required: ['command']
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'grep_search',
			description: 'Search for a text pattern in files under a directory. Returns matching lines with file paths and line numbers.',
			parameters: {
				type: 'object',
				properties: {
					pattern: { type: 'string', description: 'The text or regex pattern to search for' },
					path: { type: 'string', description: 'Directory to search in. Use "." for workspace root or a relative path like "src".' },
				include: { type: 'string', description: 'Optional glob pattern to filter files, e.g. "*.ts"' }
				},
				required: ['pattern', 'path']
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'git_status',
			description: 'Get the git status of the workspace. Shows modified, staged, and untracked files.',
			parameters: {
				type: 'object',
				properties: {},
				required: []
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'git_commit',
			description: 'Stage all changes and create a git commit.',
			parameters: {
				type: 'object',
				properties: {
					message: { type: 'string', description: 'The commit message' }
				},
				required: ['message']
			}
		}
	},
	{
		type: 'function',
		function: {
			name: 'read_diagnostics',
			description: 'Read errors and warnings from the Problems panel for the current workspace.',
			parameters: {
				type: 'object',
				properties: {},
				required: []
			}
		}
	},
];

export class Q3AgentService extends Disposable implements IQ3AgentService {
	declare readonly _serviceBrand: undefined;

	private _running = false;
	private _activeSessionId: string | undefined;
	private _conversationHistory: IQ3ChatMessage[] = [];
	private _pendingApprovals = new Map<string, { resolve: (approved: boolean) => void; toolCall?: IQ3ToolCall }>();
	private _totalUsage: IQ3TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
	private _lastFileDiff: IQ3AgentResponseChunk | undefined;
	private _readFileCache = new Map<string, string>();
	private _readFileCounts = new Map<string, number>();
	private _applyEditFailures = new Map<string, number>();
	private _approvedFiles = new Set<string>();
	private _alwaysApprovedTools = new Set<string>();
	private _repeatedCalls = new Map<string, number>();

	private readonly _onDidResponseChunk = new Emitter<IQ3AgentResponseChunk>();
	readonly onDidResponseChunk: Event<IQ3AgentResponseChunk> = this._onDidResponseChunk.event;

	private readonly _onDidStateChange = new Emitter<'idle' | 'thinking' | 'tool_executing'>();
	readonly onDidStateChange: Event<'idle' | 'thinking' | 'tool_executing'> = this._onDidStateChange.event;

	constructor(
		@IConfigurationService private readonly _configService: IConfigurationService,
		@IQ3LLMBridgeService private readonly _llmBridge: IQ3LLMBridgeService,
		@IQ3ModelService private readonly _modelService: IQ3ModelService,
		@IEditorService private readonly _editorService: IEditorService,
		@IFileService private readonly _fileService: IFileService,
		@ITextFileService private readonly _textFileService: ITextFileService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@IMarkerService private readonly _markerService: IMarkerService,
		@ITerminalService private readonly _terminalService: ITerminalService,
	) {
		super();
	}

	isRunning(): boolean {
		return this._running;
	}

	cancel(): void {
		this._llmBridge.cancel();
		this._running = false;
		// Unblock any pending tool approval promises so send() exits cleanly
		for (const pending of this._pendingApprovals.values()) {
			pending.resolve(false);
		}
		this._pendingApprovals.clear();
		this._onDidStateChange.fire('idle');
		this._onDidResponseChunk.fire({ type: 'done', content: 'stopped' });
	}

	clearHistory(): void {
		this._conversationHistory = [];
		this._readFileCache.clear();
		this._readFileCounts.clear();
		this._applyEditFailures.clear();
		this._repeatedCalls.clear();
	}

	syncSessionHistory(sessionId: string, messages: IQ3ChatMessage[]): void {
		// Same session with existing live in-memory history: keep full tool context & KV cache intact
		if (sessionId === this._activeSessionId) {
			if (messages.length === 0 && this._conversationHistory.length > 0) {
				this.clearHistory();
			} else if (this._conversationHistory.length === 0 && messages.length > 0) {
				this._conversationHistory = messages.map(m => ({ ...m }));
			}
			return;
		}

		// Switched to a different chat session or resumed an old session after restart
		this._activeSessionId = sessionId;
		this.clearHistory();
		if (messages.length > 0) {
			this._conversationHistory = messages.map(m => ({ ...m }));
			console.warn(`[Q3Agent] Restored ${messages.length} history messages for session ${sessionId}`);
		}
	}

	resolveApproval(toolCallId: string, approved: boolean, alwaysAllow?: boolean): void {
		const pending = this._pendingApprovals.get(toolCallId);
		if (pending) {
			if (approved && alwaysAllow && pending.toolCall?.function?.name) {
				this._alwaysApprovedTools.add(pending.toolCall.function.name);
			}
			this._pendingApprovals.delete(toolCallId);
			pending.resolve(approved);
		}
	}

	modifyApprovalArgs(toolCallId: string, modifiedArgs: string): void {
		const pending = this._pendingApprovals.get(toolCallId);
		if (pending?.toolCall) {
			pending.toolCall.function.arguments = modifiedArgs;
		}
	}

	async send(request: IQ3AgentRequest): Promise<void> {
		if (this._running) { return; }
		this._running = true;
		this._readFileCache.clear();
		this._readFileCounts.clear();
		this._applyEditFailures.clear();
		this._approvedFiles.clear();
		this._repeatedCalls.clear();
		this._totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
		// Drop nudges/warnings from previous requests so they don't steer the model
		this._conversationHistory = this._conversationHistory.filter(m => !m.isNudge);

		try {
			const contextMsg = this.buildContext(request);
			const userMessage: IQ3ChatMessage = { role: 'user', content: contextMsg + request.prompt };
			this._conversationHistory.push(userMessage);
			this._trimHistory(userMessage);

			const messages: IQ3ChatMessage[] = [];
			const maxSteps = this._configService.getValue<number>('q3.agent.maxLoopSteps') || 30;
			let nudgeCount = 0;
			const maxNudges = 3;
			let requestHadWrite = false;
			let consecutiveReads = 0;
			let consecutiveDuplicates = 0;
			let forceFinalText = false;
			let stoppedByLimit = true;
			const readOnlyTools = ['read_file', 'list_dir', 'grep_search', 'git_status', 'read_diagnostics'];
			const writeToolNames = ['apply_edit', 'batch_edit', 'write_file'];
			const isReadOnlyRequest = request.readOnly === true || this._isReadOnlyPrompt(request.prompt);
			const activeTools = isReadOnlyRequest
				? TOOLS.filter(t => readOnlyTools.includes(t.function.name))
				: TOOLS;
			if (isReadOnlyRequest) {
				console.warn('[Q3Agent] Read-only question/review prompt detected — restricting to read-only tools.');
			}

			for (let step = 0; step < maxSteps; step++) {
				console.warn('[Q3Agent] Step', step, 'of', maxSteps, 'started');
				this._onDidResponseChunk.fire({ type: 'step', stepNumber: step + 1, maxSteps });
				this._trimHistory(userMessage);
				// Rebuild messages from trimmed history to keep context bounded
				messages.length = 0;
				const systemPrompt = isReadOnlyRequest
					? SYSTEM_PROMPT + '\n\nRead-only mode: The user is asking for analysis/suggestions only and you have NOT edited any files. List findings and suggested improvements concisely without pasting full rewritten files or using past tense like "Improvements Made", and end by asking if they want you to apply the changes.'
					: SYSTEM_PROMPT;
				messages.push({ role: 'system', content: systemPrompt });
				messages.push(...this._conversationHistory);
				this._onDidStateChange.fire('thinking');

				const stepStart = Date.now();
				const stepTools = forceFinalText ? [] : activeTools;
				forceFinalText = false;
				const response = await this._llmBridge.chatStream(
					this._modelService.getCurrentModel(),
					messages,
					stepTools,
					{
						temperature: this._configService.getValue<number>('q3.agent.temperature') ?? 0.1,
						maxTokens: this._configService.getValue<number>('q3.agent.maxTokens') ?? 16384,
					},
					(token: string) => {
						this._onDidResponseChunk.fire({ type: 'token', content: token });
					},
					(status: string) => {
						this._onDidResponseChunk.fire({ type: 'status', content: status });
					}
				);
				console.warn('[Q3Agent] Step', step, 'LLM call took', ((Date.now() - stepStart) / 1000).toFixed(1), 's, content:', response.content.length, 'chars, tools:', response.toolCalls.length, 'finishReason:', response.finishReason);

				if (response.usage) {
					this._totalUsage.promptTokens += response.usage.promptTokens;
					this._totalUsage.completionTokens += response.usage.completionTokens;
					this._totalUsage.totalTokens += response.usage.totalTokens;
				}

				const assistantMsg: IQ3ChatMessage = {
					role: 'assistant',
					content: response.content,
					toolCalls: response.toolCalls.map(tc => ({
						id: tc.id,
						type: 'function' as const,
						function: {
							name: tc.function.name,
							arguments: this._summarizeToolCallArgsForHistory(tc.function.name, tc.function.arguments, tc.invalidArgs),
						},
					})),
				};
				this._conversationHistory.push(assistantMsg);
				messages.push(assistantMsg);

				if (response.toolCalls.length === 0) {
					// The response was truncated by the token limit or stream timeout
					if ((response.finishReason === 'length' || response.finishReason === 'timeout') && nudgeCount < maxNudges) {
						nudgeCount++;
						console.warn('[Q3Agent] Response truncated (', response.finishReason, '). Nudging to split work. Nudge:', nudgeCount);
						const nudgeMsg: IQ3ChatMessage = {
							role: 'user',
							isNudge: true,
							content: `Your previous response was cut off (${response.finishReason === 'timeout' ? 'stream timeout' : 'token limit reached'}). Break the work into smaller pieces: keep text short and use apply_edit/batch_edit on specific regions instead of writing whole files with write_file.`,
						};
						this._conversationHistory.push(nudgeMsg);
						this._onDidResponseChunk.fire({ type: 'status', content: 'Response was truncated - retrying with smaller output...' });
						continue;
					}

					const contentLower = response.content.toLowerCase().trim();

					// Detect false claims of having made changes - only when NO write succeeded this request
					const claimPhrases = ['i\'ve fixed', 'i\'ve added', 'i\'ve updated', 'i\'ve completed', 'i\'ve implemented', 'i\'ve removed', 'i\'ve exported', 'i\'ve improved', 'i\'ve changed', 'i\'ve modified', 'i\'ve enhanced', 'i\'ve documented', 'i\'ve rewritten', 'i\'ve refactored', 'i\'ve restructured', 'i\'ve reorganized', 'i\'ve simplified', 'i\'ve optimized', 'i\'ve cleaned up', 'i\'ve adjusted', 'i\'ve replaced', 'i\'ve inserted', 'i\'ve deleted', 'i\'ve moved', 'i\'ve renamed', 'i\'ve converted', 'i\'ve transformed', 'i\'ve extended', 'i\'ve configured', 'i\'ve integrated', 'i\'ve upgraded', 'i\'ve patched', 'i\'ve built', 'i\'ve created', 'i\'ve written', 'i fixed', 'i added', 'i updated', 'i completed', 'i implemented', 'i improved', 'i changed', 'i modified', 'i enhanced', 'i documented', 'i rewrote', 'i refactored', 'i replaced', 'i inserted', 'i deleted', 'i moved', 'i renamed', 'i converted', 'i created', 'i wrote', 'i built', 'i cleaned up', 'i adjusted', 'these changes', 'the bot now has', 'the code now', 'i\'ve made the following', 'i made the following', 'i\'ve completely fixed', 'i completely fixed', 'here are the key improvements', 'here are the changes', 'i\'ve added comments', 'i added comments'];
					let hasFalseClaim = claimPhrases.some(p => contentLower.includes(p));

					// A successful write earlier in THIS request (or a read-only question turn) means no false-claim nudge
					if (hasFalseClaim && (requestHadWrite || step === 0 || isReadOnlyRequest)) {
						hasFalseClaim = false;
					}

					// Detect tool intent without action (short responses describing what to do)
					const toolKeywords = ['let me', "i'll", 'i will', 'i need to', 'i should', 'now i', 'i can', 'going to', 'i would like to'];
					const actionKeywords = ['read', 'edit', 'list', 'search', 'run', 'check', 'fix', 'create', 'write', 'update', 'modify', 'commit', 'apply'];
					let hasToolIntent = toolKeywords.some(k => contentLower.includes(k)) && actionKeywords.some(k => contentLower.includes(k));

					// Don't nudge for tool intent if the response is substantial or at step 0 (answering a question)
					if (hasToolIntent && !hasFalseClaim && (response.content.length > 500 || step === 0)) {
						hasToolIntent = false;
					}

					// Detect false refusal to run commands when run_command IS available in this turn
					const hasFalseRefusal = !isReadOnlyRequest && /\b(can't|cannot|not able to|unable to|do not have the ability to|don't have the ability to|no ability to)\b[\s:•\-*]{1,40}(directly\s+)?(execute|run|launch|compile|build|access)/i.test(contentLower);

					const shouldNudge = (hasFalseClaim || hasToolIntent || hasFalseRefusal) && step < maxSteps - 1 && nudgeCount < maxNudges;

					if (shouldNudge) {
						nudgeCount++;
						console.warn('[Q3Agent] Model generated text without tool calls (hasFalseClaim:', hasFalseClaim, ', hasToolIntent:', hasToolIntent, ', hasFalseRefusal:', hasFalseRefusal, '). Nudging. Step:', step, 'Nudge:', nudgeCount);
						const nudgeMsg: IQ3ChatMessage = {
							role: 'user',
							isNudge: true,
							content: hasFalseRefusal
								? 'You DO have the run_command tool available in this turn. Do NOT say you cannot run commands or launch apps — call run_command NOW (use Start-Process on Windows for GUI executables).'
								: hasFalseClaim
									? 'WARNING: You claimed to have made changes but no edit tool call succeeded in this request. The file is UNCHANGED. You MUST call apply_edit, batch_edit, or write_file to modify files. Do not describe changes in text - call the tool NOW.'
									: 'You described what you want to do but did not call any tool. Please use the tools to take action now. Do not describe what you will do - call the tool directly.',
						};
						this._conversationHistory.push(nudgeMsg);
						this._onDidResponseChunk.fire({ type: 'token', content: '\n\n*Nudging model to use tools...*\n\n' });
						continue;
					}
					if ((hasFalseClaim || hasToolIntent) && !requestHadWrite) {
						this._onDidResponseChunk.fire({
							type: 'status',
							content: 'The model described changes but did not complete the tool calls - verify the output before trusting it.',
						});
					}
					stoppedByLimit = false;
					break;
				}

				for (const toolCall of response.toolCalls) {
					this._onDidStateChange.fire('tool_executing');
					console.warn('[Q3Agent] Executing tool:', toolCall.function.name);

					// Check if approval is needed for destructive tools
					const destructiveTools = ['apply_edit', 'batch_edit', 'write_file', 'run_command', 'git_commit'];
					const autoApprove = this._configService.getValue<boolean>('q3.agent.autoApproveTools') ?? false;
					const editTools = ['apply_edit', 'batch_edit', 'write_file'];
					if (destructiveTools.includes(toolCall.function.name) && !autoApprove) {
						// Auto-approve edits to files already approved in this session
						let filePath = '';
						if (editTools.includes(toolCall.function.name)) {
							try {
								const parsedArgs = JSON.parse(toolCall.function.arguments || '{}');
								filePath = (parsedArgs.path || '').toLowerCase().replace(/\\/g, '/');
							} catch {}
						}
						const alreadyApproved = this._alwaysApprovedTools.has(toolCall.function.name) || Boolean(filePath && this._approvedFiles.has(filePath));
						if (!alreadyApproved) {
							console.warn('[Q3Agent] Waiting for user approval:', toolCall.function.name, filePath || '');
							const approved = await new Promise<boolean>((resolve) => {
								this._pendingApprovals.set(toolCall.id, { resolve, toolCall });
								this._onDidResponseChunk.fire({
									type: 'tool_approval',
									toolName: toolCall.function.name,
									toolArgs: toolCall.function.arguments,
									toolCallId: toolCall.id,
								});
							});

							if (!this._running) {
								break;
							}

							if (!approved) {
								const deniedResult = `Tool execution denied by user: ${toolCall.function.name}. Do not retry this action without asking the user first.`;
								this._onDidResponseChunk.fire({
									type: 'tool_result',
									toolName: toolCall.function.name,
									toolResult: deniedResult,
									toolCallId: toolCall.id,
								});
								const deniedMsg: IQ3ChatMessage = {
									role: 'tool',
									content: deniedResult,
									toolCallId: toolCall.id,
									toolName: toolCall.function.name,
								};
								this._conversationHistory.push(deniedMsg);
								messages.push(deniedMsg);
								continue;
							}

							// Track approved file for auto-approve of subsequent edits in this request
							if (filePath) {
								this._approvedFiles.add(filePath);
							}
						}
					}

					// Fire tool_call after approval (or for non-destructive tools)
					this._onDidResponseChunk.fire({
						type: 'tool_call',
						toolName: toolCall.function.name,
						toolArgs: toolCall.function.arguments,
						toolCallId: toolCall.id,
					});

					// Repeated identical tool calls get a notice instead of re-executing
					const callKey = toolCall.function.name + ':' + toolCall.function.arguments;
					const repeatCount = (this._repeatedCalls.get(callKey) || 0) + 1;
					this._repeatedCalls.set(callKey, repeatCount);

					let result: string;
					if (repeatCount >= 3) {
						consecutiveDuplicates++;
						result = 'You already called this tool with identical arguments and the result has not changed. Do NOT call any more tools — respond directly to the user now.';
						if (consecutiveDuplicates >= 2) {
							// Force a text-only final response on the next step to break the loop
							forceFinalText = true;
						}
					} else {
						consecutiveDuplicates = 0;
						result = await this.executeTool(toolCall);
					}
					console.warn('[Q3Agent] Tool', toolCall.function.name, 'result:', result.substring(0, 200));

					// Count only duplicate/exploration read-only calls, not fresh reads
					if (readOnlyTools.includes(toolCall.function.name)) {
						let isDuplicate = repeatCount > 1;
						if (!isDuplicate && toolCall.function.name === 'read_file' && !toolCall.invalidArgs) {
							try {
								const p = JSON.parse(toolCall.function.arguments)?.path;
								if (p && (this._readFileCounts.get(p.toLowerCase().replace(/\\/g, '/')) || 0) > 1) {
									isDuplicate = true;
								}
							} catch {}
						}
						consecutiveReads = isDuplicate ? consecutiveReads + 1 : 0;
					} else {
						consecutiveReads = 0;
						if (writeToolNames.includes(toolCall.function.name) && !result.startsWith('Error') && !result.startsWith('BLOCKED')) {
							requestHadWrite = true;
							// Workspace changed: allow re-running verification commands (e.g. node -c / tests)
							this._repeatedCalls.clear();
						}
					}
					if (consecutiveReads >= 4 && step < maxSteps - 2 && nudgeCount < maxNudges) {
						nudgeCount++;
						consecutiveReads = 0;
						console.warn('[Q3Agent] Model repeated read-only calls. Nudging to respond.');
						const readNudgeMsg: IQ3ChatMessage = {
							role: 'user',
							isNudge: true,
							content: isReadOnlyRequest
								? 'You have already read enough files. Do NOT call any more tools — provide your full answer and suggestions to the user now.'
								: 'You have read enough files. You now have sufficient context to respond. If the user asked you to analyze or explain, provide your answer now. If the user asked for changes, use apply_edit or write_file to make them. Do not read any more files.'
						};
						this._conversationHistory.push(readNudgeMsg);
						if (isReadOnlyRequest) {
							forceFinalText = true;
						}
					}
					this._onDidResponseChunk.fire({
						type: 'tool_result',
						toolName: toolCall.function.name,
						toolResult: result,
						toolCallId: toolCall.id,
					});

					// Fire file_diff chunk for apply_edit, batch_edit and write_file
					if ((toolCall.function.name === 'apply_edit' || toolCall.function.name === 'batch_edit' || toolCall.function.name === 'write_file') && this._lastFileDiff) {
						this._lastFileDiff.toolCallId = toolCall.id;
						this._onDidResponseChunk.fire(this._lastFileDiff);
						this._lastFileDiff = undefined;
					}

					// Cap tool result once on insertion so earlier messages stay immutable (preserves llama.cpp KV cache)
					const ctxSizeForCap = this._configService.getValue<number>('q3.agent.llamacpp.ctxSize') || 16384;
					const maxToolChars = Math.min(16000, Math.max(4000, Math.floor(ctxSizeForCap * 4 * 0.25)));
					let storedResult = result;
					if (storedResult.length > maxToolChars) {
						const headLen = Math.floor(maxToolChars * 0.7);
						const tailLen = Math.floor(maxToolChars * 0.25);
						storedResult = storedResult.substring(0, headLen)
							+ `\n... (truncated ${storedResult.length - headLen - tailLen} chars) ...\n`
							+ storedResult.substring(storedResult.length - tailLen);
					}
					const toolMsg: IQ3ChatMessage = { role: 'tool', content: storedResult, toolCallId: toolCall.id, toolName: toolCall.function.name };
					this._conversationHistory.push(toolMsg);
					messages.push(toolMsg);
				}
			}

			if (stoppedByLimit && this._running) {
				// Run one quick text-only wrap-up call so the user gets a clean summary of completed work
				try {
					this._onDidStateChange.fire('thinking');
					const wrapUpNudge: IQ3ChatMessage = {
						role: 'user',
						content: 'You reached the step limit for this turn. Briefly summarize what you completed so far and what remains to be done, and let the user know they can click Continue or reply "continue" to proceed. Do NOT call any tools.',
						isNudge: true,
					};
					messages.push(wrapUpNudge);
					const wrapUp = await this._llmBridge.chatStream(
						this._modelService.getCurrentModel(),
						messages,
						[],
						{
							temperature: this._configService.getValue<number>('q3.agent.temperature') ?? 0.1,
							maxTokens: 1024,
						},
						() => { },
						(progressMsg: string) => {
							if (this._running) {
								this._onDidResponseChunk.fire({ type: 'status', content: progressMsg });
							}
						}
					);
					if (wrapUp.usage) {
						this._totalUsage.promptTokens += wrapUp.usage.promptTokens;
						this._totalUsage.completionTokens += wrapUp.usage.completionTokens;
						this._totalUsage.totalTokens += wrapUp.usage.totalTokens;
					}
					if (wrapUp.content && this._running) {
						this._onDidResponseChunk.fire({ type: 'token', content: wrapUp.content });
						this._conversationHistory.push({ role: 'assistant', content: wrapUp.content });
					}
				} catch {
					// Best-effort wrap-up; still emit the friendly pause note below
				}
				this._onDidResponseChunk.fire({
					type: 'status',
					content: `Paused after ${maxSteps} steps — click Continue or reply "continue" to keep going.`,
				});
			}
			this._onDidResponseChunk.fire({ type: 'done', content: JSON.stringify(this._totalUsage) });
		} catch (err: any) {
			if (!this._running) {
				// Cancelled by user - cancel() already fired done, suppress error
			} else {
				this._onDidResponseChunk.fire({ type: 'error', error: err?.message || String(err) });
			}
		} finally {
			this._running = false;
			this._onDidStateChange.fire('idle');
		}
	}

	/**
	 * Returns a version of the tool call arguments safe to store in history.
	 * Long string fields are summarized inside the JSON object so the stored
	 * arguments remain parseable (unlike a truncated raw JSON string).
	 */
	private _summarizeToolCallArgsForHistory(name: string, argsJson: string, invalidArgs?: boolean): string {
		if (invalidArgs) {
			return '{"_error":"arguments were truncated or malformed"}';
		}
		if (argsJson.length <= 8000) {
			return argsJson;
		}
		try {
			const args = JSON.parse(argsJson);
			for (const key of Object.keys(args)) {
				const v = args[key];
				if (typeof v === 'string' && v.length > 2000) {
					args[key] = v.substring(0, 500) + `\n...[${v.length} chars total - truncated in history]`;
				}
			}
			return JSON.stringify(args);
		} catch {
			return '{"_error":"arguments were truncated or malformed"}';
		}
	}

	/**
	 * Detects read-only questions / code-review / suggestion prompts so write tools
	 * are omitted from the LLM tool list until the user explicitly asks for changes.
	 */
	private _isReadOnlyPrompt(prompt: string): boolean {
		const p = prompt.trim().toLowerCase();
		if (!p) { return false; }

		// Explicit requests to perform edits or run actions always get full tools
		const explicitEditRe = /\b(go ahead|do it|proceed|make the changes|apply (these|those|the|all|#)|please (fix|edit|add|update|change|refactor|implement|create|write|remove|delete|rename|commit|run)|can you (fix|edit|add|update|change|refactor|implement|create|write|remove|delete|rename|commit|run)|could you (fix|edit|add|update|change|refactor|implement|create|write|remove|delete|rename|commit|run))\b/;
		if (explicitEditRe.test(p)) {
			return false;
		}
		// Starts with an imperative edit verb (e.g. "fix the bug", "add a comment", "refactor index.js")
		const startsWithImperativeEditRe = /^(fix|edit|add|update|change|modify|refactor|implement|create|write|remove|delete|rename|install|run|commit|revert)\b/;
		if (startsWithImperativeEditRe.test(p)) {
			return false;
		}

		// Question / review / suggestion / analysis intents -> read-only tools only
		const readOnlyIntentRe = /\b(suggest|suggestions|recommend|recommendations|analyze|analyse|analysis|review|audit|overview|explain|describe|summarize|summarise|how does|what does|what is|what are|why does|why is|why didn't|why didnt|why did you|didn't you|didnt you|any (issues|bugs|problems|improvements|errors)|issues to fix|bugs to fix|check (for|to see if)|tell me)\b/;
		if (readOnlyIntentRe.test(p)) {
			return true;
		}

		return false;
	}

	private buildContext(request: IQ3AgentRequest): string {
		const parts: string[] = [];
		const isFollowUp = this._conversationHistory.length > 0;
		const rootPath = request.context?.workspaceRoot;

		if (request.context?.activeFile) {
			const f = request.context.activeFile;
			const relPath = rootPath && f.path.startsWith(rootPath)
				? f.path.substring(rootPath.length).replace(/^[\\\/]/, '')
				: f.path;
			const refersToActiveFile = /\b(this file|current file|open file|this tab|this code|this function|this class|this script)\b/i.test(request.prompt);
			if (f.selection) {
				parts.push(`Active file: ${relPath} (${f.language})`);
				if (f.cursorLine) {
					parts.push(`Cursor: line ${f.cursorLine}, column ${f.cursorColumn || 1}`);
				}
				parts.push(`Selected text:\n\`\`\`${f.language}\n${f.selection}\n\`\`\``);
			} else if (isFollowUp && !refersToActiveFile) {
				// Omit active tab on follow-up turns unless the user refers to it, so it doesn't hijack project-wide scope
			} else {
				parts.push(`Active editor tab: ${relPath} (${f.language}) — only focus on this file if the user refers to it`);
				if (f.cursorLine) {
					parts.push(`Cursor: line ${f.cursorLine}, column ${f.cursorColumn || 1}`);
				}
				if (f.content) {
					if (f.content.length <= 3000) {
						parts.push(`File content:\n\`\`\`${f.language}\n${f.content}\n\`\`\``);
					} else {
						parts.push(`File: ${relPath} (${f.content.length} chars - use read_file to view)`);
					}
				}
			}
		}

		if (request.context?.openTabs && request.context.openTabs.length > 0) {
			const tabs = request.context.openTabs.map(p => {
				const rel = rootPath && p.startsWith(rootPath)
					? p.substring(rootPath.length).replace(/^[\\\/]/, '')
					: p;
				return rel;
			});
			parts.push(`Open tabs: ${tabs.join(', ')}`);
		}

		if (rootPath) {
			parts.push(`Workspace root: ${rootPath}`);
		}

		if (parts.length > 0) {
			return parts.join('\n') + '\n\n';
		}
		return '';
	}

	private _trimHistory(keepMessage: IQ3ChatMessage): void {
		const ctxSize = this._configService.getValue<number>('q3.agent.llamacpp.ctxSize') || 16384;
		const CHARS_PER_TOKEN = 4;
		// Hysteresis thresholds: only trim when exceeding 75% of ctxSize, then drop
		// down to 50% in one batch so the next several steps get 100% KV-cache hits
		// instead of invalidating the cache on every single step.
		const HIGH_WATER_CHARS = Math.max(4096, Math.floor(ctxSize * 0.75)) * CHARS_PER_TOKEN;
		const LOW_WATER_CHARS = Math.max(3072, Math.floor(ctxSize * 0.50)) * CHARS_PER_TOKEN;

		let totalChars = this._conversationHistory.reduce((sum, m) => sum + m.content.length, 0);
		if (totalChars <= HIGH_WATER_CHARS) {
			return;
		}

		// Drop oldest message groups down to LOW_WATER_CHARS. Never drop the current
		// request's user message or anything after it, and only cut at group boundaries
		// so 'tool' messages are never separated from their assistant 'tool_calls'.
		let droppedCount = 0;
		while (totalChars > LOW_WATER_CHARS && this._conversationHistory.indexOf(keepMessage) > 0) {
			let end = 1;
			while (end < this._conversationHistory.length && this._conversationHistory[end].role === 'tool' && this._conversationHistory.indexOf(keepMessage) > end) {
				end++;
			}
			const removed = this._conversationHistory.splice(0, end);
			droppedCount += removed.length;
			totalChars -= removed.reduce((s, m) => s + m.content.length, 0);
		}
		if (droppedCount > 0) {
			console.warn(`[Q3Agent] Trimmed ${droppedCount} old history messages (~${Math.round(totalChars / CHARS_PER_TOKEN)} tokens remaining)`);
		}
	}

	private async executeTool(toolCall: IQ3ToolCall): Promise<string> {
		if (toolCall.invalidArgs) {
			return `Error: the arguments for ${toolCall.function.name} were malformed or truncated (likely exceeded the token limit). The tool was NOT executed. Retry with smaller arguments - for large files prefer apply_edit/batch_edit on a specific region over write_file.`;
		}
		let args: any;
		try {
			args = JSON.parse(toolCall.function.arguments);
		} catch {
			return `Error: Invalid tool arguments: ${toolCall.function.arguments.substring(0, 500)}`;
		}

		const pathKey = typeof args?.path === 'string' ? args.path.toLowerCase().replace(/\\/g, '/') : '';

		// Hard-block edit tools after repeated failures on the same file
		const editToolNames = ['apply_edit', 'batch_edit'];
		if (editToolNames.includes(toolCall.function.name) && pathKey) {
			const failCount = this._applyEditFailures.get(pathKey) || 0;
			if (failCount >= 2) {
				console.warn('[Q3Agent] BLOCKING', toolCall.function.name, 'on', args.path, '- failed', failCount, 'times.');
				return `BLOCKED: ${toolCall.function.name} has failed ${failCount} times on ${args.path}. Re-read the file region with read_file (use start_line/end_line for large files) to get the exact current text, or use write_file to rewrite the ENTIRE file with correct content.`;
			}
		}

		switch (toolCall.function.name) {
			case 'read_file':
				if (typeof args.path !== 'string' || !args.path) { return 'Error: read_file requires a "path" string.'; }
				return await this.toolReadFile(args.path, args.start_line, args.end_line);
			case 'list_dir':
				if (typeof args.path !== 'string') { return 'Error: list_dir requires a "path" string.'; }
				return await this.toolListDir(args.path);
			case 'apply_edit':
				if (typeof args.path !== 'string' || !args.path) { return 'Error: apply_edit requires a "path" string.'; }
				if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
					return 'Error: apply_edit requires "old_string" and "new_string" strings. If your arguments were cut off, retry with a shorter edit.';
				}
				return await this.toolApplyEdit(args.path, args.old_string, args.new_string, args.replace_all === true);
			case 'batch_edit':
				if (typeof args.path !== 'string' || !args.path) { return 'Error: batch_edit requires a "path" string.'; }
				if (!Array.isArray(args.edits) || args.edits.some((e: any) => typeof e?.old_string !== 'string' || typeof e?.new_string !== 'string')) {
					return 'Error: batch_edit requires "edits" to be an array of {old_string, new_string} objects. If your arguments were cut off, retry with fewer edits.';
				}
				return await this.toolBatchEdit(args.path, args.edits);
			case 'write_file':
				if (typeof args.path !== 'string' || !args.path) { return 'Error: write_file requires a "path" string.'; }
				if (typeof args.content !== 'string') {
					return 'Error: write_file requires a "content" string. If your arguments were cut off, the file is too large for one write - use apply_edit/batch_edit on smaller regions instead.';
				}
				return await this.toolWriteFile(args.path, args.content);
			case 'run_command':
				if (typeof args.command !== 'string' || !args.command) { return 'Error: run_command requires a "command" string.'; }
				return await this.toolRunCommand(args.command);
			case 'grep_search':
				if (typeof args.pattern !== 'string' || !args.pattern) { return 'Error: grep_search requires a "pattern" string.'; }
				return await this.toolGrepSearch(args.pattern, args.path ?? '.', args.include);
			case 'git_status':
				return await this.toolGitStatus();
			case 'git_commit':
				if (typeof args.message !== 'string' || !args.message) { return 'Error: git_commit requires a "message" string.'; }
				return await this.toolGitCommit(args.message);
			case 'read_diagnostics':
				return await this.toolReadDiagnostics();
			default:
				return `Error: Unknown tool: ${toolCall.function.name}`;
		}
	}

	/**
	 * Reads file text, preferring the open text model so edits validate
	 * against what the user actually sees (including unsaved changes).
	 */
	private async _readFileText(uri: URI): Promise<string> {
		const model = this._textFileService.files.get(uri);
		if (model?.isResolved() && model.textEditorModel) {
			return model.textEditorModel.getValue();
		}
		const content = await this._fileService.readFile(uri);
		return content.value.toString();
	}

	/**
	 * Writes file text. When the file is open in an editor, updates the text
	 * model and saves so the buffer and disk stay in sync (and undo works).
	 */
	private async _writeFileText(uri: URI, text: string): Promise<void> {
		const retryDelays = [300, 600, 1200];
		for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
			try {
				const model = this._textFileService.files.get(uri);
				if (model?.isResolved() && model.textEditorModel) {
					model.textEditorModel.setValue(text);
					const saved = await model.save();
					if (!saved) {
						throw new Error('Failed to save the file after applying the edit.');
					}
					return;
				}
				await this._fileService.writeFile(uri, VSBuffer.fromString(text));
				return;
			} catch (err: any) {
				const msg = String(err?.message || err);
				const isTransientLock = /EBUSY|EPERM|resource busy|locked/i.test(msg);
				if (isTransientLock && attempt < retryDelays.length) {
					await new Promise<void>(r => setTimeout(r, retryDelays[attempt]));
					continue;
				}
				throw err;
			}
		}
	}

	private _cacheKey(path: string, range?: string): string {
		return path.toLowerCase().replace(/\\/g, '/') + (range ?? '');
	}

	private async toolReadFile(path: string, startLine?: number, endLine?: number): Promise<string> {
		if (/\.(exe|dll|pdb|obj|lib|so|dylib|node|zip|7z|tar|gz|png|jpg|jpeg|gif|ico|bmp|pdf|gguf|bin|wasm)$/i.test(path)) {
			return `Binary file (cannot be read as text): ${path}. Use run_command (e.g. Start-Process on Windows) to execute binaries.`;
		}
		const hasRange = startLine !== undefined || endLine !== undefined;
		const cacheKey = this._cacheKey(path, hasRange ? `#${startLine ?? 1}-${endLine ?? 'end'}` : '');
		if (this._readFileCache.has(cacheKey)) {
			const readCount = (this._readFileCounts.get(cacheKey) || 1) + 1;
			this._readFileCounts.set(cacheKey, readCount);
			if (readCount >= 3) {
				return this._readFileCache.get(cacheKey) + '\n\n[WARNING: You have read this content ' + readCount + ' times and it has NOT changed. Do NOT read it again - proceed with apply_edit/batch_edit/write_file or respond to the user.]';
			}
			return this._readFileCache.get(cacheKey) + '\n[Already read - cached result. Use apply_edit/batch_edit/write_file to make changes.]';
		}
		this._readFileCounts.set(cacheKey, 1);
		try {
			const uri = this.resolvePath(path);
			const rawText = await this._readFileText(uri);
			if (rawText.slice(0, 2048).includes('\0')) {
				return `Binary file (contains NUL bytes, cannot be read as text): ${path}. Use run_command (e.g. Start-Process on Windows) to execute binaries.`;
			}
			const text = rawText.replace(/\r\n/g, '\n');
			let out: string;
			if (hasRange) {
				const lines = text.split('\n');
				const s = Math.max(1, Math.floor(startLine ?? 1));
				const e = Math.min(lines.length, Math.floor(endLine ?? lines.length));
				if (s > e) {
					return `Error: invalid line range ${s}-${e} for ${path} (file has ${lines.length} lines)`;
				}
				out = lines.slice(s - 1, e).join('\n') + `\n\n[lines ${s}-${e} of ${lines.length}]`;
			} else {
				const MAX_FILE_CHARS = 30000;
				if (text.length > MAX_FILE_CHARS) {
					const lastLine = text.substring(0, MAX_FILE_CHARS).split('\n').length;
					out = text.substring(0, MAX_FILE_CHARS) + `... (truncated at line ${lastLine} of ${text.split('\n').length} lines / ${text.length} chars - use start_line/end_line to read more)`;
				} else {
					out = text;
				}
			}
			this._readFileCache.set(cacheKey, out);
			// A fresh read gives the model current content - clear the edit block
			this._applyEditFailures.delete(this._cacheKey(path));
			return out;
		} catch (err: any) {
			return `Error reading file: ${err?.message}`;
		}
	}

	private async toolListDir(path: string): Promise<string> {
		try {
			const uri = this.resolvePath(path);
			const stat = await this._fileService.resolve(uri);
			if (stat.children) {
				return stat.children.map(e => `${e.name}${e.isDirectory ? '/' : ''}`).join('\n');
			}
			return 'Empty directory';
		} catch (err: any) {
			return `Error listing directory: ${err?.message}`;
		}
	}

	private async toolApplyEdit(path: string, oldString: string, newString: string, replaceAll: boolean): Promise<string> {
		const pathKey = this._cacheKey(path);
		try {
			const uri = this.resolvePath(path);
			const text = await this._readFileText(uri);

			// Normalize line endings to LF for consistent processing
			const normalizedText = text.replace(/\r\n/g, '\n');

			// Run the multi-pass normalization pipeline to reconcile LLM text with on-disk text
			const normalized = normalizeEditStrings(normalizedText, oldString.replace(/\r\n/g, '\n'), newString.replace(/\r\n/g, '\n'));
			let finalOldString = normalized.oldString;
			let finalNewString = normalized.newString;

			// When deleting text, consume trailing newline to avoid leaving blank lines
			finalOldString = maybeAugmentOldStringForDeletion(normalizedText, finalOldString, finalNewString);

			// Count occurrences to determine if the edit can be applied
			const occurrences = countOccurrences(normalizedText, finalOldString);

			if (occurrences === 0) {
				this._readFileCache.delete(pathKey);
				const failCount = (this._applyEditFailures.get(pathKey) || 0) + 1;
				this._applyEditFailures.set(pathKey, failCount);
				console.warn('[Q3Agent] apply_edit FAILED on', path, '(attempt', failCount, ')');
				const hint = findClosestMatchHint(normalizedText, oldString.replace(/\r\n/g, '\n'));
				const suffix = hint ? ` The closest match in the file is:\n${hint}\nCopy the EXACT text shown above as your new old_string.` : ' Re-read the file region with read_file (use start_line/end_line) to get the exact current text.';
				return 'Error: old_string not found in ' + path + '. Your old_string does not match the file content.' + suffix;
			}

			if (!replaceAll && occurrences > 1) {
				return `Error: old_string matches ${occurrences} locations in ${path}. Provide more context to make the match unique, or set replace_all to true.`;
			}

			if (finalOldString === finalNewString) {
				return `Error: old_string and new_string are identical in ${path}. No changes to apply.`;
			}

			// Use safe literal replacement to avoid $ interpretation issues
			const newNormalizedText = safeLiteralReplace(normalizedText, finalOldString, finalNewString, replaceAll);

			if (newNormalizedText === normalizedText) {
				return `Error: replacement produced no changes in ${path}.`;
			}

			// Preserve original line ending style
			const hasCRLF = text.includes('\r\n');
			const finalText = hasCRLF ? newNormalizedText.replace(/\n/g, '\r\n') : newNormalizedText;

			await this._writeFileText(uri, finalText);
			this._lastFileDiff = this._computeDiff(path, text, finalText);
			this._readFileCache.delete(pathKey);
			this._applyEditFailures.delete(pathKey);

			// Build success message with updated snippet so sequential edits stay in sync
			const snippet = extractEditSnippet(normalizedText, newNormalizedText);
			if (snippet) {
				const snippetLines = snippet.content.split('\n');
				const excerpt = snippetLines.length <= 40
					? `\nUpdated region (lines ${snippet.startLine}-${snippet.endLine}):\n\`\`\`\n${snippet.content}\n\`\`\``
					: '';
				return `Successfully edited ${path} (lines ${snippet.startLine}-${snippet.endLine} of ${snippet.totalLines})${excerpt}`;
			}
			return `Successfully edited ${path}`;
		} catch (err: any) {
			return `Error editing file: ${err?.message}`;
		}
	}

	private async toolWriteFile(path: string, content: string): Promise<string> {
		const pathKey = this._cacheKey(path);
		try {
			const uri = this.resolvePath(path);
			let oldText = '';
			try {
				oldText = await this._readFileText(uri);
			} catch { /* file doesn't exist yet */ }
			// Preserve original line ending style
			const finalText = oldText.includes('\r\n') && !content.includes('\r\n')
				? content.replace(/\n/g, '\r\n')
				: content;
			await this._writeFileText(uri, finalText);
			this._lastFileDiff = this._computeDiff(path, oldText, finalText);
			this._readFileCache.delete(pathKey);
			this._applyEditFailures.delete(pathKey);
			return `Successfully wrote ${path}`;
		} catch (err: any) {
			return `Error writing file: ${err?.message}`;
		}
	}

	private async toolBatchEdit(path: string, edits: { old_string: string; new_string: string; replace_all?: boolean }[]): Promise<string> {
		const pathKey = this._cacheKey(path);
		try {
			const uri = this.resolvePath(path);
			const text = await this._readFileText(uri);
			let normalizedText = text.replace(/\r\n/g, '\n');
			const results: string[] = [];
			let successCount = 0;
			let failCount = 0;
			let firstFailedOld = '';

			for (let i = 0; i < edits.length; i++) {
				const edit = edits[i];
				const replaceAll = edit.replace_all === true;
				const normalized = normalizeEditStrings(normalizedText, edit.old_string.replace(/\r\n/g, '\n'), edit.new_string.replace(/\r\n/g, '\n'));
				let finalOldString = normalized.oldString;
				let finalNewString = normalized.newString;
				finalOldString = maybeAugmentOldStringForDeletion(normalizedText, finalOldString, finalNewString);
				const occurrences = countOccurrences(normalizedText, finalOldString);

				if (occurrences === 0) {
					failCount++;
					if (!firstFailedOld) { firstFailedOld = edit.old_string.replace(/\r\n/g, '\n'); }
					results.push(`Edit ${i + 1}: old_string not found`);
					continue;
				}
				if (!replaceAll && occurrences > 1) {
					failCount++;
					results.push(`Edit ${i + 1}: old_string matches ${occurrences} locations`);
					continue;
				}
				if (finalOldString === finalNewString) {
					results.push(`Edit ${i + 1}: identical, skipped`);
					continue;
				}
				const newText = safeLiteralReplace(normalizedText, finalOldString, finalNewString, replaceAll);
				if (newText === normalizedText) {
					results.push(`Edit ${i + 1}: no changes`);
					continue;
				}
				normalizedText = newText;
				successCount++;
				results.push(`Edit ${i + 1}: OK`);
			}

			if (successCount === 0) {
				this._readFileCache.delete(pathKey);
				const batchFailCount = (this._applyEditFailures.get(pathKey) || 0) + 1;
				this._applyEditFailures.set(pathKey, batchFailCount);
				console.warn('[Q3Agent] batch_edit FAILED on', path, '(attempt', batchFailCount, ')');
				const hint = firstFailedOld ? findClosestMatchHint(normalizedText, firstFailedOld) : null;
				const suffix = hint ? ` The closest match in the file is:\n${hint}\nCopy the EXACT text shown above as your new old_string.` : ' Re-read the file region with read_file (use start_line/end_line) to get the exact current text.';
				return 'Error: no edits applied to ' + path + '. ' + results.join('; ') + '. Your old_string does not match the file content.' + suffix;
			}

			const hasCRLF = text.includes('\r\n');
			const finalText = hasCRLF ? normalizedText.replace(/\n/g, '\r\n') : normalizedText;
			await this._writeFileText(uri, finalText);
			this._lastFileDiff = this._computeDiff(path, text, finalText);
			this._readFileCache.delete(pathKey);
			this._applyEditFailures.delete(pathKey);
			const snippet = extractEditSnippet(text.replace(/\r\n/g, '\n'), normalizedText);
			let excerpt = '';
			if (snippet) {
				const snippetLines = snippet.content.split('\n');
				if (snippetLines.length <= 40) {
					excerpt = `\nUpdated region (lines ${snippet.startLine}-${snippet.endLine} of ${snippet.totalLines}):\n\`\`\`\n${snippet.content}\n\`\`\``;
				}
			}
			return `Successfully applied ${successCount} of ${edits.length} edits to ${path}` + (failCount > 0 ? `. Failed: ` + results.filter(r => r.includes('not found') || r.includes('matches')).join('; ') : '') + excerpt;
		} catch (err: any) {
			return `Error in batch edit: ${err?.message}`;
		}
	}
	private _computeDiff(filePath: string, oldText: string, newText: string): IQ3AgentResponseChunk {
		const oldLines = oldText.replace(/\r\n/g, '\n').split('\n');
		const newLines = newText.replace(/\r\n/g, '\n').split('\n');
		const diffLines: { type: 'add' | 'del' | 'context'; text: string; oldLine?: number; newLine?: number }[] = [];
		const maxDiffLines = 200;
		let added = 0;
		let removed = 0;

		// Trim common prefix and suffix to keep DP small on large files
		let prefix = 0;
		while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
			prefix++;
		}
		let oldEnd = oldLines.length;
		let newEnd = newLines.length;
		while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
			oldEnd--;
			newEnd--;
		}

		const m = oldEnd - prefix;
		const n = newEnd - prefix;

		if (m * n <= 250000) {
			// Standard LCS dynamic programming on the changed slice
			const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
			for (let i = m - 1; i >= 0; i--) {
				for (let j = n - 1; j >= 0; j--) {
					if (oldLines[prefix + i] === newLines[prefix + j]) {
						dp[i][j] = dp[i + 1][j + 1] + 1;
					} else {
						dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
					}
				}
			}

			let i = 0;
			let j = 0;
			while (i < m || j < n) {
				if (i < m && j < n && oldLines[prefix + i] === newLines[prefix + j]) {
					if (diffLines.length < maxDiffLines) {
						diffLines.push({ type: 'context', text: oldLines[prefix + i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
					}
					i++;
					j++;
				} else if (i < m && (j >= n || dp[i + 1][j] >= dp[i][j + 1])) {
					if (diffLines.length < maxDiffLines) {
						diffLines.push({ type: 'del', text: oldLines[prefix + i], oldLine: prefix + i + 1 });
					}
					removed++;
					i++;
				} else {
					if (diffLines.length < maxDiffLines) {
						diffLines.push({ type: 'add', text: newLines[prefix + j], newLine: prefix + j + 1 });
					}
					added++;
					j++;
				}
			}
		} else {
			// Fallback for huge changed blocks
			for (let i = 0; i < m; i++) {
				if (diffLines.length < maxDiffLines) {
					diffLines.push({ type: 'del', text: oldLines[prefix + i], oldLine: prefix + i + 1 });
				}
				removed++;
			}
			for (let j = 0; j < n; j++) {
				if (diffLines.length < maxDiffLines) {
					diffLines.push({ type: 'add', text: newLines[prefix + j], newLine: prefix + j + 1 });
				}
				added++;
			}
		}

		return { type: 'file_diff', filePath, diffLines, content: `+${added} -${removed}`, oldText, newText };
	}

	private _stripAnsi(text: string): string {
		// Strip CSI, OSC, and single-char ANSI escape sequences
		return text
			.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
			.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
			.replace(/\x1b[@-Z\\-_]/g, '')
			.replace(/\r\n/g, '\n')
			.replace(/\r/g, '\n');
	}

	private async _runProcessInTerminal(
		name: string,
		executable: string,
		args: string[],
		timeoutMs: number,
		onProgress?: (lastLine: string, elapsedSec: number) => void,
	): Promise<{ output: string; exitCode: number | undefined; timedOut: boolean; launchError?: string }> {
		const workspace = this._workspaceService.getWorkspace();
		const cwd = workspace.folders.length > 0 ? workspace.folders[0].uri.fsPath : undefined;

		const terminal = await this._terminalService.createTerminal({
			config: {
				name,
				executable,
				args,
				cwd,
				isTransient: true,
				hideFromUser: true,
			},
		});

		const MAX_OUTPUT_CHARS = 20000;
		let output = '';
		let truncated = false;
		let lastLine = '';
		const startTime = Date.now();

		return new Promise((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let progressTimer: ReturnType<typeof setInterval> | undefined;

			const finish = (exitCode: number | undefined, timedOut: boolean, launchError?: string) => {
				if (settled) { return; }
				settled = true;
				if (timer) { clearTimeout(timer); }
				if (progressTimer) { clearInterval(progressTimer); }
				dataListener.dispose();
				exitListener.dispose();
				// Defer dispose so TerminalInstance._onProcessExit finishes before disposal
				setTimeout(() => {
					try { terminal.dispose(); } catch { /* ignore */ }
				}, 50);
				const cleaned = this._stripAnsi(output).trim();
				resolve({
					output: truncated ? cleaned + '\n... (output truncated)' : cleaned,
					exitCode,
					timedOut,
					launchError,
				});
			};

			const dataListener = terminal.onData((data) => {
				if (output.length < MAX_OUTPUT_CHARS) {
					output += data;
					if (output.length >= MAX_OUTPUT_CHARS) {
						output = output.slice(0, MAX_OUTPUT_CHARS);
						truncated = true;
					}
				}
				if (onProgress) {
					const cleanChunk = this._stripAnsi(data);
					const lines = cleanChunk.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('__Q3_EXIT__:'));
					if (lines.length > 0) {
						lastLine = lines[lines.length - 1];
					}
				}
			});

			if (onProgress) {
				progressTimer = setInterval(() => {
					if (!settled && this._running) {
						const elapsedSec = Math.floor((Date.now() - startTime) / 1000);
						if (elapsedSec >= 2) {
							onProgress(lastLine, elapsedSec);
						}
					}
				}, 1000);
			}

			const exitListener = terminal.onExit((exit) => {
				if (typeof exit === 'object' && exit !== null) {
					finish(exit.code, false, exit.message);
				} else {
					finish(exit, false);
				}
			});

			timer = setTimeout(() => {
				finish(undefined, true);
			}, timeoutMs);
		});
	}

	private _normalizePowerShellCommand(command: string): string {
		// Replace unquoted `&&` with `; ` so bash-style chained commands work in PowerShell 5.1
		let result = '';
		let inSingle = false;
		let inDouble = false;
		for (let i = 0; i < command.length; i++) {
			const ch = command[i];
			if (ch === "'" && !inDouble) {
				inSingle = !inSingle;
				result += ch;
			} else if (ch === '"' && !inSingle && command[i - 1] !== '`') {
				inDouble = !inDouble;
				result += ch;
			} else if (!inSingle && !inDouble && ch === '&' && command[i + 1] === '&') {
				result += ';';
				i++;
			} else {
				result += ch;
			}
		}
		return result;
	}

	private _encodePsCommand(script: string): string {
		let binary = '';
		for (let i = 0; i < script.length; i++) {
			const code = script.charCodeAt(i);
			binary += String.fromCharCode(code & 0xff, (code >> 8) & 0xff);
		}
		return btoa(binary);
	}

	private async toolRunCommand(command: string): Promise<string> {
		try {
			// Capture the real exit code via a sentinel and exit the wrapper shell with 0
			// so VS Code does not pop up "The terminal process terminated with exit code: 1" notifications.
			// On Windows, execute via Invoke-Expression inside try/catch using -EncodedCommand so even
			// PowerShell parse/syntax errors never exit non-zero or trigger VS Code error toasts.
			const executable = isWindows ? 'powershell.exe' : '/bin/sh';
			let args: string[];
			if (isWindows) {
				const normalized = this._normalizePowerShellCommand(command);
				const escapedCmd = normalized.replace(/'/g, "''");
				const psScript = [
					`$env:GIT_PAGER = 'cat'`,
					`$env:PAGER = 'cat'`,
					`$q3ec = 0`,
					`try {`,
					`  $global:LASTEXITCODE = 0`,
					`  Invoke-Expression '${escapedCmd}'`,
					`  if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { $q3ec = $LASTEXITCODE } elseif (-not $?) { $q3ec = 1 }`,
					`} catch {`,
					`  Write-Output $_.Exception.Message`,
					`  $q3ec = 1`,
					`}`,
					`Write-Output "__Q3_EXIT__:$q3ec"`,
					`exit 0`,
				].join('\n');
				args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', this._encodePsCommand(psScript)];
			} else {
				const wrappedCmd = `GIT_PAGER=cat PAGER=cat ${command}; printf '\\n__Q3_EXIT__:%d\\n' $?; exit 0`;
				args = ['-c', wrappedCmd];
			}
			const shortCmd = command.length > 42 ? command.slice(0, 42) + '…' : command;
			const res = await this._runProcessInTerminal('Q3 Agent', executable, args, 300000, (lastLine, elapsedSec) => {
				const tail = lastLine ? ` — ${lastLine.slice(0, 65)}` : '';
				this._onDidResponseChunk.fire({
					type: 'status',
					content: `Running \`${shortCmd}\` (${elapsedSec}s)${tail}`,
				});
			});
			if (res.launchError) {
				return `Error launching command: ${res.launchError}`;
			}
			let exitCode = res.exitCode;
			let cleanedOutput = res.output;
			const markerMatch = cleanedOutput.match(/(?:^|\n)__Q3_EXIT__:(\d+)\s*$/);
			if (markerMatch) {
				exitCode = parseInt(markerMatch[1], 10);
				cleanedOutput = cleanedOutput.slice(0, markerMatch.index).trim();
			}
			const header = res.timedOut
				? `Command timed out after 300s: ${command}`
				: `Exit code: ${exitCode ?? 'unknown'}`;
			return cleanedOutput ? `${header}\n${cleanedOutput}` : `${header}\n(no output)`;
		} catch (err: any) {
			return `Error running command: ${err?.message}`;
		}
	}

	private async toolGrepSearch(pattern: string, path: string, include?: string): Promise<string> {
		try {
			const uri = this.resolvePath(path);
			let regex: RegExp;
			try {
				regex = new RegExp(pattern, 'i');
			} catch (e: any) {
				return `Error: invalid regex pattern "${pattern}": ${e?.message || e}`;
			}
			const results: string[] = [];
			const maxResults = 50;
			const maxFileBytes = 1024 * 1024; // 1 MB cap to avoid reading huge/binary files
			let includeGlob: RegExp | null = null;
			if (include) {
				const escaped = include.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
				includeGlob = new RegExp(`^${escaped}$`, 'i');
			}

			const searchDir = async (dirUri: URI, depth: number): Promise<void> => {
				if (results.length >= maxResults || depth > 5) { return; }
				const stat = await this._fileService.resolve(dirUri, { resolveMetadata: true });
				if (!stat.children) { return; }
				for (const child of stat.children) {
					if (results.length >= maxResults) { return; }
					if (child.isDirectory) {
						if (child.name.startsWith('.') || child.name === 'node_modules' || child.name === '.git') { continue; }
						await searchDir(child.resource, depth + 1);
					} else {
						if (includeGlob && !includeGlob.test(child.name)) { continue; }
						if (typeof child.size === 'number' && child.size > maxFileBytes) { continue; }
						try {
							const content = await this._fileService.readFile(child.resource);
							// Skip binary files containing NUL bytes in the first 4KB
							const raw = content.value.buffer;
							const probeLen = Math.min(raw.length, 4096);
							let isBinary = false;
							for (let b = 0; b < probeLen; b++) {
								if (raw[b] === 0) { isBinary = true; break; }
							}
							if (isBinary) { continue; }

							const text = content.value.toString();
							const lines = text.split('\n');
							const relPath = child.resource.fsPath.replace(this._workspaceService.getWorkspace().folders[0]?.uri.fsPath || '', '').replace(/^[\\/]/, '');
							for (let i = 0; i < lines.length; i++) {
								if (results.length >= maxResults) { break; }
								if (regex.test(lines[i])) {
									results.push(`${relPath}:${i + 1}: ${lines[i].trim()}`);
								}
							}
						} catch { /* skip unreadable files */ }
					}
				}
			};

			await searchDir(uri, 0);
			if (results.length === 0) { return 'No matches found.'; }
			return results.join('\n') + (results.length >= 50 ? '\n... (truncated at 50 results)' : '');
		} catch (err: any) {
			return `Error searching: ${err?.message}`;
		}
	}

	private async _hasGitRepo(): Promise<boolean> {
		const workspace = this._workspaceService.getWorkspace();
		if (workspace.folders.length === 0) {
			return false;
		}
		try {
			return await this._fileService.exists(URI.joinPath(workspace.folders[0].uri, '.git'));
		} catch {
			return false;
		}
	}

	private async toolGitStatus(): Promise<string> {
		try {
			if (!(await this._hasGitRepo())) {
				return 'Not a git repository (no .git directory in workspace).';
			}
			const res = await this._runProcessInTerminal('Q3 Agent: Git', 'git', ['status', '--short'], 15000);
			if (res.launchError) {
				return `Error getting git status: ${res.launchError}`;
			}
			if (res.timedOut) {
				return 'Error: git status timed out after 15s.';
			}
			if (res.exitCode !== 0) {
				return `Error: git status exited with code ${res.exitCode}\n${res.output}`;
			}
			return res.output || 'Working tree is clean (no modified or untracked files).';
		} catch (err: any) {
			return `Error getting git status: ${err?.message}`;
		}
	}

	private async toolGitCommit(message: string): Promise<string> {
		try {
			if (!(await this._hasGitRepo())) {
				return 'Error: not a git repository (no .git directory in workspace).';
			}
			const cleanMessage = message.replace(/[\r\n\0]+/g, ' ').trim();
			if (!cleanMessage) {
				return 'Error: commit message cannot be empty.';
			}
			const addRes = await this._runProcessInTerminal('Q3 Agent: Git', 'git', ['add', '-A'], 15000);
			if (addRes.launchError) {
				return `Error running git add: ${addRes.launchError}`;
			}
			if (addRes.timedOut || addRes.exitCode !== 0) {
				return `Error: git add failed (exit code ${addRes.exitCode ?? 'timeout'})\n${addRes.output}`;
			}
			const commitRes = await this._runProcessInTerminal('Q3 Agent: Git', 'git', ['commit', '-m', cleanMessage], 15000);
			if (commitRes.launchError) {
				return `Error running git commit: ${commitRes.launchError}`;
			}
			if (commitRes.timedOut || commitRes.exitCode !== 0) {
				return `Error: git commit failed (exit code ${commitRes.exitCode ?? 'timeout'})\n${commitRes.output}`;
			}
			return commitRes.output || `Committed changes with message: ${cleanMessage}`;
		} catch (err: any) {
			return `Error committing: ${err?.message}`;
		}
	}

	private async toolReadDiagnostics(): Promise<string> {
		try {
			const markers = this._markerService.read();
			if (markers.length === 0) { return 'No diagnostics found.'; }
			const results: string[] = [];
			const maxResults = 50;
			const rootPath = this._workspaceService.getWorkspace().folders[0]?.uri.fsPath || '';
			for (const marker of markers) {
				if (results.length >= maxResults) { break; }
				const relPath = marker.resource.fsPath.replace(rootPath, '').replace(/^[\\/]/, '');
				const severity = marker.severity === 8 ? 'ERROR' : marker.severity === 4 ? 'WARNING' : 'INFO';
				results.push(`${severity}: ${relPath}:${marker.startLineNumber} - ${marker.message}`);
			}
			return results.join('\n') + (markers.length > maxResults ? `\n... (${markers.length - maxResults} more not shown)` : '');
		} catch (err: any) {
			return `Error reading diagnostics: ${err?.message}`;
		}
	}

	private resolvePath(path: string): URI {
		const workspace = this._workspaceService.getWorkspace();
		let resolved: URI;
		if (path.startsWith('file://')) {
			resolved = URI.parse(path);
		} else if (/^[a-zA-Z]:[\\\/]/.test(path) || path.startsWith('/')) {
			resolved = URI.file(path);
		} else if (workspace.folders.length > 0) {
			resolved = URI.joinPath(workspace.folders[0].uri, path);
		} else {
			const activeEditor = this._editorService.activeEditor;
			if (activeEditor?.resource) {
				const dir = activeEditor.resource.with({ path: activeEditor.resource.path.substring(0, activeEditor.resource.path.lastIndexOf('/')) });
				resolved = URI.joinPath(dir, path);
			} else {
				resolved = URI.file(path);
			}
		}

		// Enforce workspace boundary when a workspace is open
		if (workspace.folders.length > 0) {
			const normalize = (p: string) => (isWindows ? p.toLowerCase() : p).replace(/\\/g, '/').replace(/\/+$/, '');
			const targetNorm = normalize(resolved.fsPath);
			const insideWorkspace = workspace.folders.some(f => {
				const rootNorm = normalize(f.uri.fsPath);
				return targetNorm === rootNorm || targetNorm.startsWith(rootNorm + '/');
			});
			if (!insideWorkspace) {
				throw new Error(`Access denied: "${path}" resolves outside the open workspace.`);
			}
		}

		return resolved;
	}
}

registerSingleton(IQ3AgentService, Q3AgentService, InstantiationType.Delayed);
