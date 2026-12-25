/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Q3 IDE contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { IQ3LlamaCppService } from '../../../services/q3Agent/common/q3Agent.js';

export interface IQ3ModelPreset {
	id: string;
	name: string;
	quant: string;
	fileName: string;
	modelAlias: string;
	url: string;
	sizeBytes: number;
	sizeLabel: string;
	minRamGB: number;
	minVramGB: number;
	tierLabel: string;
	description: string;
	recommendedSettings: {
		ctxSize: number;
		gpuLayers: number;
		nCpuMoe: number;
	};
}

export const Q3_MODEL_PRESETS: IQ3ModelPreset[] = [
	{
		id: 'qwen3-30b-q8',
		name: 'Qwen3-Coder 30B-A3B',
		quant: 'UD-Q8_K_XL',
		fileName: 'Qwen3-Coder-30B-A3B-Instruct-UD-Q8_K_XL.gguf',
		modelAlias: 'qwen3-coder:30b',
		url: 'https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF/resolve/main/Qwen3-Coder-30B-A3B-Instruct-UD-Q8_K_XL.gguf',
		sizeBytes: 35989947552,
		sizeLabel: '33.5 GB',
		minRamGB: 48,
		minVramGB: 24,
		tierLabel: 'Max Quality',
		description: 'Highest coding accuracy. Best for workstations with 24 GB+ VRAM & 64 GB+ RAM.',
		recommendedSettings: { ctxSize: 32768, gpuLayers: 99, nCpuMoe: 16 },
	},
	{
		id: 'qwen3-30b-q4',
		name: 'Qwen3-Coder 30B-A3B',
		quant: 'UD-Q4_K_XL',
		fileName: 'Qwen3-Coder-30B-A3B-Instruct-UD-Q4_K_XL.gguf',
		modelAlias: 'qwen3-coder:30b',
		url: 'https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF/resolve/main/Qwen3-Coder-30B-A3B-Instruct-UD-Q4_K_XL.gguf',
		sizeBytes: 17665334432,
		sizeLabel: '16.5 GB',
		minRamGB: 24,
		minVramGB: 12,
		tierLabel: 'Balanced',
		description: 'Fast MoE coding model (~40 tok/s on RTX 4070). Best for 12 GB+ VRAM & 32 GB RAM.',
		recommendedSettings: { ctxSize: 16384, gpuLayers: 99, nCpuMoe: 26 },
	},
	{
		id: 'qwen25-14b-q4',
		name: 'Qwen2.5-Coder 14B',
		quant: 'Q4_K_M',
		fileName: 'qwen2.5-coder-14b-instruct-q4_k_m.gguf',
		modelAlias: 'qwen2.5-coder:14b',
		url: 'https://huggingface.co/Qwen/Qwen2.5-Coder-14B-Instruct-GGUF/resolve/main/qwen2.5-coder-14b-instruct-q4_k_m.gguf',
		sizeBytes: 8988110272,
		sizeLabel: '8.4 GB',
		minRamGB: 16,
		minVramGB: 8,
		tierLabel: 'Mid-Range',
		description: 'Strong single-file and multi-file coding for 8–10 GB VRAM & 16 GB RAM PCs.',
		recommendedSettings: { ctxSize: 16384, gpuLayers: 99, nCpuMoe: 0 },
	},
	{
		id: 'qwen25-7b-q4',
		name: 'Qwen2.5-Coder 7B',
		quant: 'Q4_K_M',
		fileName: 'qwen2.5-coder-7b-instruct-q4_k_m.gguf',
		modelAlias: 'qwen2.5-coder:7b',
		url: 'https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF/resolve/main/qwen2.5-coder-7b-instruct-q4_k_m.gguf',
		sizeBytes: 4683073536,
		sizeLabel: '4.4 GB',
		minRamGB: 8,
		minVramGB: 0,
		tierLabel: 'Lightweight',
		description: 'Fastest download and lowest memory footprint. Works on < 8 GB VRAM or CPU-only.',
		recommendedSettings: { ctxSize: 16384, gpuLayers: 99, nCpuMoe: 0 },
	},
];

interface IHardwareProbeResult {
	gpuName: string;
	vramGB: number;
	ramGB: number;
	diskDrive: string;
	diskFreeGB: number;
	detectedLlamaSwap: string;
	detectedLlamaServer: string;
	detectedModels: { path: string; name: string; sizeGB: number }[];
}

export class Q3SetupWizard extends Disposable {
	private static _activeInstance: Q3SetupWizard | undefined;

	private _overlay: HTMLElement | undefined;
	private _bodyEl: HTMLElement | undefined;
	private _probe: IHardwareProbeResult | undefined;
	private _downloadDir = '';
	private _selectedModelPath = '';
	private _selectedModelAlias = 'qwen3-coder:30b';
	private _selectedSettings = { ctxSize: 16384, gpuLayers: 99, nCpuMoe: 26 };
	private _llamaSwapPath = '';
	private _serverBinaryPath = '';

	private _downloadingPresetId: string | undefined;
	private _downloadTerminal: any | undefined;
	private _downloadPollTimer: any | undefined;
	private _downloadProgressText = '';
	private _downloadPercent = 0;
	private _statusBanner = '';
	private _statusBannerType: 'info' | 'warn' | 'error' | 'success' = 'info';

	constructor(
		@ILayoutService private readonly _layoutService: ILayoutService,
		@IConfigurationService private readonly _configService: IConfigurationService,
		@IFileDialogService private readonly _fileDialogService: IFileDialogService,
		@IFileService private readonly _fileService: IFileService,
		@IPathService private readonly _pathService: IPathService,
		@ITerminalService private readonly _terminalService: ITerminalService,
		@IQ3LlamaCppService private readonly _llamaCppService: IQ3LlamaCppService,
		@INotificationService private readonly _notificationService: INotificationService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
	}

