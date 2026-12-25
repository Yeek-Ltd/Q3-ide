/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Q3 IDE contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { IModelDeltaDecoration } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { Range } from '../../../../editor/common/core/range.js';

export interface IQ3PendingEdit {
	filePath: string;
	oldText: string;
	newText: string;
	toolCallId: string;
}

interface IQ3ActiveDiff {
	edit: IQ3PendingEdit;
	editor: ICodeEditor;
	decorations: string[];
	widget: Q3DiffContentWidget | null;
	store: DisposableStore;
}

const addedLineDecoration = ModelDecorationOptions.register({
	description: 'q3-inline-diff-added',
	className: 'q3-inline-diff-added',
	isWholeLine: true,
	linesDecorationsClassName: 'q3-inline-diff-added-gutter',
	marginClassName: 'q3-inline-diff-added-margin',
});

const removedLineDecoration = ModelDecorationOptions.register({
	description: 'q3-inline-diff-removed',
	className: 'q3-inline-diff-removed',
	isWholeLine: true,
	linesDecorationsClassName: 'q3-inline-diff-removed-gutter',
	marginClassName: 'q3-inline-diff-removed-margin',
});

class Q3DiffContentWidget implements IDisposable {
	private _domNode: HTMLElement;
	private _position: { lineNumber: number; column: number } | null = null;
	private _added = false;

	constructor(
		private readonly _editor: ICodeEditor,
		private readonly _onApprove: (() => void) | null,
		private readonly _onDeny: (() => void) | null,
		private readonly _onDismiss: () => void,
		private readonly _filePath: string,
	) {
		this._domNode = document.createElement('div');
		this._domNode.className = 'q3-inline-diff-widget';

		const baseName = this._filePath.split(/[\\/]/).pop() || this._filePath;
		const label = document.createElement('span');
		label.className = 'q3-inline-diff-widget-label';
		label.textContent = this._onApprove ? `Pending edit: ${baseName}` : `Edited: ${baseName}`;
		this._domNode.appendChild(label);

		if (this._onApprove && this._onDeny) {
			const approveBtn = document.createElement('button');
			approveBtn.className = 'q3-inline-diff-approve-btn';
			approveBtn.textContent = '✓ Accept';
			approveBtn.addEventListener('click', (e) => {
				e.preventDefault();
				e.stopPropagation();
				this._onApprove?.();
			});
			this._domNode.appendChild(approveBtn);

			const denyBtn = document.createElement('button');
			denyBtn.className = 'q3-inline-diff-deny-btn';
			denyBtn.textContent = '✕ Reject';
			denyBtn.addEventListener('click', (e) => {
				e.preventDefault();
				e.stopPropagation();
				this._onDeny?.();
			});
			this._domNode.appendChild(denyBtn);
		} else {
			const dismissBtn = document.createElement('button');
			dismissBtn.className = 'q3-inline-diff-approve-btn';
			dismissBtn.textContent = '✕ Dismiss';
			dismissBtn.addEventListener('click', (e) => {
				e.preventDefault();
				e.stopPropagation();
				this._onDismiss();
			});
			this._domNode.appendChild(dismissBtn);
		}
	}

	getId(): string {
		return 'q3-inline-diff-widget';
	}

	getDomNode(): HTMLElement {
		return this._domNode;
	}

	getPosition(): { position: { lineNumber: number; column: number }; preference: number[] } | null {
		if (!this._position) {
			return null;
		}
		return {
			position: this._position,
			preference: [1, 2],
		};
	}

	setPosition(lineNumber: number): void {
		this._position = { lineNumber, column: 1 };
	}

	show(): void {
		if (!this._added) {
			this._added = true;
			this._editor.addContentWidget(this);
		}
		this._editor.layoutContentWidget(this);
	}

	hide(): void {
		if (this._added) {
			this._added = false;
			this._editor.removeContentWidget(this);
		}
	}

	dispose(): void {
		this.hide();
	}
}

export class Q3InlineDiffController extends Disposable {
	private _activeDiffs: Map<string, IQ3ActiveDiff> = new Map();

