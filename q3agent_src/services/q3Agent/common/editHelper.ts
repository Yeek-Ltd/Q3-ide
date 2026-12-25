/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Q3 IDE contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * Helpers for reconciling LLM-proposed edits with on-disk text.
 *
 * The normalization pipeline intentionally stays deterministic: we first try
 * literal substring matches, then gradually relax comparison rules (smart
 * quotes, em-dashes, trailing whitespace, etc.) until we either locate the
 * exact slice from the file or conclude the edit cannot be applied.
 *
 * Ported from qwen-agents-cli (Apache 2.0, Copyright 2025 Google LLC).
 */

/* -------------------------------------------------------------------------- */
/* Character-level normalization                                             */
/* -------------------------------------------------------------------------- */

const UNICODE_EQUIVALENT_MAP: Record<string, string> = {
	'\u2010': '-',
	'\u2011': '-',
	'\u2012': '-',
	'\u2013': '-',
	'\u2014': '-',
	'\u2015': '-',
	'\u2212': '-',
	'\u2018': "'",
	'\u2019': "'",
	'\u201A': "'",
	'\u201B': "'",
	'\u201C': '"',
	'\u201D': '"',
	'\u201E': '"',
	'\u201F': '"',
	'\u00A0': ' ',
	'\u2002': ' ',
	'\u2003': ' ',
	'\u2004': ' ',
	'\u2005': ' ',
	'\u2006': ' ',
	'\u2007': ' ',
	'\u2008': ' ',
	'\u2009': ' ',
	'\u200A': ' ',
	'\u202F': ' ',
	'\u205F': ' ',
	'\u3000': ' ',
};

function normalizeBasicCharacters(text: string): string {
	if (text === '') {
		return text;
	}

	let normalized = '';
	for (const char of text) {
		normalized += UNICODE_EQUIVALENT_MAP[char] ?? char;
	}
	return normalized;
}

/**
 * Removes trailing whitespace from each line while keeping the original newline
 * separators intact.
 */
function stripTrailingWhitespacePreserveNewlines(text: string): string {
	const pieces = text.split(/(\r\n|\n|\r)/);
	let result = '';

	for (let i = 0; i < pieces.length; i++) {
		const segment = pieces[i];
		if (segment === undefined) {
			continue;
		}

		if (i % 2 === 0) {
			result += segment.trimEnd();
		} else {
			result += segment;
		}
	}

	return result;
}

/* -------------------------------------------------------------------------- */
/* Line-based search helpers                                                 */
/* -------------------------------------------------------------------------- */

interface MatchedSliceResult {
	slice: string;
	removedTrailingFinalEmptyLine: boolean;
}

const LINE_COMPARISON_PASSES: Array<(value: string) => string> = [
	(value) => value,
	(value) => value.trimEnd(),
	(value) => value.trim(),
];

function normalizeLineForComparison(value: string): string {
	return normalizeBasicCharacters(value).trimEnd();
}

function seekSequenceWithTransform(
	lines: string[],
	pattern: string[],
	transform: (value: string) => string,
): number | null {
	if (pattern.length === 0) {
		return 0;
	}

	if (pattern.length > lines.length) {
		return null;
	}

	outer: for (let i = 0; i <= lines.length - pattern.length; i++) {
		for (let p = 0; p < pattern.length; p++) {
			if (transform(lines[i + p]) !== transform(pattern[p])) {
				continue outer;
			}
		}
		return i;
	}

	return null;
}

function buildLineIndex(text: string): {
	lines: string[];
	offsets: number[];
} {
	const lines = text.split('\n');
	const offsets = new Array<number>(lines.length + 1);
	let cursor = 0;

	for (let i = 0; i < lines.length; i++) {
		offsets[i] = cursor;
		cursor += lines[i].length;
		if (i < lines.length - 1) {
			cursor += 1;
		}
	}
	offsets[lines.length] = text.length;

	return { lines, offsets };
}

function sliceFromLines(
	text: string,
	offsets: number[],
	lines: string[],
	startLine: number,
	lineCount: number,
	includeTrailingNewline: boolean,
): string {
	if (lineCount === 0) {
		return includeTrailingNewline ? '\n' : '';
	}

	const startIndex = offsets[startLine] ?? 0;
	const lastLineIndex = startLine + lineCount - 1;
	const lastLineStart = offsets[lastLineIndex] ?? 0;
	let endIndex = lastLineStart + (lines[lastLineIndex]?.length ?? 0);

	if (includeTrailingNewline) {
		const nextLineStart = offsets[startLine + lineCount];
		if (nextLineStart !== undefined) {
			endIndex = nextLineStart;
		} else if (text.endsWith('\n')) {
			endIndex = text.length;
		}
	}

	return text.slice(startIndex, endIndex);
}