	async open(): Promise<void> {
		if (Q3SetupWizard._activeInstance && Q3SetupWizard._activeInstance._overlay) {
			Q3SetupWizard._activeInstance._overlay.style.display = 'flex';
			return;
		}
		Q3SetupWizard._activeInstance = this;

		// Initialize defaults from current config + user home
		const userHome = await this._pathService.userHome({ preferLocal: true });
		this._downloadDir = URI.joinPath(userHome, '.q3ide', 'models').fsPath;
		this._selectedModelPath = this._configService.getValue<string>('q3.agent.llamacpp.modelPath') || '';
		this._selectedModelAlias = this._configService.getValue<string>('q3.agent.model') || 'qwen3-coder:30b';
		this._llamaSwapPath = this._configService.getValue<string>('q3.agent.llamacpp.llamaSwapPath') || '';
		this._serverBinaryPath = this._configService.getValue<string>('q3.agent.llamacpp.serverBinaryPath')
			|| this._configService.getValue<string>('q3.agent.llamacpp.binaryPath') || '';

		this._mountOverlay();
		this._renderLoading('Inspecting GPU, RAM, disk space, and existing models...');

		try {
			this._probe = await this._runHardwareAndDiskProbe(this._downloadDir);
			if (!this._llamaSwapPath && this._probe.detectedLlamaSwap) {
				this._llamaSwapPath = this._probe.detectedLlamaSwap;
			}
			if (!this._serverBinaryPath && this._probe.detectedLlamaServer) {
				this._serverBinaryPath = this._probe.detectedLlamaServer;
			}
		} catch (err: any) {
			this._logService.warn('[Q3SetupWizard] Hardware probe failed:', err?.message || err);
			this._probe = {
				gpuName: 'Unknown GPU',
				vramGB: 0,
				ramGB: 16,
				diskDrive: this._extractDrive(this._downloadDir),
				diskFreeGB: 0,
				detectedLlamaSwap: '',
				detectedLlamaServer: '',
				detectedModels: [],
			};
		}

		this._renderWizard();
	}

	close(userDismissed: boolean = false): void {
		this._cancelDownload();
		if (this._overlay) {
			this._overlay.remove();
			this._overlay = undefined;
			this._bodyEl = undefined;
		}
		if (Q3SetupWizard._activeInstance === this) {
			Q3SetupWizard._activeInstance = undefined;
		}
		if (userDismissed && !this._configService.getValue<string>('q3.agent.llamacpp.modelPath')) {
			this._notificationService.prompt(
				1 /* Severity.Info */,
				'Q3 Agent needs a local GGUF model before you can chat. You can run the Setup Wizard anytime.',
				[{
					label: 'Open Setup Wizard',
					run: () => {
						const next = new Q3SetupWizard(
							this._layoutService,
							this._configService,
							this._fileDialogService,
							this._fileService,
							this._pathService,
							this._terminalService,
							this._llamaCppService,
							this._notificationService,
							this._logService,
						);
						void next.open();
					},
				}],
			);
		}
		this.dispose();
	}

	private _mountOverlay(): void {
		const host = this._layoutService.activeContainer;
		const overlay = document.createElement('div');
		overlay.className = 'q3-wizard-overlay';

		const modal = document.createElement('div');
		modal.className = 'q3-wizard-modal';

		const header = document.createElement('div');
		header.className = 'q3-wizard-header';

		const titleWrap = document.createElement('div');
		const title = document.createElement('h2');
		title.className = 'q3-wizard-title';
		title.textContent = 'Q3 IDE — Model & Engine Setup';
		const subtitle = document.createElement('p');
		subtitle.className = 'q3-wizard-subtitle';
		subtitle.textContent = 'Configure your local AI engine and download or locate a GGUF coding model.';
		titleWrap.appendChild(title);
		titleWrap.appendChild(subtitle);

		const closeBtn = document.createElement('button');
		closeBtn.className = 'q3-wizard-close';
		closeBtn.textContent = '✕';
		closeBtn.title = 'Close Setup Wizard';
		closeBtn.addEventListener('click', () => this.close(true));

		header.appendChild(titleWrap);
		header.appendChild(closeBtn);

		const body = document.createElement('div');
		body.className = 'q3-wizard-body';
		this._bodyEl = body;

		modal.appendChild(header);
		modal.appendChild(body);
		overlay.appendChild(modal);
		host.appendChild(overlay);
		this._overlay = overlay;
	}

	private _renderLoading(message: string): void {
		if (!this._bodyEl) { return; }
		this._bodyEl.replaceChildren();
		const wrap = document.createElement('div');
		wrap.className = 'q3-wizard-loading';
		wrap.textContent = message;
		this._bodyEl.appendChild(wrap);
	}

	private _getRecommendedPresetId(): string {
		const vram = this._probe?.vramGB || 0;
		const ram = this._probe?.ramGB || 0;
		if (vram >= 24 && ram >= 48) { return 'qwen3-30b-q8'; }
		if (vram >= 11 && ram >= 24) { return 'qwen3-30b-q4'; }
		if (vram >= 7 && ram >= 14) { return 'qwen25-14b-q4'; }
		return 'qwen25-7b-q4';
	}

	private _computeOptimalSettingsForPreset(preset: IQ3ModelPreset): { ctxSize: number; gpuLayers: number; nCpuMoe: number } {
		const vram = this._probe?.vramGB || 0;
		const base = { ...preset.recommendedSettings };
		if (preset.id === 'qwen3-30b-q8') {
			base.nCpuMoe = vram >= 40 ? 0 : 16;
		} else if (preset.id === 'qwen3-30b-q4') {
			if (vram >= 20) { base.nCpuMoe = 0; }
			else if (vram >= 15) { base.nCpuMoe = 14; }
			else if (vram >= 11) { base.nCpuMoe = 26; }
			else { base.nCpuMoe = 40; }
		}
		if (vram < 4) {
			base.gpuLayers = 0;
		}
		return base;
	}

