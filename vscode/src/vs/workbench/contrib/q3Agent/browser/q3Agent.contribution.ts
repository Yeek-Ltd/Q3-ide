/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Q3 IDE contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as nls from '../../../../nls.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { Action2, MenuId, MenuRegistry, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { ChatViewId } from '../../chat/browser/chat.js';
import { ChatConfiguration } from '../../chat/common/constants.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IConfigurationRegistry, Extensions as ConfigurationExtensions, ConfigurationScope } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IWorkbenchContributionsRegistry, Extensions as WorkbenchExtensions, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { LifecyclePhase } from '../../../services/lifecycle/common/lifecycle.js';
import { Q3AgentStartupContribution } from './q3AgentStartup.js';
import { Q3SetupWizard } from './q3SetupWizard.js';
import { Q3InlineCompletionsProvider } from './q3InlineCompletions.js';
import { Q3ChatContribution } from './q3Chat.contribution.js';
import './q3AgentView.js';
import '../../../services/q3Agent/common/q3LlamaCppService.js';
import '../../../services/q3Agent/common/q3LanguageModelProvider.js';

// Always surface the Chat History ("Open Agent Session...") button in the Chat panel header
// even when chat.viewSessions.enabled is true, so users can easily find and resume past chats.
MenuRegistry.appendMenuItem(MenuId.ViewTitle, {
	command: {
		id: 'workbench.action.chat.history',
		title: nls.localize2('q3.chat.history', 'Chat History'),
		icon: Codicon.history,
	},
	when: ContextKeyExpr.and(
		ContextKeyExpr.equals('view', ChatViewId),
		ContextKeyExpr.equals(`config.${ChatConfiguration.ChatViewSessionsEnabled}`, true),
	),
	group: 'navigation',
	order: 2,
});

// Register Command Palette action to open the Model & Engine Setup Wizard anytime
registerAction2(class Q3OpenSetupWizardAction extends Action2 {
	constructor() {
		super({
			id: 'q3.agent.openSetupWizard',
			title: nls.localize2('q3.agent.openSetupWizard', 'Open Model & Engine Setup Wizard'),
			category: nls.localize2('q3.agent.category', 'Q3 Agent'),
			f1: true,
		});
	}
	override async run(accessor: ServicesAccessor): Promise<void> {
		const instantiationService = accessor.get(IInstantiationService);
		const wizard = instantiationService.createInstance(Q3SetupWizard);
		await wizard.open();
	}
});

// Register Q3 chat integration (agent + language model provider) early so the
// default agent is available before any restored chat panel session activates it.
registerWorkbenchContribution2('workbench.contrib.q3Chat', Q3ChatContribution, WorkbenchPhase.BlockRestore);

// Register startup contribution (model download prompt)
Registry.as<IWorkbenchContributionsRegistry>(WorkbenchExtensions.Workbench).registerWorkbenchContribution(Q3AgentStartupContribution, LifecyclePhase.Restored);

// Register inline completions provider
Registry.as<IWorkbenchContributionsRegistry>(WorkbenchExtensions.Workbench).registerWorkbenchContribution(Q3InlineCompletionsProvider, LifecyclePhase.Restored);