function findLineBasedMatch(
	haystack: string,
	needle: string,
): MatchedSliceResult | null {
	const { lines, offsets } = buildLineIndex(haystack);
	const patternLines = needle.split('\n');
	const endsWithNewline = needle.endsWith('\n');

	if (patternLines.length === 0) {
		return null;
	}

	const attemptMatch = (candidate: string[]): number | null => {
		for (const pass of LINE_COMPARISON_PASSES) {
			const idx = seekSequenceWithTransform(lines, candidate, pass);
			if (idx !== null) {
				return idx;
			}
		}
		return seekSequenceWithTransform(
			lines,
			candidate,
			normalizeLineForComparison,
		);
	};

	let matchIndex = attemptMatch(patternLines);
	if (matchIndex !== null) {
		return {
			slice: sliceFromLines(
				haystack,
				offsets,
				lines,
				matchIndex,
				patternLines.length,
				endsWithNewline,
			),
			removedTrailingFinalEmptyLine: false,
		};
	}

	if (patternLines.at(-1) === '') {
		const trimmedPattern = patternLines.slice(0, -1);
		if (trimmedPattern.length === 0) {
			return null;
		}
		matchIndex = attemptMatch(trimmedPattern);
		if (matchIndex !== null) {
			return {
				slice: sliceFromLines(
					haystack,
					offsets,
					lines,
					matchIndex,
					trimmedPattern.length,
					false,
				),
				removedTrailingFinalEmptyLine: true,
			};
		}
	}

	return null;
}

/* -------------------------------------------------------------------------- */
/* Slice discovery                                                           */
/* -------------------------------------------------------------------------- */

function findMatchedSlice(
	haystack: string,
	needle: string,
): MatchedSliceResult | null {
	if (needle === '') {
		return null;
	}

	const literalIndex = haystack.indexOf(needle);
	if (literalIndex !== -1) {
		return {
			slice: haystack.slice(literalIndex, literalIndex + needle.length),
			removedTrailingFinalEmptyLine: false,
		};
	}

	const normalizedHaystack = normalizeBasicCharacters(haystack);
	const normalizedNeedleChars = normalizeBasicCharacters(needle);
	const normalizedIndex = normalizedHaystack.indexOf(normalizedNeedleChars);
	if (normalizedIndex !== -1) {
		return {
			slice: haystack.slice(normalizedIndex, normalizedIndex + needle.length),
			removedTrailingFinalEmptyLine: false,
		};
	}

	const lineMatch = findLineBasedMatch(haystack, needle);
	if (lineMatch !== null) {
		return lineMatch;
	}

	// Fuzzy fallback: try matching with stripped indentation
	const indentMatch = findIndentInsensitiveMatch(haystack, needle);
	if (indentMatch !== null) {
		return indentMatch;
	}

	// Final fallback: ignore blank-line insertions/deletions between non-empty lines
	return findBlankLineInsensitiveMatch(haystack, needle);
}

/**
 * Indentation-insensitive matching: strips all leading whitespace from both
 * file and pattern lines, finds the match, then returns the canonical slice
 * from the original file (preserving original indentation).
 */
function findIndentInsensitiveMatch(
	haystack: string,
	needle: string,
): MatchedSliceResult | null {
	const { lines, offsets } = buildLineIndex(haystack);
	const patternLines = needle.split('\n');
	const endsWithNewline = needle.endsWith('\n');

	// Remove empty trailing line from pattern for matching
	let effectivePattern = patternLines;
	let removedTrailing = false;
	if (effectivePattern.length > 1 && effectivePattern[effectivePattern.length - 1] === '') {
		effectivePattern = effectivePattern.slice(0, -1);
		removedTrailing = true;
	}

	if (effectivePattern.length === 0) {
		return null;
	}

	// Strip all leading whitespace for comparison
	const stripIndent = (s: string) => normalizeBasicCharacters(s).trim();
	const idx = seekSequenceWithTransform(lines, effectivePattern, stripIndent);
	if (idx !== null) {
		return {
			slice: sliceFromLines(
				haystack,
				offsets,
				lines,
				idx,
				effectivePattern.length,
				!removedTrailing && endsWithNewline,
			),
			removedTrailingFinalEmptyLine: removedTrailing,
		};
	}

	return null;
}