	private _renderWizard(): void {
		if (!this._bodyEl || !this._probe) { return; }
		this._bodyEl.replaceChildren();

		const probe = this._probe;
		const recommendedId = this._getRecommendedPresetId();

		// Status banner (if any)
		if (this._statusBanner) {
			const banner = document.createElement('div');
			banner.className = `q3-wizard-banner q3-wizard-banner-${this._statusBannerType}`;
			banner.textContent = this._statusBanner;
			this._bodyEl.appendChild(banner);
		}

		// 1. Hardware & Disk Summary Card
		const hwSection = this._createSection('1. Detected Hardware & Storage');
		const hwGrid = document.createElement('div');
		hwGrid.className = 'q3-wizard-hw-grid';

		const addStat = (label: string, value: string, accent?: boolean) => {
			const box = document.createElement('div');
			box.className = 'q3-wizard-hw-stat';
			const l = document.createElement('div');
			l.className = 'q3-wizard-hw-label';
			l.textContent = label;
			const v = document.createElement('div');
			v.className = accent ? 'q3-wizard-hw-value q3-wizard-accent' : 'q3-wizard-hw-value';
			v.textContent = value;
			box.appendChild(l);
			box.appendChild(v);
			hwGrid.appendChild(box);
		};

		addStat('GPU', probe.vramGB > 0 ? `${probe.gpuName} (${probe.vramGB.toFixed(1)} GB VRAM)` : 'No NVIDIA GPU detected (CPU mode)');
		addStat('System RAM', `${probe.ramGB.toFixed(1)} GB`);
		addStat(
			`Free Disk (${probe.diskDrive || 'Target'})`,
			probe.diskFreeGB > 0 ? `${probe.diskFreeGB.toFixed(1)} GB free` : 'Unknown',
			probe.diskFreeGB > 0 && probe.diskFreeGB < 20,
		);
		hwSection.appendChild(hwGrid);
		this._bodyEl.appendChild(hwSection);

		// 2. Engine Binaries Section
		const engSection = this._createSection('2. Local Inference Engine (llama-swap & llama-server)');
		engSection.appendChild(this._createPathRow(
			'llama-swap',
			this._llamaSwapPath,
			'Not found (optional proxy with auto-unload)',
			async () => {
				const picked = await this._pickFile('Select llama-swap.exe', [{ name: 'Executable', extensions: ['exe'] }]);
				if (picked) {
					this._llamaSwapPath = picked;
					this._renderWizard();
				}
			},
			!this._llamaSwapPath ? {
				label: 'Download llama-swap',
				onClick: () => void this._downloadLlamaSwap(),
			} : undefined,
		));
		engSection.appendChild(this._createPathRow(
			'llama-server',
			this._serverBinaryPath,
			'Not found — click Browse to select llama-server.exe',
			async () => {
				const picked = await this._pickFile('Select llama-server.exe', [{ name: 'Executable', extensions: ['exe'] }]);
				if (picked) {
					this._serverBinaryPath = picked;
					this._renderWizard();
				}
			},
		));
		this._bodyEl.appendChild(engSection);

		// 3. Model Selection & Download Section
		const modelSection = this._createSection('3. Coding Model (.gguf)');

		// Download destination + free disk space bar
		const dirRow = document.createElement('div');
		dirRow.className = 'q3-wizard-dir-row';
		const dirInfo = document.createElement('div');
		dirInfo.className = 'q3-wizard-dir-info';
		const dirLabel = document.createElement('span');
		dirLabel.className = 'q3-wizard-muted';
		dirLabel.textContent = 'Download folder: ';
		const dirVal = document.createElement('code');
		dirVal.textContent = this._downloadDir;
		const diskBadge = document.createElement('span');
		diskBadge.className = 'q3-wizard-disk-badge';
		diskBadge.textContent = probe.diskFreeGB > 0 ? `${probe.diskFreeGB.toFixed(1)} GB free on ${probe.diskDrive}` : '';
		dirInfo.appendChild(dirLabel);
		dirInfo.appendChild(dirVal);
		if (diskBadge.textContent) {
			dirInfo.appendChild(diskBadge);
		}

		const dirBtns = document.createElement('div');
		dirBtns.className = 'q3-wizard-btn-group';
		const changeDirBtn = document.createElement('button');
		changeDirBtn.className = 'q3-wizard-btn q3-wizard-btn-secondary';
		changeDirBtn.textContent = 'Change Folder...';
		changeDirBtn.disabled = Boolean(this._downloadingPresetId);
		changeDirBtn.addEventListener('click', () => void this._changeDownloadFolder());

		const browseModelBtn = document.createElement('button');
		browseModelBtn.className = 'q3-wizard-btn q3-wizard-btn-secondary';
		browseModelBtn.textContent = 'Browse Existing .gguf...';
		browseModelBtn.disabled = Boolean(this._downloadingPresetId);
		browseModelBtn.addEventListener('click', () => void this._browseExistingModel());

		dirBtns.appendChild(changeDirBtn);
		dirBtns.appendChild(browseModelBtn);
		dirRow.appendChild(dirInfo);
		dirRow.appendChild(dirBtns);
		modelSection.appendChild(dirRow);

		// Detected local .gguf models (if any)
		if (probe.detectedModels.length > 0) {
			const localWrap = document.createElement('div');
			localWrap.className = 'q3-wizard-local-models';
			const localTitle = document.createElement('div');
			localTitle.className = 'q3-wizard-subheading';
			localTitle.textContent = `Detected on your PC (${probe.detectedModels.length})`;
			localWrap.appendChild(localTitle);

			for (const m of probe.detectedModels) {
				const isSelected = this._selectedModelPath.toLowerCase() === m.path.toLowerCase();
				const row = document.createElement('div');
				row.className = isSelected ? 'q3-wizard-local-row selected' : 'q3-wizard-local-row';

				const info = document.createElement('div');
				info.className = 'q3-wizard-local-info';
				const nameEl = document.createElement('div');
				nameEl.className = 'q3-wizard-local-name';
				nameEl.textContent = `${m.name} (${m.sizeGB.toFixed(1)} GB)`;
				const pathEl = document.createElement('div');
				pathEl.className = 'q3-wizard-local-path';
				pathEl.textContent = m.path;
				info.appendChild(nameEl);
				info.appendChild(pathEl);

				const useBtn = document.createElement('button');
				useBtn.className = isSelected ? 'q3-wizard-btn q3-wizard-btn-primary' : 'q3-wizard-btn q3-wizard-btn-secondary';
				useBtn.textContent = isSelected ? '✓ Selected' : 'Use Model';
				useBtn.addEventListener('click', () => {
					this._selectExistingModelPath(m.path);
				});

				row.appendChild(info);
				row.appendChild(useBtn);
				localWrap.appendChild(row);
			}
			modelSection.appendChild(localWrap);
		}

		// Preset model cards (all 4 ungated Hugging Face presets)
		const presetTitle = document.createElement('div');
		presetTitle.className = 'q3-wizard-subheading';
		presetTitle.textContent = 'Download Free Coding Models (Direct from Hugging Face — No Login Required)';
		modelSection.appendChild(presetTitle);

		const cardsGrid = document.createElement('div');
		cardsGrid.className = 'q3-wizard-cards';

		for (const preset of Q3_MODEL_PRESETS) {
			const isRecommended = preset.id === recommendedId;
			const isDownloading = this._downloadingPresetId === preset.id;
			const sizeGB = preset.sizeBytes / (1024 * 1024 * 1024);
			const requiredDiskGB = sizeGB + 2; // 2 GB safety headroom
			const insufficientDisk = probe.diskFreeGB > 0 && probe.diskFreeGB < requiredDiskGB;
			const exceedsHardware = (probe.ramGB > 0 && probe.ramGB < preset.minRamGB * 0.85)
				|| (preset.minVramGB > 0 && probe.vramGB < preset.minVramGB * 0.8);

			const targetPath = this._joinPath(this._downloadDir, preset.fileName);
			const alreadyInstalled = probe.detectedModels.some(m => m.path.toLowerCase() === targetPath.toLowerCase())
				|| this._selectedModelPath.toLowerCase() === targetPath.toLowerCase();

			const card = document.createElement('div');
			card.className = 'q3-wizard-card'
				+ (isRecommended ? ' recommended' : '')
				+ (this._selectedModelPath.toLowerCase() === targetPath.toLowerCase() ? ' selected' : '');

			const top = document.createElement('div');
			top.className = 'q3-wizard-card-top';

			const nameWrap = document.createElement('div');
			const name = document.createElement('div');
			name.className = 'q3-wizard-card-name';
			name.textContent = `${preset.name} `;
			const quant = document.createElement('span');
			quant.className = 'q3-wizard-quant';
			quant.textContent = preset.quant;
			name.appendChild(quant);
			nameWrap.appendChild(name);

			const badges = document.createElement('div');
			badges.className = 'q3-wizard-badges';
			const sizeBadge = document.createElement('span');
			sizeBadge.className = 'q3-wizard-badge q3-wizard-badge-size';
			sizeBadge.textContent = preset.sizeLabel;
			badges.appendChild(sizeBadge);

			const tierBadge = document.createElement('span');
			tierBadge.className = 'q3-wizard-badge';
			tierBadge.textContent = preset.tierLabel;
			badges.appendChild(tierBadge);

			if (isRecommended) {
				const recBadge = document.createElement('span');
				recBadge.className = 'q3-wizard-badge q3-wizard-badge-rec';
				recBadge.textContent = '★ Recommended for your PC';
				badges.appendChild(recBadge);
			}

			top.appendChild(nameWrap);
			top.appendChild(badges);
			card.appendChild(top);

			const desc = document.createElement('div');
			desc.className = 'q3-wizard-card-desc';
			desc.textContent = preset.description;
			card.appendChild(desc);

			// Disk space or hardware warnings
			if (insufficientDisk && !alreadyInstalled) {
				const warn = document.createElement('div');
				warn.className = 'q3-wizard-card-warn error';
				warn.textContent = `Not enough free space on ${probe.diskDrive} (need ~${requiredDiskGB.toFixed(1)} GB, only ${probe.diskFreeGB.toFixed(1)} GB free). Change folder or choose a smaller model.`;
				card.appendChild(warn);
			} else if (exceedsHardware && !isRecommended) {
				const warn = document.createElement('div');
				warn.className = 'q3-wizard-card-warn';
				warn.textContent = `Heads up: Needs ~${preset.minVramGB} GB VRAM / ${preset.minRamGB} GB RAM — may run slowly or strain memory on this PC.`;
				card.appendChild(warn);
			}

			// Progress bar if actively downloading this preset
			if (isDownloading) {
				const progWrap = document.createElement('div');
				progWrap.className = 'q3-wizard-progress-wrap';
				const barOuter = document.createElement('div');
				barOuter.className = 'q3-wizard-progress-bar';
				const barInner = document.createElement('div');
				barInner.className = 'q3-wizard-progress-fill';
				barInner.style.width = `${Math.min(100, Math.max(0, this._downloadPercent)).toFixed(1)}%`;
				barOuter.appendChild(barInner);
				const progText = document.createElement('div');
				progText.className = 'q3-wizard-progress-text';
				progText.textContent = this._downloadProgressText || 'Starting download...';
				progWrap.appendChild(barOuter);
				progWrap.appendChild(progText);
				card.appendChild(progWrap);
			}

			const actions = document.createElement('div');
			actions.className = 'q3-wizard-card-actions';

			if (isDownloading) {
				const cancelBtn = document.createElement('button');
				cancelBtn.className = 'q3-wizard-btn q3-wizard-btn-danger';
				cancelBtn.textContent = 'Cancel Download';
				cancelBtn.addEventListener('click', () => {
					this._cancelDownload();
					this._setBanner('Download paused/cancelled. Partial file was kept so you can resume anytime.', 'warn');
					this._renderWizard();
				});
				actions.appendChild(cancelBtn);
			} else if (alreadyInstalled) {
				const useBtn = document.createElement('button');
				useBtn.className = this._selectedModelPath.toLowerCase() === targetPath.toLowerCase()
					? 'q3-wizard-btn q3-wizard-btn-primary'
					: 'q3-wizard-btn q3-wizard-btn-secondary';
				useBtn.textContent = this._selectedModelPath.toLowerCase() === targetPath.toLowerCase()
					? '✓ Selected'
					: 'Use Downloaded Model';
				useBtn.addEventListener('click', () => {
					this._selectedModelPath = targetPath;
					this._selectedModelAlias = preset.modelAlias;
					this._selectedSettings = this._computeOptimalSettingsForPreset(preset);
					this._setBanner(`Selected ${preset.name} (${preset.quant}). Click "Save & Start Q3 Agent" below.`, 'success');
					this._renderWizard();
				});
				actions.appendChild(useBtn);
			} else {
				const dlBtn = document.createElement('button');
				dlBtn.className = isRecommended ? 'q3-wizard-btn q3-wizard-btn-primary' : 'q3-wizard-btn q3-wizard-btn-secondary';
				dlBtn.textContent = `Download (${preset.sizeLabel})`;
				dlBtn.disabled = insufficientDisk || Boolean(this._downloadingPresetId);
				dlBtn.addEventListener('click', () => void this._startModelDownload(preset));
				actions.appendChild(dlBtn);
			}

			card.appendChild(actions);
			cardsGrid.appendChild(card);
		}
		modelSection.appendChild(cardsGrid);
		this._bodyEl.appendChild(modelSection);

		// 4. Footer Actions
		const footer = document.createElement('div');
		footer.className = 'q3-wizard-footer';

		const selectedInfo = document.createElement('div');
		selectedInfo.className = 'q3-wizard-selected-summary';
		selectedInfo.textContent = this._selectedModelPath
			? `Selected model: ${this._selectedModelPath}`
			: 'Select or download a model to finish setup.';

		const footerBtns = document.createElement('div');
		footerBtns.className = 'q3-wizard-btn-group';

		const laterBtn = document.createElement('button');
		laterBtn.className = 'q3-wizard-btn q3-wizard-btn-secondary';
		laterBtn.textContent = 'Close';
		laterBtn.addEventListener('click', () => this.close(true));

		const saveBtn = document.createElement('button');
		saveBtn.className = 'q3-wizard-btn q3-wizard-btn-primary';
		saveBtn.textContent = 'Save & Start Q3 Agent';
		saveBtn.disabled = !this._selectedModelPath || Boolean(this._downloadingPresetId);
		saveBtn.addEventListener('click', () => void this._saveAndLaunch());

		footerBtns.appendChild(laterBtn);
		footerBtns.appendChild(saveBtn);
		footer.appendChild(selectedInfo);
		footer.appendChild(footerBtns);
		this._bodyEl.appendChild(footer);
	}

