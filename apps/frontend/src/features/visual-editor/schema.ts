import { Fragment, Schema, type Node as VisualNode, type Mark } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';
import { explicitCellRanges, type CellBoundary } from './cell-boundaries.ts';
import { parseTable } from '../tables/source.ts';
import { mapPosition, parseSource, projectionIsCurrent, type SourceDocument, type SourceProjection, type SourceSpan, type SyntaxNode, type SourcePatch, type SourceChange } from '../document-core/core.ts';

const anchors = { from: {}, to: {}, editFrom: {}, editTo: {}, role: { default: 'paragraph' }, name: { default: '' }, level: { default: 2 } };
const visualFormatMarks: Record<string, string> = { textbf: 'strong', textit: 'em', emph: 'em', underline: 'underline' };
const visualMarkCommands: Record<string, string> = { strong: 'textbf', em: 'textit', underline: 'underline' };
const visualMarkOrder = ['strong', 'em', 'underline'] as const;
const colorKey = /^color:[0-9A-F]{6}$/;
export const visualMarkName = (mark: Mark): string => mark.type.name === 'color' ? 'color:' + mark.attrs.value : mark.type.name;
export const supportedVisualMark = (name: string): boolean => Object.hasOwn(visualMarkCommands, name) || colorKey.test(name);
export const createVisualMark = (name: string): Mark => colorKey.test(name) ? visualSchema.marks.color!.create({ value: name.slice(6) }) : visualSchema.marks[name]!.create();
const orderedMarks = (marks: readonly string[]) => [...visualMarkOrder.filter(mark => marks.includes(mark)), ...marks.filter(mark => colorKey.test(mark))];
/** Original bounded source projection. No application schema or converter imported. */
export const visualSchema = new Schema({ nodes: {
	doc: { content: 'block*' },
	text: { group: 'inline' },
	source_block: { group: 'block', content: 'inline*', marks: 'strong em underline color', whitespace: 'pre', attrs: anchors,
		toDOM(node) {
			const tag = node.attrs.role === 'heading' ? 'h' + Math.max(1, Math.min(6, Number(node.attrs.level) || 2)) : 'p';
			return [tag, { class: 'source-block', 'data-source-role': node.attrs.role, 'data-structure': node.attrs.name }, 0];
		} },
	table_block: { group: 'block', atom: true, selectable: true, attrs: { ...anchors, source: {} },
		toDOM(node) { return ['pre', { contenteditable: 'false' }, String(node.attrs.source)]; } },
	math_block: { group: 'block', atom: true, selectable: true, attrs: { ...anchors, source: {}, latex: {}, inline: {} },
		toDOM(node) { return ['pre', { class: 'visual-math-source', contenteditable: 'false' }, String(node.attrs.source)]; } },
	math_inline: { group: 'inline', inline: true, atom: true, selectable: true, attrs: { ...anchors, source: {}, latex: {}, inline: { default: true } },
		toDOM(node) { return ['span', { class: 'visual-math-inline-source', contenteditable: 'false' }, String(node.attrs.source)]; } },
	raw_block: { group: 'block', atom: true, selectable: true, attrs: { ...anchors, source: {} },
		toDOM(node) { return ['pre', { class: 'raw-latex', contenteditable: 'false', 'aria-label': 'Raw LaTeX' }, String(node.attrs.source)]; } }
}, marks: {
	strong: { toDOM: () => ['strong', 0] },
	em: { toDOM: () => ['em', 0] },
	underline: { toDOM: () => ['u', 0] },
	color: { attrs: { value: {} }, toDOM: mark => ['span', { style: /^[0-9A-F]{6}$/.test(mark.attrs.value) ? `color:#${mark.attrs.value}` : '' }, 0] }
} });

interface InlineSegment {
	readonly from: number; readonly to: number; readonly editFrom: number; readonly editTo: number;
	readonly boundaries: readonly number[]; readonly marks: readonly string[];
	readonly wrapped: boolean; readonly wrappers: readonly InlineWrapper[];
	readonly atom?: boolean;
}
interface InlineWrapper { readonly open: string; readonly close: string; readonly safe: boolean }

export interface VisualProjection {
	readonly documentId: string; readonly version: number; readonly document: VisualNode;
	readonly bodyStart?: number; readonly bodyEnd?: number;
	/** Presentation snapshot: source-coordinate changes never invalidate unchanged DOM nodes. */
	readonly viewDocument?: VisualNode;
	/** Relative source offset at every visual UTF-16 boundary; formatted blocks use segments, Raw has neither. */
	readonly boundaries: readonly (readonly number[] | null)[];
	readonly segments?: readonly (readonly InlineSegment[] | null)[];
	/** Multiple presentation blocks can belong to one explicit notebook cell. */
	readonly cellBounds?: readonly (CellBoundary | null)[];
}

interface TailShift {
	readonly afterIndex: number;
	readonly delta: number;
}

interface LazyProjectionState {
	readonly baseBlocks: readonly VisualNode[];
	readonly baseSegments: readonly (readonly InlineSegment[] | null)[];
	readonly baseCellBounds: readonly (CellBoundary | null)[] | undefined;
	readonly shifts: readonly TailShift[];
	readonly monotonicAfter: number;
	materializedDocument?: VisualNode;
	materializedSegments?: readonly (readonly InlineSegment[] | null)[];
	materializedCellBounds?: readonly (CellBoundary | null)[];
}

const LAZY_STATE = new WeakMap<VisualProjection, LazyProjectionState>();

function blockAnchorBounds(
	block: VisualNode,
	segments: readonly InlineSegment[] | null | undefined,
	cell: CellBoundary | null | undefined
): { min: number; max: number } | null {
	const from = block.attrs.from, to = block.attrs.to, editFrom = block.attrs.editFrom, editTo = block.attrs.editTo;
	if (typeof from !== 'number' || typeof to !== 'number' || typeof editFrom !== 'number' || typeof editTo !== 'number') return null;
	let min = Math.min(from, to, editFrom, editTo);
	let max = Math.max(from, to, editFrom, editTo);
	block.content.forEach((child) => {
		if (child.type.name === 'math_inline') {
			min = Math.min(min, child.attrs.from, child.attrs.to, child.attrs.editFrom, child.attrs.editTo);
			max = Math.max(max, child.attrs.from, child.attrs.to, child.attrs.editFrom, child.attrs.editTo);
		}
	});
	if (segments) {
		for (const segment of segments) {
			min = Math.min(min, segment.editFrom, segment.editTo);
			max = Math.max(max, segment.editFrom, segment.editTo);
		}
	}
	if (cell) {
		min = Math.min(min, cell.from, cell.to);
		max = Math.max(max, cell.from, cell.to);
	}
	return { min, max };
}

function computeMonotonicAfter(
	blocks: readonly VisualNode[],
	segments: readonly (readonly InlineSegment[] | null)[],
	cellBounds: readonly (CellBoundary | null)[] | undefined
): number {
	const count = blocks.length;
	if (count === 0) return 0;
	let nextMin = Infinity;
	let monotonicFrom = count;
	for (let index = count - 1; index >= 0; index--) {
		const bounds = blockAnchorBounds(blocks[index]!, segments[index], cellBounds?.[index]);
		if (!bounds || bounds.max > nextMin) break;
		nextMin = bounds.min;
		monotonicFrom = index;
	}
	return monotonicFrom;
}

function shiftForIndex(shifts: readonly TailShift[], index: number): number {
	let total = 0;
	for (let i = 0; i < shifts.length; i++) {
		const entry = shifts[i]!;
		if (index > entry.afterIndex) total += entry.delta;
	}
	return total;
}

function shiftVisualNode(node: VisualNode, delta: number): VisualNode {
	if (delta === 0) return node;
	const attrs = {
		...node.attrs,
		from: node.attrs.from + delta,
		to: node.attrs.to + delta,
		editFrom: node.attrs.editFrom + delta,
		editTo: node.attrs.editTo + delta
	};
	let hasInlineAtom = false;
	node.content.forEach((child) => { if (child.type.name === 'math_inline') hasInlineAtom = true; });
	if (!hasInlineAtom) return node.type.create(attrs, node.content, node.marks);
	const children: VisualNode[] = [];
	node.content.forEach((child) => {
		if (child.type.name !== 'math_inline') { children.push(child); return; }
		children.push(child.type.create({
			...child.attrs,
			from: child.attrs.from + delta,
			to: child.attrs.to + delta,
			editFrom: child.attrs.editFrom + delta,
			editTo: child.attrs.editTo + delta
		}, child.content, child.marks));
	});
	return node.type.create(attrs, Fragment.from(children), node.marks);
}

function shiftInlineSegments(list: readonly InlineSegment[] | null, delta: number): readonly InlineSegment[] | null {
	if (!list || delta === 0) return list;
	return Object.freeze(list.map((segment) => Object.freeze({
		...segment,
		editFrom: segment.editFrom + delta,
		editTo: segment.editTo + delta
	})));
}

function shiftCellBound(cell: CellBoundary | null, delta: number): CellBoundary | null {
	if (!cell || delta === 0) return cell;
	return Object.freeze({ ...cell, from: cell.from + delta, to: cell.to + delta });
}

export function projectedBlockCount(projection: VisualProjection): number {
	const state = LAZY_STATE.get(projection);
	return state ? state.baseBlocks.length : projection.document.childCount;
}

export function projectedBlockAt(projection: VisualProjection, index: number): VisualNode {
	const state = LAZY_STATE.get(projection);
	if (!state) return projection.document.child(index);
	if (state.materializedDocument) return state.materializedDocument.child(index);
	return shiftVisualNode(state.baseBlocks[index]!, shiftForIndex(state.shifts, index));
}

