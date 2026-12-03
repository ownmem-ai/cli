/**
 * Minimal, format-preserving edits of a JSON document: parse with source offsets, then cut out
 * array elements / object members as text, so everything the user didn't touch keeps its exact bytes
 * (indentation, key order, compact vs pretty, trailing newline).
 */
/** Parse JSON text into a tree with [start, end) offsets. Throws on invalid JSON. */
export function parseWithOffsets(text) {
    let i = 0;
    const ws = () => { while (i < text.length && /[\s﻿]/.test(text[i]))
        i++; };
    const fail = () => { throw new SyntaxError(`Invalid JSON at offset ${i}`); };
    const str = () => {
        const s = i;
        i++; // opening quote
        while (i < text.length && text[i] !== '"')
            i += text[i] === "\\" ? 2 : 1;
        if (i >= text.length)
            fail();
        i++;
        return JSON.parse(text.slice(s, i));
    };
    const value = () => {
        ws();
        const start = i;
        const c = text[i];
        if (c === "{") {
            i++;
            const members = [];
            ws();
            if (text[i] === "}") {
                i++;
                return { kind: "object", start, end: i, members };
            }
            for (;;) {
                ws();
                if (text[i] !== '"')
                    fail();
                const keyStart = i;
                const key = str();
                ws();
                if (text[i++] !== ":")
                    fail();
                members.push({ keyStart, key, value: value() });
                ws();
                if (text[i] === ",") {
                    i++;
                    continue;
                }
                if (text[i] === "}") {
                    i++;
                    return { kind: "object", start, end: i, members };
                }
                fail();
            }
        }
        if (c === "[") {
            i++;
            const items = [];
            ws();
            if (text[i] === "]") {
                i++;
                return { kind: "array", start, end: i, items };
            }
            for (;;) {
                items.push(value());
                ws();
                if (text[i] === ",") {
                    i++;
                    continue;
                }
                if (text[i] === "]") {
                    i++;
                    return { kind: "array", start, end: i, items };
                }
                fail();
            }
        }
        if (c === '"')
            return { kind: "scalar", start, end: (str(), i), value: JSON.parse(text.slice(start, i)) };
        const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 64));
        if (!m)
            fail();
        i += m[0].length;
        return { kind: "scalar", start, end: i, value: JSON.parse(m[0]) };
    };
    const root = value();
    ws();
    if (i !== text.length)
        fail();
    return root;
}
/**
 * Text ranges that delete the children at `remove` (indexes into `spans`, the [start, end) of each child,
 * object members starting at their key) from a container whose brackets are at `open` / `close`.
 * A run followed by a kept child is cut up to that child's start (eats the trailing comma + whitespace);
 * a trailing run is cut from the end of the previous kept child (eats the leading comma); removing every
 * child empties the brackets.
 */
export function removeChildren(spans, remove, open, close) {
    if (!remove.size)
        return [];
    if (remove.size === spans.length)
        return [{ from: open + 1, to: close - 1 }];
    const edits = [];
    for (let a = 0; a < spans.length; a++) {
        if (!remove.has(a))
            continue;
        let b = a;
        while (b + 1 < spans.length && remove.has(b + 1))
            b++;
        if (b + 1 < spans.length)
            edits.push({ from: spans[a].start, to: spans[b + 1].start });
        else
            edits.push({ from: spans[a - 1].end, to: spans[b].end });
        a = b;
    }
    return edits;
}
export function applyEdits(text, edits) {
    let out = text;
    for (const e of [...edits].sort((x, y) => y.from - x.from))
        out = out.slice(0, e.from) + out.slice(e.to);
    return out;
}
/** Line ending, indent unit and key separator of a JSON text, to make inserted text look like the rest. */
export function jsonStyle(text) {
    const multiline = /\n/.test(text.trim());
    return {
        eol: text.includes("\r\n") ? "\r\n" : "\n",
        unit: multiline ? (text.match(/^[ \t]+(?=["{[\]}])/m)?.[0] ?? "  ") : "",
        colon: /"\s*:\s/.test(text) || multiline ? ": " : ":",
        multiline,
    };
}
const lineIndent = (text, pos) => {
    const ls = text.lastIndexOf("\n", pos - 1) + 1;
    return /^[ \t]*/.exec(text.slice(ls))[0];
};
/**
 * Append one child to an object or array as a minimal text insertion: every existing byte stays as it is, the new
 * child follows the container's layout (one per line with the same indent, or inline) and the file's line endings.
 * `key` is required for objects; `st` overrides the style detected from `text`.
 */
export function appendChild(text, container, value, key, st = jsonStyle(text)) {
    if (container.kind === "scalar")
        throw new Error("not a container");
    const ser = (v, indent) => (st.unit ? JSON.stringify(v, null, st.unit).split("\n").join(st.eol + indent) : JSON.stringify(v));
    const head = key === undefined ? "" : JSON.stringify(key) + st.colon;
    const open = container.start;
    const close = container.end - 1;
    const children = container.kind === "object" ? container.members.map((m) => ({ start: m.keyStart, end: m.value.end })) : container.items;
    if (!children.length) {
        if (!st.multiline)
            return text.slice(0, open + 1) + head + ser(value, "") + text.slice(close);
        const outer = lineIndent(text, open);
        const inner = outer + st.unit;
        return text.slice(0, open + 1) + st.eol + inner + head + ser(value, inner) + st.eol + outer + text.slice(close);
    }
    const between = text.slice(open + 1, children[0].start);
    const last = children[children.length - 1];
    if (between.includes("\n")) {
        const indent = between.slice(between.lastIndexOf("\n") + 1);
        return text.slice(0, last.end) + "," + st.eol + indent + head + ser(value, indent) + text.slice(last.end);
    }
    // inline container: "[a, b]" or "[a,b]"
    const gap = children.length > 1 ? text.slice(children[0].end, children[1].start).replace(",", "") : between;
    return text.slice(0, last.end) + "," + gap + head + JSON.stringify(value) + text.slice(last.end);
}