	private _createSection(titleText: string): HTMLElement {
		const sec = document.createElement('div');
		sec.className = 'q3-wizard-section';
		const h = document.createElement('h3');
		h.className = 'q3-wizard-section-title';
		h.textContent = titleText;
		sec.appendChild(h);
		return sec;
	}

	private _createPathRow(
		label: string,
		currentPath: string,
		emptyHint: string,
		onBrowse: () => Promise<void>,
		extraBtn?: { label: string; onClick: () => void },
	): HTMLElement {
		const row = document.createElement('div');
		row.className = 'q3-wizard-path-row';

		const status = document.createElement('span');
		status.className = currentPath ? 'q3-wizard-dot ok' : 'q3-wizard-dot missing';

		const labelEl = document.createElement('span');
		labelEl.className = 'q3-wizard-path-label';
		labelEl.textContent = label;

		const valEl = document.createElement('span');
		valEl.className = currentPath ? 'q3-wizard-path-val' : 'q3-wizard-path-val missing';
		valEl.textContent = currentPath || emptyHint;
		valEl.title = currentPath || emptyHint;

		const btns = document.createElement('div');
		btns.className = 'q3-wizard-btn-group';
		if (extraBtn) {
			const b = document.createElement('button');
			b.className = 'q3-wizard-btn q3-wizard-btn-primary';
			b.textContent = extraBtn.label;
			b.addEventListener('click', extraBtn.onClick);
			btns.appendChild(b);
		}
		const browseBtn = document.createElement('button');
		browseBtn.className = 'q3-wizard-btn q3-wizard-btn-secondary';
		browseBtn.textContent = 'Browse...';
		browseBtn.addEventListener('click', () => void onBrowse());
		btns.appendChild(browseBtn);

		row.appendChild(status);
		row.appendChild(labelEl);
		row.appendChild(valEl);
		row.appendChild(btns);
		return row;
	}