	constructor() {
		super();
	}

	hasPending(filePath: string): boolean {
		return this._activeDiffs.has(this._normalizePath(filePath));
	}

	showDiff(editor: ICodeEditor, edit: IQ3PendingEdit): void {
		const key = this._normalizePath(edit.filePath);

		if (this._activeDiffs.has(key)) {
			this.clearDiff(key);
		}
		// Also clear any prior diff widget attached to the same editor instance
		for (const [existingKey, existingDiff] of [...this._activeDiffs.entries()]) {
			if (existingDiff.editor === editor) {
				this.clearDiff(existingKey);
			}
		}

		const store = new DisposableStore();
		const model = editor.getModel();
		if (!model) { return; }

		const oldLines = edit.oldText.replace(/\r\n/g, '\n').split('\n');
		const newLines = edit.newText.replace(/\r\n/g, '\n').split('\n');

		const decorations: IModelDeltaDecoration[] = [];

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
		let firstChangedLine = -1;
		const maxLine = model.getLineCount();

		const pushDecoration = (lineNumber: number, options: ModelDecorationOptions) => {
			const clamped = Math.min(Math.max(1, lineNumber), maxLine);
			if (firstChangedLine < 0) {
				firstChangedLine = clamped;
			}
			decorations.push({
				range: new Range(clamped, 1, clamped, 1),
				options,
			});
		};

		if (m * n <= 250000) {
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
					i++;
					j++;
				} else if (i < m && (j >= n || dp[i + 1][j] >= dp[i][j + 1])) {
					pushDecoration(prefix + j + 1, removedLineDecoration);
					i++;
				} else {
					pushDecoration(prefix + j + 1, addedLineDecoration);
					j++;
				}
			}
		} else {
			for (let j = 0; j < n; j++) {
				pushDecoration(prefix + j + 1, addedLineDecoration);
			}
		}

		if (firstChangedLine < 1) {
			firstChangedLine = 1;
		}

		const decorationIds = editor.deltaDecorations([], decorations);

		const widget = new Q3DiffContentWidget(
			editor,
			this._onApprove ? () => this._handleApprove(key) : null,
			this._onDeny ? () => this._handleDeny(key) : null,
			() => this.clearDiff(key),
			edit.filePath,
		);
		widget.setPosition(firstChangedLine);
		widget.show();

		store.add(widget);

		this._activeDiffs.set(key, {
			edit,
			editor,
			decorations: decorationIds,
			widget,
			store,
		});

		editor.revealLineInCenter(firstChangedLine);
	}

	private _handleApprove(key: string): void {
		const diff = this._activeDiffs.get(key);
		if (!diff) { return; }
		this._onApprove?.(diff.edit.toolCallId);
		this.clearDiff(key);
	}

	private _handleDeny(key: string): void {
		const diff = this._activeDiffs.get(key);
		if (!diff) { return; }
		this._onDeny?.(diff.edit.toolCallId);
		this.clearDiff(key);
	}

	private _onApprove: ((toolCallId: string) => void) | null = null;
	private _onDeny: ((toolCallId: string) => void) | null = null;

	setApprovalCallbacks(onApprove: (toolCallId: string) => void, onDeny: (toolCallId: string) => void): void {
		this._onApprove = onApprove;
		this._onDeny = onDeny;
	}

	clearDiff(filePath: string): void {
		const key = typeof filePath === 'string' && this._activeDiffs.has(filePath) ? filePath : this._normalizePath(filePath);
		const diff = this._activeDiffs.get(key);
		if (!diff) { return; }

		diff.editor.deltaDecorations(diff.decorations, []);
		diff.store.dispose();
		this._activeDiffs.delete(key);
	}

	clearAll(): void {
		for (const key of this._activeDiffs.keys()) {
			this.clearDiff(key);
		}
	}

	private _normalizePath(filePath: string): string {
		return filePath.toLowerCase().replace(/\\/g, '/');
	}

	override dispose(): void {
		this.clearAll();
		super.dispose();
	}
}
