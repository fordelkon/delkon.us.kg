import { cells, example, frame, label, line, mark } from "./examples.ts";

const inputs = ["([])", "([)]"];

const closing = new Map([
	["(", ")"],
	["[", "]"],
	["{", "}"],
]);

function stackColumn(id: string, x: number, stack: string[]) {
	if (stack.length === 0) return [label(id, x, 161, "空栈")];

	return stack.map((value, depth) =>
		mark(
			`${id}-${depth}`,
			x - 25,
			144 - depth * 34,
			50,
			34,
			value,
			"cell",
			depth === stack.length - 1,
		),
	);
}

function trace(input: string) {
	const stack: string[] = [];
	const chars = [...input];

	function snapshot(index: number, before: string[], action: string, note: string) {
		return frame(
			note,
			[
				...cells("input", chars, 8, [index]),
				label("before-label", 75, 83, "操作前"),
				label("after-label", 285, 83, "操作后"),
				...stackColumn("before", 75, before),
				...stackColumn("after", 285, stack),
				label("action", 180, 122, action, 136),
			],
			[
				line("before-stack", "M43 103 V183 H107 V103"),
				line("after-stack", "M253 103 V183 H317 V103"),
				{ id: "transition", path: "M120 145 H240" },
			],
		);
	}

	const frames = [];

	for (const [index, char] of chars.entries()) {
		const before = [...stack];
		const expected = closing.get(char);

		if (expected) {
			stack.push(expected);
			frames.push(
				snapshot(
					index,
					before,
					`压入 ${expected}`,
					`读到左括号 ${char}，把它要等的 ${expected} 压到栈顶。`,
				),
			);
		} else if (stack.at(-1) === char) {
			stack.pop();

			const note = stack.length
				? `露出的栈顶是 ${stack.at(-1)}。`
				: "输入已读完，栈也已清空，返回 true。";

			frames.push(
				snapshot(index, before, `弹出 ${char}`, `读到 ${char}，与栈顶相同，弹出 ${char}。${note}`),
			);
		} else {
			frames.push(
				snapshot(
					index,
					before,
					`${char} ≠ ${stack.at(-1)}`,
					`读到 ${char}，栈顶却是 ${stack.at(-1)}。内层的 [ 还没闭合，无法匹配外层的 (。`,
				),
			);
			frames.push(
				snapshot(
					index,
					before,
					"返回 false",
					"扫描停在第三个字符 )。匹配已经失败，栈保持原样，最后的 ] 无需读取。",
				),
			);
			break;
		}
	}

	return frames;
}

export const scene = {
	...example(
		"读到右括号时，栈顶在等谁？",
		"上排粗框标出当前字符。下方的栈从底部向上生长，栈顶存着下一次闭合时要读到的右括号。",
		194,
		...inputs.flatMap(trace),
	),
	control: { label: "输入字符串", options: inputs },
};