	private _setBanner(text: string, type: 'info' | 'warn' | 'error' | 'success'): void {
		this._statusBanner = text;
		this._statusBannerType = type;
	}

	private async _pickFile(title: string, filters: { name: string; extensions: string[] }[]): Promise<string | undefined> {
		const uris = await this._fileDialogService.showOpenDialog({
			title,
			canSelectFiles: true,
			canSelectFolders: false,
			canSelectMany: false,
			filters,
		});
		return uris && uris.length > 0 ? uris[0].fsPath : undefined;
	}

	private async _browseExistingModel(): Promise<void> {
		const picked = await this._pickFile('Select existing GGUF model file', [{ name: 'GGUF Model', extensions: ['gguf'] }]);
		if (picked) {
			this._selectExistingModelPath(picked);
		}
	}

	private _selectExistingModelPath(filePath: string): void {
		this._selectedModelPath = filePath;
		const lower = filePath.toLowerCase();
		const matched = Q3_MODEL_PRESETS.find(p => lower.endsWith(p.fileName.toLowerCase()));
		if (matched) {
			this._selectedModelAlias = matched.modelAlias;
			this._selectedSettings = this._computeOptimalSettingsForPreset(matched);
		} else if (lower.includes('qwen3-coder')) {
			this._selectedModelAlias = 'qwen3-coder:30b';
			this._selectedSettings = this._computeOptimalSettingsForPreset(Q3_MODEL_PRESETS[1]);
		} else if (lower.includes('14b')) {
			this._selectedModelAlias = 'qwen2.5-coder:14b';
			this._selectedSettings = { ctxSize: 16384, gpuLayers: 99, nCpuMoe: 0 };
		} else if (lower.includes('7b')) {
			this._selectedModelAlias = 'qwen2.5-coder:7b';
			this._selectedSettings = { ctxSize: 16384, gpuLayers: 99, nCpuMoe: 0 };
		} else {
			this._selectedModelAlias = 'q3-local-model';
			this._selectedSettings = { ctxSize: 16384, gpuLayers: 99, nCpuMoe: 0 };
		}
		this._setBanner(`Selected model: ${filePath}. Click "Save & Start Q3 Agent" below.`, 'success');
		this._renderWizard();
	}