export function projectedSegmentsAt(projection: VisualProjection, index: number): readonly InlineSegment[] | null {
	const state = LAZY_STATE.get(projection);
	if (!state) return projection.segments?.[index] ?? null;
	if (state.materializedSegments) return state.materializedSegments[index] ?? null;
	return shiftInlineSegments(state.baseSegments[index] ?? null, shiftForIndex(state.shifts, index));
}

export function projectedCellBoundAt(projection: VisualProjection, index: number): CellBoundary | null {
	const state = LAZY_STATE.get(projection);
	if (!state) return projection.cellBounds?.[index] ?? null;
	if (state.materializedCellBounds) return state.materializedCellBounds[index] ?? null;
	return shiftCellBound(state.baseCellBounds?.[index] ?? null, shiftForIndex(state.shifts, index));
}

function createLazyProjection(
	meta: {
		documentId: string;
		version: number;
		bodyStart?: number;
		bodyEnd?: number;
		viewDocument?: VisualNode;
		boundaries: readonly (readonly number[] | null)[];
	},
	state: LazyProjectionState
): VisualProjection {
	const projection: VisualProjection = {
		documentId: meta.documentId,
		version: meta.version,
		bodyStart: meta.bodyStart,
		bodyEnd: meta.bodyEnd,
		viewDocument: meta.viewDocument,
		boundaries: meta.boundaries,
		get document(): VisualNode {
			if (!state.materializedDocument) {
				const blocks = state.baseBlocks.map((block, index) => shiftVisualNode(block, shiftForIndex(state.shifts, index)));
				state.materializedDocument = visualSchema.nodes.doc!.create(null, blocks);
			}
			return state.materializedDocument;
		},
		get segments(): readonly (readonly InlineSegment[] | null)[] {
			if (!state.materializedSegments) {
				state.materializedSegments = Object.freeze(
					state.baseSegments.map((seg, index) => shiftInlineSegments(seg, shiftForIndex(state.shifts, index)))
				);
			}
			return state.materializedSegments;
		},
		get cellBounds(): readonly (CellBoundary | null)[] | undefined {
			if (!state.baseCellBounds) return undefined;
			if (!state.materializedCellBounds) {
				const movedCells = new Map<CellBoundary, CellBoundary>();
				state.materializedCellBounds = Object.freeze(state.baseCellBounds.map((cell, index) => {
					if (!cell) return null;
					const delta = shiftForIndex(state.shifts, index);
					if (delta === 0) return cell;
					let moved = movedCells.get(cell);
					if (!moved) {
						moved = Object.freeze({ ...cell, from: cell.from + delta, to: cell.to + delta });
						movedCells.set(cell, moved);
					}
					return moved;
				}));
			}
			return state.materializedCellBounds;
		}
	};
	LAZY_STATE.set(projection, state);
	return projection;
}
const normalized = (value: string) => value.replace(/\r\n|\r/g, '\n');
function sourceWrapper(source: SourceDocument, node: SyntaxNode): InlineWrapper {
	const open = source.read(node.span.from, node.content!.from), close = source.read(node.content!.to, node.span.to);
	return Object.freeze({ open, close, safe: close === '}' && (Object.hasOwn(visualFormatMarks, node.name) && open === `\\${node.name}{` || colorKey.test(node.name) && /^\\textcolor\[HTML\]\{[0-9a-fA-F]{6}\}\{$/.test(open)) });
}
function canonicalWrappers(marks: readonly string[]): readonly InlineWrapper[] {
	return Object.freeze(orderedMarks(marks).map(mark => Object.freeze({
		open: colorKey.test(mark) ? `\\textcolor[HTML]{${mark.slice(6)}}{` : `\\${visualMarkCommands[mark]}{`, close: '}', safe: true
	})));
}
function sameMarkSet(left: readonly string[], right: readonly string[]): boolean {
	const a = new Set(left), b = new Set(right);
	return a.size === b.size && [...a].every(mark => b.has(mark));
}
function literalBoundaries(value: string): readonly number[] {
	const result = [0];
	for (let index = 0; index < value.length; index++) {
		if (value[index] === '\r' && value[index + 1] === '\n') index++;
		result.push(index + 1);
	}
	return Object.freeze(result);
}
const decodedEscapes: Record<string, string> = { '\\%': '%', '\\&': '&', '\\$': '$', '\\#': '#', '\\_': '_', '\\{': '{', '\\}': '}',
	'\\\\': '\n',
	'\\textbackslash{}': '\\', '\\textasciicircum{}': '^', '\\textasciitilde{}': '~' };
function decodePlain(source: SourceDocument, nodes: readonly SyntaxNode[], from: number, to: number): { text: string; boundaries: readonly number[] } | null {
	let text = '', cursor = from; const boundaries = [0];
	for (const node of nodes) {
		if (node.span.from !== cursor) return null;
		const original = source.read(node.span.from, node.span.to);
		if (node.kind === 'text') {
			text += normalized(original);
			for (const offset of literalBoundaries(original).slice(1)) boundaries.push(cursor - from + offset);
		} else if (node.kind === 'raw' && Object.hasOwn(decodedEscapes, original)) {
			text += decodedEscapes[original]!; boundaries.push(node.span.to - from);
		} else return null;
		cursor = node.span.to;
	}
	return cursor === to ? { text, boundaries: Object.freeze(boundaries) } : null;
}
/** Known inline wrappers only. Unknown content makes its enclosing group Raw, never guessed. */
function decodeInline(source: SourceDocument, nodes: readonly SyntaxNode[]): { content: Fragment; segments: readonly InlineSegment[] } | null {
	const children: VisualNode[] = [], segments: InlineSegment[] = []; let offset = 0;
	const walk = (nodes: readonly SyntaxNode[], marks: readonly string[], wrappers: readonly InlineWrapper[], wrapped = false): boolean => {
		let plain: SyntaxNode[] = [];
		const flush = () => {
			if (!plain.length) return true;
			const from = plain[0]!.span.from, to = plain.at(-1)!.span.to;
			const decoded = decodePlain(source, plain, from, to); if (!decoded) return false;
			if (decoded.text) children.push(visualSchema.text(decoded.text, marks.map(createVisualMark)));
			segments.push(Object.freeze({ from: offset, to: offset + decoded.text.length, editFrom: from, editTo: to,
				boundaries: decoded.boundaries, marks: Object.freeze([...marks]), wrapped, wrappers: Object.freeze([...wrappers]) }));
			offset += decoded.text.length; plain = []; return true;
		};
		for (const node of nodes) {
			if (node.kind === 'text' || node.kind === 'raw' && Object.hasOwn(decodedEscapes, source.read(node.span.from, node.span.to))) { plain.push(node); continue; }
			if (!flush()) return false;
			if (node.kind === 'math' && node.content && node.content.to - node.content.from <= 65536 && ['$', '('].includes(node.name)) {
				// Empty text boundaries permit genuine typing before/after a formula,
				// including paragraphs containing only a single inline atom.
				segments.push(Object.freeze({ from: offset, to: offset, editFrom: node.span.from, editTo: node.span.from,
					boundaries: Object.freeze([0]), marks: Object.freeze([...marks]), wrapped: true, wrappers: Object.freeze([...wrappers]) }));
				children.push(visualSchema.nodes.math_inline!.create({ from: node.span.from, to: node.span.to, editFrom: node.content.from, editTo: node.content.to,
					source: source.read(node.span.from, node.span.to), latex: source.read(node.content.from, node.content.to), inline: true }, undefined, marks.map(createVisualMark)));
				segments.push(Object.freeze({ from: offset, to: offset + 1, editFrom: node.span.from, editTo: node.span.to,
					boundaries: Object.freeze([0, node.span.to - node.span.from]), marks: Object.freeze([...marks]), wrapped,
					wrappers: Object.freeze([...wrappers]), atom: true }));
				offset++;
				segments.push(Object.freeze({ from: offset, to: offset, editFrom: node.span.to, editTo: node.span.to,
					boundaries: Object.freeze([0]), marks: Object.freeze([...marks]), wrapped: true, wrappers: Object.freeze([...wrappers]) }));
				continue;
			}
			if (node.kind !== 'format' || !node.content) return false;
			const name = colorKey.test(node.name) ? node.name : visualFormatMarks[node.name];
			if (!name) return false;
			const inherited = colorKey.test(name) ? marks.filter(mark => !colorKey.test(mark)) : marks;
			const nested = node.name === 'emph' && marks.includes('em') ? marks.filter((mark) => mark !== 'em') : [...new Set([...inherited, name])];
			const nestedWrappers = Object.freeze([...wrappers, sourceWrapper(source, node)]);
			if (!walk(node.children, nested, nestedWrappers, true)) return false;
			if (!node.children.length) segments.push(Object.freeze({ from: offset, to: offset, editFrom: node.content.from, editTo: node.content.to,
				boundaries: Object.freeze([0]), marks: Object.freeze(nested), wrapped: true, wrappers: nestedWrappers }));
		}
		return flush();
	};
	return walk(nodes, [], []) ? { content: Fragment.from(children), segments: Object.freeze(segments) } : null;
}
type MaketitleRole = 'heading' | 'paragraph';
type DecodedInline = NonNullable<ReturnType<typeof decodeInline>>;
interface MaketitleField {
	readonly node: SyntaxNode;
	readonly role: MaketitleRole;
	readonly contentFrom: number;
	readonly contentTo: number;
	readonly inline: DecodedInline;
}
interface MaketitleMetadata {
	readonly fields: readonly MaketitleField[];
	readonly fallbackNodes: readonly SyntaxNode[];
}
const maketitleFieldRoles: Readonly<Record<string, MaketitleRole>> = Object.freeze({
	title: 'heading', author: 'paragraph', date: 'paragraph'
});
function sourceSpanIsCurrent(source: SourceDocument, span: SourceSpan): boolean {
	return span.documentId === source.documentId && span.version === source.version &&
		Number.isSafeInteger(span.from) && Number.isSafeInteger(span.to) &&
		span.from >= 0 && span.to >= span.from && span.to <= source.length;
}
function hasSimpleMaketitleArgument(source: SourceDocument, node: SyntaxNode): boolean {
	if (!node.content || !sourceSpanIsCurrent(source, node.span) || !sourceSpanIsCurrent(source, node.content)) return false;
	const content = node.content;
	if (content.from < node.span.from || content.to > node.span.to) return false;
	return source.read(node.span.from, content.from) === `\\${node.name}{` &&
		source.read(content.to, node.span.to) === '}';
}
function decodeMaketitleInline(source: SourceDocument, node: SyntaxNode): DecodedInline | null {
	if (!node.content) return null;
	const inline = decodeInline(source, node.children);
	if (!inline) return null;
	if (inline.segments.length) return inline;
	const emptySegment: InlineSegment = Object.freeze({
		from: 0, to: 0, editFrom: node.content.from, editTo: node.content.to,
		boundaries: Object.freeze([0]), marks: Object.freeze([]), wrapped: false, wrappers: Object.freeze([])
	});
	return Object.freeze({ content: inline.content, segments: Object.freeze([emptySegment]) });
}
function projectMaketitleMetadata(
	source: SourceDocument, parsed: SourceProjection, body: SyntaxNode
): MaketitleMetadata | null {
	if (!projectionIsCurrent(source, parsed) || !sourceSpanIsCurrent(source, body.span)) throw new Error('STALE_VISUAL');
	const preamble: SyntaxNode[] = [];
	for (const node of parsed.nodes) {
		if (node === body) continue;
		if (!sourceSpanIsCurrent(source, node.span)) throw new Error('STALE_VISUAL');
		if (node.span.to <= body.span.from) preamble.push(node);
	}
	const candidates = preamble.filter(node => Object.hasOwn(maketitleFieldRoles, node.name));
	if (!candidates.length) return null;
	const counts = new Map<string, number>();
	for (const node of candidates) counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
	const fieldsByName = new Map<string, MaketitleField>();
	const fallbackNodes: SyntaxNode[] = [];
	for (const node of candidates) {
		if (!sourceSpanIsCurrent(source, node.span) ||
			(node.content !== null && !sourceSpanIsCurrent(source, node.content))) throw new Error('STALE_VISUAL');
		const role = maketitleFieldRoles[node.name]!;
		const expectedKind = node.name === 'title' ? 'heading' : 'raw';
		if (counts.get(node.name) !== 1 || node.kind !== expectedKind || !hasSimpleMaketitleArgument(source, node)) {
			fallbackNodes.push(node);
			continue;
		}
		const inline = decodeMaketitleInline(source, node);
		if (!inline || !node.content) {
			fallbackNodes.push(node);
			continue;
		}
		fieldsByName.set(node.name, Object.freeze({
			node, role, contentFrom: node.content.from, contentTo: node.content.to, inline
		}));
	}
	const fields: MaketitleField[] = [];
	for (const name of ['title', 'author', 'date']) {
		const field = fieldsByName.get(name);
		if (field) fields.push(field);
	}
	return Object.freeze({ fields: Object.freeze(fields), fallbackNodes: Object.freeze(fallbackNodes) });
}
export function projectVisual(source: SourceDocument, parsed: SourceProjection): VisualProjection {
	if (!projectionIsCurrent(source, parsed)) throw new Error('STALE_VISUAL');
	const body = parsed.nodes.find((node) => node.kind === 'environment' && node.name === 'document');
	const bodyNodes = body?.children ?? parsed.nodes;
	const isColumns = (node: SyntaxNode) => node.kind === 'environment' && ['multicols', 'multicols*'].includes(node.name);
	const headingNames = new Set(bodyNodes.flatMap(node => isColumns(node) ? node.children : [node]).filter(node => node.kind === 'heading').map(node => node.name.replace(/\*$/, '')));
	const sectionLevel = headingNames.has('part') ? 4 : headingNames.has('chapter') ? 3 : 2;
	const blocks: VisualNode[] = [];
	const boundaries: (readonly number[] | null)[] = [];
	const segments: (readonly InlineSegment[] | null)[] = [];
	const titleMarkers = new Set<number>();
	let bodyHasContent = false;
	const add = (node: SyntaxNode) => {
		if (node.kind === 'environment' && node.name === 'document') { for (const child of node.children) add(child); return; }
		bodyHasContent = true;
		const content = node.kind === 'text' ? node.span : node.content;
		const attrs = { from: node.span.from, to: node.span.to, editFrom: content?.from ?? node.span.from,
			editTo: content?.to ?? node.span.to, role: node.kind === 'heading' ? 'heading' : node.kind === 'format' ? 'format' : 'paragraph', name: node.name,
		level: ({ title: 1, part: 2, chapter: headingNames.has('part') ? 3 : 2, section: sectionLevel, subsection: sectionLevel + 1, subsubsection: sectionLevel + 2 } as Record<string, number>)[node.name.replace(/\*$/, '')] ?? 2 };
		if (node.kind === 'heading' && node.name === 'title') {
			const marker = /^\s*\\maketitle(?![A-Za-z])/.exec(source.read(node.span.to, source.length));
			if (marker) { attrs.to += marker[0].length; titleMarkers.add(node.span.to + marker[0].indexOf('\\maketitle')); }
		}
		if (node.name === 'abstract' && content && ['raw', 'environment'].includes(node.kind)) {
			// One source line break frames each environment delimiter. Keep explicit
			// TeX line breaks and user whitespace inside the editable content intact.
			const value = source.read(content.from, content.to);
			const leading = /^(?:\r\n|\r|\n)/.exec(value)?.[0].length ?? 0;
			const trailing = /(?:\r\n|\r|\n)$/.exec(value.slice(leading))?.[0].length ?? 0;
			const offset = content.from + leading, end = content.to - trailing;
			const shift = (item: SyntaxNode): SyntaxNode => ({ ...item, span: { ...item.span, from: item.span.from + offset, to: item.span.to + offset }, content: item.content && { ...item.content, from: item.content.from + offset, to: item.content.to + offset }, children: item.children.map(shift) });
			const children = parseSource({ read: () => source.read(offset, end), documentId: source.documentId, version: source.version }).nodes.map(shift);
			const inline = decodeInline(source, children);
			if (inline) {
				boundaries.push(inline.content.size ? null : Object.freeze([0]));
				segments.push(inline.content.size ? inline.segments : null);
				blocks.push(visualSchema.nodes.source_block!.create({ ...attrs, editFrom: offset, editTo: end, role: 'abstract' }, inline.content)); return;
			}
		}
		if (node.kind === 'math' && node.content && node.content.to - node.content.from <= 65536 && ['$', '$$', '(', '['].includes(node.name)) {
			boundaries.push(null); segments.push(null);
			blocks.push(visualSchema.nodes.math_block!.create({ ...attrs, source: source.read(node.span.from, node.span.to), latex: source.read(node.content.from, node.content.to), inline: node.name === '$' || node.name === '(' })); return;
		}
		if (['center', 'table'].includes(node.name) && ['environment', 'raw'].includes(node.kind)) {
			const value = source.read(node.span.from, node.span.to);
			if (parseTable(value)) { boundaries.push(null); segments.push(null); blocks.push(visualSchema.nodes.table_block!.create({ ...attrs, source: value })); return; }
		}
		if (content && node.kind === 'format') {
			const inline = decodeInline(source, [node]);
			if (inline) {
				boundaries.push(null); segments.push(inline.segments);
				blocks.push(visualSchema.nodes.source_block!.create(attrs, inline.content));
			} else {
				boundaries.push(null); segments.push(null);
				blocks.push(visualSchema.nodes.raw_block!.create({ ...attrs, source: source.read(node.span.from, node.span.to) }));
			}
			return;
		}
		if (content && node.kind === 'heading' && node.children.some((child) => child.kind === 'format' || child.kind === 'math')) {
			const inline = decodeInline(source, node.children);
			if (inline) { boundaries.push(null); segments.push(inline.segments); blocks.push(visualSchema.nodes.source_block!.create(attrs, inline.content)); return; }
		}
		if (node.kind === 'raw' && node.content === null && ['null', 'par'].includes(node.name) && source.read(node.span.from, node.span.to) === '\\' + node.name) {
			boundaries.push(Object.freeze([0]));
			segments.push(null);
			blocks.push(visualSchema.nodes.source_block!.create({ ...attrs, editFrom: node.name === 'par' ? node.span.to : node.span.from, editTo: node.span.to }));
			return;
		}
		const plain = content && ['text', 'heading'].includes(node.kind) ? decodePlain(source, node.kind === 'text' ? [node] : node.children, content.from, content.to) : null;
		if (plain) {
			segments.push(null);
			boundaries.push(plain.boundaries);
			blocks.push(visualSchema.nodes.source_block!.create(attrs, plain.text ? visualSchema.text(plain.text) : undefined));
		} else { boundaries.push(null); segments.push(null); blocks.push(visualSchema.nodes.raw_block!.create({ ...attrs, source: source.read(node.span.from, node.span.to) })); }
	};
	let plainNodes: SyntaxNode[] = [];
	let paragraphMarker: SyntaxNode | null = null;
	const maketitleMetadata = body ? projectMaketitleMetadata(source, parsed, body) : null;
	let projectedMaketitleMetadata = false;
	const flush = () => {
		if (!plainNodes.length) { if (paragraphMarker) add(paragraphMarker); paragraphMarker = null; return; }
		if (paragraphMarker) {
			const separatorEnd = plainNodes.at(-1)!.span.to;
			// Source line separators around \par do not add visual rows. Real Enter
			// line breaks are explicit \\ nodes and remain part of the cell.
			while (plainNodes[0]?.kind === 'text') {
				const node = plainNodes[0], value = source.read(node.span.from,node.span.to);
				const count = /^[\r\n]+/.exec(value)?.[0].length ?? 0;
				if (!count) break;
				if (count === value.length) { plainNodes.shift(); continue; }
				plainNodes[0] = {...node,span:{...node.span,from:node.span.from + count}}; break;
			}
			while (plainNodes.at(-1)?.kind === 'text') {
				const node = plainNodes.at(-1)!, value = source.read(node.span.from,node.span.to);
				const count = /[\r\n]+$/.exec(value)?.[0].length ?? 0;
				if (!count) break;
				if (count === value.length) { plainNodes.pop(); continue; }
				plainNodes[plainNodes.length-1] = {...node,span:{...node.span,to:node.span.to-count}}; break;
			}
			if (!plainNodes.length) {
				const marker = paragraphMarker;
				add(marker); const empty = blocks.pop()!;
				blocks.push(empty.type.create({...empty.attrs,to:separatorEnd,editFrom:separatorEnd,editTo:separatorEnd},empty.content));
				paragraphMarker = null; return;
			}
		}
		const from = plainNodes[0]!.span.from, to = plainNodes.at(-1)!.span.to;
		if (paragraphMarker && plainNodes.every(node => node.kind === 'text') && /^[ \t\r\n]*$/.test(source.read(from, to))) {
			// TeX source separators are not empty lines typed into the new cell.
			const marker = paragraphMarker;
			add(marker);
			const empty = blocks.pop()!;
			blocks.push(empty.type.create({...empty.attrs,to,editFrom:to,editTo:to},empty.content));
			paragraphMarker = null; plainNodes = []; return;
		}
		if (!paragraphMarker && plainNodes.every(node => node.kind === 'text') && /^[ \t\r\n]*$/.test(source.read(from, to))) { plainNodes = []; return; }
		const attrs = { from: paragraphMarker?.span.from ?? from, to, editFrom: from, editTo: to, name: paragraphMarker ? 'par' : '' };
		paragraphMarker = null;
		if (plainNodes.some((node) => node.kind === 'format' || node.kind === 'math')) {
			const inline = decodeInline(source, plainNodes)!;
			bodyHasContent = true;
			blocks.push(visualSchema.nodes.source_block!.create(attrs, inline.content));
			boundaries.push(null); segments.push(inline.segments); plainNodes = []; return;
		}
		const plain = decodePlain(source, plainNodes, from, to)!;
		bodyHasContent = true;
		blocks.push(visualSchema.nodes.source_block!.create(attrs, plain.text ? visualSchema.text(plain.text) : undefined));
		boundaries.push(plain.boundaries); segments.push(null); plainNodes = [];
	};
	const explicitRanges = explicitCellRanges(source, bodyNodes);
	const cellRanges = [...explicitRanges];
	const cellMarkers = new Set(explicitRanges.flatMap(range => [range.from, range.contentTo]));
	const visit = (nodes: readonly SyntaxNode[], insideColumns = false) => {
		for (const node of nodes) {
			if (isColumns(node) && node.content) {
				flush();
				if (!insideColumns && !explicitRanges.some(range => range.contentFrom <= node.span.from && node.span.to <= range.contentTo)) {
					cellRanges.push({ from: node.span.from, to: node.span.to, contentFrom: node.content.from, contentTo: node.content.to });
				}
				const count = blocks.length;
				visit(node.children, true);
				flush();
				if (blocks.length === count) add(node);
				continue;
			}
			if (cellMarkers.has(node.span.from) && node.kind === 'comment') { flush(); continue; }
			if (node.kind === 'raw' && node.name === 'maketitle') {
				flush();
				if (titleMarkers.has(node.span.from)) continue;
				const exactMaketitle = node.content === null && source.read(node.span.from, node.span.to) === '\\maketitle';
				if (exactMaketitle && !projectedMaketitleMetadata && maketitleMetadata &&
					(maketitleMetadata.fields.length > 0 || maketitleMetadata.fallbackNodes.length > 0)) {
					for (const field of maketitleMetadata.fields) {
						// Empty metadata directives retain their source bytes without blank notebook cells.
						if (field.node.name !== 'title' && field.inline.content.size === 0) continue;
						blocks.push(visualSchema.nodes.source_block!.create({
							from: field.node.span.from, to: field.node.span.to,
							editFrom: field.contentFrom, editTo: field.contentTo,
							role: field.role, name: field.node.name, level: field.role === 'heading' ? 1 : 2
						}, field.inline.content));
						boundaries.push(null);
						segments.push(field.inline.segments);
					}
					for (const item of maketitleMetadata.fallbackNodes) {
						blocks.push(visualSchema.nodes.raw_block!.create({
							from: item.span.from, to: item.span.to,
							editFrom: item.span.from, editTo: item.span.to,
							role: 'paragraph', name: item.name, level: 2,
							source: source.read(item.span.from, item.span.to)
						}));
						boundaries.push(null);
						segments.push(null);
					}
					projectedMaketitleMetadata = true;
					continue;
				}
				add(node);
				continue;
			}
			if (node.kind === 'raw' && node.name === 'par' && node.content === null && source.read(node.span.from, node.span.to) === '\\par') { flush(); paragraphMarker = node; continue; }
			if (node.kind === 'text' || (node.kind === 'raw' && Object.hasOwn(decodedEscapes, source.read(node.span.from, node.span.to))) || (node.kind === 'format' || node.kind === 'math' && ['$', '('].includes(node.name)) && decodeInline(source, [node])) plainNodes.push(node);
			else { flush(); add(node); }
		}
	};
	visit(bodyNodes);
	flush();
	if (body && !bodyHasContent) {
		const position = body.content?.to ?? body.span.to;
		boundaries.push(Object.freeze([0]));
		segments.push(null);
		blocks.push(visualSchema.nodes.source_block!.create({
			from: position, to: position, editFrom: position, editTo: position,
			role: 'paragraph', name: '', level: 2
		}));
	} else if (!blocks.length) {
		const from = body?.content ? body.content.from : 0;
		const to = body?.content ? body.content.to : source.length;
		boundaries.push(Object.freeze([0]));
		segments.push(null);
		blocks.push(visualSchema.nodes.source_block!.create({
			from, to, editFrom: to, editTo: to,
			role: 'paragraph', name: '', level: 2
		}));
	}
	const cellBounds: (CellBoundary | null)[] = blocks.map(() => null);
	let cursor = 0;
	for (const range of cellRanges.sort((a, b) => a.from - b.from)) {
		while (cursor < blocks.length && blocks[cursor]!.attrs.to <= range.contentFrom) cursor++;
		const first = cursor;
		while (cursor < blocks.length && blocks[cursor]!.attrs.from >= range.contentFrom && blocks[cursor]!.attrs.to <= range.contentTo) cursor++;
		if (cursor > first) {
			const cell = Object.freeze({ first, last: cursor - 1, from: range.from, to: range.to });
			for (let index = first; index < cursor; index++) cellBounds[index] = cell;
		}
	}
	const frozenCellBounds = Object.freeze(cellBounds);
	const frozenSegments = Object.freeze(segments);
	const doc = visualSchema.nodes.doc!.create(null, blocks);
	const state: LazyProjectionState = {
		baseBlocks: blocks,
		baseSegments: frozenSegments,
		baseCellBounds: frozenCellBounds,
		shifts: [],
		monotonicAfter: computeMonotonicAfter(blocks, frozenSegments, frozenCellBounds),
		materializedDocument: doc,
		materializedSegments: frozenSegments,
		materializedCellBounds: frozenCellBounds
	};
	const projection: VisualProjection = {
		documentId: source.documentId, version: source.version, document: doc,
		bodyStart: body?.content?.from, bodyEnd: body?.content?.to,
		cellBounds: frozenCellBounds, boundaries: Object.freeze(boundaries), segments: frozenSegments
	};
	LAZY_STATE.set(projection, state);
	return projection;
}
const escaped: Record<string, string> = { '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '$': '\\$', '%': '\\%', '&': '\\&', '#': '\\#', '_': '\\_', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}' };
export function escapeVisualText(value: string): string { return normalized(value).replace(/[\\{}$%&#_^~]/g, (character) => escaped[character]!); }
function encodedBoundaries(value: string, lineEnding: string): readonly number[] {
	const result = [0]; let offset = 0;
	for (let index = 0; index < value.length; index++) {
		const character = value[index]!;
		if (/[\uD800-\uDBFF]/.test(character) && index + 1 < value.length && /[\uDC00-\uDFFF]/.test(value[index + 1]!)) {
			result.push(offset + 1); offset += 2; index++; result.push(offset);
		} else {
			offset += character === '\n' ? lineEnding.length : escapeVisualText(character).length;
			result.push(offset);
		}
	}
	return Object.freeze(result);
}
function scalarBoundary(value: string, position: number): boolean {
	return !(position > 0 && position < value.length && /[\uD800-\uDBFF]/.test(value[position - 1]!) && /[\uDC00-\uDFFF]/.test(value[position]!));
}
function plainSegment(projection: VisualProjection, index: number, block: VisualNode): InlineSegment | null {
	if (block.type.name !== 'source_block') return null;
	const boundaries = projection.boundaries[index];
	if (!boundaries) return null;
	const value = block.textBetween(0, block.content.size, '', '\ufffc');
	const anchored = projectedBlockAt(projection, index);
	const editFrom = anchored.attrs.editFrom, editTo = value.length === 0 && boundaries.length === 1 ? editFrom : anchored.attrs.editTo;
	if (boundaries.length !== value.length + 1 || boundaries[0] !== 0 || typeof editFrom !== 'number' ||
		typeof editTo !== 'number' || boundaries.at(-1) !== editTo - editFrom) return null;
	return Object.freeze({ from: 0, to: value.length, editFrom, editTo, boundaries,
		marks: Object.freeze([]), wrapped: false, wrappers: Object.freeze([]) });
}
function segmentsForBlock(projection: VisualProjection, index: number, block: VisualNode): readonly InlineSegment[] | null {
	const existing = projectedSegmentsAt(projection, index);
	if (existing !== null && existing !== undefined) return existing;
	const plain = plainSegment(projection, index, block);
	return plain ? Object.freeze([plain]) : null;
}
export type VisualCaretSide = 'right' | 'left' | 'atom';
export interface VisualCaretAnchor {
	readonly segment: number; readonly from: number; readonly marks: readonly string[]; readonly safeToSplit: boolean;
}
/** Map a collapsed visual caret through the same literal segments used by text edits. */
export function visualCaretAnchor(
	projection: VisualProjection, index: number, block: VisualNode, offset: number,
	side: VisualCaretSide, contextMarks: readonly string[]
): VisualCaretAnchor | null {
	const segments = segmentsForBlock(projection, index, block);
	if (!segments) return null;
	const value = block.textBetween(0, block.content.size, '', '\ufffc');
	if (!Number.isInteger(offset) || offset < 0 || offset > value.length || !scalarBoundary(value, offset)) return null;
	let candidates = segments.map((segment, ordinal) => ({ segment, ordinal })).filter(({ segment }) =>
		!segment.atom && segment.from <= offset && segment.to >= offset &&
		segment.boundaries[offset - segment.from] !== undefined);
	if (!candidates.length) return null;
	const contextual = candidates.filter(({ segment }) => sameMarkSet(segment.marks, contextMarks));
	if (contextual.length) candidates = contextual;
	if (side === 'right') {
		const right = candidates.filter(({ segment }) => segment.to > offset);
		if (right.length) candidates = right;
	} else if (side === 'left') {
		const left = candidates.filter(({ segment }) => segment.from < offset);
		if (left.length) candidates = left;
	} else {
		const empty = candidates.filter(({ segment }) => segment.from === offset && segment.to === offset);
		if (empty.length) candidates = empty;
	}
	const { segment, ordinal } = candidates[0]!;
	return Object.freeze({ segment: ordinal, from: segment.editFrom + segment.boundaries[offset - segment.from]!,
		marks: segment.marks, safeToSplit: segment.wrappers.every(wrapper => wrapper.safe) });
}
/** Text edits only: preserve every untouched range; structural/Raw edits await explicit commands. */
interface MarkedInsertion {
	readonly textFrom: number; readonly textTo: number; readonly boundaries: readonly number[];
	readonly marks: readonly string[]; readonly wrappers: readonly InlineWrapper[];
}
interface BlockEdit {
	readonly index: number; readonly segment?: number; readonly from: number; readonly to: number; readonly insert: string;
	readonly patch: SourcePatch; readonly markedInsertion?: MarkedInsertion;
}
export interface PreparedVisualEdit {
	readonly source: SourceDocument; readonly projection: VisualProjection; readonly transaction: Transaction;
	readonly before: VisualNode; readonly document: VisualNode;
	readonly edits: readonly BlockEdit[]; readonly patches: readonly SourcePatch[];
}
function insertedMarkNames(fragment: Fragment, expected: string): readonly string[] | null {
	let value = '', marks: readonly string[] | null = null, valid = true;
	fragment.forEach(node => {
		if (!node.isText) { valid = false; return; }
		value += node.text ?? '';
		const names = node.marks.map(visualMarkName);
		if (names.some(name => !supportedVisualMark(name)) || marks && !sameMarkSet(marks, names)) valid = false;
		if (marks === null) marks = names;
	});
	if (!valid || value !== expected || marks === null) return null;
	return Object.freeze(orderedMarks(marks!));
}
function markedTextInsertion(
	source: SourceDocument, projection: VisualProjection, transaction: Transaction, index: number, before: VisualNode,
	oldStart: number, from: number, oldTo: number, newTo: number, inserted: string,
	segments: readonly InlineSegment[], actual: readonly { readonly from: number; readonly to: number }[]
): BlockEdit {
	if (from !== oldTo || !inserted || inserted.includes('\n') || actual.length !== 1) throw new Error('VISUAL_INLINE_BOUNDARY');
	const fragment = transaction.doc.child(index).content.cut(from, newTo);
	const marks = insertedMarkNames(fragment, inserted);
	if (!marks) throw new Error('VISUAL_INLINE_MARKS');
	const expected = before.content.cut(0, from).append(fragment).append(before.content.cut(oldTo));
	if (!expected.eq(transaction.doc.child(index).content)) throw new Error('VISUAL_STRUCTURE');
	const oldCaret = transaction.before.resolve(oldStart + from);
	const side: VisualCaretSide = oldCaret.nodeAfter?.isAtom ? 'atom' : oldCaret.nodeAfter?.isText ? 'right'
		: oldCaret.nodeBefore?.isText ? 'left' : 'atom';
	const anchor = visualCaretAnchor(projection, index, before, from, side, oldCaret.marks().map(visualMarkName));
	if (!anchor || anchor.segment >= segments.length) throw new Error('VISUAL_INLINE_BOUNDARY');
	const segment = segments[anchor.segment]!, local = from - segment.from;
	if (local < 0 || local >= segment.boundaries.length || sameMarkSet(segment.marks, marks) ||
		!segment.wrappers.every(wrapper => wrapper.safe)) throw new Error('VISUAL_INLINE_BOUNDARY');
	const sourcePoint = segment.editFrom + segment.boundaries[local]!;
	if (sourcePoint !== anchor.from || !Number.isSafeInteger(sourcePoint) || sourcePoint < 0 || sourcePoint > source.length) {
		throw new Error('VISUAL_MAPPING');
	}
	if (!transaction.selection.empty || transaction.selection.from !== transaction.mapping.map(oldStart + from, 1)) {
		throw new Error('VISUAL_INLINE_BOUNDARY');
	}

	const encoded = escapeVisualText(inserted).replaceAll('\n', source.profile.preferredLineEnding);
	const wrappers = canonicalWrappers(marks);
	const closeExisting = [...segment.wrappers].reverse().map(wrapper => wrapper.close).join('');
	const openExisting = segment.wrappers.map(wrapper => wrapper.open).join('');
	const openInserted = wrappers.map(wrapper => wrapper.open).join('');
	const closeInserted = [...wrappers].reverse().map(wrapper => wrapper.close).join('');
	const textFrom = closeExisting.length + openInserted.length, textTo = textFrom + encoded.length;
	const replacement = closeExisting + openInserted + encoded + closeInserted + openExisting;
	const replaceTo = before.content.size === 0 && segment.wrappers.length === 0 ? before.attrs.editTo : sourcePoint;
	return {
		index, segment: anchor.segment, from, to: oldTo, insert: inserted,
		patch: { from: sourcePoint, to: replaceTo,
			expected: source.read(sourcePoint, replaceTo), insert: replacement },
		markedInsertion: { textFrom, textTo, boundaries: encodedBoundaries(inserted, source.profile.preferredLineEnding), marks, wrappers }
	};
}
function blockEdits(source: SourceDocument, projection: VisualProjection, transaction: Transaction): readonly BlockEdit[] {
	const matchesBefore = transaction.before === projection.viewDocument ||
		(projection.viewDocument ? transaction.before.eq(projection.viewDocument) : false) ||
		transaction.before.eq(projection.document);
	if (source.documentId !== projection.documentId || source.version !== projection.version || !matchesBefore) throw new Error('STALE_VISUAL');
	if (!transaction.docChanged) return [];
	const blockCount = projectedBlockCount(projection);
	if (transaction.doc.childCount !== blockCount) throw new Error('VISUAL_STRUCTURE');
	const edits: BlockEdit[] = [];
	// Keep the actual edit coordinates: a textual diff can move a deletion across
	// repeated text and consequently across a TeX wrapper boundary.
	const ranges: { from: number; to: number }[] = [];
	const localRanges = new Map<number, { start: number; ranges: { from: number; to: number }[] }>();
	// A length-changing transaction made only of mapped, text-block-local steps
	// already identifies the blocks to inspect. Mark-only, structural, and
	// cross-block transactions keep the conservative full scan below.
	let sparseLengthEdit = transaction.steps.length > 0 &&
		transaction.doc.content.size !== transaction.before.content.size;
	let earliestPriorStep = Infinity, descending = true;
	transaction.steps.forEach((step, ordinal) => {
		let earliest = earliestPriorStep;
		let hasRange = false;
		step.getMap().forEach((from, to) => {
			if (hasRange || to >= earliestPriorStep) descending = false;
			hasRange = true;
			earliest = Math.min(earliest, from);
			// A disjoint step strictly to the left is unchanged by every prior inverse.
			for (let previous = to < earliestPriorStep ? -1 : ordinal - 1; previous >= 0; previous--) {
				const inverse = transaction.mapping.maps[previous]!.invert();
				from = inverse.map(from, -1); to = inverse.map(to, 1);
			}
			const range = { from, to };
			ranges.push(range);
			if (!sparseLengthEdit) return;
			const start = transaction.before.resolve(from), end = transaction.before.resolve(to);
			if (start.depth !== 1 || end.depth !== 1 || start.index(0) !== end.index(0) ||
				start.parent.type.name !== 'source_block' || end.parent.type.name !== 'source_block') {
				sparseLengthEdit = false;
				return;
			}
			const index = start.index(0), blockStart = start.before(1) + 1;
			if (end.before(1) + 1 !== blockStart) {
				sparseLengthEdit = false;
				return;
			}
			const group = localRanges.get(index);
			if (group) {
				if (group.start !== blockStart) {
					sparseLengthEdit = false;
					return;
				}
				group.ranges.push(range);
			} else localRanges.set(index, { start: blockStart, ranges: [range] });
		});
		earliestPriorStep = earliest;
		if (!hasRange) sparseLengthEdit = false;
	});
	if (!localRanges.size) sparseLengthEdit = false;
	const sparseIndices = sparseLengthEdit ? [...localRanges.keys()].sort((left, right) => left - right) : null;
	const processBlock = (index: number, oldStart: number, newStart: number, before: VisualNode, after: VisualNode,
		actual: readonly { from: number; to: number }[]) => {
		const anchoredBefore = projectedBlockAt(projection, index);
		if (before.eq(after)) return;
		if (before.type !== after.type || (before.attrs !== after.attrs && JSON.stringify(before.attrs) !== JSON.stringify(after.attrs)) || before.type.name !== 'source_block') throw new Error('VISUAL_STRUCTURE');
		// Inline atoms occupy one PM position even though textContent omits them.
		const oldText = before.textBetween(0, before.content.size, '', '\ufffc'), nextText = after.textBetween(0, after.content.size, '', '\ufffc');
		let from = 0, oldTo = oldText.length, newTo = nextText.length;
		while (from < oldTo && from < newTo && oldText[from] === nextText[from]) from++;
		while (oldTo > from && newTo > from && oldText[oldTo - 1] === nextText[newTo - 1]) { oldTo--; newTo--; }
		if (actual.length) {
			from = Math.min(...actual.map((range) => range.from)) - oldStart;
			oldTo = Math.max(...actual.map((range) => range.to)) - oldStart;
			// For descending disjoint edits confined to blocks, the prefix and suffix
			// are untouched. Other blocks shift both the block and its endpoints equally.
			const local = sparseLengthEdit && descending;
			const newFrom = local ? from : transaction.mapping.map(oldStart + from, -1) - newStart;
			newTo = local ? oldTo + nextText.length - oldText.length : transaction.mapping.map(oldStart + oldTo, 1) - newStart;
			if (newFrom !== from || oldText.slice(0, from) !== nextText.slice(0, from) || oldText.slice(oldTo) !== nextText.slice(newTo)) throw new Error('VISUAL_MAPPING');
		}
		while (from > 0 && (!scalarBoundary(oldText, from) || !scalarBoundary(nextText, from))) from--;
		while (!scalarBoundary(oldText, oldTo)) oldTo++;
		while (!scalarBoundary(nextText, newTo)) newTo++;
		const inserted = nextText.slice(from, newTo);
		if (inserted.includes('\r')) throw new Error('VISUAL_TEXT_EOL');
		const inline = projectedSegmentsAt(projection, index);
		if (inline) {
			if (inline.some((segment) => segment.atom && from < segment.to && oldTo > segment.from)) throw new Error('VISUAL_INLINE_ATOM');
			const segmentIndex = inline.findIndex((segment) => {
				if (segment.atom) return false;
				if (segment.from > from || segment.to < oldTo) return false;
				const insertion = inserted ? Fragment.from(visualSchema.text(inserted, segment.marks.map(createVisualMark))) : Fragment.empty;
				return before.content.cut(0, from).append(insertion).append(before.content.cut(oldTo)).eq(after.content);
			});
			if (segmentIndex < 0 && from === oldTo) {
				edits.push(markedTextInsertion(source, projection, transaction, index, before, oldStart,
					from, oldTo, newTo, inserted, inline, actual));
				return;
			}
			if (segmentIndex < 0) {
				const origin = inline.findIndex((segment) => {
					if (segment.atom) return false;
					if (segment.from > from || segment.to < from) return false;
					const insertion = inserted ? Fragment.from(visualSchema.text(inserted, segment.marks.map(createVisualMark))) : Fragment.empty;
					return before.content.cut(0, from).append(insertion).append(before.content.cut(oldTo)).eq(after.content);
				});
				if (origin < 0) throw new Error('VISUAL_INLINE_BOUNDARY');
				let covered = 0;
				for (let ordinal = 0; ordinal < inline.length; ordinal++) {
					const segment = inline[ordinal]!, startVisual = Math.max(from, segment.from), endVisual = Math.min(oldTo, segment.to);
					if (segment.atom) continue;
					const text = ordinal === origin ? inserted : '';
					if (endVisual < startVisual || endVisual === startVisual && !text) continue;
					covered += endVisual - startVisual;
					const start = segment.editFrom + segment.boundaries[startVisual - segment.from]!, end = segment.editFrom + segment.boundaries[endVisual - segment.from]!;
					edits.push({ index, segment: ordinal, from: startVisual, to: endVisual, insert: text,
						patch: { from: start, to: end, expected: source.read(start, end), insert: escapeVisualText(text).replaceAll('\n', source.profile.preferredLineEnding) } });
				}
				if (covered !== oldTo - from) throw new Error('VISUAL_INLINE_BOUNDARY');
				return;
			}
			const segment = inline[segmentIndex]!, start = segment.editFrom + segment.boundaries[from - segment.from]!, end = segment.editFrom + segment.boundaries[oldTo - segment.from]!;
			edits.push({ index, segment: segmentIndex, from, to: oldTo, insert: inserted,
				patch: { from: start, to: end, expected: source.read(start, end), insert: escapeVisualText(inserted).replaceAll('\n', source.profile.preferredLineEnding) } });
			return;
		}
		const expectedContent = before.content.cut(0, from).append(inserted ? Fragment.from(visualSchema.text(inserted)) : Fragment.empty).append(before.content.cut(oldTo));
		if (!expectedContent.eq(after.content)) {
			const fallback = plainSegment(projection, index, before);
			if (!fallback) throw new Error('VISUAL_STRUCTURE');
			edits.push(markedTextInsertion(source, projection, transaction, index, before, oldStart,
				from, oldTo, newTo, inserted, [fallback], actual));
			return;
		}
		const boundaries = projection.boundaries[index];
		const isInitialEmpty = oldText.length === 0 && boundaries?.length === 1 && boundaries[0] === 0;
		if (!boundaries || (!isInitialEmpty && (boundaries.length !== oldText.length + 1 || boundaries.at(-1) !== anchoredBefore.attrs.editTo - anchoredBefore.attrs.editFrom))) throw new Error('VISUAL_MAPPING');
		const start = anchoredBefore.attrs.editFrom + (isInitialEmpty ? 0 : boundaries[from]!);
		const end = anchoredBefore.attrs.editFrom + (isInitialEmpty ? (anchoredBefore.attrs.editTo - anchoredBefore.attrs.editFrom) : boundaries[oldTo]!);
		edits.push({ index, from, to: oldTo, insert: inserted,
			patch: { from: start, to: end, expected: source.read(start, end), insert: escapeVisualText(inserted).replaceAll('\n', source.profile.preferredLineEnding) } });
	};
	if (sparseIndices) {
		for (const index of sparseIndices) {
			const group = localRanges.get(index)!;
			const before = transaction.before.child(index), after = transaction.doc.child(index);
			// The PM node boundary is outside text-block edits; mapping it gives
			// the current content start without walking preceding siblings.
			const newStart = descending ? group.start : transaction.mapping.map(group.start - 1, 1) + 1;
			processBlock(index, group.start, newStart, before, after, group.ranges);
		}
	} else {
		// Conservative scans still visit each block, but route each mapped range
		// once instead of filtering the full range list for every block.
		const orderedRanges = ranges.slice().sort((left, right) => left.from - right.from || left.to - right.to);
		let rangeCursor = 0;
		let beforeOffset = 0, afterOffset = 0;
		for (let index = 0; index < blockCount; index++) {
			const before = transaction.before.child(index), after = transaction.doc.child(index);
			const oldStart = beforeOffset + 1, oldEnd = oldStart + before.content.size;
			while (rangeCursor < orderedRanges.length && orderedRanges[rangeCursor]!.from < oldStart) rangeCursor++;
			const actual: { from: number; to: number }[] = [];
			while (rangeCursor < orderedRanges.length && orderedRanges[rangeCursor]!.from <= oldEnd) {
				const range = orderedRanges[rangeCursor++]!;
				if (range.to <= oldEnd) actual.push(range);
			}
			processBlock(index, oldStart, afterOffset + 1, before, after, actual);
			beforeOffset += before.nodeSize;
			afterOffset += after.nodeSize;
		}
	}
	return edits;
}
export function visualPatches(source: SourceDocument, projection: VisualProjection, transaction: Transaction): readonly SourcePatch[] {
	return prepareVisualEdit(source, projection, transaction).patches;
}
/** One immutable, identity-bound edit analysis shared by patching and canonical advancement. */
export function prepareVisualEdit(source: SourceDocument, projection: VisualProjection, transaction: Transaction): PreparedVisualEdit {
	const edits = Object.freeze([...blockEdits(source, projection, transaction)]);
	const patches = edits.map(edit => edit.patch).sort((left, right) => left.from - right.from || left.to - right.to);
	const blockCount = projectedBlockCount(projection);
	const end = blockCount > 0 ? projectedBlockAt(projection, blockCount - 1).attrs.to : undefined;
	if (edits.length && typeof end === 'number' && end > 0 && source.read(end, Math.min(source.length, end + 14)).startsWith('\\end{document}') &&
		(!/[\r\n]/.test(source.read(end - 1, end)) || patches.some(patch => patch.to === end && patch.insert.length > 0 && !/[\r\n]$/.test(patch.insert)))) {
		const last = patches.at(-1);
		if (last && last.to === end) patches[patches.length - 1] = { ...last, insert: last.insert + source.profile.preferredLineEnding };
		else patches.push({ from: end, to: end, expected: '', insert: source.profile.preferredLineEnding });
	}
	return Object.freeze({ source, projection, transaction, before: transaction.before, document: transaction.doc,
		edits, patches: Object.freeze(patches) });
}
/** Reanchor the existing visual transaction after its authoritative source receipt, without parsing. */
function editBoundaries(offsets: readonly number[], from: number, to: number, insert: string, lineEnding: string): readonly number[] {
	const replacement = [offsets[from]!];
	let cursor = offsets[from]!;
	for (const character of insert) {
		if (character.length === 2) { replacement.push(cursor + 1); cursor += 2; replacement.push(cursor); }
		else { cursor += character === '\n' ? lineEnding.length : escapeVisualText(character).length; replacement.push(cursor); }
	}
	// Equal-width replacements with identical UTF-16/source geometry reuse immutable maps.
	// Avoid copying a million offsets for each ordinary character replacement.
	if (replacement.length === to - from + 1 && replacement.every((offset, index) => offset === offsets[from + index])) return offsets;
	const result = offsets.slice(0, from);
	for (const offset of replacement) result.push(offset);
	const shift = cursor - offsets[to]!;
	for (let index = to + 1; index < offsets.length; index++) result.push(offsets[index]! + shift);
	return Object.freeze(result);
}

export function advanceVisual(
	source: SourceDocument, projection: VisualProjection, transaction: Transaction, next: SourceDocument, prepared?: PreparedVisualEdit
): VisualProjection {
	prepared ??= prepareVisualEdit(source, projection, transaction);
	if (prepared.source !== source || prepared.projection !== projection || prepared.transaction !== transaction ||
		prepared.before !== transaction.before || prepared.document !== transaction.doc) throw new Error('STALE_VISUAL');
	const { edits, patches } = prepared;
	const changed = patches.some((patch) => patch.insert !== patch.expected);
	if (next.documentId !== source.documentId || next.version !== source.version + (changed ? 1 : 0)) throw new Error('STALE_VISUAL');
	const change: SourceChange = { documentId: source.documentId, beforeVersion: source.version, afterVersion: next.version,
		oldLength: source.length, newLength: next.length, patches };
	let delta = 0;
	const shifts = [0];
	for (const [index, patch] of patches.entries()) {
		const previous = patches[index - 1];
		if (patch.from < 0 || patch.to < patch.from || patch.to > source.length ||
			(previous && (previous.from >= patch.from || previous.to > patch.from))) throw new Error('VISUAL_RECEIPT');
		if (next.read(patch.from + delta, patch.from + delta + patch.insert.length) !== patch.insert) throw new Error('VISUAL_RECEIPT');
		delta += patch.insert.length - (patch.to - patch.from);
		shifts.push(delta);
	}
	if (next.length !== source.length + delta) throw new Error('VISUAL_RECEIPT');
	const firstPatch = patches[0], lastPatch = patches.at(-1);
	const mapAnchor = (position: number, bias: 'before' | 'after') => {
		if (!Number.isSafeInteger(position) || position < 0 || position > change.oldLength) {
			return mapPosition(change, position, bias);
		}
		// Upper bound on patch starts. At a shared endpoint the next patch owns the bias.
		let lo = 0, hi = patches.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (patches[mid]!.from <= position) lo = mid + 1;
			else hi = mid;
		}
		const patch = patches[lo - 1];
		if (patch && (position === patch.from || position < patch.to)) {
			return patch.from + shifts[lo - 1]! + (bias === 'after' ? patch.insert.length : 0);
		}
		return position + shifts[lo]!;
	};
	// Only the final patch can be replaced or appended by prepareVisualEdit.
	const separatedEnd = !!lastPatch && !edits.some(edit => edit.patch === lastPatch);
	const childCount = transaction.doc.childCount;
	const byIndex = new Map<number, BlockEdit[]>();
	let firstEditedIndex = childCount;
	let lastEditedIndex = -1;
	for (const edit of edits) {
		const group = byIndex.get(edit.index);
		if (group) group.push(edit); else byIndex.set(edit.index, [edit]);
		firstEditedIndex = Math.min(firstEditedIndex, edit.index);
		lastEditedIndex = Math.max(lastEditedIndex, edit.index);
	}
	const prevState = LAZY_STATE.get(projection);
	const canUseTailShift = Boolean(
		prevState &&
		lastEditedIndex >= 0 &&
		lastEditedIndex < childCount - 1 &&
		!separatedEnd &&
		lastEditedIndex + 1 >= prevState.monotonicAfter &&
		firstPatch && lastPatch &&
		(() => {
			// Verify no earlier block moved and the first tail block is strictly after lastPatch.to.
			if (firstEditedIndex > 0) {
				const prevBlock = projectedBlockAt(projection, firstEditedIndex - 1);
				const prevBounds = blockAnchorBounds(prevBlock, projectedSegmentsAt(projection, firstEditedIndex - 1), projectedCellBoundAt(projection, firstEditedIndex - 1));
				if (!prevBounds || firstEditedIndex - 1 < prevState.monotonicAfter || prevBounds.max >= firstPatch.from) {
					return false;
				}
			}
			const nextTailIdx = lastEditedIndex + 1;
			const nextTail = projectedBlockAt(projection, nextTailIdx);
			const nextBounds = blockAnchorBounds(nextTail, projectedSegmentsAt(projection, nextTailIdx), projectedCellBoundAt(projection, nextTailIdx));
			if (!nextBounds || nextBounds.min <= lastPatch.to) return false;
			// Ensure cellBounds at lastEditedIndex does not span into lastEditedIndex + 1.
			const editedCell = projectedCellBoundAt(projection, lastEditedIndex);
			if (editedCell && editedCell.last > lastEditedIndex) return false;
			return true;
		})()
	);

	const updateSingleBlock = (index: number) => {
		const node = transaction.doc.child(index), group = byIndex.get(index) ?? [], edit = group[0];
		const anchoredBefore = projectedBlockAt(projection, index), displayedBefore = transaction.before.child(index);
		const attrs = { ...node.attrs,
			from: mapAnchor(anchoredBefore.attrs.from, edit ? 'before' : 'after'),
			to: mapAnchor(anchoredBefore.attrs.to, edit ? 'after' : 'before'),
			editFrom: mapAnchor(anchoredBefore.attrs.editFrom, edit ? 'before' : 'after'),
			editTo: mapAnchor(anchoredBefore.attrs.editTo, edit ? 'after' : 'before') };
		if (separatedEnd && edit && index === childCount - 1) {
			attrs.to -= source.profile.preferredLineEnding.length;
			if (anchoredBefore.attrs.editTo === anchoredBefore.attrs.to) attrs.editTo -= source.profile.preferredLineEnding.length;
		}
		const atomAnchors = new Map<VisualNode, VisualNode>();
		displayedBefore.content.forEach((child, _offset, ordinal) => {
			if (child.type.name === 'math_inline') atomAnchors.set(child, anchoredBefore.child(ordinal));
		});
		const children: VisualNode[] = [];
		let contentChanged = false;
		node.content.forEach((child) => {
			if (child.type.name !== 'math_inline') { children.push(child); return; }
			const anchored = atomAnchors.get(child);
			if (!anchored) throw new Error('VISUAL_INLINE_ATOM');
			const childAttrs = { ...child.attrs,
				from: mapAnchor(anchored.attrs.from, 'after'), to: mapAnchor(anchored.attrs.to, 'before'),
				editFrom: mapAnchor(anchored.attrs.editFrom, 'after'), editTo: mapAnchor(anchored.attrs.editTo, 'before') };
			const changed = (['from', 'to', 'editFrom', 'editTo'] as const).some(name => childAttrs[name] !== child.attrs[name]);
			contentChanged ||= changed;
			children.push(changed ? child.type.create(childAttrs, child.content, child.marks) : child);
		});
		const anchorsChanged = (['from', 'to', 'editFrom', 'editTo'] as const).some(name => attrs[name] !== node.attrs[name]);
		const updatedBlock = anchorsChanged || contentChanged ? node.type.create(attrs, Fragment.from(children), node.marks) : node;
		const projectedInline = projectedSegmentsAt(projection, index);
		const marked = group.find(item => item.markedInsertion);
		const fallback = marked && !projectedInline ? plainSegment(projection, index, anchoredBefore) : null;
		const inline = projectedInline ?? (fallback ? [fallback] : null);
		const bySegment = new Map(group.filter((item) => item.segment !== undefined).map((item) => [item.segment, item]));
		let visualShift = 0;
		let updatedSegments: readonly InlineSegment[] | null = null;
		if (inline) {
			const nextSegments: InlineSegment[] = [];
			for (let ordinal = 0; ordinal < inline.length; ordinal++) {
				const segment = inline[ordinal]!;
				if (marked?.segment === ordinal && marked.markedInsertion) {
					const local = marked.from - segment.from, length = segment.to - segment.from;
					if (local < 0 || local >= segment.boundaries.length ||
						segment.editFrom + segment.boundaries[local]! !== marked.patch.from) throw new Error('VISUAL_MAPPING');
					const base = segment.from + visualShift;
					const sourceBefore = mapAnchor(marked.patch.from, 'before');
					const sourceAfter = mapAnchor(marked.patch.from, 'after');
					if (local > 0) nextSegments.push(Object.freeze({
						...segment, from: base, to: base + local,
						editFrom: mapAnchor(segment.editFrom, 'after'), editTo: sourceBefore,
						boundaries: Object.freeze(segment.boundaries.slice(0, local + 1))
					}));
					nextSegments.push(Object.freeze({
						from: base + local, to: base + local + marked.insert.length,
						editFrom: sourceBefore + marked.markedInsertion.textFrom,
						editTo: sourceBefore + marked.markedInsertion.textTo,
						boundaries: marked.markedInsertion.boundaries, marks: marked.markedInsertion.marks,
						wrapped: marked.markedInsertion.wrappers.length > 0, wrappers: marked.markedInsertion.wrappers
					}));
					if (local < length) {
						const first = segment.boundaries[local]!;
						nextSegments.push(Object.freeze({
							...segment, from: base + local + marked.insert.length, to: base + length + marked.insert.length,
							editFrom: sourceAfter, editTo: mapAnchor(segment.editTo, 'after'),
							boundaries: Object.freeze(segment.boundaries.slice(local).map(offset => offset - first))
						}));
					}
					visualShift += marked.insert.length;
					continue;
				}
				const edit = bySegment.get(ordinal), edited = Boolean(edit);
				let offsets = segment.boundaries;
				if (edited && edit) {
					const from = edit.from - segment.from, to = edit.to - segment.from;
					offsets = editBoundaries(offsets, from, to, edit.insert, source.profile.preferredLineEnding);
				}
				const visualDelta = edit && edit.segment !== undefined ? edit.insert.length - (edit.to - edit.from) : 0;
				const nextSeg = Object.freeze({ ...segment, from: segment.from + visualShift,
					to: segment.to + visualShift + visualDelta,
					editFrom: mapAnchor(segment.editFrom, edited ? 'before' : 'after'),
					editTo: mapAnchor(segment.editTo, edited || segment.editFrom === segment.editTo ? 'after' : 'before'), boundaries: offsets });
				visualShift += visualDelta;
				nextSegments.push(nextSeg);
			}
			const visible = nextSegments.filter(segment => segment.from !== segment.to || segment.wrapped);
			if (!visible.length && nextSegments.length) visible.push(nextSegments[0]!);
			updatedSegments = Object.freeze(visible);
		}
		const old = projection.boundaries[index];
		let updatedBoundary: readonly number[] | null;
		if (marked) updatedBoundary = null;
		else if (!edit || !old) updatedBoundary = old ?? null;
		else updatedBoundary = editBoundaries(old, edit.from, edit.to, edit.insert, source.profile.preferredLineEnding);
		return { updatedBlock, updatedSegments, updatedBoundary };
	};

	if (canUseTailShift && prevState) {
		// O(k) fast path: only update blocks in [firstEditedIndex..lastEditedIndex]
		// and record a constant O(1) tail shift for all subsequent monotonic blocks.
		const nextBaseBlocks = prevState.baseBlocks.slice();
		const nextBaseSegments = prevState.baseSegments.slice();
		const nextBoundaries = projection.boundaries.slice();
		const nextBaseCellBounds = prevState.baseCellBounds ? prevState.baseCellBounds.slice() : undefined;
		const existingShifts = prevState.shifts;
		for (let index = firstEditedIndex; index <= lastEditedIndex; index++) {
			const { updatedBlock, updatedSegments, updatedBoundary } = updateSingleBlock(index);
			// Store base value adjusted inversely for existing shifts that apply to `index`,
			// so adding shiftForIndex(nextShifts, index) reproduces the exact updated anchors.
			const priorShift = shiftForIndex(existingShifts, index);
			nextBaseBlocks[index] = shiftVisualNode(updatedBlock, -priorShift);
			nextBaseSegments[index] = shiftInlineSegments(updatedSegments, -priorShift);
			nextBoundaries[index] = updatedBoundary;
			if (nextBaseCellBounds) {
				const cell = projectedCellBoundAt(projection, index);
				if (cell) {
					const movedCell = Object.freeze({ ...cell, from: mapAnchor(cell.from, 'before'), to: mapAnchor(cell.to, 'after') });
					const storedCell = shiftCellBound(movedCell, -priorShift);
					for (let c = cell.first; c <= cell.last; c++) nextBaseCellBounds[c] = storedCell;
				}
			}
		}
		let nextShifts: TailShift[];
		if (delta === 0) {
			nextShifts = existingShifts.slice();
		} else if (existingShifts.length > 0 && existingShifts.at(-1)!.afterIndex === lastEditedIndex) {
			nextShifts = existingShifts.slice();
			const last = nextShifts[nextShifts.length - 1]!;
			const merged = last.delta + delta;
			if (merged === 0) nextShifts.pop();
			else nextShifts[nextShifts.length - 1] = { afterIndex: lastEditedIndex, delta: merged };
		} else {
			nextShifts = [...existingShifts, { afterIndex: lastEditedIndex, delta }];
		}
		// Compact shifts if they accumulate across more than 8 distinct edit regions.
		if (nextShifts.length > 8) {
			for (let i = 0; i < nextBaseBlocks.length; i++) {
				const d = shiftForIndex(nextShifts, i);
				if (d !== 0) {
					nextBaseBlocks[i] = shiftVisualNode(nextBaseBlocks[i]!, d);
					nextBaseSegments[i] = shiftInlineSegments(nextBaseSegments[i] ?? null, d);
					if (nextBaseCellBounds && nextBaseCellBounds[i]) {
						nextBaseCellBounds[i] = shiftCellBound(nextBaseCellBounds[i]!, d);
					}
				}
			}
			nextShifts = [];
		}
		return createLazyProjection({
			documentId: next.documentId,
			version: next.version,
			bodyStart: projection.bodyStart === undefined ? undefined : mapAnchor(projection.bodyStart, 'before'),
			bodyEnd: projection.bodyEnd === undefined ? undefined : mapAnchor(projection.bodyEnd, 'after'),
			viewDocument: transaction.doc,
			boundaries: Object.freeze(nextBoundaries)
		}, {
			baseBlocks: nextBaseBlocks,
			baseSegments: nextBaseSegments,
			baseCellBounds: nextBaseCellBounds,
			shifts: nextShifts,
			monotonicAfter: prevState.monotonicAfter
		});
	}

	const blocks: VisualNode[] = [], boundaries: (readonly number[] | null)[] = [], segments: (readonly InlineSegment[] | null)[] = [];
	const positionMoved = (position: unknown, bias: 'before' | 'after') =>
		typeof position === 'number' && Number.isSafeInteger(position) && mapAnchor(position, bias) !== position;
	for (let index = 0; index < firstEditedIndex; index++) {
		const attrs = projectedBlockAt(projection, index).attrs;
		if (positionMoved(attrs.from, 'after') || positionMoved(attrs.editFrom, 'after') ||
			positionMoved(attrs.to, 'before') || positionMoved(attrs.editTo, 'before')) {
			firstEditedIndex = index;
			break;
		}
	}
	// Earlier canonical nodes are reusable only when their source anchors did not move.
	for (let index = 0; index < firstEditedIndex; index++) {
		blocks.push(projectedBlockAt(projection, index));
		boundaries.push(projection.boundaries[index] ?? null);
		segments.push(projectedSegmentsAt(projection, index));
	}
	for (let index = firstEditedIndex; index < childCount; index++) {
		const { updatedBlock, updatedSegments, updatedBoundary } = updateSingleBlock(index);
		blocks.push(updatedBlock);
		segments.push(updatedSegments);
		boundaries.push(updatedBoundary);
	}
	const movedCells = new Map<CellBoundary, CellBoundary>();
	const cellBounds = projection.cellBounds?.map(cell => {
		if (!cell) return null;
		let moved = movedCells.get(cell);
		if (!moved) { moved = Object.freeze({ ...cell, from: mapAnchor(cell.from, 'before'), to: mapAnchor(cell.to, 'after') }); movedCells.set(cell, moved); }
		return moved;
	});
	const frozenSegments = Object.freeze(segments);
	const frozenCellBounds = cellBounds ? Object.freeze(cellBounds) : undefined;
	const doc = visualSchema.nodes.doc!.create(null, blocks);
	const nextProjection: VisualProjection = {
		documentId: next.documentId, version: next.version, document: doc, cellBounds: frozenCellBounds,
		bodyStart: projection.bodyStart === undefined ? undefined : mapAnchor(projection.bodyStart, 'before'),
		bodyEnd: projection.bodyEnd === undefined ? undefined : mapAnchor(projection.bodyEnd, 'after'),
		viewDocument: transaction.doc, boundaries: Object.freeze(boundaries), segments: frozenSegments
	};
	LAZY_STATE.set(nextProjection, {
		baseBlocks: blocks,
		baseSegments: frozenSegments,
		baseCellBounds: frozenCellBounds,
		shifts: [],
		monotonicAfter: computeMonotonicAfter(blocks, frozenSegments, frozenCellBounds),
		materializedDocument: doc,
		materializedSegments: frozenSegments,
		materializedCellBounds: frozenCellBounds
	});
	return nextProjection;
}
