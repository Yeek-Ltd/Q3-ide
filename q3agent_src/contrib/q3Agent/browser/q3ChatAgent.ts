/*---------------------------------------------------------------------------------------------}
 *  Copyright (c) Q3 IDE contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { autorun } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { isCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { IChatAgentImplementation, IChatAgentRequest, IChatAgentResult, IChatAgentHistoryEntry } from '../../chat/common/participants/chatAgents.js';
import { IChatProgress, IChatMarkdownContent, IChatUsage, IChatProgressMessage, IChatToolInvocation, IChatFollowup, ToolConfirmKind } from '../../chat/common/chatService/chatService.js';
import { ChatToolInvocation } from '../../chat/common/model/chatProgressTypes/chatToolInvocation.js';
import { ToolDataSource, IToolData } from '../../chat/common/tools/languageModelToolsService.js';
import { ILanguageModelToolsConfirmationService } from '../../chat/common/tools/languageModelToolsConfirmationService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IQ3AgentService, IQ3AgentRequest, IQ3AgentResponseChunk, IQ3ChatMessage } from '../../../services/q3Agent/common/q3Agent.js';
import { Q3InlineDiffController } from './q3InlineDiffController.js';
import './media/q3Agent.css';

const Q3_TOOL_DATA: Record<string, IToolData> = {
	read_file: {
		id: 'q3_read_file',
		source: ToolDataSource.Internal,
		displayName: 'Read File',
		modelDescription: 'Read the contents of a file',
		canBeReferencedInPrompt: false,
	},
	list_dir: {
		id: 'q3_list_dir',
		source: ToolDataSource.Internal,
		displayName: 'List Directory',
		modelDescription: 'List the contents of a directory',
		canBeReferencedInPrompt: false,
	},
	apply_edit: {
		id: 'q3_apply_edit',
		source: ToolDataSource.Internal,
		displayName: 'Apply Edit',
		modelDescription: 'Apply a partial edit to an existing file',
		canBeReferencedInPrompt: false,
	},
	batch_edit: {
		id: 'q3_batch_edit',
		source: ToolDataSource.Internal,
		displayName: 'Batch Edit',
		modelDescription: 'Apply multiple edits to a single file',
		canBeReferencedInPrompt: false,
	},
	write_file: {
		id: 'q3_write_file',
		source: ToolDataSource.Internal,
		displayName: 'Write File',
		modelDescription: 'Create a new file or overwrite an existing file',
		canBeReferencedInPrompt: false,
	},
	run_command: {
		id: 'q3_run_command',
		source: ToolDataSource.Internal,
		displayName: 'Run Command',
		modelDescription: 'Run a shell command in the integrated terminal',
		canBeReferencedInPrompt: false,
	},
	grep_search: {
		id: 'q3_grep_search',
		source: ToolDataSource.Internal,
		displayName: 'Grep Search',
		modelDescription: 'Search for a text pattern in files',
		canBeReferencedInPrompt: false,
	},
	git_status: {
		id: 'q3_git_status',
		source: ToolDataSource.Internal,
		displayName: 'Git Status',
		modelDescription: 'Get the git status of the workspace',
		canBeReferencedInPrompt: false,
	},
	git_commit: {
		id: 'q3_git_commit',
		source: ToolDataSource.Internal,
		displayName: 'Git Commit',
		modelDescription: 'Stage all changes and create a git commit',
		canBeReferencedInPrompt: false,
	},
	read_diagnostics: {
		id: 'q3_read_diagnostics',
		source: ToolDataSource.Internal,
		displayName: 'Read Diagnostics',
		modelDescription: 'Read errors and warnings from the Problems panel',
		canBeReferencedInPrompt: false,
	},
};

export class Q3ChatAgent extends Disposable implements IChatAgentImplementation {

	private readonly _inlineDiffController: Q3InlineDiffController;

	constructor(
		@IQ3AgentService private readonly _agentService: IQ3AgentService,
		@IEditorService private readonly _editorService: IEditorService,
		@IWorkspaceContextService private readonly _workspaceService: IWorkspaceContextService,
		@IConfigurationService private readonly _configService: IConfigurationService,
		@ILanguageModelToolsConfirmationService private readonly _confirmationService: ILanguageModelToolsConfirmationService,
	) {
		super();
		this._inlineDiffController = this._register(new Q3InlineDiffController());
	}

	async invoke(
		request: IChatAgentRequest,
		progress: (parts: IChatProgress[]) => void,
		history: IChatAgentHistoryEntry[],
		token: CancellationToken
	): Promise<IChatAgentResult> {
		if (!this._configService.getValue<string>('q3.agent.llamacpp.modelPath')) {
			const md = new MarkdownString(
				'No local AI model is configured yet. [Open Model & Engine Setup Wizard](command:q3.agent.openSetupWizard) to download a free coding model or locate an existing `.gguf` file.'
			);
			md.isTrusted = true;
			progress([{ kind: 'markdownContent', content: md } as IChatMarkdownContent]);
			return {};
		}

		const sessionId = request.sessionResource?.toString() || 'default';
		const restoredMessages = this._extractHistoryMessages(history);
		this._agentService.syncSessionHistory(sessionId, restoredMessages);

		const q3Request = this._buildRequest(request);

		const chunkQueue: IQ3AgentResponseChunk[] = [];
		const activeToolInvocations = new Map<string, ChatToolInvocation>();
		const approvalWatchers = new DisposableStore();
		const activityState: { invocation?: ChatToolInvocation; steps: number; lastLabel: string } = { steps: 0, lastLabel: '' };
		let lastToolCallId: string | undefined;
		let wakeResolve: (() => void) | undefined;
		let done = false;
		let error: string | undefined;
		let pausedAtStepLimit = false;
		let usage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined;

		const wake = () => {
			if (wakeResolve) {
				const fn = wakeResolve;
				wakeResolve = undefined;
				fn();
			}
		};

		const chunkHandler = (chunk: IQ3AgentResponseChunk) => {
			chunkQueue.push(chunk);
			wake();
		};

		const chunkDisposable: IDisposable = this._agentService.onDidResponseChunk(chunkHandler);

		const tokenListener = token.onCancellationRequested(() => {
			this._agentService.cancel();
			wake();
		});

		try {
			const sendPromise = this._agentService.send(q3Request);

			let accumulatedText = '';
			let lastFlushedLen = 0;

			const flushText = () => {
				const delta = accumulatedText.substring(lastFlushedLen);
				if (delta) {
					const md = new MarkdownString(this._linkifyWorkspacePaths(delta));
					md.isTrusted = { enabledCommands: ['revealFileInOS'] };
					progress([{
						kind: 'markdownContent',
						content: md,
					} as IChatMarkdownContent]);
					lastFlushedLen = accumulatedText.length;
				}
			};

			while (!done && !token.isCancellationRequested) {
				if (chunkQueue.length > 0) {
					const chunk = chunkQueue.shift()!;

					if (chunk.type === 'token') {
						if (chunk.content) {
							this._finishActivityInvocation(activityState);
							// Smoothly stream prose replies in small chunks (leaves file_diff cards untouched)
							if (chunk.content.length > 40) {
								const text = this._linkifyWorkspacePaths(chunk.content);
								let offset = 0;
								// Keep total animation snappy (~1.5-2.5s max even for long overviews)
								const chunkSize = Math.max(12, Math.ceil(text.length / 110));
								while (offset < text.length && !token.isCancellationRequested) {
									// Snap to next whitespace boundary so words don't split mid-word
									let end = Math.min(text.length, offset + chunkSize);
									if (end < text.length) {
										const nextSpace = text.indexOf(' ', end);
										if (nextSpace !== -1 && nextSpace - end <= 12) {
											end = nextSpace + 1;
										}
									}
									// Never split inside a markdown link `[...](...)`
									const sliceSoFar = text.slice(offset, end);
									const lastOpenBracket = sliceSoFar.lastIndexOf('[');
									if (lastOpenBracket !== -1) {
										const afterBracket = sliceSoFar.slice(lastOpenBracket);
										if (!/\]\([^)]*\)/.test(afterBracket)) {
											const absBracket = offset + lastOpenBracket;
											const closeParen = text.indexOf(')', absBracket);
											if (closeParen !== -1 && closeParen - absBracket < 400) {
												end = closeParen + 1;
											}
										}
									}
									const md = new MarkdownString(text.slice(offset, end));
									md.isTrusted = { enabledCommands: ['revealFileInOS'] };
									progress([{
										kind: 'markdownContent',
										content: md,
									} as IChatMarkdownContent]);
									offset = end;
									if (offset < text.length) {
										await new Promise<void>(r => setTimeout(r, 16));
									}
								}
							} else {
								accumulatedText += chunk.content;
								flushText();
							}
						}
					} else {
						flushText();
						accumulatedText = '';
						lastFlushedLen = 0;
						lastToolCallId = this._processChunk(chunk, progress, activeToolInvocations, approvalWatchers, activityState, lastToolCallId);
					}

					if (chunk.type === 'status' && chunk.content?.startsWith('Paused after ')) {
						pausedAtStepLimit = true;
					}
					if (chunk.type === 'done') {
						done = true;
						if (chunk.content) {
							try { usage = JSON.parse(chunk.content); } catch {}
						}
					} else if (chunk.type === 'error') {
						done = true;
						error = chunk.error;
					}
				} else {
					await new Promise<void>(resolve => { wakeResolve = resolve; });
				}
			}

			flushText();
			await sendPromise;
		} finally {
			approvalWatchers.dispose();
			this._finishActivityInvocation(activityState);
			// Complete any remaining tool invocations so none stay spinning
			for (const invocation of activeToolInvocations.values()) {
				const st = invocation.state.get().type;
				if (st !== IChatToolInvocation.StateKind.Cancelled && st !== IChatToolInvocation.StateKind.Completed) {
					invocation.didExecuteTool(undefined);
				}
			}
			activeToolInvocations.clear();
			tokenListener.dispose();
			chunkDisposable.dispose();
		}

		if (usage) {
			progress([{
				kind: 'usage',
				promptTokens: usage.promptTokens,
				completionTokens: usage.completionTokens,
			} as IChatUsage]);
		}

		if (error) {
			return {
				errorDetails: { message: error },
			};
		}

		return pausedAtStepLimit ? { metadata: { pausedAtStepLimit: true } } : {};
	}

	async provideFollowups(_request: IChatAgentRequest, result: IChatAgentResult): Promise<IChatFollowup[]> {
		if ((result.metadata as { pausedAtStepLimit?: boolean } | undefined)?.pausedAtStepLimit) {
			return [{
				kind: 'reply',
				agentId: 'q3.agent',
				message: 'Continue where you left off',
				title: 'Continue',
			}];
		}
		return [];
	}

	private _extractHistoryMessages(history: IChatAgentHistoryEntry[]): IQ3ChatMessage[] {
		const messages: IQ3ChatMessage[] = [];
		for (const entry of history) {
			const userText = entry.request?.message?.trim();
			if (userText) {
				messages.push({ role: 'user', content: userText });
			}
			const replyParts: string[] = [];
			for (const part of entry.response || []) {
				if (part.kind === 'markdownContent' && part.content?.value) {
					replyParts.push(part.content.value);
				}
			}
			let assistantText = replyParts.join('').trim();
			if (assistantText) {
				if (assistantText.length > 4000) {
					assistantText = assistantText.slice(0, 3900) + '\n... (truncated)';
				}
				messages.push({ role: 'assistant', content: assistantText });
			}
		}
		return messages;
	}

	private _buildRequest(request: IChatAgentRequest): IQ3AgentRequest {
		const context: IQ3AgentRequest['context'] = {};

		const activeEditor = this._editorService.activeTextEditorControl;
		if (activeEditor) {
			const model = (activeEditor as any).getModel?.();
			if (model) {
				const selection = (activeEditor as any).getSelection?.();
				const selectedText = selection && !selection.isEmpty() ? model.getValueInRange(selection) : undefined;
				const position = (activeEditor as any).getPosition?.();
				context.activeFile = {
					path: model.uri.fsPath,
					content: model.getValue(),
					language: model.getLanguageId(),
					selection: selectedText,
					cursorLine: position?.lineNumber,
					cursorColumn: position?.column,
				};
			}
		}

		const openEditors = this._editorService.getEditors(0 /* MOST_RECENTLY_ACTIVE */);
		if (openEditors && openEditors.length > 0) {
			context.openTabs = openEditors
				.map((e: { editor: { resource?: { fsPath?: string } } }) => e.editor.resource?.fsPath)
				.filter((p: string | undefined): p is string => !!p)
				.slice(0, 20);
		}

		const workspace = this._workspaceService.getWorkspace();
		if (workspace.folders.length > 0) {
			context.workspaceRoot = workspace.folders[0].uri.fsPath;
		}

		return { prompt: request.message, context };
	}

	private _finishActivityInvocation(activityState: { invocation?: ChatToolInvocation; steps: number; lastLabel: string }): void {
		if (activityState.invocation) {
			const label = activityState.steps === 1
				? activityState.lastLabel
				: `Completed ${activityState.steps} workspace checks`;
			activityState.invocation.didExecuteTool({
				content: [],
				toolResultMessage: label,
			});
			activityState.invocation = undefined;
			activityState.steps = 0;
			activityState.lastLabel = '';
		}
	}

	private _formatActivityLabel(toolName: string, params: any): string {
		const path = typeof params?.path === 'string' ? params.path : '';
		switch (toolName) {
			case 'read_file': return path ? `Reading ${path}` : 'Reading file';
			case 'list_dir': return path ? `Listing ${path}` : 'Listing directory';
			case 'grep_search': return typeof params?.pattern === 'string' ? `Searching for "${params.pattern}"` : 'Searching workspace';
			case 'git_status': return 'Checking git status';
			case 'read_diagnostics': return 'Checking diagnostics';
			case 'run_command': return typeof params?.command === 'string' ? `Running \`${params.command.slice(0, 60)}\`` : 'Running command';
			case 'apply_edit':
			case 'batch_edit': return path ? `Editing ${path}` : 'Editing file';
			case 'write_file': return path ? `Writing ${path}` : 'Writing file';
			case 'git_commit': return 'Committing changes';
			default: return `Running ${toolName}`;
		}
	}

	private _updateActivityLine(
		activityState: { invocation?: ChatToolInvocation; steps: number; lastLabel: string },
		progress: (parts: IChatProgress[]) => void,
		label: string,
		countStep: boolean = true,
	): void {
		if (countStep) {
			activityState.steps++;
		}
		activityState.lastLabel = label;
		if (!activityState.invocation) {
			const activityData: IToolData = {
				id: 'q3_activity',
				source: ToolDataSource.Internal,
				displayName: 'Q3 Agent',
				modelDescription: 'Agent activity',
				canBeReferencedInPrompt: false,
			};
			activityState.invocation = new ChatToolInvocation(
				{ invocationMessage: label },
				activityData,
				`q3_activity_${Date.now()}`,
				undefined,
				undefined,
			);
			progress([activityState.invocation]);
		} else {
			activityState.invocation.acceptProgress({ message: label });
		}
	}

	private _resolveWorkspaceUri(filePath: string): URI {
		if (/^[a-zA-Z]:[\\\/]/.test(filePath) || filePath.startsWith('/')) {
			return URI.file(filePath);
		}
		const workspace = this._workspaceService.getWorkspace();
		if (workspace.folders.length > 0) {
			return URI.joinPath(workspace.folders[0].uri, filePath);
		}
		return URI.file(filePath);
	}

	/**
	 * Turns workspace file paths in chat prose (outside fenced code blocks) into clickable links:
	 * - Executables / binaries (.exe, .bat, .cmd, .msi, .dll) reveal in File Explorer
	 * - Source / text files open directly in the Q3 code editor
	 */
	private _linkifyWorkspacePaths(text: string): string {
		const binaryExtRe = /\.(exe|bat|cmd|msi|dll|appimage|dmg)$/i;
		const knownExt = '(?:exe|bat|cmd|msi|dll|ts|tsx|js|jsx|mjs|cjs|cpp|cc|cxx|hpp|hh|h|c|py|rs|go|java|cs|json|md|yaml|yml|toml|xml|html|css|scss|sh|ps1|cmake|txt|gguf)';
		const toLink = (rawPath: string, withBackticks: boolean): string => {
			const clean = rawPath.trim();
			const uri = this._resolveWorkspaceUri(clean);
			const label = withBackticks ? `\`${clean}\`` : `\`${clean}\``;
			if (binaryExtRe.test(clean)) {
				const args = encodeURIComponent(JSON.stringify(uri));
				return `[${label}](command:revealFileInOS?${args})`;
			}
			return `[${label}](${uri.toString()})`;
		};

		// Leave fenced ``` code blocks 100% untouched
		const segments = text.split(/(```[\s\S]*?```)/g);
		const backtickPathRe = new RegExp(`(?<!\\[)\`((?:[a-zA-Z]:[\\\\/])?[\\w.\\-\\\\/]+\\.${knownExt})\`(?!\\])`, 'gi');
		const barePathRe = new RegExp(`(?<![\\w\\/\`(\\[\\\\])((?:[a-zA-Z]:[\\\\/])?(?:[\\w.\\-]+[\\\\/])+[\\w.\\-]+\\.${knownExt})(?![\\w\\/\`)\\]])`, 'gi');

		return segments.map((seg, i) => {
			if (i % 2 === 1) { return seg; } // inside fenced code block
			// Preserve existing markdown links `[...](...)`
			const linkParts = seg.split(/(\[[^\]]+\]\([^)]+\))/g);
			return linkParts.map((part, j) => {
				if (j % 2 === 1) { return part; }
				let out = part.replace(backtickPathRe, (_m, p1: string) => toLink(p1, true));
				out = out.replace(barePathRe, (_m, p1: string) => toLink(p1, false));
				return out;
			}).join('');
		}).join('');
	}

	private _processChunk(
		chunk: IQ3AgentResponseChunk,
		progress: (parts: IChatProgress[]) => void,
		activeToolInvocations: Map<string, ChatToolInvocation>,
		approvalWatchers: DisposableStore,
		activityState: { invocation?: ChatToolInvocation; steps: number; lastLabel: string },
		lastToolCallId: string | undefined,
	): string | undefined {
		switch (chunk.type) {
			case 'step': {
				if (chunk.content) {
					progress([{
						kind: 'progressMessage',
						content: new MarkdownString(chunk.content),
					} as IChatProgressMessage]);
				}
				return lastToolCallId;
			}
			case 'tool_approval': {
				const toolName = chunk.toolName || 'unknown';
				const toolData = Q3_TOOL_DATA[toolName] ?? {
					id: `q3_${toolName}`,
					source: ToolDataSource.Internal,
					displayName: toolName,
					modelDescription: '',
					canBeReferencedInPrompt: false,
				};

				let parameters: any = {};
				try { parameters = JSON.parse(chunk.toolArgs || '{}'); } catch {}

				const callId = chunk.toolCallId || `${toolName}-${Date.now()}`;

				// Honor VS Code's persisted "Allow in this Session / Workspace / Always Allow" choices
				const preConfirmed = this._confirmationService.getPreConfirmAction({
					toolId: toolData.id,
					source: toolData.source,
					parameters,
				});
				if (preConfirmed && preConfirmed.type !== ToolConfirmKind.Denied && preConfirmed.type !== ToolConfirmKind.Skipped) {
					this._agentService.resolveApproval(callId, true, true);
					return callId;
				}

				this._finishActivityInvocation(activityState);
				const detail = this._formatApprovalMessage(toolName, parameters);
				const invocation = new ChatToolInvocation(
					{
						invocationMessage: this._formatActivityLabel(toolName, parameters),
						pastTenseMessage: this._formatActivityLabel(toolName, parameters),
						confirmationMessages: {
							title: `Allow ${toolData.displayName}?`,
							message: new MarkdownString(detail),
						},
					},
					toolData,
					callId,
					undefined,
					parameters,
				);

				activeToolInvocations.set(callId, invocation);
				progress([invocation]);

				// Watch for the user clicking Allow, Always Allow, or Cancel in the native Chat confirmation UI
				let resolved = false;
				const watcher = autorun(reader => {
					const state = invocation.state.read(reader);
					if (!resolved && state.type !== IChatToolInvocation.StateKind.WaitingForConfirmation) {
						resolved = true;
						const approved = state.type === IChatToolInvocation.StateKind.Executing;
						const nowPreConfirmed = approved ? this._confirmationService.getPreConfirmAction({
							toolId: toolData.id,
							source: toolData.source,
							parameters,
						}) : undefined;
						const alwaysAllow = approved && (
							Boolean(nowPreConfirmed && nowPreConfirmed.type !== ToolConfirmKind.Denied && nowPreConfirmed.type !== ToolConfirmKind.Skipped) ||
							state.confirmed.type === ToolConfirmKind.LmServicePerTool ||
							state.confirmed.type === ToolConfirmKind.Setting
						);
						this._agentService.resolveApproval(callId, approved, alwaysAllow);
						watcher.dispose();
					}
				});
				approvalWatchers.add(watcher);
				return callId;
			}
			case 'tool_call': {
				const toolName = chunk.toolName || 'unknown';
				const callId = chunk.toolCallId || `${toolName}-${Date.now()}`;

				// Reuse the invocation already created during tool_approval if present
				if (activeToolInvocations.has(callId)) {
					return callId;
				}

				let parameters: any = {};
				try { parameters = JSON.parse(chunk.toolArgs || '{}'); } catch {}
				const label = this._formatActivityLabel(toolName, parameters);

				// Keep a single updating status line for all non-approval tool calls
				this._updateActivityLine(activityState, progress, label);
				return callId;
			}
			case 'tool_result': {
				const callId = chunk.toolCallId || lastToolCallId;
				if (callId) {
					const invocation = activeToolInvocations.get(callId);
					if (invocation) {
						if (invocation.state.get().type !== IChatToolInvocation.StateKind.Cancelled) {
							invocation.didExecuteTool({
								content: [{ kind: 'text', value: chunk.toolResult || '' }],
							});
						}
						activeToolInvocations.delete(callId);
					}
				}
				return undefined;
			}
			case 'file_diff': {
				const fileName = chunk.filePath || 'unknown';
				const changedLines = (chunk.diffLines || []).filter(l => l.type !== 'context');
				const addCount = changedLines.filter(l => l.type === 'add').length;
				const delCount = changedLines.filter(l => l.type === 'del').length;
				const fileUri = this._resolveWorkspaceUri(fileName);
				const fileLink = `[Open \`${fileName}\` in editor](${fileUri.toString()})`;

				// Render inside VS Code's native bordered code-block container with diff syntax highlighting
				const parts: string[] = [
					`**Edited** \`${fileName}\` <span style="color:var(--vscode-gitDecoration-addedResourceForeground);">+${addCount}</span> <span style="color:var(--vscode-gitDecoration-deletedResourceForeground);">-${delCount}</span>`,
				];

				if (changedLines.length > 0) {
					const maxPreview = 14;
					const diffBody = changedLines
						.slice(0, maxPreview)
						.map(l => (l.type === 'add' ? '+ ' : '- ') + l.text)
						.join('\n');
					parts.push('```diff\n' + diffBody + '\n```');
					if (changedLines.length > maxPreview) {
						parts.push(`*+${changedLines.length - maxPreview} more changed lines* — ${fileLink}`);
					} else {
						parts.push(fileLink);
					}
				} else {
					parts.push(fileLink);
				}

				const md = new MarkdownString('\n\n' + parts.join('\n\n') + '\n\n', { supportHtml: true });
				md.isTrusted = true;
				progress([{
					kind: 'markdownContent',
					content: md,
				} as IChatMarkdownContent]);

				// Open the edited file in the code editor and highlight changed lines
				if (chunk.filePath && chunk.oldText !== undefined && chunk.newText !== undefined) {
					void this._showDiffInEditor(chunk.filePath, chunk.oldText, chunk.newText, chunk.toolCallId || '');
				}
				return lastToolCallId;
			}
			case 'status': {
				if (chunk.content) {
					if (chunk.content.startsWith('Generating ') || chunk.content.startsWith('Running ')) {
						const activeInv = lastToolCallId ? activeToolInvocations.get(lastToolCallId) : undefined;
						if (activeInv && chunk.content.startsWith('Running ')) {
							activeInv.acceptProgress({ message: chunk.content });
						} else {
							this._updateActivityLine(activityState, progress, chunk.content, false);
						}
					} else {
						progress([{
							kind: 'progressMessage',
							content: new MarkdownString(chunk.content),
						} as IChatProgressMessage]);
					}
				}
				return lastToolCallId;
			}
			case 'done':
			case 'error':
			default:
				return lastToolCallId;
		}
	}

	private async _showDiffInEditor(filePath: string, oldText: string, newText: string, toolCallId: string): Promise<void> {
		try {
			const uri = this._resolveWorkspaceUri(filePath);
			await this._editorService.openEditor({ resource: uri, options: { preserveFocus: true } });
			const control = this._editorService.activeTextEditorControl;
			if (isCodeEditor(control)) {
				this._inlineDiffController.showDiff(control, {
					filePath,
					oldText,
					newText,
					toolCallId,
				});
			}
		} catch {
			// Best-effort editor highlight
		}
	}

	private _formatApprovalMessage(toolName: string, params: any): string {
		if (toolName === 'run_command' && typeof params?.command === 'string') {
			return 'Run command:\n```\n' + params.command + '\n```';
		}
		if (toolName === 'git_commit' && typeof params?.message === 'string') {
			return `Stage all changes and commit with message: \`${params.message}\``;
		}
		if ((toolName === 'apply_edit' || toolName === 'batch_edit' || toolName === 'write_file') && typeof params?.path === 'string') {
			return `Modify file \`${params.path}\` using \`${toolName}\``;
		}
		return `Execute tool \`${toolName}\``;
	}
}