	private async _changeDownloadFolder(): Promise<void> {
		const uris = await this._fileDialogService.showOpenDialog({
			title: 'Select folder for downloaded models',
			canSelectFiles: false,
			canSelectFolders: true,
			canSelectMany: false,
			defaultUri: URI.file(this._downloadDir),
		});
		if (!uris || uris.length === 0) { return; }

		this._downloadDir = uris[0].fsPath;
		this._setBanner(`Checking free disk space on ${this._downloadDir}...`, 'info');
		this._renderWizard();

		try {
			const updated = await this._runHardwareAndDiskProbe(this._downloadDir);
			this._probe = updated;
			this._setBanner(`Download folder set to ${this._downloadDir} (${updated.diskFreeGB.toFixed(1)} GB free on ${updated.diskDrive}).`, 'info');
		} catch {
			this._setBanner(`Download folder set to ${this._downloadDir}.`, 'info');
		}
		this._renderWizard();
	}

	private async _downloadLlamaSwap(): Promise<void> {
		const userHome = await this._pathService.userHome({ preferLocal: true });
		const targetDir = URI.joinPath(userHome, '.q3ide', 'llamacpp').fsPath;
		const exePath = this._joinPath(targetDir, 'llama-swap.exe');
		this._setBanner('Downloading latest llama-swap release from GitHub...', 'info');
		this._renderWizard();

		const psScript = [
			`$ErrorActionPreference = 'Stop'`,
			`New-Item -ItemType Directory -Force -Path '${this._escapePs(targetDir)}' | Out-Null`,
			`$rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/mostlygeek/llama-swap/releases/latest' -Headers @{ 'User-Agent' = 'Q3-IDE' }`,
			`$asset = $rel.assets | Where-Object { $_.name -match 'windows.*amd64.*\\.zip$' } | Select-Object -First 1`,
			`if (-not $asset) { throw 'No Windows x64 zip found in latest release' }`,
			`$zip = Join-Path '${this._escapePs(targetDir)}' 'llama-swap.zip'`,
			`& curl.exe -sSL --fail -o $zip $asset.browser_download_url`,
			`Expand-Archive -Path $zip -DestinationPath '${this._escapePs(targetDir)}' -Force`,
			`Remove-Item -Force $zip -ErrorAction SilentlyContinue`,
			`$found = Get-ChildItem -Path '${this._escapePs(targetDir)}' -Recurse -Filter 'llama-swap.exe' | Select-Object -First 1`,
			`if ($found -and $found.FullName -ne '${this._escapePs(exePath)}') { Copy-Item -Force $found.FullName '${this._escapePs(exePath)}' }`,
			`Write-Output "OK:${this._escapePs(exePath)}"`,
		].join('\n');

		const out = await this._runHiddenPowerShell(psScript, 120000);
		if (out.includes('OK:')) {
			this._llamaSwapPath = exePath;
			this._setBanner(`Installed llama-swap to ${exePath}.`, 'success');
		} else {
			this._setBanner(`Could not auto-download llama-swap (${out.slice(0, 140)}). Use Browse... to pick it manually.`, 'error');
		}
		this._renderWizard();
	}

