/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Q3 IDE contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IRequestService } from '../../../../platform/request/common/request.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { streamToBuffer } from '../../../../base/common/buffer.js';
import { IQ3LLMBridgeService, IQ3ChatMessage, IQ3ToolDefinition, IQ3ToolCall, IQ3LLMResponse, IQ3FIMRequest, IQ3TokenUsage } from './q3Agent.js';

export class Q3LLMBridgeService extends Disposable implements IQ3LLMBridgeService {
	declare readonly _serviceBrand: undefined;

	private _abortController: AbortController | undefined;

	constructor(
		@IConfigurationService private readonly _configService: IConfigurationService,
		@IRequestService private readonly _requestService: IRequestService,
	) {
		super();
	}

	private getEndpoint(): string {
		const port = this._configService.getValue<number>('q3.agent.llamacpp.port') || 8080;
		return `http://127.0.0.1:${port}`;
	}

	cancel(): void {
		if (this._abortController) {
			this._abortController.abort();
			this._abortController = undefined;
		}
	}

	async chat(model: string, messages: IQ3ChatMessage[], tools?: IQ3ToolDefinition[], options?: { temperature?: number; maxTokens?: number }): Promise<IQ3LLMResponse> {
		return this._chatOpenAI(model, messages, tools, options);
	}

	private async _chatOpenAI(model: string, messages: IQ3ChatMessage[], tools?: IQ3ToolDefinition[], options?: { temperature?: number; maxTokens?: number }): Promise<IQ3LLMResponse> {
		const body: any = {
			model,
			messages: messages.map(m => {
				const msg: any = { role: m.role, content: m.content };
				if (m.toolCalls && m.toolCalls.length > 0) {
					msg.tool_calls = m.toolCalls.map(tc => ({
						id: tc.id,
						type: 'function',
						function: { name: tc.function.name, arguments: this._validateToolCallArgs(tc.function.arguments) },
					}));
				}
				if (m.toolCallId) { msg.tool_call_id = m.toolCallId; }
				if (m.toolName) { msg.name = m.toolName; }
				return msg;
			}),
			stream: false,
			temperature: options?.temperature ?? 0.1,
			max_tokens: options?.maxTokens ?? 16384,
			top_p: 0.95,
		};
		if (tools && tools.length > 0) {
			body.tools = tools;
		}

		const respText = await this._requestWithRetry(`${this.getEndpoint()}/v1/chat/completions`, JSON.stringify(body));
		const data = JSON.parse(respText) as any;
		const choice = data.choices?.[0];
		const finishReason: string | undefined = choice?.finish_reason;
		const msg = choice?.message || {};
		let content = msg.content || '';
		let toolCalls: IQ3ToolCall[] = (msg.tool_calls || []).map((tc: any) => {
			const rawArgs = typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {});
			const repaired = this._repairToolCallArgs(rawArgs);
			return {
				id: tc.id || `call_${Date.now()}`,
				type: 'function' as const,
				function: {
					name: tc.function?.name || '',
					arguments: repaired.args,
				},
				invalidArgs: !repaired.valid,
				rawArguments: !repaired.valid ? rawArgs : undefined,
			};
		});

		let textParsedToolCalls = false;
		if (toolCalls.length === 0 && content) {
			const parsed = this._parseTextToolCalls(content);
			if (parsed.toolCalls.length > 0) {
				toolCalls = parsed.toolCalls;
				content = parsed.remainingText;
				textParsedToolCalls = true;
			}
		}