// Register configuration
const configurationRegistry = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration);
configurationRegistry.registerConfiguration({
	id: 'q3.agent',
	title: nls.localize('q3AgentSettings', 'Q3 Agent'),
	type: 'object',
	properties: {
		'q3.agent.model': {
			type: 'string',
			default: 'qwen3-coder:30b',
			description: nls.localize('q3.agent.model', 'The model alias to use for the agent.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.endpoint': {
			type: 'string',
			default: 'http://127.0.0.1:8080',
			description: nls.localize('q3.agent.endpoint', 'The llama-swap API endpoint URL.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.binaryPath': {
			type: 'string',
			default: '',
			description: nls.localize('q3.agent.llamacpp.binaryPath', 'Path to llama-server.exe. Leave empty to use bundled binary.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.modelPath': {
			type: 'string',
			default: '',
			description: nls.localize('q3.agent.llamacpp.modelPath', 'Path to the GGUF model file for llama.cpp backend.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.port': {
			type: 'number',
			default: 8080,
			minimum: 1024,
			maximum: 65535,
			description: nls.localize('q3.agent.llamacpp.port', 'Port for the llama.cpp server.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.ctxSize': {
			type: 'number',
			default: 32768,
			minimum: 2048,
			maximum: 131072,
			description: nls.localize('q3.agent.llamacpp.ctxSize', 'Context window size for llama.cpp. Larger uses more VRAM for KV cache.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.kvCacheType': {
			type: 'string',
			enum: ['f16', 'q8_0', 'q4_0'],
			default: 'q8_0',
			enumDescriptions: [
				nls.localize('q3.agent.llamacpp.kvCacheType.f16', 'Full precision — best quality, most VRAM'),
				nls.localize('q3.agent.llamacpp.kvCacheType.q8_0', '8-bit quantized — good quality, half the VRAM (recommended)'),
				nls.localize('q3.agent.llamacpp.kvCacheType.q4_0', '4-bit quantized — lower quality, quarter VRAM'),
			],
			description: nls.localize('q3.agent.llamacpp.kvCacheType', 'KV cache quantization type. Reduces VRAM usage for context window.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.moeOffload': {
			type: 'boolean',
			default: true,
			description: nls.localize('q3.agent.llamacpp.moeOffload', 'Offload MoE expert layers to CPU when nCpuMoe is 0. Reduces VRAM usage for MoE models like Qwen3-Coder-30B.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.nCpuMoe': {
			type: 'number',
			default: 26,
			minimum: 0,
			maximum: 999,
			description: nls.localize('q3.agent.llamacpp.nCpuMoe', 'Number of MoE expert layers to keep on CPU (--n-cpu-moe). Remaining MoE layers stay on GPU for ~2x faster generation (26 is optimal for 12GB VRAM with Qwen3-30B Q4_K_XL). Set to 0 to fall back to moeOffload.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.gpuLayers': {
			type: 'number',
			default: 99,
			minimum: 0,
			maximum: 999,
			description: nls.localize('q3.agent.llamacpp.gpuLayers', 'Number of model layers to offload to GPU (99 = all non-MoE layers).'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.llamaSwapPath': {
			type: 'string',
			default: '',
			description: nls.localize('q3.agent.llamacpp.llamaSwapPath', 'Path to llama-swap binary. If set, Q3 will use llama-swap as a proxy with TTL auto-unload. Leave empty for direct llama-server launch.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.serverBinaryPath': {
			type: 'string',
			default: '',
			description: nls.localize('q3.agent.llamacpp.serverBinaryPath', 'Path to llama-server.exe for use with llama-swap. Required when llamaSwapPath is set.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.llamacpp.ttl': {
			type: 'number',
			default: 300,
			minimum: 0,
			maximum: 3600,
			description: nls.localize('q3.agent.llamacpp.ttl', 'Time-to-live in seconds for auto-unloading idle model when using llama-swap. 0 = never unload.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.temperature': {
			type: 'number',
			default: 0.1,
			minimum: 0,
			maximum: 2,
			description: nls.localize('q3.agent.temperature', 'Temperature for LLM generation (0=deterministic, 2=creative). Low values (0.0-0.2) are recommended for reliable tool calling and file edits.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.maxTokens': {
			type: 'number',
			default: 16384,
			minimum: 256,
			maximum: 65536,
			description: nls.localize('q3.agent.maxTokens', 'Maximum number of tokens to generate per response.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.maxLoopSteps': {
			type: 'number',
			default: 30,
			minimum: 1,
			maximum: 100,
			description: nls.localize('q3.agent.maxLoopSteps', 'Maximum number of agentic loop steps before stopping.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.autoApproveTools': {
			type: 'boolean',
			default: false,
			description: nls.localize('q3.agent.autoApproveTools', 'Automatically approve tool calls without user confirmation.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.maxRetries': {
			type: 'number',
			default: 3,
			minimum: 0,
			maximum: 10,
			description: nls.localize('q3.agent.maxRetries', 'Maximum number of retry attempts for failed LLM requests.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.retryDelay': {
			type: 'number',
			default: 1000,
			minimum: 100,
			maximum: 30000,
			description: nls.localize('q3.agent.retryDelay', 'Base delay in milliseconds for retry backoff (doubles each retry).'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.agent.warmUpModel': {
			type: 'boolean',
			default: true,
			description: nls.localize('q3.agent.warmUpModel', 'Pre-load the model into GPU memory on startup for faster first response.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.inlineCompletion.enabled': {
			type: 'boolean',
			default: true,
			description: nls.localize('q3.inlineCompletion.enabled', 'Enable AI-powered inline code completions (ghost text).'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.inlineCompletion.model': {
			type: 'string',
			default: '',
			description: nls.localize('q3.inlineCompletion.model', 'The model to use for inline completions. Leave empty to use the agent model.'),
			scope: ConfigurationScope.APPLICATION,
		},
		'q3.inlineCompletion.maxTokens': {
			type: 'number',
			default: 128,
			minimum: 16,
			maximum: 1024,
			description: nls.localize('q3.inlineCompletion.maxTokens', 'Maximum number of tokens to generate per inline completion.'),
			scope: ConfigurationScope.APPLICATION,
		},
	},
});