	private async _startModelDownload(preset: IQ3ModelPreset): Promise<void> {
		if (this._downloadingPresetId) { return; }

		const sizeGB = preset.sizeBytes / (1024 * 1024 * 1024);
		if (this._probe && this._probe.diskFreeGB > 0 && this._probe.diskFreeGB < sizeGB + 2) {
			this._setBanner(`Not enough free disk space on ${this._probe.diskDrive} (need ~${(sizeGB + 2).toFixed(1)} GB, only ${this._probe.diskFreeGB.toFixed(1)} GB free).`, 'error');
			this._renderWizard();
			return;
		}

		const finalPath = this._joinPath(this._downloadDir, preset.fileName);
		const partPath = finalPath + '.part';
		const partUri = URI.file(partPath);

		this._downloadingPresetId = preset.id;
		this._downloadPercent = 0;
		this._downloadProgressText = `Preparing download to ${finalPath}...`;
		this._setBanner(`Downloading ${preset.name} (${preset.quant}, ${preset.sizeLabel})... You can cancel anytime and resume later.`, 'info');
		this._renderWizard();

		const psScript = [
			`New-Item -ItemType Directory -Force -Path '${this._escapePs(this._downloadDir)}' | Out-Null`,
			`& curl.exe -C - -L --fail --silent --show-error -o '${this._escapePs(partPath)}' '${preset.url}'`,
			`$rc = $LASTEXITCODE`,
			`if ($rc -eq 0) { Move-Item -Force '${this._escapePs(partPath)}' '${this._escapePs(finalPath)}' }`,
			`Write-Output "__Q3_DL_EXIT__:$rc"`,
			`exit 0`,
		].join('\n');

		let lastBytes = 0;
		let lastTime = Date.now();
		this._downloadPollTimer = setInterval(async () => {
			try {
				const stat = await this._fileService.stat(partUri);
				const now = Date.now();
				const dtSec = Math.max(0.1, (now - lastTime) / 1000);
				const speedMBs = Math.max(0, (stat.size - lastBytes) / (1024 * 1024) / dtSec);
				lastBytes = stat.size;
				lastTime = now;

				const pct = Math.min(99.9, (stat.size / preset.sizeBytes) * 100);
				const dlGB = (stat.size / (1024 * 1024 * 1024)).toFixed(2);
				const totalGB = (preset.sizeBytes / (1024 * 1024 * 1024)).toFixed(1);
				const remSec = speedMBs > 0.1 ? ((preset.sizeBytes - stat.size) / (1024 * 1024)) / speedMBs : 0;
				const eta = remSec > 60 ? `${Math.ceil(remSec / 60)} min left` : remSec > 0 ? `${Math.ceil(remSec)}s left` : '';

				this._downloadPercent = pct;
				this._downloadProgressText = `${dlGB} / ${totalGB} GB (${pct.toFixed(1)}%) — ${speedMBs.toFixed(1)} MB/s ${eta}`;
				this._renderWizard();
			} catch {
				// .part file not created yet
			}
		}, 1000);

		try {
			const terminal = await this._terminalService.createTerminal({
				config: {
					name: 'Q3 Model Download',
					executable: 'powershell.exe',
					args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', this._encodePsCommand(psScript)],
					hideFromUser: true,
				},
			});
			this._downloadTerminal = terminal;

			let output = '';
			const exitCode = await new Promise<number>((resolve) => {
				const dataSub = terminal.onData((d: string) => {
					output += d;
					const m = output.match(/__Q3_DL_EXIT__:(\d+)/);
					if (m) {
						dataSub.dispose();
						exitSub.dispose();
						resolve(parseInt(m[1], 10));
					}
				});
				const exitSub = terminal.onExit(() => {
					dataSub.dispose();
					exitSub.dispose();
					const m = output.match(/__Q3_DL_EXIT__:(\d+)/);
					resolve(m ? parseInt(m[1], 10) : -1);
				});
			});

			setTimeout(() => { try { terminal.dispose(); } catch {} }, 50);
			this._downloadTerminal = undefined;
			if (this._downloadPollTimer) {
				clearInterval(this._downloadPollTimer);
				this._downloadPollTimer = undefined;
			}

			// Ignore if user cancelled
			if (this._downloadingPresetId !== preset.id) { return; }
			this._downloadingPresetId = undefined;

			if (exitCode === 0) {
				this._downloadPercent = 100;
				this._selectedModelPath = finalPath;
				this._selectedModelAlias = preset.modelAlias;
				this._selectedSettings = this._computeOptimalSettingsForPreset(preset);
				this._setBanner(`Download complete! ${preset.name} (${preset.quant}) is ready. Click "Save & Start Q3 Agent" below.`, 'success');
				try {
					this._probe = await this._runHardwareAndDiskProbe(this._downloadDir);
				} catch {}
			} else {
				this._setBanner(`Download failed (exit code ${exitCode}). Partial file kept — check internet connection and click Download again to resume.`, 'error');
			}
		} catch (err: any) {
			this._cancelDownload();
			this._setBanner(`Download error: ${err?.message || err}`, 'error');
		}
		this._renderWizard();
	}

	private _cancelDownload(): void {
		this._downloadingPresetId = undefined;
		if (this._downloadPollTimer) {
			clearInterval(this._downloadPollTimer);
			this._downloadPollTimer = undefined;
		}
		if (this._downloadTerminal) {
			const t = this._downloadTerminal;
			this._downloadTerminal = undefined;
			setTimeout(() => { try { t.dispose(); } catch {} }, 50);
		}
	}

	private async _saveAndLaunch(): Promise<void> {
		if (!this._selectedModelPath) { return; }

		try {
			await this._configService.updateValue('q3.agent.llamacpp.modelPath', this._selectedModelPath, ConfigurationTarget.USER);
			await this._configService.updateValue('q3.agent.model', this._selectedModelAlias, ConfigurationTarget.USER);
			await this._configService.updateValue('q3.agent.llamacpp.ctxSize', this._selectedSettings.ctxSize, ConfigurationTarget.USER);
			await this._configService.updateValue('q3.agent.llamacpp.gpuLayers', this._selectedSettings.gpuLayers, ConfigurationTarget.USER);
			await this._configService.updateValue('q3.agent.llamacpp.nCpuMoe', this._selectedSettings.nCpuMoe, ConfigurationTarget.USER);
			if (this._llamaSwapPath) {
				await this._configService.updateValue('q3.agent.llamacpp.llamaSwapPath', this._llamaSwapPath, ConfigurationTarget.USER);
			}
			if (this._serverBinaryPath) {
				await this._configService.updateValue('q3.agent.llamacpp.serverBinaryPath', this._serverBinaryPath, ConfigurationTarget.USER);
				await this._configService.updateValue('q3.agent.llamacpp.binaryPath', this._serverBinaryPath, ConfigurationTarget.USER);
			}

			this.close();
			this._notificationService.info('Q3 Agent configured! Starting local AI engine...');
			await this._llamaCppService.stop();
			const started = await this._llamaCppService.start();
			if (started) {
				this._notificationService.info('Q3 Agent local AI engine is ready!');
			} else {
				this._notificationService.warn('Q3 Agent settings saved, but the engine failed to start. Check llama-server / llama-swap paths in Setup Wizard.');
			}
		} catch (err: any) {
			this._setBanner(`Failed to save settings: ${err?.message || err}`, 'error');
			this._renderWizard();
		}
	}