		return {
			content,
			toolCalls,
			usage: this._parseOpenAIUsage(data.usage),
			textParsedToolCalls,
			finishReason,
		};
	}

	async chatStream(model: string, messages: IQ3ChatMessage[], tools: IQ3ToolDefinition[], options: { temperature: number; maxTokens: number }, onToken: (token: string) => void, onProgress?: (status: string) => void): Promise<IQ3LLMResponse> {
		return this._chatStreamOpenAI(model, messages, tools, options, onToken, onProgress);
	}

	private async _chatStreamOpenAI(model: string, messages: IQ3ChatMessage[], tools: IQ3ToolDefinition[], options: { temperature: number; maxTokens: number }, onToken: (token: string) => void, onProgress?: (status: string) => void): Promise<IQ3LLMResponse> {
		this._abortController = new AbortController();

		const body: any = {
			model,
			messages: messages.map(m => {
				const msg: any = { role: m.role, content: m.content };
				if (m.toolCalls && m.toolCalls.length > 0) {
					msg.tool_calls = m.toolCalls.map(tc => ({
						id: tc.id,
						type: 'function',
						function: { name: tc.function.name, arguments: this._validateToolCallArgs(tc.function.arguments) },
					}));
				}
				if (m.toolCallId) { msg.tool_call_id = m.toolCallId; }
				if (m.toolName) { msg.name = m.toolName; }
				return msg;
			}),
			stream: true,
			temperature: options.temperature,
			max_tokens: options.maxTokens,
			top_p: 0.95,
			tools,
		};

		const url = `${this.getEndpoint()}/v1/chat/completions`;
		const res = await this._fetchWithRetry(url, JSON.stringify(body), this._abortController.signal);

		if (!res.ok) {
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let errText = '';
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				errText += decoder.decode(value, { stream: true });
			}
			throw new Error(`llama.cpp API error: ${res.status} - ${errText}`);
		}

		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let fullContent = '';
		let toolCalls: IQ3ToolCall[] = [];
		let usage: IQ3TokenUsage | undefined;
		let lineBuffer = '';
		let textParsedToolCalls = false;
		let finishReason: string | undefined;

		let streamDone = false;
		let lastProgressTime = 0;
		let streamedLen = 0;
		let streamingBlocked = false;
		const STREAM_LOOKAHEAD_CHARS = 180;
		const RAW_TOOL_SYNTAX_RE = /<tool_call|\[TOOL_CALLS?\]|\{"name"\s*:/i;
		const READ_TIMEOUT_MS = 120000;
		try {
		for (;;) {
			const readPromise = reader.read();
			let timeoutId: ReturnType<typeof setTimeout> | undefined;
			let timedOut = false;
			const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) => {
				timeoutId = setTimeout(() => {
					timedOut = true;
					resolve({ done: true, value: undefined });
				}, READ_TIMEOUT_MS);
			});
			const { done, value } = await Promise.race([readPromise, timeoutPromise]);
			if (timeoutId) { clearTimeout(timeoutId); }
			if (done) {
				if (timedOut) {
					console.warn('[Q3LLMBridge] Stream read timed out after', READ_TIMEOUT_MS, 'ms');
					finishReason = 'timeout';
				}
				break;
			}

			lineBuffer += decoder.decode(value, { stream: true });
			const lines = lineBuffer.split('\n');
			lineBuffer = lines.pop() || '';

			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed || !trimmed.startsWith('data: ')) { continue; }
				const dataStr = trimmed.slice(6);
				if (dataStr === '[DONE]') { streamDone = true; break; }

				try {
					const data = JSON.parse(dataStr) as any;
					const delta = data.choices?.[0]?.delta;
					if (delta?.content) {
						fullContent += delta.content;
						if (!streamingBlocked && toolCalls.length === 0) {
							if (RAW_TOOL_SYNTAX_RE.test(fullContent)) {
								streamingBlocked = true;
							} else if (streamedLen > 0) {
								onToken(delta.content);
								streamedLen = fullContent.length;
							} else if (fullContent.length >= STREAM_LOOKAHEAD_CHARS) {
								onToken(fullContent);
								streamedLen = fullContent.length;
							}
						}
					}
					if (delta?.tool_calls) {
						streamingBlocked = true;
						for (const tc of delta.tool_calls) {
							const idx = tc.index ?? 0;
							if (!toolCalls[idx]) {
								toolCalls[idx] = {
									id: tc.id || `call_${Date.now()}_${idx}`,
									type: 'function' as const,
									function: { name: '', arguments: '' },
								};
							}
							if (tc.function?.name) {
								toolCalls[idx].function.name += tc.function.name;
							}
							if (tc.function?.arguments) {
								toolCalls[idx].function.arguments += tc.function.arguments;
								if (onProgress) {
									const now = Date.now();
									if (now - lastProgressTime >= 1000) {
										lastProgressTime = now;
										const name = toolCalls[idx].function.name || 'tool';
										const kb = (toolCalls[idx].function.arguments.length / 1024).toFixed(1);
										onProgress(`Generating ${name} (${kb} KB)...`);
									}
								}
							}
						}
					}
					if (data.usage) {
						usage = this._parseOpenAIUsage(data.usage);
					}
					const chunkFinishReason = data.choices?.[0]?.finish_reason;
					if (chunkFinishReason) {
						finishReason = chunkFinishReason;
					}
					if (chunkFinishReason === 'stop' || chunkFinishReason === 'tool_calls' || chunkFinishReason === 'length') {
						streamDone = true;
						break;
					}
				} catch {
					// Partial JSON, ignore
				}
			}
			if (streamDone) { break; }
		}
		} finally {
			// Always release the reader to free the HTTP connection
			try { reader.cancel(); } catch {}
			try { reader.releaseLock(); } catch {}
		}

		this._abortController = undefined;

		// Filter out empty tool calls
		toolCalls = toolCalls.filter(tc => tc.function.name);

		// Validate and repair tool call arguments JSON
		for (const tc of toolCalls) {
			const rawArgs = tc.function.arguments;
			const repaired = this._repairToolCallArgs(rawArgs);
			tc.function.arguments = repaired.args;
			if (!repaired.valid) {
				tc.invalidArgs = true;
				tc.rawArguments = rawArgs;
			}
		}

		if (toolCalls.length > 0) {
			console.warn('[Q3LLMBridge] (llama.cpp) Got', toolCalls.length, 'native tool calls:', toolCalls.map(tc => tc.function.name).join(', '), 'finishReason:', finishReason);
		}

		fullContent = fullContent.replace(/\[TOOL_CALLS?\]/g, '').trim();

		if (toolCalls.length === 0 && fullContent) {
			console.warn('[Q3LLMBridge] (llama.cpp) No native tool_calls, attempting text parse. Content tail:', fullContent.slice(-200));
			const parsed = this._parseTextToolCalls(fullContent);
			if (parsed.toolCalls.length > 0) {
				console.warn('[Q3LLMBridge] (llama.cpp) Parsed', parsed.toolCalls.length, 'text tool calls');
				toolCalls = parsed.toolCalls;
				fullContent = parsed.remainingText;
				textParsedToolCalls = true;
			} else {
				console.warn('[Q3LLMBridge] (llama.cpp) No text tool calls found in content');
			}
		}

		// Emit buffered short replies (< STREAM_LOOKAHEAD_CHARS) once we know no tool call occurred
		if (streamedLen === 0 && toolCalls.length === 0 && fullContent) {
			onToken(fullContent);
		}

		return { content: fullContent, toolCalls, usage, textParsedToolCalls, finishReason };
	}

	async complete(model: string, request: IQ3FIMRequest, options?: { temperature?: number; maxTokens?: number }): Promise<string> {
		return this._completeOpenAI(model, request, options);
	}

	private async _completeOpenAI(model: string, request: IQ3FIMRequest, options?: { temperature?: number; maxTokens?: number }): Promise<string> {
		const body: any = {
			model,
			prompt: request.prefix,
			suffix: request.suffix,
			stream: false,
			temperature: options?.temperature ?? 0.2,
			max_tokens: options?.maxTokens ?? 128,
			stop: ['\n\n', '```'],
		};

		const respText = await this._requestWithRetry(`${this.getEndpoint()}/v1/completions`, JSON.stringify(body));
		const data = JSON.parse(respText) as any;
		return data.choices?.[0]?.text || '';
	}

	private async _request(url: string, body: string): Promise<string> {
		return this._nodePost(url, body);
	}

	private async _requestWithRetry(url: string, body: string): Promise<string> {
		const maxRetries = this._configService.getValue<number>('q3.agent.maxRetries') ?? 3;
		const baseDelay = this._configService.getValue<number>('q3.agent.retryDelay') ?? 1000;
		let lastError: Error | undefined;

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			try {
				return await this._request(url, body);
			} catch (err: any) {
				lastError = err;
				if (attempt < maxRetries) {
					const delay = baseDelay * Math.pow(2, attempt);
					await this._sleep(delay);
				}
			}
		}
		throw lastError ?? new Error('Request failed after retries');
	}

	private async _fetchWithRetry(url: string, body: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; body: ReadableStream<Uint8Array> }> {
		const maxRetries = this._configService.getValue<number>('q3.agent.maxRetries') ?? 3;
		const baseDelay = this._configService.getValue<number>('q3.agent.retryDelay') ?? 1000;
		let lastError: Error | undefined;

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			try {
				const timeoutController = new AbortController();
				const timeoutId = setTimeout(() => timeoutController.abort(), 300000);
				const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
				const res = await this._nodePostStream(url, body, combinedSignal);
				clearTimeout(timeoutId);
				if (!res.ok) {
					const reader = res.body.getReader();
					const decoder = new TextDecoder();
					let errText = '';
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						errText += decoder.decode(value, { stream: true });
					}
					throw new Error(`API error: ${res.status} - ${errText}`);
				}
				return res;
			} catch (err: any) {
				// Don't retry HTTP errors (they have a status code) - only retry network errors
				if (err?.message?.startsWith('API error:')) {
					throw err;
				}
				lastError = err;
				if (attempt < maxRetries && !signal?.aborted) {
					const delay = baseDelay * Math.pow(2, attempt);
					await this._sleep(delay);
				}
			}
		}
		throw lastError ?? new Error('Fetch failed after retries');
	}


	private async _nodePost(url: string, body: string): Promise<string> {
		const cts = new CancellationTokenSource();
		try {
			const context = await this._requestService.request({
				url,
				type: 'POST',
				data: body,
				headers: { 'Content-Type': 'application/json' },
				callSite: 'q3agent',
			}, cts.token);
			const buffer = await streamToBuffer(context.stream);
			const text = buffer.toString();
			const status = context.res.statusCode ?? 0;
			if (status < 200 || status >= 300) {
				throw new Error(`API error: ${status} - ${text}`);
			}
			return text;
		} finally {
			cts.dispose();
		}
	}

	private async _nodePostStream(url: string, body: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; body: ReadableStream<Uint8Array> }> {
		const cts = new CancellationTokenSource();
		const onAbort = () => cts.cancel();
		if (signal) {
			if (signal.aborted) {
				cts.cancel();
			} else {
				signal.addEventListener('abort', onAbort, { once: true });
			}
		}
		let context;
		try {
			context = await this._requestService.request({
				url,
				type: 'POST',
				data: body,
				headers: { 'Content-Type': 'application/json' },
				callSite: 'q3agent',
			}, cts.token);
		} catch (err) {
			signal?.removeEventListener('abort', onAbort);
			cts.dispose();
			throw err;
		}
		const status = context.res.statusCode ?? 0;
		const ok = status >= 200 && status < 300;
		let closed = false;
		let abortStreamListener: (() => void) | undefined;
		const cleanup = () => {
			if (abortStreamListener && signal) {
				signal.removeEventListener('abort', abortStreamListener);
				abortStreamListener = undefined;
			}
			signal?.removeEventListener('abort', onAbort);
			cts.dispose();
		};
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				context.stream.on('data', chunk => {
					if (!closed) {
						controller.enqueue(chunk.buffer);
					}
				});
				context.stream.on('end', () => {
					if (!closed) {
						closed = true;
						controller.close();
					}
					cleanup();
				});
				context.stream.on('error', e => {
					if (!closed) {
						closed = true;
						controller.error(e);
					}
					cleanup();
				});
				if (signal) {
					abortStreamListener = () => {
						cts.cancel();
						if (!closed) {
							closed = true;
							controller.error(new Error('Aborted'));
						}
						cleanup();
					};
					if (signal.aborted) {
						abortStreamListener();
					} else {
						signal.addEventListener('abort', abortStreamListener, { once: true });
					}
				}
			},
			cancel() {
				closed = true;
				cts.cancel();
				cleanup();
			},
		});
		return { ok, status, body: stream };
	}

	private _sleep(ms: number): Promise<void> {
		return new Promise(resolve => setTimeout(resolve, ms));
	}

	private _parseOpenAIUsage(usage: any): IQ3TokenUsage | undefined {
		if (usage && (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined)) {
			const promptTokens = usage.prompt_tokens ?? 0;
			const completionTokens = usage.completion_tokens ?? 0;
			return {
				promptTokens,
				completionTokens,
				totalTokens: promptTokens + completionTokens,
			};
		}
		return undefined;
	}

	private _parseTextToolCalls(content: string): { toolCalls: IQ3ToolCall[]; remainingText: string } {
		const toolCalls: IQ3ToolCall[] = [];
		let remainingText = content;

		// Pattern 1: <function=name><parameter=key>value</parameter></function>
		const xmlRegex = /<function=(\w+)>([\s\S]*?)<\/function>/g;
		const xmlParamRegex = /<parameter=(\w+)>([\s\S]*?)<\/parameter>/g;

		let match: RegExpExecArray | null;
		while ((match = xmlRegex.exec(content)) !== null) {
			const name = match[1];
			const inner = match[2];
			const args: any = {};

			let paramMatch: RegExpExecArray | null;
			const paramRegex = new RegExp(xmlParamRegex);
			while ((paramMatch = paramRegex.exec(inner)) !== null) {
				const key = paramMatch[1];
				const rawVal = paramMatch[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
				args[key] = this._coerceXmlParamValue(key, rawVal);
			}

			toolCalls.push({
				id: `call_${Date.now()}_${toolCalls.length}`,
				type: 'function',
				function: {
					name,
					arguments: JSON.stringify(args),
				},
			});
		}

		// Detect truncated XML tool call (opening <function=name> without closing </function>)
		if (toolCalls.length === 0) {
			const unclosedXml = content.match(/<function=(\w+)>[\s\S]*$/);
			if (unclosedXml) {
				toolCalls.push({
					id: `call_${Date.now()}_0`,
					type: 'function',
					function: {
						name: unclosedXml[1],
						arguments: '{}',
					},
					invalidArgs: true,
					rawArguments: unclosedXml[0],
				});
				remainingText = content.slice(0, unclosedXml.index).trim();
			}
		}

		if (toolCalls.length > 0) {
			remainingText = content.replace(xmlRegex, '').trim();
		}

		// Pattern 2: [TOOL_CALLS] with JSON array
		if (toolCalls.length === 0) {
			const jsonToolMatch = content.match(/\[TOOL_CALLS?\]\s*(\[[\s\S]*?\])/);
			if (jsonToolMatch) {
				try {
					const parsed = JSON.parse(jsonToolMatch[1]);
					for (const tc of parsed) {
						toolCalls.push({
							id: tc.id || `call_${Date.now()}_${toolCalls.length}`,
							type: 'function',
							function: {
								name: tc.function?.name || tc.name || '',
								arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments || tc.arguments || {}),
							},
						});
					}
					remainingText = content.replace(jsonToolMatch[0], '').trim();
				} catch {
					// JSON parse failed, ignore
					}
			}
		}

		// Pattern 3: Qwen tool_call format: <tool_call>\n{"name": "...", "arguments": {...}}\n</tool_call>
		if (toolCalls.length === 0) {
			const toolCallRegex = /<tool_call>\s*([\s\S]*?)<\/tool_call>/g;
			let tcMatch: RegExpExecArray | null;
			while ((tcMatch = toolCallRegex.exec(content)) !== null) {
				try {
					const parsed = JSON.parse(tcMatch[1].trim());
					toolCalls.push({
						id: `call_${Date.now()}_${toolCalls.length}`,
						type: 'function',
						function: {
							name: parsed.name || parsed.function?.name || '',
							arguments: typeof parsed.arguments === 'string' ? parsed.arguments : JSON.stringify(parsed.arguments || parsed.function?.arguments || {}),
						},
					});
				} catch {
					// JSON parse failed, ignore
					}
			}
			if (toolCalls.length > 0) {
				remainingText = content.replace(toolCallRegex, '').trim();
			}
		}

		// Pattern 4: Qwen ichat format: <\uFF5Ctool\u2581call\u2581begin\uFF5C>function<\uFF5Ctool\u2581sep\uFF5C>name<\uFF5Ctool\u2581call\u2581args\u2581begin\uFF5C>{...}<\uFF5Ctool\u2581call\u2581end\uFF5C>
		if (toolCalls.length === 0) {
			const ichatRegex = /<\uFF5Ctool\u2581call\u2581begin\uFF5C>function<\uFF5Ctool\u2581sep\uFF5C>(\w+)<\uFF5Ctool\u2581call\u2581args\u2581begin\uFF5C>([\s\S]*?)<\uFF5Ctool\u2581call\u2581end\uFF5C>/g;
			let ichatMatch: RegExpExecArray | null;
			while ((ichatMatch = ichatRegex.exec(content)) !== null) {
				const rawArgs = ichatMatch[2].trim();
				const repaired = this._repairToolCallArgs(rawArgs);
				toolCalls.push({
					id: `call_${Date.now()}_${toolCalls.length}`,
					type: 'function',
					function: {
						name: ichatMatch[1],
						arguments: repaired.args,
					},
					invalidArgs: !repaired.valid,
					rawArguments: !repaired.valid ? rawArgs : undefined,
				});
			}
			if (toolCalls.length > 0) {
				remainingText = content.replace(ichatRegex, '').trim();
			}
		}

		// Pattern 5: Markdown code block with JSON tool call
		if (toolCalls.length === 0) {
			const codeBlockRegex = /```(?:json|tool_call)?\s*\n?(\{[\s\S]*?\})\s*```/g;
			let cbMatch: RegExpExecArray | null;
			while ((cbMatch = codeBlockRegex.exec(content)) !== null) {
				try {
					const parsed = JSON.parse(cbMatch[1].trim());
					if (parsed.name || parsed.function?.name) {
						toolCalls.push({
							id: `call_${Date.now()}_${toolCalls.length}`,
							type: 'function',
							function: {
								name: parsed.name || parsed.function?.name || '',
								arguments: typeof parsed.arguments === 'string' ? parsed.arguments : JSON.stringify(parsed.arguments || parsed.function?.arguments || {}),
							},
						});
					}
				} catch {
					// JSON parse failed, ignore
					}
			}
			if (toolCalls.length > 0) {
				remainingText = content.replace(codeBlockRegex, '').trim();
			}
		}

		return { toolCalls, remainingText };
	}

	private _coerceXmlParamValue(key: string, rawVal: string): unknown {
		const trimmed = rawVal.trim();
		if (key === 'replace_all') {
			if (trimmed === 'true') { return true; }
			if (trimmed === 'false') { return false; }
		}
		if (key === 'start_line' || key === 'end_line') {
			const num = Number(trimmed);
			if (!Number.isNaN(num) && Number.isFinite(num)) {
				return num;
			}
		}
		if (key === 'edits' || ((trimmed.startsWith('[') && trimmed.endsWith(']')) && key !== 'old_string' && key !== 'new_string' && key !== 'content')) {
			try {
				return JSON.parse(trimmed);
			} catch {
				return rawVal;
			}
		}
		if (key === 'path' || key === 'pattern' || key === 'include' || key === 'command' || key === 'message') {
			return trimmed;
		}
		return rawVal;
	}

	private _validateToolCallArgs(args: string): string {
		return this._repairToolCallArgs(args).args;
	}

	private _repairToolCallArgs(args: string): { valid: boolean; args: string } {
		if (!args || !args.trim()) {
			return { valid: true, args: '{}' };
		}
		try {
			JSON.parse(args);
			return { valid: true, args };
		} catch {
			console.warn('[Q3LLMBridge] Invalid tool call args JSON, attempting repair. Length:', args.length);
			try {
				const trimmed = args.trim();
				JSON.parse(trimmed);
				return { valid: true, args: trimmed };
			} catch {
				const jsonMatch = args.match(/\{[\s\S]*\}/);
				if (jsonMatch) {
					try {
						JSON.parse(jsonMatch[0]);
						return { valid: true, args: jsonMatch[0] };
					} catch {
						// Still invalid, fall through
					}
				}
				console.warn('[Q3LLMBridge] Could not repair tool call args JSON (likely truncated)');
				return { valid: false, args: '{}' };
			}
		}
	}
}

registerSingleton(IQ3LLMBridgeService, Q3LLMBridgeService, InstantiationType.Delayed);