/**
 * Blank-line-insensitive matching: compares only non-empty trimmed lines so
 * an extra or missing blank line in the model's old_string still resolves to
 * the exact canonical slice from the file.
 */
function findBlankLineInsensitiveMatch(
	haystack: string,
	needle: string,
): MatchedSliceResult | null {
	const { lines, offsets } = buildLineIndex(haystack);
	const normalize = (s: string) => normalizeBasicCharacters(s).trim();

	const patternNonEmpty = needle.split('\n').map(normalize).filter(l => l.length > 0);
	// Require at least 2 non-empty lines to avoid overly loose single-line matches
	if (patternNonEmpty.length < 2) {
		return null;
	}

	const fileNonEmpty: { text: string; lineIdx: number }[] = [];
	for (let i = 0; i < lines.length; i++) {
		const norm = normalize(lines[i]);
		if (norm.length > 0) {
			fileNonEmpty.push({ text: norm, lineIdx: i });
		}
	}

	if (patternNonEmpty.length > fileNonEmpty.length) {
		return null;
	}

	let matchStartPos = -1;
	for (let i = 0; i <= fileNonEmpty.length - patternNonEmpty.length; i++) {
		let ok = true;
		for (let p = 0; p < patternNonEmpty.length; p++) {
			if (fileNonEmpty[i + p].text !== patternNonEmpty[p]) {
				ok = false;
				break;
			}
		}
		if (ok) {
			if (matchStartPos !== -1) {
				// Ambiguous (matches multiple places) — let caller report ambiguity
				return null;
			}
			matchStartPos = i;
		}
	}

	if (matchStartPos === -1) {
		return null;
	}

	const startLine = fileNonEmpty[matchStartPos].lineIdx;
	const endLine = fileNonEmpty[matchStartPos + patternNonEmpty.length - 1].lineIdx;
	const endsWithNewline = needle.endsWith('\n');

	return {
		slice: sliceFromLines(
			haystack,
			offsets,
			lines,
			startLine,
			endLine - startLine + 1,
			endsWithNewline,
		),
		removedTrailingFinalEmptyLine: false,
	};
}

/* -------------------------------------------------------------------------- */
/* Replacement helpers                                                       */
/* -------------------------------------------------------------------------- */

function removeTrailingNewline(text: string): string {
	if (text.endsWith('\r\n')) {
		return text.slice(0, -2);
	}
	if (text.endsWith('\n') || text.endsWith('\r')) {
		return text.slice(0, -1);
	}
	return text;
}

function adjustNewStringForTrailingLine(
	newString: string,
	removedTrailingLine: boolean,
): string {
	return removedTrailingLine ? removeTrailingNewline(newString) : newString;
}

export interface NormalizedEditStrings {
	oldString: string;
	newString: string;
}

/**
 * Runs the core normalization pipeline:
 *   1. Strip trailing whitespace copied from numbered output.
 *   2. Attempt to find the literal text inside fileContent.
 *   3. If found through a relaxed match (smart quotes, line trims, etc.),
 *      return the canonical slice from disk so later replacements operate on
 *      exact bytes.
 */
export function normalizeEditStrings(
	fileContent: string | null,
	oldString: string,
	newString: string,
): NormalizedEditStrings {
	const trimmedNewString = stripTrailingWhitespacePreserveNewlines(newString);

	if (fileContent === null || oldString === '') {
		return {
			oldString,
			newString: trimmedNewString,
		};
	}

	const canonicalOriginal = findMatchedSlice(fileContent, oldString);
	if (canonicalOriginal !== null) {
		return {
			oldString: canonicalOriginal.slice,
			newString: adjustNewStringForTrailingLine(
				trimmedNewString,
				canonicalOriginal.removedTrailingFinalEmptyLine,
			),
		};
	}

	return {
		oldString,
		newString: trimmedNewString,
	};
}

/**
 * When deleting text and the on-disk content contains the same substring with a
 * trailing newline, automatically consume that newline so the removal does not
 * leave a blank line behind.
 */
export function maybeAugmentOldStringForDeletion(
	fileContent: string | null,
	oldString: string,
	newString: string,
): string {
	if (
		fileContent === null ||
		oldString === '' ||
		newString !== '' ||
		oldString.endsWith('\n')
	) {
		return oldString;
	}

	const candidate = `${oldString}\n`;
	return fileContent.includes(candidate) ? candidate : oldString;
}