	private async _runHardwareAndDiskProbe(targetDir: string): Promise<IHardwareProbeResult> {
		const drive = this._extractDrive(targetDir).replace(':', '');
		const ps = [
			`$ErrorActionPreference = 'SilentlyContinue'`,
			`$gpuName = ''; $vramMB = 0`,
			`$nv = & nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1`,
			`if ($nv) { $p = $nv -split ','; $gpuName = $p[0].Trim(); [double]::TryParse($p[1].Trim(), [ref]$vramMB) | Out-Null }`,
			`$ramBytes = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory`,
			`$ramGB = if ($ramBytes) { [math]::Round($ramBytes / 1GB, 1) } else { 16 }`,
			`$drv = Get-PSDrive -Name '${this._escapePs(drive)}'`,
			`$diskFreeGB = if ($drv) { [math]::Round($drv.Free / 1GB, 1) } else { 0 }`,
			`$swapCandidates = @(`,
			`  (Join-Path $env:USERPROFILE '.q3ide\\llamacpp\\llama-swap.exe'),`,
			`  (Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'Microsoft\\WinGet\\Packages\\mostlygeek.llama-swap*') -Recurse -Filter 'llama-swap.exe' | Select-Object -First 1 -ExpandProperty FullName),`,
			`  (Get-Command 'llama-swap.exe' | Select-Object -First 1 -ExpandProperty Source)`,
			`) | Where-Object { $_ -and (Test-Path $_) }`,
			`$srvCandidates = @(`,
			`  (Join-Path $env:USERPROFILE '.q3ide\\llamacpp\\llama-server.exe'),`,
			`  (Join-Path $env:USERPROFILE '.q3ide\\ik_llama_cpp\\build\\bin\\Release\\llama-server.exe'),`,
			`  (Get-Command 'llama-server.exe' | Select-Object -First 1 -ExpandProperty Source)`,
			`) | Where-Object { $_ -and (Test-Path $_) }`,
			`$scanDirs = @(`,
			`  '${this._escapePs(targetDir)}',`,
			`  (Join-Path $env:USERPROFILE '.q3ide\\models'),`,
			`  (Join-Path $env:USERPROFILE '.lmstudio\\models'),`,
			`  (Join-Path $env:USERPROFILE '.cache\\lm-studio\\models'),`,
			`  (Join-Path $env:USERPROFILE 'Downloads')`,
			`) | Select-Object -Unique | Where-Object { $_ -and (Test-Path $_) }`,
			`$models = @()`,
			`foreach ($d in $scanDirs) {`,
			`  Get-ChildItem -Path $d -Filter '*.gguf' -File -Recurse -Depth 3 | ForEach-Object {`,
			`    $models += @{ path = $_.FullName; name = $_.Name; sizeGB = [math]::Round($_.Length / 1GB, 1) }`,
			`  }`,
			`}`,
			`$uniqueModels = @(); $seen = @{}`,
			`foreach ($m in $models) { $k = $m.path.ToLower(); if (-not $seen.ContainsKey($k)) { $seen[$k] = $true; $uniqueModels += $m } }`,
			`$obj = @{`,
			`  gpuName = $gpuName;`,
			`  vramGB = [math]::Round($vramMB / 1024, 1);`,
			`  ramGB = $ramGB;`,
			`  diskDrive = '${this._escapePs(drive)}:';`,
			`  diskFreeGB = $diskFreeGB;`,
			`  detectedLlamaSwap = ($swapCandidates | Select-Object -First 1);`,
			`  detectedLlamaServer = ($srvCandidates | Select-Object -First 1);`,
			`  detectedModels = $uniqueModels`,
			`}`,
			`Write-Output ('__Q3_PROBE__' + ($obj | ConvertTo-Json -Compress -Depth 4) + '__END__')`,
		].join('\n');

		const raw = await this._runHiddenPowerShell(ps, 15000);
		const match = raw.match(/__Q3_PROBE__(\{.*?\})__END__/);
		if (!match) {
			throw new Error('Probe did not return JSON');
		}
		const parsed = JSON.parse(match[1]);
		return {
			gpuName: parsed.gpuName || 'No NVIDIA GPU detected',
			vramGB: Number(parsed.vramGB) || 0,
			ramGB: Number(parsed.ramGB) || 16,
			diskDrive: parsed.diskDrive || `${drive}:`,
			diskFreeGB: Number(parsed.diskFreeGB) || 0,
			detectedLlamaSwap: parsed.detectedLlamaSwap || '',
			detectedLlamaServer: parsed.detectedLlamaServer || '',
			detectedModels: Array.isArray(parsed.detectedModels)
				? parsed.detectedModels
				: parsed.detectedModels ? [parsed.detectedModels] : [],
		};
	}

	private _encodePsCommand(script: string): string {
		// PowerShell -EncodedCommand expects Base64 of UTF-16LE bytes
		let binary = '';
		for (let i = 0; i < script.length; i++) {
			const code = script.charCodeAt(i);
			binary += String.fromCharCode(code & 0xff, (code >> 8) & 0xff);
		}
		return btoa(binary);
	}

	private async _runHiddenPowerShell(script: string, timeoutMs: number): Promise<string> {
		const wrapped = `${script}\nWrite-Output '__Q3_PS_DONE__'\nexit 0`;
		const encoded = this._encodePsCommand(wrapped);
		const terminal = await this._terminalService.createTerminal({
			config: {
				name: 'Q3 Setup',
				executable: 'powershell.exe',
				args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
				hideFromUser: true,
			},
		});

		let buf = '';
		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) { return; }
				settled = true;
				clearTimeout(timer);
				dataSub.dispose();
				exitSub.dispose();
				resolve();
			};
			const timer = setTimeout(finish, timeoutMs);
			const dataSub = terminal.onData((d: string) => {
				buf += d;
				if (buf.includes('__Q3_PS_DONE__')) {
					finish();
				}
			});
			const exitSub = terminal.onExit(() => finish());
		});

		setTimeout(() => { try { terminal.dispose(); } catch {} }, 50);
		// Strip ANSI escapes
		return buf.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
	}

	private _extractDrive(fsPath: string): string {
		const m = fsPath.match(/^([a-zA-Z]:)/);
		return m ? m[1].toUpperCase() : 'C:';
	}

	private _joinPath(dir: string, file: string): string {
		const sep = dir.includes('\\') ? '\\' : '/';
		return dir.endsWith(sep) ? dir + file : dir + sep + file;
	}

	private _escapePs(value: string): string {
		return value.replace(/'/g, "''");
	}
}