/**
 * Counts the number of non-overlapping occurrences of substr inside source.
 * Returns 0 when the substring is empty.
 */
export function countOccurrences(source: string, substr: string): number {
	if (substr === '') {
		return 0;
	}

	let count = 0;
	let index = source.indexOf(substr);
	while (index !== -1) {
		count++;
		index = source.indexOf(substr, index + substr.length);
	}
	return count;
}

/* -------------------------------------------------------------------------- */
/* Snippet extraction                                                        */
/* -------------------------------------------------------------------------- */

export interface EditSnippetResult {
	startLine: number;
	endLine: number;
	totalLines: number;
	content: string;
}

const SNIPPET_CONTEXT_LINES = 4;
const SNIPPET_MAX_LINES = 1000;

/**
 * Extracts a snippet from the edited file showing the changed region with
 * surrounding context. Compares old and new content line-by-line from both
 * ends to locate the changed region.
 */
export function extractEditSnippet(
	oldContent: string | null,
	newContent: string,
): EditSnippetResult | null {
	const newLines = newContent.split('\n');
	const totalLines = newLines.length;

	if (oldContent === null) {
		return {
			startLine: 1,
			endLine: totalLines,
			totalLines,
			content: newContent,
		};
	}

	if (oldContent === newContent || !newContent) {
		return null;
	}

	const oldLines = oldContent.split('\n');

	let firstDiffLine = 0;
	const minLength = Math.min(oldLines.length, newLines.length);

	while (firstDiffLine < minLength) {
		if (oldLines[firstDiffLine] !== newLines[firstDiffLine]) {
			break;
		}
		firstDiffLine++;
	}

	let oldEndIndex = oldLines.length - 1;
	let newEndIndex = newLines.length - 1;

	while (oldEndIndex >= firstDiffLine && newEndIndex >= firstDiffLine) {
		if (oldLines[oldEndIndex] !== newLines[newEndIndex]) {
			break;
		}
		oldEndIndex--;
		newEndIndex--;
	}

	const changeStart = firstDiffLine + 1;
	const changeEnd = newEndIndex + 1;

	if (changeEnd - changeStart > SNIPPET_MAX_LINES) {
		return null;
	}

	const snippetStart = Math.max(1, changeStart - SNIPPET_CONTEXT_LINES);
	const snippetEnd = Math.min(totalLines, changeEnd + SNIPPET_CONTEXT_LINES);

	const snippetLines = newLines.slice(snippetStart - 1, snippetEnd);

	return {
		startLine: snippetStart,
		endLine: snippetEnd,
		totalLines,
		content: snippetLines.join('\n'),
	};
}

/**
 * Finds the region in fileContent that best matches oldString line-by-line
 * so error messages can show the actual on-disk text around the intended target.
 */
export function findClosestMatchHint(
	fileContent: string,
	oldString: string,
): string | null {
	if (!fileContent || !oldString) {
		return null;
	}
	const fileLines = fileContent.split('\n');
	const targetLines = oldString
		.split('\n')
		.map(l => normalizeBasicCharacters(l).trim())
		.filter(l => l.length > 0);

	if (targetLines.length === 0 || fileLines.length === 0) {
		return null;
	}

	let bestStart = -1;
	let bestScore = 0;
	const windowLen = Math.min(fileLines.length, Math.max(targetLines.length, 3));

	for (let i = 0; i < fileLines.length; i++) {
		let score = 0;
		const end = Math.min(fileLines.length, i + windowLen + 2);
		for (let t = 0; t < targetLines.length; t++) {
			const needle = targetLines[t];
			for (let j = i; j < end; j++) {
				const hay = normalizeBasicCharacters(fileLines[j]).trim();
				if (!hay) { continue; }
				if (hay === needle) {
					score += 3;
					break;
				} else if (hay.length >= 6 && needle.length >= 6 && (hay.includes(needle) || needle.includes(hay))) {
					score += 1;
					break;
				}
			}
		}
		if (score > bestScore) {
			bestScore = score;
			bestStart = i;
		}
	}

	if (bestStart === -1 || bestScore === 0) {
		return null;
	}

	const start = Math.max(0, bestStart - 2);
	const end = Math.min(fileLines.length, bestStart + targetLines.length + 3);
	const excerpt = fileLines.slice(start, end).join('\n');
	return `Closest matching lines in file (lines ${start + 1}-${end}):\n\`\`\`\n${excerpt}\n\`\`\``;
}
